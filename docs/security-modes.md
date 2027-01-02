# Normal mode, Dev mode and Rescue

Berrry OS runs JavaScript that the user and their coding agents write. That code
is trusted. Two other things are not:

1. **Other apps writing to shared storage.** In Dev mode the code tree is on
   `/sdcard/berry-os`. Any Android app with storage access can change a widget
   there, and the change runs with all of Berrry's permissions (contacts, SMS,
   location, the PTY). The `/sdcard` trigger files (`claude-query.json`,
   `testbed.json`, `term_dump_req`) are the same problem in a smaller form.
2. **A broken code tree bricking the phone.** Berrry is the launcher. If
   `_stdlib.js` throws, or the home widget throws on every frame, the user has
   no screen to fix it from. A Minimal Phone may have no Back or Home key the
   user can reach.

Normal mode addresses 1. Rescue addresses 2.

```
                 Dev                              Normal
code tree        /sdcard/berry-os/vibe/android    <private>/berry-os/os
$HOME, repo,     /sdcard/berry-os                 <private>/berry-os
terminal cwd
state, data      /sdcard/berry-os/vibe/{state,data}  <private>/berry-os/vibe/{state,data}
who can write    USB, adb, file managers,         this app only (its terminal,
the code         any app with storage access      its agents, Rescue)
dev/* widgets    listed                           hidden from the widget index
testbed.json,    answered                         ignored
claude-query,
term_dump
env._tb*         installed                        absent
LAN bridge       as configured                    loopback only (BERRRY_BRIDGE_BIND=local)
BCP terminal.run unix socket, loopback TCP        denied
verbose logs     opt-in (debug.vibe.term_log 1)   opt-in (same switch)
loader .so       staged /sdcard .so is copied     ignored; the private copy loads
<private> = /data/data/com.vibe.os/files (app-private ext4)
```

Kindle has no mode hook: `berrry_host_dev_mode()` answers 1 there, so it
behaves as Dev, as it always did. iOS answers 1 from its own hook
(`irh_dev_mode` in `hosts/ios/RescueHost.m`) and has no Normal mode, by design:
the code tree already lives in the app's private container, so threat 1 (a
world-writable tree) does not apply, and the only other writer is the user
through Files/Finder. See "iOS" below.

## Where the mode lives

`<private>/mode` holds one word: `normal` or `dev` (`engine/boot.c`,
`berrry_mode_read`/`berrry_mode_write`). It never lives on shared storage,
because a mode file another app could write would undo the point of Normal mode.

On startup, `hab_startup` in `hosts/android/jni/host_android_boot.c` handles a missing
mode file:

- **Existing install** (no mode file, but `/sdcard/berry-os/os/lib/_stdlib.js`
  or `/sdcard/berry-os/vibe/state` exists): the host writes `dev` and says
  nothing. Nothing moves, and the phone behaves exactly as before.
- **Fresh install** (neither exists): the host shows the built-in chooser
  ("Welcome to Berrry OS"), which recommends Normal. Until the user picks, the
  host answers Dev and runs no code tree.

**Dev needs storage access** (`/sdcard` is shared storage); Normal needs none.
The app asks only when Dev is picked: the runtime READ/WRITE prompt on API <= 29,
the per-app All files access screen on API 30+ (`VibeNativeActivity`
`hasStorageAccess`/`requestStorageAccess`, reached through the rescue action
`storage`). A marker, `files/storage-pending`, records that the answer is owed.
The answer (`onRequestPermissionsResult`, or `onResume` after Settings) reopens
the chooser/Rescue: granted -> `env.rescue.auto = "dev"` and it goes on into
Dev by itself (unpacking `payload.tar` if the tree is missing); refused -> the
chooser stays, with a footer saying Dev needs storage access. The marker also
covers the OS killing the process while Settings is open. When the mode is
Dev and access is missing (e.g. a reinstall over an existing `/sdcard` tree),
Rescue says "Dev mode needs storage access" and offers Grant first.

JS reads the mode as `env.system.devMode`. The stdlib has `devMode(env)` and
`verboseLogs(env)` (an absent `devMode` counts as Dev). C code uses
`berrry_host_dev_mode()` and `berrry_verbose_logs()` from `engine/boot.h`.
`BERRRY_VERBOSE_LOGS=0|1` overrides the second either way.

## The active root

`hosts/android/jni/paths.h` decides the paths at run time. `vibe_paths_init(dev)` picks
the home, and `vibe_home()`, `vibe_root()`, `PLATFORM_DIR`, `STATE_DIR`,
`DATA_DIR` and `FONTS_DIR` all follow it. `VIBE_ROOT` stays the Dev literal,
used only for the legacy trigger files and the existing-install check.

The rest follows the active root:

- **Hot reload** watches `PLATFORM_DIR`, the active tree.
- **`env.fs`** maps the old literal `/sdcard/berry-os/vibe/...` to the active
  root, so widgets that spell it out keep working in Normal mode.
- **The stdlib** sets `VIBE_ROOT` and `VIBE_HOME` from `__berrryVibeRoot` and
  `__berrryHome` (`Options.vibe_root`/`vibe_home`, injected before the stdlib
  runs; only Normal sets them).
- **`lib/_agents.js`** derives Claude's project dir from the private cwd in
  Normal mode (`/data/user/0/com.vibe.os/files/berry-os`).
- **The PTY** (`pty_android.c`) sets `HOME` and the cwd to `vibe_home()` and
  exports `BERRRY_HOME` and `BERRRY_MODE`. claude-node and the codex wrapper
  come from `vibe_root()`.
- **Fonts**: a root with no `fonts/` borrows `/sdcard/berry-os/vibe/fonts`, then
  `/system/fonts/Roboto-Regular.ttf`, so the chooser and Rescue can always draw
  text.

The bootstrap `$PREFIX` (`<private>/usr`) and the real bionic home
(`<private>/home`, ssh keys, `CODEX_HOME`) are already private in both modes,
and they do not move.

## Switching modes

To switch, use Rescue's "Switch to Normal/Dev mode", which `env.system.rescue()`
opens from Settings. The switch (`switch_mode` in `host_android_boot.c`) does
this:

1. Moves whatever is already at the destination aside, never merging into it
   or deleting it. An earlier switch's copy becomes `<dest>-old/<stamp>-<name>`.
2. Copies the whole current home to the destination: the repo with its `.git`,
   `vibe/`, `.claude/`, `.bashrc` and the rest (`berrry_copy_tree`). Symlinks
   are recreated as symlinks.
3. Rewrites the old home path to the new one in `.bashrc` and `.profile`.
4. Writes the mode, re-runs `vibe_paths_init`, and restarts the JS context in
   the same process (`host_restart`). Terminals that are already open keep
   their old cwd. New ones start in the new home.

The source is left in place. After going Dev to Normal, `/sdcard/berry-os` is
still there but no longer runs. Delete it when you trust the copy.

## The shipped code

`make apk` and `make loader-apk` put `git archive HEAD os` into the
APK as `assets/payload.tar`: committed files only, about 6 MB as a tar and
1.7 MB once zipped. The archive's pax header names the commit.
Both APKs also carry `CLAUDE.md`, `AGENTS.md` and
`.agents/skills/berrry-app/SKILL.md` from the same commit. After a successful
boot, the host writes missing guides into the active home in Normal or Dev
mode, and updates a guide it wrote earlier when a newer APK ships a new one,
as long as nobody edited it (the hash of what it wrote is kept in
`<private>/guides/`). An edited guide is left alone, through updates and
Rescue resets. A Dev home that is a git checkout gets nothing: it tracks its
own guides, and an untracked copy would stop the `git pull` that adds one.
`host_android_boot.c` streams it with `AAssetManager`. With no asset,
`BERRRY_PAYLOAD_TAR=<file>` is used instead (the Mac harness). `berrry_untar`
refuses absolute paths and `..` entries. The payload is used in two places:

- **Choosing Normal on a fresh install** extracts it into
  `<private>/berry-os/os`. Choosing Dev uses `/sdcard` if it has a
  tree, else the payload. If there is neither, the load-failed rescue waits for
  `install-berrry.sh` to push one, and the first file it writes retries.
- **Rescue "Reset code to shipped version"** extracts it to a fresh sibling,
  moves the old tree to `vibe/rescue-backup/<stamp>-android` and renames the
  fresh tree into place.

## Rescue

Rescue is a JS app compiled into the binary: `engine/rescue/rescue.js`, turned
into `engine/rescue_js.h` by `sh scripts/gen-rescue.sh` (`--check` verifies the
header is current). It is the same on every host. It draws with `ctx` only, and
the kernel it runs with is a snapshot of `lib/_runtime.js` taken when the header
was generated. Nothing on disk can change it. To edit it, change `rescue.js`,
rerun the script and rebuild.

`load_js_app` with `Options.rescue` skips the stdlib and the code-tree kernel,
evaluates the embedded pair, and sets `env.rescue = {info..., act(action, arg)}`.
It reads no route session and writes none, and it has no state file. Services do
not start. The bridge and the trigger files are not answered.

### Ways in

| How | Works with |
| --- | --- |
| **Crash loop.** Every cold start adds a line to `<private>/boot-guard`. A start that runs 60 s after a successful load, with no new top-level JS error, clears the guard and records the last-good commit. With 3 starts in the last 120 s and none healthy, the next start opens Rescue. Relaunching the app 4 times in 2 minutes gets there with no keys at all. | Android, iOS |
| **Load failure.** The stdlib, kernel or boot widget throws at load. Rescue opens with `retry`, so the next edit under the code tree reloads it. | Android, iOS |
| **Launch intent.** `am start -n com.vibe.os/.VibeNativeActivity --ez rescue true`, or the data URI `berrry://rescue` | Android |
| **Link.** `berrry://rescue` opened from anywhere (Safari, `xcrun devicectl device process launch --payload-url`, a test) | iOS |
| **From the OS.** `env.system.rescue()` (Settings) | hosts with `rescue_action` |
| **Runner.** `berrry-js-runner --rescue rescue\|choose [--rescue-info JSON]` | Mac, Kindle (render and review) |

A `.so` hot swap does not count as a start. Any app can send the rescue intent,
but every action needs taps from the user, so the worst it can do is show the
screen.

`BERRRY_BOOT_GUARD=0` turns the guard off, and `BERRRY_BOOT_HEALTHY_MS`
shortens the healthy window for tests.

### Actions

Each row that changes anything has to be tapped twice: the first tap inverts the
row and shows "Tap again: ...". A row that cannot run is struck through and
ignores taps.

1. **Start Berrry OS**: clears the guard and loads the code tree again.
2. **Roll back to last good**: opens the rescue terminal and types the command,
   so the user sees every step:
   ```
   cd <repo> && git stash push -u -m 'berrry-rescue <ts>' -- <code subdir> \
     && git restore --source=<last good> --staged --worktree -- <code subdir>
   ```
   Local changes are stashed under a unique message, never dropped. Only the
   code subdir is restored, so other work in the repo is left alone. It is
   enabled only when the guard's last-good commit belongs to the repo the code
   tree is in.
3. **Reset code to shipped version**: replaces the tree with the APK payload.
   The old tree is moved aside.
4. **Switch to Normal/Dev mode**: the copy described above.
5. **Open terminal**: `/system/bin/sh` in the active home, on PTY tab 15. It is
   a plain shell with no `.bashrc`, so a broken rc file cannot break it either.
6. **Save logs**: writes `<data>/logs/rescue-<stamp>.txt`. It contains the mode,
   paths, the last JS error, the rescue info, the boot guard and
   `logcat -d -t 3000`.

## iOS

`hosts/ios/RescueHost.{h,m}` is the iOS policy (the counterpart of
`host_android_boot.c`); `Runtime.m` calls it at fixed points on the JS thread
and replaces the JS context itself (`restart_context`: save state, stop
services, free the context, pick the root again, boot).

- **Guard file:** `Library/Application Support/berrry/boot-guard` (private,
  not visible in Files). Same thresholds: 3 starts in 120 s with none healthy;
  healthy = 60 s after a good load with no new top-level JS error.
- **What counts as a start:** only `start_impl`, once per process. A hot
  reload, a context restart and a return from the background do not. XCTest
  and UI-test launches (`BERRRY_TEST_RUN`, `XCTestConfigurationFilePath`, ...)
  never count, so test runs cannot push the app into rescue.
- **Background kills:** iOS kills suspended apps at will, and that is not a
  crash. When the app goes to the background with the code tree loaded, not
  yet healthy, and no JS error since the load, the pending start is cleared
  (`berrry_boot_clear`). Last-good is not recorded then: that still takes 60 s
  in the foreground. A run that hit a JS error, or had not loaded the code yet,
  stays counted. The trade: a tree that crashes only after it has been
  backgrounded cleanly is not caught by the loop; it is still caught by a
  load failure and by the manual ways in.
- **Load failure:** if the `Documents/berry-os` checkout throws at load, rescue
  opens with `retry` (the next edit reloads it). Before this the app silently
  fell back to the bundled widgets, which hid the error.
- **Ways in:** crash loop, load failure, `berrry://rescue` (any case, trailing
  `/` ok; other links are ignored while rescue is up), Settings > Rescue.
- **Mode:** Dev only; the rescue mode row is hidden (`canSwitch` 0) and
  `rescue_action("mode"|"choose")` answers "iOS has one mode".
  `env.system.devMode` is true.

Actions on iOS:

1. **Start Berrry OS**: clears the guard, boots the code tree.
2. **Roll back to last good**: lg2 has no reliable path-limited stash (libgit2
   1.9's `git_stash_save_with_opts` with paths rejects directories and, with
   files listed, also reverted files outside the pathspec), so iOS moves the
   code subdir aside first and then checks the last good tree out:
   ```
   mkdir -p <Documents>/rescue-backup \
     && mv <repo>/<code subdir> <Documents>/rescue-backup/<stamp>-<name> \
     && git -C <repo> restore --source=<last good> --staged --worktree -- <code subdir>
   ```
   The terminal runs native `&&` lists through its list runner
   (`TerminalSession.m`; ios_system alone ran only the first command), so a
   failed `mv` stops before `restore` touches the tree. The line stays near
   330 bytes; a terminal line holds 1024.
   Tracked edits and untracked files are all in the moved copy; nothing outside
   the code subdir is touched. `git restore` is a Berrry addition to lg2
   (`tools/ios/patches/lg2-berrry.patch`). Greyed out with a reason when the
   code tree is the bundle (no checkout) or there is no last-good commit from
   that repo yet.
3. **Reset code to shipped version**: copies the bundle's `widgets/` next to
   the checkout's code dir, moves the old dir to `Documents/rescue-backup/`,
   renames the copy into place. Only for the `Documents` checkout; greyed out
   when the app already runs the bundle.
4. **Open terminal**: the in-process `sh` on tab 15, in `Documents/berry-os`
   (or `Documents`).
5. **Save logs**: `Documents/logs/rescue-<stamp>.txt` (visible in Files): mode,
   paths, last JS error, rescue info, the guard file, the `stall.log` tail and
   this process's OSLog entries.

## Files

```
engine/boot.{h,c}                mode file, boot guard, git HEAD, copy/untar, env glue
engine/rescue/rescue.js          the rescue + chooser app (ES5, ctx only)
engine/rescue_js.h               generated: rescue.js + the _runtime.js snapshot
scripts/gen-rescue.sh            regenerates it
hosts/android/jni/paths.{h,c}              the active root
hosts/android/jni/host_android_boot.{h,c}  Android policy: startup, guard, actions, payload
hosts/android/jni/host_android.c           wiring (setup_paths, host_restart, gates)
hosts/android/jni/loader.c                 Normal: no /sdcard .so staging
hosts/kindle/kindle.c            --rescue / --rescue-info for renders
hosts/ios/RescueHost.{h,m}         iOS policy: guard, background rule, actions
hosts/ios/Runtime.m                iOS wiring (berrry://rescue, restart_context)
```

Tests: `bash scripts/test-android-host.sh` runs the usual boot, then one cold
start for each D1 path: existing install becomes dev, Normal from the private
root, crash loop, load failure, reset to shipped, and a healthy run recording
last-good. The rendered screens are in its `out/` (`10-rescue.png`,
`11-load-failed.png`, `12-after-reset.png`).

iOS: `bash tools/ios/test-rescue-host.sh` runs `RescueHost.m` against the real
`engine/boot.c` on the Mac (crash loop, window expiry, background rules,
healthy + last good, load failure + retry, reset, Start, logs, test launches,
guard off, the test hook). `RescueUITests` drives a real crash loop on the
device through relaunches: `BERRRY_BOOT_GUARD_TEST=1|reset` makes launches
under test count, against `guard-test/boot-guard` instead of the user's
guard. `NativeTests/RescueTests` opens `berrry://rescue`,
checks the rows, saves logs and taps Start;
`Lg2CommandTests/testRescueRollbackCommand` runs the exact rollback command.

## Not done yet

- **iOS** has no Normal mode (see "iOS"); a crash that only happens after a
  clean background is not counted by the guard.
- **Kindle** is always Dev and has no guard. The runner flags exist for renders.
- **Gates wired to these hooks:**
  - key, clipboard and terminal logging: `berrry_verbose_logs()` and the
    stdlib's `verboseLogs(env)`. Opt-in in both modes (`BERRRY_VERBOSE_LOGS=1`,
    Android `setprop debug.vibe.term_log 1`): Dev is the default for existing
    installs, and logcat reaches anything with adb or a bug report.
  - the control protocol's legacy trigger files: `berrry_legacy_triggers()`
    in `engine/bcp.c` is `berrry_host_dev_mode()` unless turned off.
  - the control protocol's `terminal.run` (a shell command as the app):
    `berrry_bcp_run_available()` in `engine/bcp.c` = the host has
    `run_command` (Android, Kindle; not iOS), `BERRRY_BCP_RUN` is not `0`
    (Android `setprop debug.vibe.bcp_run 0`) and `berrry_host_dev_mode()`;
    then only for a unix-socket peer or loopback TCP on a loopback-only
    listener, never `bind=lan` (docs/control-protocol.md, "terminal.run").
