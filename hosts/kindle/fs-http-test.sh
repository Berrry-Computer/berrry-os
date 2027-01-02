#!/bin/sh
# env.fs writes and env.http limits on the Mac host runner (engine/fs.c,
# hosts/kindle/kindle.c):
#
#   write      env.fs.write / writeBytes replace the file by rename (a reader
#              holding the old inode still sees the old bytes) and leave no
#              .tmp file behind
#   tail       env.fs.readTail reads the end of a file
#   alias      a write to the Kindle's absolute data dir lands in the data dir
#   toolarge   a reply over HTTP_MAX_BODY (8 MB) calls back with an error,
#              kills curl and frees its slot (a second request still works)
#
#   sh hosts/kindle/fs-http-test.sh
set -eu
cd "$(dirname "$0")/../.."
R=${BERRRY_RUNNER:-hosts/kindle/artifacts/berrry-js-runner-host}
JS=os
T="${BERRRY_FS_HTTP_TEST_DIR:-${TMPDIR:-/tmp}/berrry-fs-http-test}"
rm -rf "$T"
mkdir -p "$T/data" "$T/www"
rc=0
srv=

[ -x "$R" ] || sh hosts/kindle/build-berrry-js-runner.sh host >/dev/null

check() {  # check <label> <expected> <actual>
  if [ "$2" = "$3" ]; then
    printf 'ok    %-44s %s\n' "$1" "$3"
  else
    printf 'FAIL  %-44s got=%s want=%s\n' "$1" "$3" "$2"
    rc=1
  fi
}

stop() { [ -n "$srv" ] && kill "$srv" 2>/dev/null || true; }
trap stop EXIT

head -c 9437184 /dev/zero > "$T/www/big.bin"   # 9 MB > HTTP_MAX_BODY
echo '{"ok":1}' > "$T/www/small.json"
PORT=$(node -e 'const s=require("net").createServer().listen(0,"127.0.0.1",()=>{console.log(s.address().port);s.close()})')
node -e 'const http=require("http"),fs=require("fs"),path=require("path");
http.createServer((q,s)=>{const f=path.join(process.argv[1],path.basename(q.url));
if(!fs.existsSync(f)){s.writeHead(404);return s.end()}s.writeHead(200);fs.createReadStream(f).pipe(s)})
.listen(+process.argv[2],"127.0.0.1")' "$T/www" "$PORT" &
srv=$!
sleep 0.5

# The old bytes, held open across the write: an in-place truncate would
# show the new (or no) bytes through this descriptor, a rename keeps them.
printf 'old contents' > "$T/data/keep.txt"
exec 3<"$T/data/keep.txt"

cat > "$T/w.js" <<EOF
module.exports = {
  init(env) {
    env.log('T write=' + env.fs.write('keep.txt', 'new contents'));
    env.log('T bytes=' + env.fs.writeBytes('sub/b.bin', new Uint8Array([1, 2, 3])));
    env.fs.write('tail.txt', 'x'.repeat(5000) + 'THE END');
    env.log('T tail=' + env.fs.readTail('tail.txt', 7));
    env.log('T alias=' + env.fs.write('/mnt/us/extensions/berrry-os/data/alias.txt', 'a'));
    env.http('http://127.0.0.1:$PORT/big.bin', {binary: true}, function (res) {
      env.log('T big status=' + res.status + ' error=' + res.error);
      env.http('http://127.0.0.1:$PORT/small.json', function (r2) {
        env.log('T small status=' + r2.status + ' ok=' + (r2.json && r2.json.ok));
      });
    });
  },
  render(ctx, env) { ctx.clear('#ffffff'); }
};
EOF

"$R" --stdlib "$JS/lib/_stdlib.js" --module-root "$T" \
  --font testbed/fonts/default.ttf --w 600 --h 800 --state "$T/state.json" --no-restore \
  --no-hot-reload --settle-ms 8000 --out-pgm "$T/out.pgm" "$T/w.js" > "$T/runner.log" 2>&1 || true

val() { sed -n "s/.*T $1=\\([^ ]*\\).*/\\1/p" "$T/runner.log" | head -1; }
check "write returns true" true "$(val write)"
check "write replaced the file" "new contents" "$(cat "$T/data/keep.txt")"
check "old inode kept its bytes (rename)" "old contents" "$(cat <&3)"
check "writeBytes returns the length" 3 "$(val bytes)"
check "writeBytes content" "010203" "$(od -An -tx1 "$T/data/sub/b.bin" | tr -d ' \n')"
check "no .tmp files left" 0 "$(find "$T/data" -name '*.tmp.*' | wc -l | tr -d ' ')"
check "readTail" "END" "$(sed -n 's/.*T tail=THE \(END\).*/\1/p' "$T/runner.log")"
check "Kindle data alias" a "$(cat "$T/data/alias.txt" 2>/dev/null)"
check "too large -> error" "status=0 error=response" \
  "$(sed -n 's/.*T big \(status=[0-9]* error=[a-z]*\).*/\1/p' "$T/runner.log")"
check "slot freed, next request works" "status=200 ok=1" \
  "$(sed -n 's/.*T small \(status=[0-9]* ok=[0-9]*\).*/\1/p' "$T/runner.log")"
check "curl reaped" 0 "$(pgrep -f "127.0.0.1:$PORT/big.bin" | wc -l | tr -d ' ')"

[ $rc -eq 0 ] || { echo "runner log: $T/runner.log"; }
exit $rc
