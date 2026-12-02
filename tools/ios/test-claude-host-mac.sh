#!/bin/bash
# Regression checks for the iOS Claude host (hosts/ios/ClaudeHost) on the Mac
# harness, against a flattened Claude Code from tools/ios/prepare-claude-ios.sh.
# Same JS host + native ClaudeHost.m as the app, JIT off like iOS, sandboxed
# HOME/TMPDIR. Network checks hit the real Anthropic endpoints with bogus
# credentials and expect the server's error (set NO_NET=1 to skip them).
#
#   bash tools/ios/test-claude-host-mac.sh [path/to/flat/cli.js]
set -uo pipefail
ROOT="$(cd "$(dirname "$0")/../.." && pwd)"
CLI="${1:-$(ls -t "$ROOT"/build/claude-ios/*/cli.js 2>/dev/null | head -1)}"
[ -f "$CLI" ] || { echo "no flat cli.js: run sh tools/ios/prepare-claude-ios.sh first" >&2; exit 2; }
VERSION=$(head -c 200 "$CLI" | sed -n 's/.*berrry-claude-ios-flat 1 version=\([^ ]*\).*/\1/p' | head -1)

bash "$ROOT/tools/ios/build-claude-host-mac.sh" >/dev/null || exit 1
HOST="$ROOT/build/claude-host-mac/claude-host"
WORK="$(mktemp -d "${TMPDIR:-/tmp}/claude-host-test.XXXXXX")"
trap 'rm -rf "$WORK"' EXIT
bash "$ROOT/tools/ios/stage-claude-host.sh" "$WORK/hostres" >/dev/null || exit 1
mkdir -p "$WORK/home" "$WORK/tmp"

run() {  # run <script> args... (stdin passes through)
  local script="$1"; shift
  env -i PATH=/usr/bin:/bin HOME="$WORK/home" TMPDIR="$WORK/tmp/" TERM=xterm-256color \
    JSC_useJIT=false ${EXTRA_ENV:-} "$HOST" --host-dir "$WORK/hostres" --cli "$script" -- "$@" 2>&1
}
pass=0; fail=0
check() {  # check <name> <output> <regex>
  if printf '%s' "$2" | grep -Eq -- "$3"; then echo "ok   $1"; pass=$((pass + 1))
  else echo "FAIL $1"; printf '%s\n' "$2" | tail -5 | sed 's/^/     /'; fail=$((fail + 1)); fi
}

out=$(run "$CLI" --version </dev/null)
check "--version" "$out" "^${VERSION//./\\.} \(Claude Code\)"

out=$(run "$CLI" auth status </dev/null)
check "auth status (logged out)" "$out" '"loggedIn": false'

# Loopback HTTP server (what `auth login` listens on for the OAuth redirect).
cat > "$WORK/http.js" <<'EOF'
// berrry-claude-ios-flat 0 host test
const http = require('http');
const srv = http.createServer((req, res) => { res.writeHead(302, { Location: 'https://example.com/ok' }); res.end('moved ' + req.url); srv.close(); });
srv.listen(0, 'localhost', () => {
  require('child_process').exec('curl -si http://127.0.0.1:' + srv.address().port + '/callback?code=abc',
    (e, out) => console.log('curl:', e ? e.message : out.replace(/\r/g, '').split('\n')[0]));
});
const bad = http.createServer(); bad.on('error', (e) => console.log('non-loopback:', e.code)); bad.listen(0, '0.0.0.0');
EOF
out=$(run "$WORK/http.js" </dev/null)
check "loopback http server" "$out" 'curl: HTTP/1.1 302'
check "non-loopback listen refused" "$out" 'non-loopback: EADDRNOTAVAIL'

# Node builtins Claude Code leans on: fs.watch/watchFile (kqueue), crypto
# (ciphers, keys, sign/verify, X509Certificate, subtle). The script also runs
# under real node; it exits with a persistent:false watcher left open.
out=$(perl -e 'alarm 120; exec @ARGV' env -i PATH=/usr/bin:/bin HOME="$WORK/home" TMPDIR="$WORK/tmp/" JSC_useJIT=false \
  "$HOST" --host-dir "$WORK/hostres" --cli "$ROOT/tools/ios/claude-host-builtins-test.js" -- </dev/null 2>&1)
check "host builtins (fs.watch, crypto, X509, subtle)" "$out" 'builtins: [0-9]+ passed, 0 failed'

# rg on PATH like the app's stub directory: Claude takes it as system ripgrep.
RG=$(command -v rg || true)
mkdir -p "$WORK/bin"; [ -n "$RG" ] && ln -sf "$RG" "$WORK/bin/rg"
out=$(EXTRA_ENV="ANTHROPIC_API_KEY=sk-ant-dummy PATH=$WORK/bin:/usr/bin:/bin" run "$CLI" -p hi --debug-file "$WORK/debug.txt" </dev/null)
dbg=$(cat "$WORK/debug.txt" 2>/dev/null)
check "settings files are watched" "$dbg" 'Watching for changes in setting files'
nocheck() {  # nocheck <name> <output> <regex>: the regex must not match
  if printf '%s' "$2" | grep -Eq -- "$3"; then echo "FAIL $1"; printf '%s\n' "$2" | grep -E -- "$3" | head -3 | sed 's/^/     /'; fail=$((fail + 1))
  else echo "ok   $1"; pass=$((pass + 1)); fi
}
# axios's http adapter (forced for policy limits, remote settings and some
# telemetry) runs on the host's http.request over fetch.
nocheck "axios http adapter is available" "$dbg" 'adapter http is not supported'
[ "${NO_NET:-0}" != 1 ] && check "policy limits request reaches the API (axios http adapter)" "$dbg" 'Policy limits: fetch failed \(auth 401\)'
if [ -n "$RG" ]; then
  check "ripgrep first-use test passes (system rg)" "$dbg" 'Ripgrep first use test: PASSED \(mode=system'
  nocheck "Claude's ripgrep runner spawns rg" "$dbg" 'Ripgrep first use test threw|countFilesRoundedRg failed'
fi
# The uds-messaging inbox listens on a Unix socket under $TMPDIR/cc-socks.
check "uds-messaging inbox listens on a Unix socket" "$dbg" '\[uds-messaging\] Listening: /'
nocheck "no uds-messaging errors" "$dbg" '\[uds-messaging\].*(ENOTSUP|Failed to start|Server error)'
# Claude's forceExit ends shutdown with process.exit, then
# process.kill(pid, 'SIGKILL'), then throw Error('unreachable'); the throw
# must not survive to "Graceful shutdown failed".
nocheck "clean shutdown (no 'Graceful shutdown failed')" "$out$dbg" 'Graceful shutdown failed'
# Signalling ourselves ends the process like Node: 128+n, no 'exit' event.
printf '%s\n' '// berrry-claude-ios-flat 0 host test' \
  "process.on('exit', function (c) { console.log('exit event ' + c); });" \
  "setTimeout(function () { process.kill(process.pid, process.env.SIG); console.log('after kill'); }, 10);" > "$WORK/selfkill.js"
printf '%s\n' '// berrry-claude-ios-flat 0 host test' \
  'async function shutdown() { await new Promise(function (r) { setTimeout(r, 5); });' \
  '  try { process.exit(0); } catch (n) { process.kill(process.pid, "SIGKILL"); } throw Error("unreachable"); }' \
  'shutdown().catch(function (r) { console.error("Graceful shutdown failed: " + r); }).catch(function () {});' > "$WORK/forceexit.js"
for sig in SIGTERM:143 SIGKILL:137; do
  out=$(EXTRA_ENV="SIG=${sig%%:*}" run "$WORK/selfkill.js" </dev/null); rc=$?
  check "process.kill(self, ${sig%%:*}) exits ${sig#*:} silently" "rc=$rc out=$out" "^rc=${sig#*:} out=$"
done
out=$(run "$WORK/forceexit.js" </dev/null); rc=$?
check "forceExit pattern exits 0 silently" "rc=$rc out=$out" '^rc=0 out=$'

if printf '%s' "$dbg" | grep -Eq 'X509Certificate is not supported|crypto\.[A-Za-z]+ is not supported'; then
  echo "FAIL no unsupported-crypto errors in the debug log"; printf '%s\n' "$dbg" | grep -E 'not supported' | head -3 | sed 's/^/     /'; fail=$((fail + 1))
else echo "ok   no unsupported-crypto errors in the debug log"; pass=$((pass + 1)); fi

if [ "${NO_NET:-0}" != 1 ]; then
  # Type the code after the prompt is up, like a user would: a non-TTY stdin
  # that already holds data at startup is read by claude itself (piped prompt).
  out=$( (sleep 10; echo 'bogus-code#bogus-state'; sleep 30) | run "$CLI" auth login)
  check "auth login prints the authorize URL" "$out" 'https://claude\.com/cai/oauth/authorize\?'
  check "auth login reads the pasted code" "$out" 'Login failed: .*status code 4[0-9][0-9]'

  out=$(EXTRA_ENV=ANTHROPIC_API_KEY=sk-ant-dummy run "$CLI" -p hi </dev/null)
  check "-p with a dummy API key reaches the API" "$out" 'Invalid API key'

  now=$(( $(date +%s) * 1000 + 3600000 ))
  mkdir -p "$WORK/home/.claude"
  printf '{"claudeAiOauth":{"accessToken":"sk-ant-oat01-bogus","refreshToken":"sk-ant-ort01-bogus","expiresAt":%s,"scopes":["user:inference","user:profile","user:sessions:claude_code"],"subscriptionType":"pro"}}' "$now" \
    > "$WORK/home/.claude/.credentials.json"
  out=$(run "$CLI" auth status </dev/null)
  check "auth status reads ~/.claude/.credentials.json" "$out" '"authMethod": "claude.ai"'
  out=$(run "$CLI" -p hi </dev/null)
  check "-p with bogus OAuth tokens tries the refresh" "$out" 'OAuth session expired and could not be refreshed'
fi

# Virtual paths (tools/ios/vfs): $WORK/container plays the iOS data
# container. Claude must see /home/berrry and /Documents/... only, its files
# must land in the container, and no real container path may come back.
C="$WORK/container"
mkdir -p "$C/Documents/proj/lib" "$C/Library/Application Support/home" "$C/tmp"
C="$(cd "$C" && pwd -P)"
printf 'module.exports = "loaded " + __filename;\n' > "$C/Documents/proj/lib/m.js"
cat > "$WORK/vfs.js" <<'JS'
// berrry-claude-ios-flat 0 host test
const fs = require('fs'), os = require('os'), path = require('path'), cp = require('child_process');
const out = [];
out.push('cwd=' + process.cwd());
out.push('home=' + os.homedir());
out.push('tmpdir=' + os.tmpdir());
fs.mkdirSync(path.join(os.homedir(), '.claude/projects'), {recursive: true});
fs.writeFileSync('/home/berrry/.claude.json', '{"ok":1}');
out.push('read=' + fs.readFileSync('/home/berrry/.claude.json', 'utf8'));
out.push('real=' + fs.realpathSync('.'));
out.push('resolve=' + path.resolve('lib'));
out.push('temp=' + fs.mkdtempSync('/tmp/cc-'));
out.push('require=' + require('/Documents/proj/lib/m.js'));
out.push('list=' + fs.readdirSync('/Documents/proj').join(','));
fs.symlinkSync('/home/berrry/.claude.json', '/Documents/proj/link');
out.push('link=' + fs.readlinkSync('/Documents/proj/link'));
out.push('sh=' + cp.execSync('pwd; cd ..; pwd', {encoding: 'utf8'}).trim().split('\n').join(','));
out.push('env=' + Object.values(process.env).filter(v => v.includes('/')).join(':'));
console.log(out.join('\n'));
JS
out=$(cd "$C/Documents/proj" && EXTRA_ENV="BERRRY_VFS_CONTAINER=$C" \
  env -i PATH=/usr/bin:/bin HOME="$C/Library/Application Support/home" TMPDIR="$C/tmp/" TERM=xterm-256color \
  JSC_useJIT=false BERRRY_VFS_CONTAINER="$C" "$HOST" --host-dir "$WORK/hostres" --cli "$WORK/vfs.js" 2>&1)
check "vfs: cwd is virtual" "$out" '^cwd=/Documents/proj$'
check "vfs: home is /home/berrry" "$out" '^home=/home/berrry$'
check "vfs: tmpdir is /tmp" "$out" '^tmpdir=/tmp/?$'
check "vfs: write and read under /home/berrry" "$out" '^read=\{"ok":1\}$'
check "vfs: realpath stays virtual" "$out" '^real=/Documents/proj$'
check "vfs: path.resolve from the virtual cwd" "$out" '^resolve=/Documents/proj/lib$'
check "vfs: mkdtemp under /tmp" "$out" '^temp=/tmp/cc-'
check "vfs: require by virtual path" "$out" '^require=loaded /Documents/proj/lib/m.js$'
check "vfs: readdir" "$out" '^list=.*lib'
check "vfs: symlink target reads back virtual" "$out" '^link=/home/berrry/.claude.json$'
# The harness spawns the Mac's own /bin/sh (no stand-ins), so it prints real
# paths; the check is that its virtual cwd reached it mapped. In the app the
# child is a registry command, which runs inside the namespace too.
check "vfs: child starts in the mapped cwd" "$out" "^sh=$C/Documents/proj,"
check "vfs: files land in the container" "$(cat "$C/Library/Application Support/home/.claude.json" 2>&1)" '^\{"ok":1\}$'
leak=$(printf '%s' "$out" | grep -v '^sh=' | grep -F "$C" || true)
check "vfs: no real container path in the output" "leak=[$leak]" '^leak=\[\]$'

echo "$pass passed, $fail failed"
[ "$fail" = 0 ]
