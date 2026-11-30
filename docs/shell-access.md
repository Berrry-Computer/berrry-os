# Shell access: Berrry as its own adb host

Status: **design + first slice landed** (November 2026). adb is installed and
`app.sysmon` reads a shell-side helper's output. The phone is not paired yet,
so nothing here has run as the shell user on a real device.

## Why

Berrry is an ordinary app (`untrusted_app`, uid 10187 on the MP01). SELinux
gives it nothing outside its sandbox, and that blocks real features:

| Wanted | Blocked by |
| --- | --- |
| CPU load, temperatures, system disk/net I/O | `/proc/stat`, `/proc/loadavg`, `/proc/net/dev`, `/proc/diskstats`, `/sys/class/thermal`, `/sys/class/power_supply` all denied |
| See or drive the real screen | no `screencap`/`input`; MediaProjection asks for consent every time |
| Install a Box-built APK unattended | the package installer needs a tap |
| Change system settings | `WRITE_SECURE_SETTINGS` is signature/development only |
| Logs from other processes | `READ_LOGS` is signature/development only |
| Be the default SMS/dialer app | roles need user UI or a privileged caller |

The adb **shell user** (uid 2000, SELinux domain `shell`) can do all of these.
Since Android 11, Wireless debugging lets a device pair with *itself*, so the
terminal can become an adb client of its own `adbd`, with no computer and no
root. (Root, and the vendor e-ink refresh service, stay out of reach:
`docs/eink-refresh-service.md`.)

## How it works

```
 Berrry (uid 10187)                     adbd (system)
 +-----------------------+   TLS over   +-----------------+
 | terminal / service    |  127.0.0.1   |  Wireless       |
 |  adb (android-tools)  | -----------> |  debugging      |
 |  key: private home    |              +--------+--------+
 +-----------+-----------+                       | spawns as uid 2000
             ^                                    v
             |  output files / socket   +-----------------+
             +------------------------- | shell helpers   |
                                        | scripts/shell-  |
                                        | helper/*.sh     |
                                        +-----------------+
```

1. **Pair once.** Settings > Developer options > Wireless debugging > Pair
   with pairing code, then `scripts/adb-self.sh pair PORT CODE`. adbd now
   trusts the key in `/data/data/com.vibe.os/files/home/.android/` (the
   private home: `/sdcard` can't hold a `0600` key and any app with storage
   access could read it there).

   The catch: the popup's code and pairing port die the moment the popup
   closes, and switching to the terminal closes it. Pair without leaving
   Settings:
   - **From a computer over USB (what worked on MP01, Nov 2026):** the
     phone's own adb server (app uid, `127.0.0.1:5037`) does the pairing, so
     forward to it and send it the pair request while the popup is up:
     `adb forward tcp:15037 tcp:5037`, open the popup, then
     `adb -H 127.0.0.1 -P 15037 pair 127.0.0.1:PAIRPORT CODE` and
     `adb -H 127.0.0.1 -P 15037 connect 127.0.0.1:CONNPORT`. Start that
     server from the terminal first (`adb start-server`), so it runs with
     the private key.
   - **Alone on the phone:** split screen (Settings + terminal), or
     `adb-self.sh pair-wait` in the background and write `PORT CODE` (or
     just `CODE`; the pairing port is found by a loopback port scan, this
     adb has no mDNS) to
     `vibe/data/adb-pair.req`. Don't start it from a Claude Code `!`/Bash
     call: Claude kills the background job when the call ends.

   android-tools adb 37 reads its key dir only from `$HOME/.android`
   (`ANDROID_USER_HOME`/`ANDROID_SDK_HOME` are ignored), and the terminal's
   `$HOME` is `/sdcard/berry-os`. So `$PREFIX/bin/adb` (the hand-made
   wrapper, see Install) and `adb-self.sh` both set
   `HOME=/data/data/com.vibe.os/files/home`. A bootstrap rebuild that drops
   the wrapper must keep that line, or a bare `adb` writes a fresh key to
   `/sdcard/berry-os/.android/` again.
2. **Connect** after each reboot or Wi-Fi change:
   `adb-self.sh connect PORT` (the port on the Wireless debugging screen;
   remembered in `.android/berrry-self-port`).
3. **Use it.** Either one-time grants (below), or long-running helpers that
   `adb-self.sh` starts with `setsid nohup` so they outlive the adb session.

`adb-self.sh` verbs: `pair`, `connect`, `sysmon [SECS]`, `stop`, `status`,
`shell CMD...`. See the header of `scripts/adb-self.sh`.

## Two tiers

The split matters because the live tier dies with Wi-Fi or a reboot, and the
persistent tier doesn't.

**Persistent: grant once, keep forever (until uninstall).** After these, Berrry
needs no shell for that feature, and Wireless debugging can be switched off.

| Command (as shell) | Gives the app |
| --- | --- |
| `pm grant com.vibe.os android.permission.WRITE_SECURE_SETTINGS` | change Secure/Global settings itself: animation scales (0 on e-ink), stay-awake, private DNS, keep Wireless debugging enabled |
| `pm grant ... READ_LOGS` | full logcat from the app: crash reports without adb |
| `pm grant ... PACKAGE_USAGE_STATS` (or `appops set ... GET_USAGE_STATS allow`) | per-app screen time and per-app network via `NetworkStatsManager` |
| `pm grant ... DUMP` | some `dumpsys` answers through binder; SELinux still hides most services from the app (`Can't find service: cpuinfo`) |
| `appops set com.vibe.os PROJECT_MEDIA allow` | MediaProjection without the consent dialog: in-app screenshots |
| `appops set com.vibe.os RUN_ANY_IN_BACKGROUND allow` + `dumpsys deviceidle whitelist +com.vibe.os` | services survive Doze (`docs/background-jobs.md`) |
| `cmd role add-role-holder android.app.role.SMS com.vibe.os` (DIALER, HOME likewise) | real default-app roles for `app.sms`, `app.phone`/`app.incall`, the launcher |

Each grant is a deliberate step the user takes, never done silently: it would
be an `adb-self.sh grant <name>` verb with a one-line explanation per grant.

**Live: needs a running shell helper.**

| Capability | Command | Use |
| --- | --- | --- |
| System stats | `/proc/*`, thermal, power_supply, `top` | `app.sysmon` (landed) |
| Screen capture | `screencap -p` | agents check real-device layouts; a "screenshot" action |
| UI tree of any app | `uiautomator dump` | agent control of Android apps |
| Input injection | `input tap/swipe/text/keyevent` | automation, the multi-device test loop on-device |
| Unattended install | `pm install -r X.apk` | Box build, then install, no tap (`docs/ascii-box-builds.md` Mode B) |
| App management | `am force-stop`, `pm disable-user` | an app manager screen |
| Radios | `cmd wifi`, `cmd bluetooth_manager`, `cmd connectivity airplane-mode` | `app.wifi` beyond what WifiManager allows on API 34 |
| Diagnostics | `dumpsys batterystats/netstats/meminfo`, `logcat` | per-app battery/memory pages |

## Helper protocol

### Now: one fixed-verb helper per feature, output file

`scripts/shell-helper/sysmon.sh` loops every N seconds and writes
`vibe/data/sysmon-shell.txt` (atomic `mv`), made of raw `@@ <section>` blocks:
`stat`, `load`, `net`, `disk`, `thermal`, `battery`, `top`. It writes raw
counters only; the app computes deltas. `lib/_sysstats.js` `shellStats()`
parses it and returns null once the file is more than 10s old, so the app falls
back to its own estimates without needing to know whether the helper runs. A
pid file in `/data/local/tmp` keeps one instance.

Rules every helper follows:

- **Fixed verbs, no input from shared storage.** A helper never executes
  anything read from `/sdcard`: any app with storage permission can write
  there, and a request file would hand those apps a shell.
- **Output on `/sdcard` must be harmless to leak.** Stats and process names
  are fine. Screenshots, UI dumps and logs are not, so they need the channel
  below.

### Next: an authenticated local broker

Screenshots, UI dumps, input and `pm install` need request/response, and their
results are private. Plan:

```
app (uid 10187)                       broker (uid 2000)
 token in private dir  -- 127.0.0.1:P, token --> verb allowlist
 env.http / bridge    <-- result bytes --------  screencap, input, ...
```

- `adb-self.sh broker` mints a 256-bit token, saves it in the app-private dir,
  and passes it to the broker on its command line (the shell user can't read
  the app's private dir, and other apps can't read either).
- The broker binds `127.0.0.1` only and checks the token on every request,
  because any app on the phone can open a loopback socket.
- Verbs are an allowlist (`screencap`, `uidump`, `input`, `install <path in
  app dir>`, `dumpsys <service>`). There is no generic `exec`.
- Implementation candidates: a small node script (bionic node runs fine as
  shell from `$PREFIX`, but needs `LD_LIBRARY_PATH`, the same as the adb
  wrapper), or the vibe-data bridge's `engine/bridge_net.c` pattern reused.
- Results go back in the response body and never touch `/sdcard`.

## Lifecycle

| Event | Effect | Recovery |
| --- | --- | --- |
| Reboot | adbd connection and helpers gone; pairing kept | `adb-self.sh connect PORT && adb-self.sh sysmon` |
| Wi-Fi off / network change | Android turns Wireless debugging off | turn it on, reconnect (the port changes) |
| App force-stop | adb server (app uid) dies; helpers keep running as shell | none needed |
| Uninstall | persistent grants lost | re-grant |

Gaps to close:
- **No mDNS** in the android-tools build (`adb mdns check`: not supported), so
  ports are typed by hand. Options: build adb with openscreen mDNS, or read
  the port with `dumpsys adb` once connected (it can't help the first
  connect).
- **Auto-reconnect.** A boot-time service (`docs/background-jobs.md`) could
  retry `connect` with the last port once Wi-Fi is up. With
  `WRITE_SECURE_SETTINGS` granted, it can also re-enable Wireless debugging
  (`settings put global adb_wifi_enabled 1`) after a network change.
- **Port discovery** for the first connect after reboot is still the user
  reading the screen.

## Security

- **Anyone holding the adb key has a shell on the phone** while Wireless
  debugging is on. The key stays in the private home, never `/sdcard`, never
  in git.
- Wireless debugging listens on the Wi-Fi interface, but a new client must
  pair with a code shown on screen, so being on the same network is not
  enough. Turn it off on untrusted networks. Once the persistent tier is
  granted, most features don't need it on.
- Helpers obey the two rules above: no input from shared storage, and no
  private output there.
- Grants are listed in `adb-self.sh status` so the user can see what Berrry
  holds.

## Install

`android-tools` is a bootstrap seed package (`scripts/box-bootstrap-pkgs.sh`,
`scripts/box-build-bootstrap.sh`), with its Box build deps abseil-cpp,
protobuf, fmt and pcre2 (NOTICE.md). The first device install was by hand:
the debs unpacked into `$PREFIX` with `--skip-old-files`, because there is no
dpkg on device. That adb needs a newer `libc++_shared.so` than the current
bootstrap ships (`__hash_memory` missing), so `$PREFIX/bin/adb` is a wrapper
that sets `LD_LIBRARY_PATH=$PREFIX/lib/android-tools` and execs
`$PREFIX/libexec/adb.real`. The next full bootstrap rebuild ships one matching
libc++, and the wrapper can go.

## Portability

Android only. Kindle runs as root and reads these files directly
(`lib/_sysstats.js` already falls back to `/proc` and `/sys`). iOS has no
equivalent. Consumers detect the helper by its output (fresh file or broker
answering), not by platform, so they degrade the same everywhere.

## Milestones

1. ~~adb on device, `adb-self.sh`, sysmon helper, `app.sysmon` page 3~~ (done)
2. Pair on MP01, verify what `shell` can read on Android 14: stat, thermal,
   power_supply, diskstats, `top`. Fix the helper where it can't.
3. `adb-self.sh grant`: WRITE_SECURE_SETTINGS, READ_LOGS, Doze whitelist,
   PROJECT_MEDIA, with a status listing.
4. Probe `service call minimal_refresh` as shell. Expected to fail at SELinux
   like the app, but cheap to try; record the result in
   `docs/eink-refresh-service.md`.
5. Token broker with `screencap` + `input` + `uidump`; a `vibe-data` provider
   on top, so agents can see and drive the real screen.
6. `pm install` through the broker: Box build to installed APK, no tap.
7. Auto-reconnect service; settings toggle in `app.settings`.
