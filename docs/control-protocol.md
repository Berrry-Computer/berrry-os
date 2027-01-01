# The Berrry Control Protocol (BCP)

One way for anything outside the app to drive it: `vibe-data`, an agent in
the terminal, a Mac over adb, usbmux or Wi-Fi. It replaces the trigger files
on shared storage (`claude-query.json`, `testbed.json`, `term_dump_req`,
`.agent-handoff.json`), which any app with storage access could write and read.

Code: `engine/bcp.c` (framing, sockets, auth, dispatch), `engine/bridge_net.c`
(the TCP port), `services/claude_bridge/index.js` (the methods),
`hosts/android/jni/host_android.c` (`android_bcp_method`: `testbed.render`),
`engine/posix_run.h` (`terminal.run`'s fork/exec), the client
`scripts/vibe-data`. Tests: `scripts/test-android-host.sh`,
`hosts/kindle/bcp-run-test.sh`.

## Wire format

Newline-delimited JSON over a stream socket, UTF-8, one object per line.

```
-> {"id":7,"method":"location.get","params":{"src":"gps"}}
<- {"id":7,"result":{"lat":37.78,"lon":-122.41,...}}

-> {"id":8,"method":"contacts.list","params":{"search":"zz"}}
<- {"id":8,"error":{"code":"failed","message":"needs Android JNI"}}

-> {"id":9,"method":"subscribe","params":{"events":["terminal_bell"]}}
<- {"id":9,"result":{"events":["terminal_bell"]}}
<- {"event":"terminal_bell","data":{"tab":2}}
```

- `id`: a number, string or null, echoed in the answer. Several requests may
  be in flight on one connection (up to 64); answers come in completion order,
  so match them by id.
- `method`: a string. `params`: an object, or absent (= `{}`).
- An answer has `result` or `error`, never both. `error` is
  `{code, message}`.
- A pushed event has `event` and `data` and no `id`.
- Blank lines are ignored (keep-alives). A line is at most 1 MB (4 KB before
  auth). Bytes in a result (a provider returning a `Uint8Array`) travel as
  `{"$bytes": "<base64>", "length": n}`.
- There is no reply path to name: an answer goes back on the connection the
  request came in on. A `_reply` field anywhere in a request is just data.

## Methods

| Method | Params | Result |
| --- | --- | --- |
| `<provider>.<method>` | the provider's args | the provider's data. Providers: `providers/<name>/` (location, contacts, calendar, sms, calllog, fs, system, updater, vibrate, audio, venues, clipboard, food, jobs, wine, office, calls) |
| `hello` | | `{protocol: 1, server, build, methods, providers, peer: {transport, uid?}, legacyFiles}`. `build` = `{native, js, mode, platform}`: `native` the 12-hex sha (+`-dirty`) the native code was built from (`scripts/git-sha.sh` -> `BERRRY_GIT_SHA`; `"unknown"` when not built from a checkout, and on iOS for now), `js` the 12-hex HEAD of the checkout holding the loaded code tree (read from `.git`, no process; null when it is not one), `mode` `dev`\|`normal`, `platform` `android`\|`ios`\|`kindle`\|`mac`. The same object is `env.system.build` |
| `subscribe` / `unsubscribe` | `{events: [name, ...]}` | `{events}` this connection now gets. Any `__bus` event except `bcp_request`/`claude_query`; e.g. `terminal_bell`, `app_pause`, `app_resume` |
| `terminal.dump` | `{tab?}` | `{tabs: [{tab, alive, lines}]}`, trailing blanks trimmed; every live tab without `tab` |
| `terminal.handoff` | `{provider: claude\|codex\|antigravity\|fx\|shell, action: resume\|new, sessionId, prompt?, cwd?, command? (shell), open?}` | `{queued, provider, action, sessionId, ts}`. Hands the session to app.terminal (in memory, `lib/_agents.js`) and pushes the terminal unless `open: false` (it pushes even when the terminal is on top already: no nav-top query exists) |
| `terminal.open` | | `{opened: true}` |
| `terminal.list` | | `[{tab, alive, provider?, sessionId?}]`, the live tabs (PTY slots 0..15); an agent tab carries the session app.terminal bound it to |
| `terminal.bind` | `{tab, provider, sessionId}` | Bind a live tab to a known agent session without sending input. Replaces previous bindings for that tab and session; same tab validation as close. |
| `terminal.close` | `{tab}` | `{closed: true, tab}`. What the terminal's Close tab does: kills the PTY and forgets its agent session (`lib/_agents.js` `forgetTab`); the terminal drops the dead tab from its list. `not_found` when the tab is not live, `invalid_params` outside 0..15. Closing the last tab is allowed; the terminal starts a fresh shell when it next shows |
| `terminal.run` | `{command, cwd?, timeout_ms?, stdin?, max_bytes?}` | `{exit: int \| null, signal?, timed_out, stdout, stderr, truncated, ms}`. Dev mode, Android and Kindle only; see "terminal.run" below |
| `testbed.render` | `{spec, state?: path \| object, output?}` | `{path, width, height}`. Android only. Renders `spec` full screen through the live app into a PNG; paths must be under `VIBE_ROOT` |
| `bridge.info` | | `{port, bind, token}` of the TCP side, or null when it is off. This is how a Mac learns the token over a channel that is already trusted |
| `auth` | `{token}` | `{}` (TCP only; see below) |

Error codes: `parse_error` (not JSON), `invalid_request` (not an object, no
method), `invalid_params`, `unknown_method`, `not_found`, `denied` (uid or token), `busy`
(16 connections), `too_large`, `failed` (the method threw or rejected; the
message says why), `unavailable` (the bridge service is not running yet),
`internal`. A refusal before any request was read has `id: null` and the
connection closes after it.

Subscriptions are JS state in the bridge service: a hot reload drops them
(the connection stays; subscribe again). Events pushed to a connection that
stopped reading pile up to 48 MB, then the connection is closed.

## terminal.run

One shell command as the app, no terminal tab, no PTY: `$PREFIX/bin/bash -c
command` on Android (falls back to `/system/bin/sh`), with the terminal's
environment (`PATH`, `PREFIX`, `HOME`, `TMPDIR`, git's ssh key) plus
`TERM=dumb` and no pager; `/bin/sh -c` on the Kindle. `engine/bcp.c` owns the
method (gates, params, threads, the reply); the host forks through
`BerrryHost.run_command` (`engine/posix_run.h`). A host without the hook
does not have the method: iOS (no fork; `unknown_method`).

- `cwd`: default the mode's home (`vibe_home()`: `/sdcard/berry-os` in Dev);
  a relative path is under it. Not a directory -> `failed`.
- `timeout_ms`: default 30000, at most 600000. On expiry the whole process
  group (the command runs in its own) gets SIGTERM, then SIGKILL 2 s later;
  `timed_out: true`, `exit: null`, `signal` the one that ended it.
- `stdin`: a string written to the command's stdin, then EOF (no stdin: EOF
  at once).
- `max_bytes`: default 1 MiB, at most 16 MiB, shared by stdout and stderr;
  the rest is read and dropped, `truncated: true`.
- Output is UTF-8; invalid bytes become U+FFFD. Background jobs that keep
  the pipes open are cut off 200 ms after the shell exits.
- At most 4 commands at once, each on its own worker thread (the JS and
  main threads never wait); a fifth gets `busy`. Stopping the control socket
  kills them.

Gates, in order (refusals are `denied` unless noted):

1. the host has the hook (else `unknown_method`);
2. the switch: `BERRRY_BCP_RUN=0` turns it off (Android: `adb shell setprop
   debug.vibe.bcp_run 0`, read at start; force-stop to apply);
3. Dev mode (`berrry_host_dev_mode()`); Normal mode refuses it, because
   Normal's point is that nothing outside the app writes its code tree;
4. the peer: a unix-socket peer (already uid-checked: the app, adb shell,
   root), or an authenticated TCP peer from 127.0.0.0/8 **while the TCP
   listener is bound to 127.0.0.1**. A `bind=lan` listener refuses it to
   every peer, loopback ones included, so a token that leaked on the Wi-Fi
   (the traffic there is clear text) never turns into a shell.

`hello` lists `terminal.run` only when all four would let this connection
in. It runs as the app's uid: it can read and write everything the app can
(its private files, ssh keys, `CODEX_HOME`), which is more than adb shell
gets on a user build. That is the point (an agent on the Mac runs `git` in
the app's tree), and why it is Dev-only and has its own switch: turn it off
on a phone you hand to someone.

```
node scripts/vibe-data --adb run -- git status --short   # exit code = the command's
node scripts/vibe-data run --cwd vibe --timeout 120 -- make -n
node scripts/vibe-data --json run 'ls | wc -l'           # the result object
```

## Transports and who may talk

```
                         +----------------- app process ----------------+
 adb forward ---\        |  I/O thread (bcp.c)       JS thread           |
 vibe-data -----+-> unix |  accept, uid check,  -->  JS_ParseJSON ->     |
 (on device)    |  @berrry.com.vibe.os  read lines   auth / host method / |
                |        |  write answers  <------   claude_bridge       |
 iproxy --------+-> TCP  |  bridge_net.c: '{' -> bcp.c, POST -> HTTP      |
 Wi-Fi ---------/        +-----------------------------------------------+
```

**Unix socket (Android, Kindle).** Abstract, so nothing on disk and nothing
to chmod: Android `@berrry.com.vibe.os` (named after the package so a second
install does not collide; `BCP_SOCKET_NAME` in `hosts/android/jni/paths.h`), Kindle
`@berrry.kindle` (`BERRRY_BCP_SOCKET` renames it, `off` disables; the Mac
host runner has no abstract sockets and listens only when given a path). The
kernel reports the peer's uid (`SO_PEERCRED`); only listed uids get in, no
token: Android the app's own uid, 2000 (adb shell, and adbd behind
`adb forward ... localabstract:`) and 0; Kindle 0 and its own. Another app
gets `{"id":null,"error":{"code":"denied","message":"uid N not allowed"}}`
and the connection closes. Limit: an abstract name is first come, first
served; a process that binds it first (before the app starts) squats it.
The app logs `control socket ...: not listening` then, and a client that
reaches the squatter gets whatever it answers. The uid check protects the
app, not the client: do not send secrets to a socket you have not
`hello`-checked if that matters.

**TCP (iOS, and opt-in everywhere).** `engine/bridge_net.c` listens on one
port and sniffs the first byte: `{` hands the connection to BCP, `POST` is
the old HTTP form (kept for one release). The first BCP request must be
`{"method":"auth","params":{"token":...}}`; until then only one line of at
most 4 KB is read, nothing is dispatched, and 5 s without auth closes the
connection. A client may pipeline requests after the auth line; they wait
for the auth answer.

- Bind: `127.0.0.1` unless the configuration says `bind=lan` (or an
  address). Android: `setprop debug.vibe.bridge_port N` (+
  `debug.vibe.bridge_bind lan`), only adb shell can set those; iOS: on by
  default at `127.0.0.1:8765` (reached from the Mac with `iproxy`; other iOS
  apps can connect to loopback too, hence the token), `Documents/data/bridge.conf`
  for another port or `bind=lan`; Kindle: `data/bridge.conf`.
- Token: 256 bits from `/dev/urandom` per start, in private storage:
  Android `files/bridge.json`, iOS `Library/Application Support/berrry/bridge.json`
  (Kindle: `data/bridge.json`, a single-user device). Never logged, compared in
  constant time. A Mac learns it with `bridge.info` over adb (uid 2000) or, on
  iOS, through a `bridge.info` query in `Documents/data` (only a paired Mac
  writes there); `vibe-data` caches it in `build/bridge/<host>.json`.
  Where the Mac cannot read it back (an iPad over Wi-Fi: `devicectl` writes
  `Documents/data` but does not see the 0600 `bridge.json`), the Mac picks
  the token instead: a `token=<64 hex>` line in `bridge.conf` replaces the
  minted one on the next start. Anyone who can write `bridge.conf` can
  already turn the bridge on, so this adds no new way in.
- `bind=lan` means anyone on the network can try the token and sees the
  traffic in clear: the app logs a warning; turn it off when done.
- The HTTP form checks `Host` (an IP literal or `localhost`, else 403: a web
  page that rebinds its DNS name to the device cannot get in) and takes only
  a digits-only `Content-Length`.

## Client: `vibe-data`

```
node scripts/vibe-data location get                 # on the device: the socket
node scripts/vibe-data --adb system info --time     # Mac: adb forward
node scripts/vibe-data --ios wine status            # Mac: iproxy + token (afc without iproxy)
node scripts/vibe-data --host 192.168.1.20 --adb wine status   # Wi-Fi, token fetched over adb
node scripts/vibe-data hello
node scripts/vibe-data terminal dump --tab 0
node scripts/vibe-data subscribe terminal_bell app_pause       # JSON lines until Ctrl-C
node scripts/vibe-data --raw '{"method":"testbed.render","params":{"spec":"app.clock@full()"}}'
```

`<provider> <method>` becomes method `provider.method`; answers are printed as
before (`--json` still prints the old `{reqId, ok, data, error}` envelope).
Exit 0 on a result, 1 on an error (`run` exits with the command's code: 124
timed out, 128+N killed by signal N, 125 vibe-data failed). With nothing listening (an app older than
BCP) it falls back to the trigger files and says so. Any other client is a
few lines: connect, write a JSON line, read lines until your id comes back.

Startup. A missing socket means either "the app is starting" or "this app
predates BCP", and the second must not cost every call a delay. vibe-data
keeps retrying for `--wait SEC` (default 10, `0` = fail fast) only while it
can tell the app is young: with `--adb` (and on the device outside the
app) it reads the app process's age (`pidof com.vibe.os`, `ps -o ELAPSED`).
Not running: keep waiting, and say "the app is not running" at the end
instead of trying the files. Running under 15 s: keep waiting. Running 15 s
or more: no socket will come, so the trigger files at once (about 1 s over
adb). Inside the app (its terminal) the app's /proc entry is hidden, so a
missing socket goes to the files at once. A socket that answers
`unavailable` (the bridge service not up yet) is retried in the same
window. `--host` retries a refused connect; `--ios` is unchanged.
`vibe-data wait [--timeout S]` (default 30) returns once `hello` answers;
`make loader-push-so` ends with it.

```
node scripts/vibe-data --dev mp01 hello          # tools/devices.env: MP01_SERIAL -> --adb -s
node scripts/vibe-data --dev mp01 wait --timeout 30
node scripts/vibe-data --dev mp01 logs -n 100 --grep 'Vibe(QJS|Loader)'
node scripts/vibe-data --dev mp01 logs --follow
```

`--dev NAME` reads `NAME_SERIAL` (adb) or `NAME_UDID` (iOS) through
`tools/devices.sh` (an exported variable wins); `kindle` is `--host` at
`KINDLE_USBNET_KINDLE_IP` with the token read over USBNet ssh. `--adb` with
two or more devices and none chosen lists them. `logs`: with `--adb`,
`adb logcat --uid=<app uid>` (the uid is stable across restarts where a pid
is not, it works while the app is dead, and `crash_dump` lines carry the
crashing uid); on the device inside the app, `logcat` directly (Android
shows an app only its own lines; `--follow` streams); otherwise
`terminal.run` `logcat -d` (no `--follow`: terminal.run answers when the
command ends). When `hello` carries `build: {native, js, mode, platform}`,
an `--adb` call warns on stderr if `native` or `js` is not this checkout's
HEAD (`buildDrift()` in `scripts/vibe-data`; `--quiet` silences; absent
fields are skipped).

```sh
# from a Mac, raw: adb forward once, then any line-oriented tool
adb forward tcp:7801 localabstract:berrry.com.vibe.os
printf '{"id":1,"method":"system.time"}\n' | nc 127.0.0.1 7801
```

## Migration from the trigger files

| Old | New |
| --- | --- |
| `claude-query.json` / `claude-reply.json` | `<provider>.<method>` |
| `testbed.json` | `testbed.render` |
| `term_dump_req` -> `term_dump_N.txt` | `terminal.dump` (`scripts/term-dump.sh`) |
| `data/.agent-handoff.json` | `terminal.handoff` (in-app: `lib/_agents.js` `handoff()`) |
| `data/bridge.json` on /sdcard | `files/bridge.json`, learned with `bridge.info` |
| `POST /query` | BCP on the same port |

The old files are honoured for one more release, behind one switch,
`berrry_legacy_triggers()` in `engine/bcp.c`: `BERRRY_LEGACY_TRIGGERS=0`
(Android: `adb shell setprop debug.vibe.legacy_triggers 0`, then force-stop
and start) turns them off; JS reads it as `__bcpLegacyFiles()`. The
Normal/Dev modes work is meant to make that switch
`berrry_host_dev_mode()`. While it is on, the file paths keep their
hardening: `_reply` is ignored (only iOS's host sets it), a file hand-off
cannot name a `shell` command, testbed paths stay under `VIBE_ROOT`, and
`bridge.info` is refused on the Android file path. The iOS
`Documents/data/claude-query.json` poll is not a legacy trigger: Documents
is the app's own container, written only by the app and a paired Mac, and
it is the bootstrap for the TCP token.
