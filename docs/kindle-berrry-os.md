# Kindle Berrry OS Bring-Up

Status: 2026-08-01 local / 2026-08-02 UTC.

Goal: start with a jailbreak-backed "hello world" on a real Kindle, then use
the hardware report from that run to design the Berrry OS port. Do not start
with the Android APK. Kindle OS is Lab126 Linux, not Android, so the first
working surface is a shell scriptlet and the second is a small native Linux
program.

Sources:
- SpringBreak guide: https://kindlemodding.org/jailbreaking/SpringBreak/
- SpringBreak source notes: https://github.com/KindleModding/SpringBreak
- Scriptlets: https://kindlemodding.org/kindle-dev/scriptlets.html
- Jailbreak FAQ: https://kindlemodding.org/jailbreaking/jailbreak-faq.html
- KUAL/MRPI install guide: https://kindlemodding.org/jailbreaking/post-jailbreak/installing-kual-mrpi/
- PEKI KUAL installer: https://github.com/KindleTweaks/PEKI
- PEKI install note: https://mip-wiki.pages.dev/database/peki/
- KTerm: https://github.com/bfabiszewski/kterm
- KTerm project page: https://www.fabiszewski.net/kindle-terminal/
- USBNetLite install note: https://mip-wiki.pages.dev/database/usbnet/
- USBNetLite: https://github.com/notmarek/kindle-usbnetlite
- Marek KHF helper builds: https://fw.notmarek.com/khf/
- `eips` display command: https://wiki.mobileread.com/wiki/Eips
- `eips` framebuffer-refresh behavior: https://www.mobileread.com/forums/showthread.php?t=162743
- Linux framebuffer ioctl model: https://docs.kernel.org/fb/internals.html
- QuickJS official site/source releases: https://bellard.org/quickjs/
- Kindle serial prefixes: https://wiki.mobileread.com/wiki/Kindle_Serial_Numbers

## Current Test Device

Observed from macOS USB on 2026-08-01:

- USB vendor: Lab126 / Amazon.
- Mount point: `/Volumes/Kindle`.
- Disk: `/dev/disk8`.
- Capacity: 6.7 GB FAT32, mostly empty.
- Serial prefix: `G001PX`.
- Model inferred from serial prefix: Kindle Paperwhite 5, 2021 (`PW5`).
- Firmware: `5.19.2` reported from device UI.
- ADB: no Android device attached; this is expected for Kindle.

The full serial is intentionally not recorded here. The `G001PX` prefix is
enough to identify the model class.

This is inside the SpringBreak-supported target set as long as the device is
registered. The official SpringBreak guide lists registered `KT5`, `PW5(SE)`,
`KT4`, and `PW4` devices on `5.19.2(.0.1)` or `5.18.1.1.1`.

macOS note: this host could see the Kindle volume and disk, but directory
reads on `/Volumes/Kindle` returned `Operation not permitted`. If copy commands
fail, grant the terminal/Codex host Removable Volumes or Full Disk Access, or
copy files with Finder.

Community tool scan before helper install, from `BerrryKindleHelper.app` on
2026-08-02 UTC:

- KUAL: not installed.
- KTerm: not installed.
- USBNetwork/USBNetLite: not installed.
- MRPI packages directory: not present.
- KOReader: not installed.
- `extensions/`: not present on USB storage.

Community helper install confirmation from `BerrryKindleHelper.app` on
2026-08-02 UTC:

- PEKI KUAL files: present at `documents/KUAL.jar` and `documents/KUAL.sh`.
- MRPI: present at `extensions/MRInstaller` with root-level `mrpackages`.
- KTerm: present at `extensions/kterm`.
- USBNetLite install package: present at
  `mrpackages/Update_usbnetlite_1.0.P_install_khf_11thgenplus.bin`.
- KOReader: still not installed.

Post-MRPI confirmation from `BerrryKindleHelper.app` on 2026-08-02 UTC:

- KUAL markers: `documents/KUAL.sh`, `documents/KUAL.sh.sdr`, and
  `extensions/KUAL.cfg` present.
- MRPI marker: `extensions/MRInstaller` present.
- KTerm marker: `extensions/kterm` present.
- USBNetLite markers: root `usbnetlite` and `extensions/usbnetlite` present.
- The staged USBNetLite MRPI `.bin` was removed from `mrpackages/` after those
  installed markers were found.

USBNetLite runtime confirmation from macOS on 2026-08-02 UTC:

- USB device: `RNDIS/Ethernet Gadget`.
- macOS interface: `en12`.
- Host address configured: `192.168.15.201/24`.
- Kindle address: `192.168.15.244`.
- Port 22: reachable.
- SSH login: `root@192.168.15.244`, default password `kindle`.
- Verified remote command:

  ```text
  Linux kindle 4.9.77-lab126 ... armv7l GNU/Linux
  uid=0(root) gid=0(root) groups=0(root)
  ```

Wi-Fi recovery from shell on 2026-08-04 UTC:

- Problem: Kindle Settings/Wi-Fi was active, but the physical e-ink panel was
  not readable after framebuffer bring-up/recovery testing.
- Confirmed over USBNet that `com.lab126.wifid` was running, Wi-Fi was enabled,
  and the Kindle could scan nearby access points.
- Added `hosts/kindle/connect-wifi-usbnet.sh`, which connects `wlan0` from the
  host over USBNet using `wpa_cli`, then runs `udhcpc` for DHCP.
- Connected to the home Wi-Fi network without using the screen.
- Confirmed a DHCP `wlan0` address on the home LAN, the default route and
  DNS through the LAN router, public IP ping, DNS lookup, and
  HTTP fetch.
- Do not record Wi-Fi passwords in this repo.

## Prepared Local Software

Canonical reusable tooling lives in:

```text
hosts/kindle/
```

Generated/downloaded artifacts live in:

```text
hosts/kindle/artifacts/
```

SpringBreak was downloaded from the official latest GitHub release URL used by
the KindleModding guide:

```sh
curl -L \
  https://github.com/KindleModding/SpringBreak/releases/latest/download/springbreak.zip \
  -o hosts/kindle/artifacts/springbreak.zip
```

Prepared files:

```text
hosts/kindle/README.md
hosts/kindle/prepare-springbreak.sh
hosts/kindle/prepare-community-tools.sh
hosts/kindle/configure-usbnet-macos.sh
hosts/kindle/ssh-kindle-usbnet.sh
hosts/kindle/connect-wifi-usbnet.sh
hosts/kindle/install-usbnet-ssh-key.sh
hosts/kindle/run-usbnet-probe.sh
hosts/kindle/run-js-usbnet.sh
hosts/kindle/build-springbreak-wrapper.sh
hosts/kindle/build-berrry-kindle-helper.sh
hosts/kindle/build-berrry-native-hello.sh
hosts/kindle/build-berrry-fb-hello.sh
hosts/kindle/build-berrry-input-hello.sh
hosts/kindle/build-berrry-js-runner.sh
hosts/kindle/SpringBreakWrapper.swift
hosts/kindle/SpringBreakWrapper.Info.plist
hosts/kindle/BerrryKindleHelper.swift
hosts/kindle/BerrryKindleHelper.Info.plist
hosts/kindle/berrry-hello.sh
hosts/kindle/berrry-native-hello.c
hosts/kindle/berrry-native-run.sh
hosts/kindle/berrry-fb-hello.c
hosts/kindle/berrry-fb-run.sh
hosts/kindle/berrry-input-hello.c
hosts/kindle/berrry-input-run.sh
engine/*.c + hosts/kindle/kindle.c   (was hosts/kindle/berrry-js-runner.c)
hosts/kindle/berrry-js-run.sh
hosts/kindle/artifacts/springbreak.zip
hosts/kindle/artifacts/springbreak/springbreak-darwin
hosts/kindle/artifacts/springbreak/springbreak-linux
hosts/kindle/artifacts/springbreak/springbreak.exe
hosts/kindle/artifacts/run-springbreak-macos.sh
hosts/kindle/artifacts/SpringBreakWrapper.app
hosts/kindle/artifacts/BerrryKindleHelper.app
hosts/kindle/artifacts/community-tools/community-tools-manifest.txt
hosts/kindle/artifacts/community-tools/kindle-root/documents/KUAL.jar
hosts/kindle/artifacts/community-tools/kindle-root/documents/KUAL.sh
hosts/kindle/artifacts/community-tools/kindle-root/extensions/MRInstaller/
hosts/kindle/artifacts/community-tools/kindle-root/extensions/kterm/
hosts/kindle/artifacts/community-tools/kindle-root/mrpackages/
hosts/kindle/artifacts/berrry-hello.sh
hosts/kindle/artifacts/berrry-native-run.sh
hosts/kindle/artifacts/berrry-native-hello
hosts/kindle/artifacts/berrry-fb-run.sh
hosts/kindle/artifacts/berrry-fb-hello
hosts/kindle/artifacts/berrry-input-run.sh
hosts/kindle/artifacts/berrry-input-hello
hosts/kindle/artifacts/quickjs-2026-06-04.tar.xz
hosts/kindle/artifacts/quickjs-2026-06-04/
hosts/kindle/artifacts/berrry-js-run.sh
hosts/kindle/artifacts/berrry-js-runner
hosts/kindle/artifacts/berrry-js-runner-host
hosts/kindle/artifacts/berrry-js-stdlib.js
hosts/kindle/artifacts/_android.js
hosts/kindle/artifacts/berrry-js-stopwatch.js
hosts/kindle/artifacts/berrry-js-clock-app.js
hosts/kindle/artifacts/berrry-js-clock.js
hosts/kindle/artifacts/berrry-js-date.js
hosts/kindle/artifacts/berrry-js-clock-app-host.pgm
```

To regenerate artifacts from the repo-owned tooling:

```sh
hosts/kindle/prepare-springbreak.sh
```

To rebuild only the wrapper app:

```sh
hosts/kindle/build-springbreak-wrapper.sh
```

To rebuild only the post-jailbreak helper app:

```sh
hosts/kindle/build-berrry-kindle-helper.sh
```

To download and stage KUAL/PEKI, MRPI, KTerm, and USBNetLite for this mounted
PW5:

```sh
hosts/kindle/prepare-community-tools.sh
open hosts/kindle/artifacts/BerrryKindleHelper.app
```

To rebuild only the native ARM Linux hello-world probe:

```sh
hosts/kindle/build-berrry-native-hello.sh
```

To rebuild only the framebuffer hello-world probe:

```sh
hosts/kindle/build-berrry-fb-hello.sh
```

To rebuild only the input hello-world probe:

```sh
hosts/kindle/build-berrry-input-hello.sh
```

To rebuild only the first Kindle-native Berrry JS runner:

```sh
hosts/kindle/build-berrry-js-runner.sh
```

To run the host-side QuickJS smoke render into a PGM:

```sh
hosts/kindle/build-berrry-js-runner.sh host
```

Host details:

- Host CPU: Apple Silicon `arm64`.
- Native hello cross-compiler: Zig targeting static `arm-linux-musleabi`.
- JS runner cross-compiler: Zig targeting static `arm-linux-musleabihf`
  because QuickJS uses floating point heavily and this PW5 helper stack is
  hard-float (`armhf`).
- `springbreak-darwin` is a universal macOS binary containing `x86_64` and
  `arm64` slices.
- `springbreak-darwin` is executable and ad-hoc signed.
- No quarantine xattr was present when checked.

Checksums at preparation time:

```text
2880cbf765c57c3142f44d2339c4a3c70e3322a0e910f0ed2f698077078315f2  springbreak.zip
1dcbe8759d84872501b2cf1f3692ca63b0d3ff33bd385c4edc08af1741619648  springbreak-darwin
4bcddca13c43c8ebac34a12488d1b5d758b42a4cff98c27b988cdfc274ac745a  berrry-hello.sh
b376e839b322978313d929fd20663b11ba58b75df5a46c126dd19ea2fa70ad2a  quickjs-2026-06-04.tar.xz
```

Do not commit the SpringBreak release binaries to this repo. They are local
operator artifacts under `hosts/kindle/artifacts/`, which is git-ignored.

Community helper artifacts are also local operator artifacts under
`hosts/kindle/artifacts/`. Source-controlled files only record the installer
script, the helper copy logic, and this runbook.

## Community Helpers

Community helper package choices for this PW5 on `5.19.2`:

- KUAL launcher path: PEKI `PEKI.zip`, copied as `documents/KUAL.jar` and
  `documents/KUAL.sh`. KindleModding recommends PEKI for K5 and newer, and
  PEKI's own README says to copy those two files into `documents/`.
- MRPI path: Marek's KHF MRPI archive, copied as root-level `extensions/` and
  `mrpackages/`. The KindleModding KUAL/MRPI guide says to copy those two
  folders from the MRPI tar archive to the Kindle.
- KTerm path: `kterm-kindle-2.6-armhf.zip`, copied as `extensions/kterm/`.
  The release notes say firmware newer than `5.16.3` should use the hard-float
  `-armhf` package.
- USB networking path: USBNetLite `Update_usbnetlite_1.0.P_install_khf_11thgenplus.bin`,
  copied to `mrpackages/` because the device is an 11th-gen-plus PW5. The MIP
  USBNetLite guide says to use the 11th-gen-plus build for 11th gen or newer
  Kindles and install it through KUAL Helper or `;log mrpi`.

Prepare and copy:

```sh
hosts/kindle/prepare-community-tools.sh
open hosts/kindle/artifacts/BerrryKindleHelper.app
```

Checksums from the 2026-08-02 staging run:

```text
f653045909ed230496c3d8176c9901d3a6a1f693c52b488569be6a60e0852499  PEKI.zip
fd2ba33ed0d8fb69b32802e302f222e56edd65124f494bce32aa1a92a1398584  kual-mrinstaller-khf.tar.xz
d1ee896a919950bb12def6b68fd4e6d0ab7b6fc50c1e390bea3f316ff70be4ba  kterm-kindle-2.6-armhf.zip
233f976018c6fbdd4094f43097b1ce013b5d1343c9b3bba858b9da62d8ff52c6  Update_usbnetlite_1.0.P_install_khf_11thgenplus.bin
```

After copying community helpers to the Kindle:

1. Eject and unplug.
2. Tap `KUAL` in the Kindle library. This runs PEKI and starts KUAL.
3. Search `;log mrpi` to install staged MR packages. At this point that means
   USBNetLite.
4. Reboot if KUAL does not list `KTerm` or `Helper` immediately.
5. Leave USBNetLite disabled until SSH/network access is needed; enabling it
   can change the device away from normal USB storage behavior.

Helper behavior after MRPI: once `documents/KUAL.sh`, `extensions/MRInstaller`,
`extensions/kterm`, and `usbnetlite`/`extensions/usbnetlite` are present,
`BerrryKindleHelper.app` treats the community stack as installed. It skips
re-copying the staged community tree and removes the staged USBNetLite MRPI
`.bin` if it is still in `mrpackages/`.

## 2026-08-01 Session Log

What happened on the first PW5 bring-up:

1. Detected a `G001PX` Kindle Paperwhite 5 on `/Volumes/Kindle`.
2. Confirmed firmware `5.19.2` from the Kindle UI.
3. Direct SpringBreak CLI from Codex/Terminal failed with:

   ```text
   Filler Error: mkdir /Volumes/Kindle/.active_content_sandbox: operation not permitted
   ```

4. Built `SpringBreakWrapper.app` so macOS grants removable-volume access to a
   GUI app identity. The wrapper write-probe succeeded and SpringBreak could
   write the filler tree.
5. First prep was run before realizing the device was not in the right
   registered/start state. Cleanup was required and took about 36 minutes on
   this Mac/Kindle pair.
6. Fresh prep was run after returning to the proper registered, Airplane Mode,
   rebooted, USB-mounted state.
7. Store step succeeded: searching `;log` on Kindle printed:

   ```text
   No args passed. elect from mrpi or runme
   ```

   That means the jailbreak hook is installed. The next required step is
   SpringBreak cleanup.
8. Post-jailbreak cleanup again ran through `SpringBreakWrapper.app`; observed
   speed was around `2 it/s` early in the cleanup and around `30-40 it/s` near
   the end. It completed successfully with:

   ```text
   Done! :) Have Fun With Your Jailbreak!
   ```

9. `BerrryKindleHelper.app` installed `berrry-hello.sh` as both a document
   scriptlet and `/mnt/us/runme.sh`.
10. Searching `;log runme` executed the smoke test as root and wrote both
    report files to `/mnt/us`.
11. Reconnecting USB and reopening `BerrryKindleHelper.app` imported the reports
    into `hosts/kindle/artifacts/`.

Operational notes:

- If SpringBreak prints `Preparation Complete`, stop only after it is waiting at
  `Press Enter to Continue...`, then eject before unplugging.
- If `;log` prints the `mrpi`/`runme` message, do not rerun prep. Plug USB back
  in and run cleanup.
- Keep the helper apps source-controlled; keep downloaded SpringBreak binaries
  under ignored `hosts/kindle/artifacts/`.

## 2026-08-16 Factory Reset Recovery

The PW5 was factory reset (firmware unchanged at `5.19.2`). That wipes
`/mnt/us` entirely: jailbreak, KUAL, MRPI, USBNetLite, and the whole Berrry OS
install. Full recovery took one evening. The order that worked, and the traps:

```text
SpringBreak prep + Store trigger  -> ;log hook back
SpringBreak cleanup               -> filler tree removed
prepare-community-tools + Helper  -> PEKI/KUAL, MRInstaller, KTerm staged
;log mrpi                         -> USBNetLite installed
kindle-kual-register.sh           -> KUAL actually launches   (see below)
KUAL -> USBNetLite toggle         -> usbnet up
install-usbnet-ssh-key.sh         -> passwordless root
install-berrry-os-usbnet.sh       -> berrry-os back (9.6M)
```

### The PEKI reset trap

After a factory reset KUAL gives `Application Error` forever, and no amount of
recopying or rebooting fixes it. `documents/KUAL.sh` guards its whole installer
on the booklet jar:

```sh
if [ ! -f /opt/amazon/ebook/booklet/KUALBooklet.jar ]; then
    cp -f /mnt/us/documents/KUAL.jar  ...KUALBooklet.jar
    sqlite3 /var/local/appreg.db <<EOF     # handler registration
    ...
fi
rm -f /mnt/us/documents/KUAL.jar           # deleted on purpose, not reaped
```

`/opt` is on the system partition and survives a reset, so the jar is still
there from the previous install and the block is skipped -- but
`/var/local/appreg.db` does *not* survive, so the registration never runs.
`appmgrd` then answers every launch with
`registry_lookup_fail:uri=app://com.mobileread.ixtab.kindlelauncher`.

Fix: run `hosts/kindle/kindle-kual-register.sh` via `;log runme`. It replays
KUAL.sh's exact `INSERT OR IGNORE` rows. Alternative: delete
`/opt/amazon/ebook/booklet/KUALBooklet.jar`, put `KUAL.jar` back in
`documents/`, tap KUAL, and let PEKI do both halves.

Corollary: `documents/KUAL.jar` disappearing after the first KUAL tap is
correct behavior. Do not chase it.

### USBNetLite `auto` is a device-bricking trap

`/mnt/us/usbnetlite/auto` makes the device boot into USB *network* mode. If
`g_ether` then fails to configure `usb0`, the Kindle exports neither a disk nor
a network interface: on macOS it enumerates (`Lab126 0x1949`, config set) with
zero interface nubs, no `/Volumes/Kindle`, no RNDIS port. It looks bricked and
there is no KUAL toggle reachable to undo it. Leave `auto` off; toggle usbnet
per session. Escape hatch if it happens anyway:
`hosts/kindle/kindle-usbms-restore.sh` via `;log runme` (drops the trigger,
switches back to usbms).

### Reading and writing the volume from a shell

macOS TCC grants removable-volume access to an *app bundle*, never to a shell --
`/Volumes/Kindle` is `Operation not permitted` from Terminal even with the
sandbox disabled. Do not fall back to driving Finder by hand; use the apps:

| app | direction | driven by |
| --- | --- | --- |
| `BerrryKindleInspect.app` | read | `kindle-inspect-paths.txt` -> `kindle-inspect-report.txt` |
| `BerrryKindlePush.app` | write | `kindle-push-list.txt` (`src -> dest`, `rm dest`) |
| `BerrryKindleRunme.app` | write one + import | `kindle-runme.sh`, pulls `berrry-*.txt` back |
| `BerrryKindleHelper.app` | fixed pipeline | staged `community-tools/kindle-root/` |

Build with `build-berrry-kindle-<name>.sh`. `BerrryKindlePush` verifies every
copy by size (a truncated FAT32 write otherwise looks like success).

Gotcha: `open` on an already-running inspector just refocuses the window and
does **not** re-run it, so the report stays stale. `pkill -f BerrryKindleInspect`
first, then wait for the report to be newer than the paths file.

### `;log runme` is the reliable root channel

`;log` accepts only `mrpi` and `runme` (anything else prints
`No args passed. elect from mrpi or runme` -- which is itself the proof the
hook is installed). `runme` executes `/mnt/us/runme.sh` as root with no ssh, no
KUAL, and no network, which is how every diagnosis above was done. Push a
script with `BerrryKindlePush.app`, run it on device, read its report back.
Diagnostics kept from this session: `kindle-kual-diag.sh`,
`kindle-kual-launch.sh`, `kindle-kual-register.sh`, `kindle-usbms-restore.sh`.

Other notes:

- The SpringBreak screen takes a long time to appear after opening the Store.
  Slow is not failed; do not restart the flow.
- Cleanup after a reset was far quicker than the 2026-08-01 run (minutes, not
  36) -- less filler to delete.
- A reset regenerates Dropbear host keys, so ssh fails with
  `REMOTE HOST IDENTIFICATION HAS CHANGED`. Clear it with
  `ssh-keygen -R 192.168.15.244 -f hosts/kindle/artifacts/kindle-usbnet-known-hosts`.
- `install-usbnet-ssh-key.sh` prompts twice (scp, then ssh); USBNetLite's
  default password is `kindle`.

## Device Gate

Before running anything, record:

- Model name and generation from Kindle Settings -> Device Info.
- Firmware version.
- First 8 serial characters, then use the KindleModding model finder if the
  marketing name is ambiguous.
- Whether the device is registered to an Amazon account.
- Free space on USB storage.

SpringBreak is the current path for the target class we care about. The
official guide lists registered KT5, PW5/PW5SE, KT4, and PW4 devices on
firmware 5.19.2(.0.1) or 5.18.1.1.1. Treat Scribe, Colorsoft, Oasis, and
unknown 5.19.x builds as out of scope until the official guide says otherwise.

Risk controls:

- Do not update firmware while evaluating jailbreakability.
- Do not attempt a downgrade as part of this bring-up.
- Use the official SpringBreak guide as the source of truth for steps.
- Do the SpringBreak cleanup step. Skipping it can make later boots take 15+
  minutes.

## Jailbreak Procedure

Use SpringBreak. The official guide is the source of truth; this is the local
runbook for the connected PW5 on `5.19.2`.

Before running:

1. Confirm the Kindle is registered.
2. Confirm firmware is exactly `5.19.2` or `5.19.2.0.1`.
3. Turn on Airplane Mode.
4. Reboot the Kindle.
5. Plug the Kindle into the Mac over USB.
6. Confirm it appears as `/Volumes/Kindle`.

Run:

```sh
hosts/kindle/artifacts/run-springbreak-macos.sh
```

If macOS blocks Terminal from writing to `/Volumes/Kindle`, use the wrapper
app instead:

```sh
open hosts/kindle/artifacts/SpringBreakWrapper.app
```

The wrapper runs `springbreak-darwin`, shows output in a log window, and
auto-selects the `/Volumes/Kindle` entry. If macOS prompts for removable-volume
access, allow it. If it still reports a write-probe failure, grant
`SpringBreak Wrapper.app` Removable Volumes or Full Disk Access under
Privacy & Security, then quit and reopen the app.

Then follow the SpringBreak prompts:

1. Select the mounted Kindle when prompted, or let the wrapper select it.
2. Wait for SpringBreak to prepare the device.
3. Unplug the Kindle.
4. On the Kindle home screen, open the Store.
5. When prompted, turn Wi-Fi on.
6. Wait for the SpringBreak screen and success state.
7. Return to the home screen after the system UI restarts.
8. Plug USB back in.
9. Run `hosts/kindle/artifacts/run-springbreak-macos.sh` again.
10. Select the Kindle and let SpringBreak clean up.
11. Eject USB and reboot once.

After reboot, type `;log` in the search bar. If a log popup appears, the
jailbreak is alive.

The cleanup run is not optional. The SpringBreak guide says skipping cleanup
can make later boots take 15+ minutes.

Do not install KOReader or start the full app-port work yet. The next milestone
is script execution.

## Hello World Scriptlet

Scriptlets are `.sh` files placed in the Kindle documents directory. The
jailbreak stack indexes them like books, so they can be launched from the
Kindle library.

The prepared local script is:

```text
hosts/kindle/berrry-hello.sh
```

After the jailbreak is verified with `;log`, copy it to the Kindle documents
folder. Prefer the helper app because macOS may deny direct removable-volume
writes from non-GUI shells:

```sh
open hosts/kindle/artifacts/BerrryKindleHelper.app
```

The helper installs both:

```text
/Volumes/Kindle/documents/berrry-hello.sh
/Volumes/Kindle/runme.sh
```

Manual fallback:

```sh
cp hosts/kindle/berrry-hello.sh /Volumes/Kindle/documents/
cp hosts/kindle/berrry-hello.sh /Volumes/Kindle/runme.sh
sync
```

If macOS volume permissions block the copy, use Finder to copy
`hosts/kindle/berrry-hello.sh` into the Kindle `documents` folder.

The script content is:

```sh
#!/bin/sh
# Name: Berrry Hello
# Author: Berrry OS

MSG="hello from berrry os"
OUT="/mnt/us/berrry-hello.txt"
REPORT="/mnt/us/berrry-device-report.txt"

EIPS="$(command -v eips 2>/dev/null || true)"
if [ -z "$EIPS" ] && [ -x /usr/sbin/eips ]; then
  EIPS="/usr/sbin/eips"
fi

{
  echo "$MSG"
  date
  echo "uid=$(id -u) gid=$(id -g)"
  echo "pwd=$(pwd)"
  echo "PATH=$PATH"
} > "$OUT" 2>&1

{
  echo "Berrry OS Kindle bring-up report"
  date
  echo
  echo "== kernel =="
  uname -a
  echo
  echo "== firmware =="
  [ -r /etc/prettyversion.txt ] && cat /etc/prettyversion.txt
  [ -r /etc/version.txt ] && cat /etc/version.txt
  echo
  echo "== cpu =="
  [ -r /proc/cpuinfo ] && cat /proc/cpuinfo
  echo
  echo "== memory =="
  [ -r /proc/meminfo ] && sed -n '1,12p' /proc/meminfo
  echo
  echo "== framebuffer =="
  ls -l /dev/fb* 2>/dev/null || true
  [ -n "$EIPS" ] && "$EIPS" -i 2>&1 || true
  command -v fbset >/dev/null 2>&1 && fbset -i 2>&1 || true
  echo
  echo "== input =="
  ls -l /dev/input/event* 2>/dev/null || true
  [ -r /proc/bus/input/devices ] && cat /proc/bus/input/devices
  echo
  echo "== storage =="
  df -h /mnt/us /tmp 2>&1 || true
  mount
  echo
  echo "== tools =="
  for t in sh ash bash busybox eips lipc-get-prop lipc-set-prop awk sed grep tar gzip curl wget nc ssh dropbear; do
    printf "%s: " "$t"
    command -v "$t" 2>/dev/null || true
  done
} > "$REPORT" 2>&1

if [ -n "$EIPS" ]; then
  "$EIPS" -c
  "$EIPS" 2 2 "$MSG"
  "$EIPS" 2 4 "wrote /mnt/us/berrry-hello.txt"
  "$EIPS" 2 5 "wrote /mnt/us/berrry-device-report.txt"
fi

exit 0
```

Then:

1. Eject the Kindle USB volume cleanly.
2. Open the Kindle library.
3. Tap `Berrry Hello`, or search `;log runme`.
4. Confirm the screen says `hello from berrry os`.
5. Plug USB back in.
6. Copy back `berrry-hello.txt` and `berrry-device-report.txt`.

Pass criteria:

- `;log` confirms the jailbreak.
- `Berrry Hello` appears in the library.
- Tapping it writes `berrry-hello.txt`.
- Tapping it writes `berrry-device-report.txt`.
- If `eips` is present, the message appears on the E-Ink display.

If the library item appears but no display text appears, still check the two
files over USB. `eips` may differ by model, but shell execution may still be
working.

## What The Report Decides

The report should answer:

- CPU architecture and ABI.
- Kernel version.
- C library and dynamic linker constraints, inferred from available binaries.
- Framebuffer device path, reported geometry, bpp, and whether `eips -i` works.
- Input device names for keys and touch.
- Whether scripts can write to `/mnt/us` reliably.
- Which built-in tools exist before installing anything else.

Do not choose a toolchain or JS engine until this report is in the repo.

## Native Linux Hello World

The next milestone after script execution is a static 32-bit ARM Linux binary.
This proves that Kindle OS will execute our own compiled code before we touch
the framebuffer or port the Berrry runtime.

Build on macOS:

```sh
hosts/kindle/build-berrry-native-hello.sh
hosts/kindle/build-berrry-kindle-helper.sh
open hosts/kindle/artifacts/BerrryKindleHelper.app
```

Expected local artifact type:

```text
ELF 32-bit LSB executable, ARM, EABI5, statically linked, stripped
```

The helper installs:

```text
/Volumes/Kindle/berrry-native-hello
/Volumes/Kindle/documents/berrry-native-run.sh
/Volumes/Kindle/runme.sh
```

`/mnt/us` is mounted `noexec`, so `berrry-native-run.sh` must copy the binary
to `/tmp/berrry-native-hello`, `chmod 755` it, then execute it from there.

Run on Kindle:

1. Wait until the helper says it is done.
2. Eject the Kindle USB volume cleanly.
3. Unplug USB so the Kindle leaves USB storage mode.
4. Search `;log runme`, or tap `Berrry Native Hello` in the library.
5. Confirm the screen says `native hello ok`.
6. Reconnect USB.
7. Reopen `BerrryKindleHelper.app` to import:

```text
hosts/kindle/artifacts/berrry-native-hello.txt
hosts/kindle/artifacts/berrry-native-report.txt
```

Pass criteria:

- Native report says `native exit=0`.
- Native output starts with `hello from berrry native arm linux`.
- Native output reports `sizeof(void*)=4`.
- Native output reports `uname.machine=armv7l`.

Observed native result:

```text
Berrry native runner
Sun Aug  2 02:46:02 UTC 2026
runner uid=0 gid=0
source: /mnt/us/berrry-native-hello
work: /tmp/berrry-native-hello
native exit=0
```

Observed native output:

```text
hello from berrry native arm linux
argv0=/tmp/berrry-native-hello
uid=0 gid=0 euid=0 egid=0
sizeof(void*)=4 sizeof(long)=4
macro: __arm__=1
macro: __ARM_ARCH=8
macro: __ARM_EABI__=1
uname.release=4.9.77-lab126
uname.machine=armv7l
```

This confirms that a static musl ARM EABI binary can run on the jailbroken PW5
when staged onto executable tmpfs. Use the same runner pattern until there is a
real install location outside `/mnt/us`.

## Framebuffer Hello World

The framebuffer milestone proves direct writes to Kindle `/dev/fb0`.

Build on macOS:

```sh
hosts/kindle/build-berrry-fb-hello.sh
hosts/kindle/build-berrry-kindle-helper.sh
open hosts/kindle/artifacts/BerrryKindleHelper.app
```

Expected local artifact type:

```text
ELF 32-bit LSB executable, ARM, EABI5, statically linked, stripped
```

The helper installs:

```text
/Volumes/Kindle/berrry-fb-hello
/Volumes/Kindle/documents/berrry-fb-run.sh
/Volumes/Kindle/runme.sh
```

`berrry-fb-hello` opens `/dev/fb0`, reads `FBIOGET_FSCREENINFO` and
`FBIOGET_VSCREENINFO`, mmaps the framebuffer, fills the visible page with an
8-bit grayscale test pattern, draws `BERRRY FB OK`, calls `msync`, then exits.

`berrry-fb-run.sh` uses the same `/mnt/us` noexec workaround as native hello:
copy to `/tmp`, `chmod 755`, execute, sync reports, then call `eips ""` to ask
the Kindle display stack to refresh the current framebuffer.

Run on Kindle:

1. Wait until the helper says it installed `runme.sh -> framebuffer runner`.
2. Eject the Kindle USB volume cleanly.
3. Unplug USB so the Kindle leaves USB storage mode.
4. Search `;log runme`, or tap `Berrry FB Hello` in the library.
5. Confirm the screen shows a large `BERRRY FB OK` pattern, or at least the
   `fb hello ok` overlay from `eips`.
6. Reconnect USB.
7. Reopen `BerrryKindleHelper.app` to import:

```text
hosts/kindle/artifacts/berrry-fb-hello.txt
hosts/kindle/artifacts/berrry-fb-report.txt
```

Pass criteria:

- Framebuffer report says `framebuffer exit=0`.
- Framebuffer output reports `fb id=hwtcon_v2`.
- Framebuffer output reports `fb xres=1236 yres=1648`.
- Framebuffer output reports `fb xoffset=0 yoffset=0 bpp=8 grayscale=1 rotate=3`.
- Framebuffer output ends with `framebuffer hello ok`.

If the report passes but the big pattern is not visible, the mmap write worked
but refresh did not. Keep the framebuffer writer and replace the refresh path
with FBInk or the Lab126 hwtcon update ioctl.

Observed framebuffer result:

```text
Berrry framebuffer runner
Sun Aug  2 02:57:37 UTC 2026
runner uid=0 gid=0
source: /mnt/us/berrry-fb-hello
work: /tmp/berrry-fb-hello
framebuffer exit=0
```

Observed framebuffer output:

```text
fb path=/dev/fb0
fb id=hwtcon_v2
fb smem_len=4113408 line_length=1248 visual=1 type=0
fb xres=1236 yres=1648 xres_virtual=1248 yres_virtual=3296
fb xoffset=0 yoffset=0 bpp=8 grayscale=1 rotate=3
msync failed: Invalid argument
drawn pixels=2036928 stride=1248 map_len=4113408
framebuffer hello ok
```

The direct framebuffer mmap/write path is usable. `msync(MS_SYNC)` returned
`EINVAL` on this driver, but the program still wrote the page and exited 0.
Treat framebuffer synchronization as best-effort and use Kindle-specific
refresh (`eips`, FBInk, or hwtcon ioctl) for presentation.

## Input Hello World

The input milestone proves direct evdev reads from the touch device.

Build on macOS:

```sh
hosts/kindle/build-berrry-input-hello.sh
hosts/kindle/build-berrry-kindle-helper.sh
open hosts/kindle/artifacts/BerrryKindleHelper.app
```

The helper installs:

```text
/Volumes/Kindle/berrry-input-hello
/Volumes/Kindle/documents/berrry-input-run.sh
/Volumes/Kindle/runme.sh
```

`berrry-input-hello` opens `/dev/input/event1`, queries `EVIOCGABS` ranges for
single-touch and multitouch axes, captures events for 12 seconds, logs raw
`input_event` records, maps touch coordinates to the current framebuffer size,
and draws a mark for each reported touch sample.

Run on Kindle:

1. Wait until the helper says it installed `runme.sh -> input runner`.
2. Eject the Kindle USB volume cleanly.
3. Unplug USB so the Kindle leaves USB storage mode.
4. Search `;log runme`, or tap `Berrry Input Hello` in the library.
5. Tap and drag on the screen during the 12 second capture window.
6. Reconnect USB after the screen says `input hello ok` or `input hello failed`.
7. Reopen `BerrryKindleHelper.app` to import:

```text
hosts/kindle/artifacts/berrry-input-hello.txt
hosts/kindle/artifacts/berrry-input-report.txt
```

Pass criteria:

- Input report says `input exit=0`.
- Input output reports `input name=pt_mt`.
- Input output includes `ABS_MT_POSITION_X` and `ABS_MT_POSITION_Y` ranges.
- Input output ends with `input hello ok events=<n> samples=<n>`.

If it exits 2, the binary ran but saw no events. Rerun and tap/drag during the
12 second window. If it cannot open `/dev/input/event1`, re-check the event
device mapping in `/proc/bus/input/devices`.

Observed input capture, first run:

```text
Berrry input runner
Sun Aug  2 03:08:49 UTC 2026
runner uid=0 gid=0
source: /mnt/us/berrry-input-hello
work: /tmp/berrry-input-hello
```

Observed input output:

```text
input path=/dev/input/event1
input name=pt_mt
abs ABS_MT_POSITION_X min=0 max=1235
abs ABS_MT_POSITION_Y min=0 max=1647
abs ABS_MT_SLOT min=0 max=31
sample 0001 raw=(517,1075) screen=(517,1075) touching=1 tracking=0
sample 0101 raw=(594,252) screen=(594,252) touching=0 tracking=-1
```

The first run captured 395 raw events and 101 touch samples. It did not include
the final `input hello ok` or wrapper `input exit=` lines, so the probe was
tightened to a 12 second capture and now prints its final summary before any
final display refresh.

Observed input result, second run:

```text
Berrry input runner
Sun Aug  2 03:13:24 UTC 2026
runner uid=0 gid=0
source: /mnt/us/berrry-input-hello
work: /tmp/berrry-input-hello
input exit=0
```

Observed final input summary:

```text
input name=pt_mt
abs ABS_MT_POSITION_X min=0 max=1235
abs ABS_MT_POSITION_Y min=0 max=1647
sample 0137 raw=(539,240) screen=(539,240) touching=0 tracking=-1
input hello ok events=514 samples=137 duration_ms=12037
```

The input path is usable. Raw multitouch coordinates are already in screen
pixel coordinates for this PW5 orientation: X `0..1235`, Y `0..1647`.

## Observed Device Report

Captured by `;log runme` on 2026-08-02 UTC after SpringBreak jailbreak and
cleanup.

Smoke-test result:

```text
hello from berrry os
Sun Aug  2 02:37:06 UTC 2026
uid=0 gid=0
pwd=/
PATH=/usr/local/bin:/bin:/usr/bin:/usr/sbin:/sbin:/app/bin:/app/tools:/app/tools/bin
```

Platform:

- Kernel: `Linux kindle 4.9.77-lab126`, `armv7l`.
- Firmware: `Kindle 5.19.2`, `040-juno_1902_malbec_bellatrix-467076`.
- OS id: `com.lab126.eink.malbec.os`.
- Hardware: `MT8110 Bellatrix device`.
- CPU: 2 reported processors, ARMv7 rev 4, CPU part `0xd03`, NEON/VFPv4/AES/SHA
  features present.
- RAM: about 485 MB total, about 195 MB available at latest capture time.

Display/framebuffer:

- Framebuffer: `/dev/fb0`, owned `root:video`, mode `crw-rw----`.
- Fixed info: id `hwtcon_v2`, `PACKED_PIXELS`, visual `MONO10`.
- Active resolution: `1236x1648`.
- Virtual resolution: `1248x3296`.
- Line length: `1248`.
- Bits per pixel: `8`.
- Grayscale: `1`.
- Rotation: `3`.
- Physical size: `105x140` mm.
- Reported DPI: about `299`.
- `eips` exists at `/usr/sbin/eips` and `eips -i` reports waveform/material and
  temperature.

Input:

- `/dev/input/event0`: `bd71828-pwrkey`.
- `/dev/input/event1`: `pt_mt` touch input.

Storage/mounts:

- Userstore: `/mnt/us`, `fsp`, about 6.2 GB.
- `/mnt/us` is `fuse.fsp` and mounted `noexec`.
- Root filesystem is ext3.
- `/var` is tmpfs.
- Multiple Lab126 squashfs loop mounts are present.

Useful built-ins:

- Shells/tools: `sh`, `ash`, `bash`, `busybox`, `awk`, `sed`, `grep`, `tar`,
  `gzip`.
- Kindle/system tools: `eips`, `lipc-get-prop`, `lipc-set-prop`.
- Network tools present: `curl`, `wget`, `nc`.
- `ssh`/`dropbear` were not found in the stock post-jailbreak environment.

Port consequences:

- First native binaries should not assume execution directly from `/mnt/us`
  because it is mounted `noexec`.
- Framebuffer bring-up should target 8-bit grayscale with stride `1248`, not
  the Android RGBA path.
- Display code needs Kindle-specific refresh/presentation, likely via `eips`
  first and direct `/dev/fb0`/hwtcon later.
- Input is touch-only plus power key on this PW5; no hardware keyboard.
- A small C binary should be built for 32-bit ARM Linux userland, not Android
  bionic and not arm64.

## Berrry JS Runner

The first JS milestone is a Kindle-native runner for real Berrry JS files. It
does not reuse the Android APK or JavaScriptCore. It embeds QuickJS
`2026-06-04`, evaluates `vibe/android/eink/minimal_phone/lib/_stdlib.js`, loads
a CommonJS Berrry module, builds minimal `ctx`/`env` objects, and draws to an
8-bit grayscale buffer. On Kindle it writes directly to `/dev/fb0`; on macOS it
falls back to an in-memory buffer and writes a PGM for smoke tests.

First supported real app target:

```text
vibe/android/eink/minimal_phone/apps/time/clock@full/index.js
```

Also staged as an additional single-file app target:

```text
vibe/android/eink/minimal_phone/apps/time/stopwatch@full/index.js
```

Also staged as simple widget targets:

```text
vibe/android/eink/minimal_phone/widgets/display/clock@small__format~str/index.js
vibe/android/eink/minimal_phone/widgets/display/date@small__format~str/index.js
```

Build:

```sh
hosts/kindle/build-berrry-js-runner.sh
```

Host smoke render:

```sh
hosts/kindle/build-berrry-js-runner.sh host
```

Observed host result on 2026-08-02 UTC:

```text
berrry-js-runner
widget=hosts/kindle/artifacts/berrry-js-clock-app.js
stdlib=hosts/kindle/artifacts/berrry-js-stdlib.js
module_root=hosts/kindle/artifacts
surface=600x800 stride=600 bpp=8 fb=no
screen_dpi=167 scale=1.044 source=kindle-167 physical=91x122mm
font=testbed/fonts/default.ttf
required ./_android.js -> hosts/kindle/artifacts/_android.js
render ok
timer_ms=57332
pgm=hosts/kindle/artifacts/berrry-js-clock-app-host.pgm
```

The rendered PGM was visually inspected after conversion to PNG. It showed the
real `app.clock@full` UI: Clock/Alarm/Timer tabs, live time, date, 24h label,
Cities section, and Add button. This proves the runner can evaluate `_stdlib.js`,
load a Berrry CommonJS app, resolve a relative module import, and render text
through the repo's `stb_truetype` backend. If no TTF is found, the runner still
falls back to the built-in bitmap font.

Install through USB storage when `/Volumes/Kindle` is mounted:

```sh
hosts/kindle/build-berrry-js-runner.sh
hosts/kindle/build-berrry-kindle-helper.sh
open hosts/kindle/artifacts/BerrryKindleHelper.app
```

The helper installs:

```text
/Volumes/Kindle/berrry-js-runner
/Volumes/Kindle/berrry-js-stdlib.js
/Volumes/Kindle/_android.js
/Volumes/Kindle/berrry-js-stopwatch.js
/Volumes/Kindle/berrry-js-clock-app.js
/Volumes/Kindle/berrry-js-clock.js
/Volumes/Kindle/berrry-js-date.js
/Volumes/Kindle/documents/berrry-js-run.sh
/Volumes/Kindle/runme.sh
```

Run on Kindle:

1. Wait until the helper says it installed `runme.sh -> JS runner`.
2. Eject the Kindle USB volume cleanly.
3. Unplug USB so the Kindle leaves USB storage mode.
4. Search `;log runme`, or tap `Berrry JS Runner` in the library.
5. Confirm the screen shows the full Clock app UI or the `berrry js ok` overlay.
6. Reconnect USB.
7. Reopen `BerrryKindleHelper.app` to import:

```text
hosts/kindle/artifacts/berrry-js-hello.txt
hosts/kindle/artifacts/berrry-js-report.txt
hosts/kindle/artifacts/berrry-js-last.pgm
```

Run over USBNet when USBNetLite is active:

```sh
hosts/kindle/run-js-usbnet.sh clock-app
hosts/kindle/run-js-usbnet.sh stopwatch
hosts/kindle/run-js-usbnet.sh clock
hosts/kindle/run-js-usbnet.sh date
```

Build and install the persistent KUAL extension:

```sh
hosts/kindle/build-berrry-os-extension.sh
hosts/kindle/install-berrry-os-usbnet.sh clock-app
hosts/kindle/install-berrry-os-usbnet.sh home
```

Persistent Kindle layout:

```text
/mnt/us/extensions/berrry-os/menu.json
/mnt/us/extensions/berrry-os/bin/berrry-os.sh
/mnt/us/extensions/berrry-os/bin/berrry-js-runner
/mnt/us/extensions/berrry-os/lib/_stdlib.js
/mnt/us/extensions/berrry-os/lib/_android.js
/mnt/us/extensions/berrry-os/apps/system/home_launcher@full+scroll__columns~int/index.js
/mnt/us/extensions/berrry-os/apps/**/icon.js
/mnt/us/extensions/berrry-os/controls/**/icon.js
/mnt/us/extensions/berrry-os/dev/**/icon.js
/mnt/us/extensions/berrry-os/apps/time/clock@full/index.js
/mnt/us/extensions/berrry-os/apps/time/stopwatch@full/index.js
/mnt/us/extensions/berrry-os/widgets/display/clock@small__format~str/index.js
/mnt/us/extensions/berrry-os/widgets/display/date@small__format~str/index.js
/mnt/us/extensions/berrry-os/reports/
/mnt/us/extensions/berrry-os/state/
```

KUAL-compatible metadata is installed as an `extensions/berrry-os/menu.json`
submenu named `Berrry OS` with Home, Clock app, Stopwatch app, Clock widget,
and Date widget entries. The launcher copies only the executable to
`/var/tmp/berrry-os` because `/mnt/us` is mounted noexec; JS, stdlib, app files,
reports, and menu metadata stay under the persistent extension directory.

Current status: passed on Kindle over USBNet on 2026-08-02 UTC. The runner
rendered the full `app.clock@full` target directly to `/dev/fb0`, inferred
physical screen metrics from the Kindle framebuffer, loaded Kindle's native
Amazon Ember TTF, and imported a `1236x1648` framebuffer PGM for inspection.

Observed Kindle result:

```text
Berrry USBNet JS runner
Sun Aug  2 07:38:30 UTC 2026
runner uid=0 gid=0
target=clock-app
widget=/mnt/us/extensions/berrry-os/apps/time/clock@full/index.js

== js output ==
berrry-js-runner
widget=/mnt/us/extensions/berrry-os/apps/time/clock@full/index.js
stdlib=/mnt/us/extensions/berrry-os/lib/_stdlib.js
module_root=/mnt/us/extensions/berrry-os
surface=1236x1648 stride=1248 bpp=8 fb=yes
screen_dpi=300 scale=1.875 source=kindle-300 physical=105x140mm
font=/usr/java/lib/fonts/Amazon-Ember-Regular.ttf
state=/mnt/us/extensions/berrry-os/state/clock-app.json
required ./_android.js -> /mnt/us/extensions/berrry-os/lib/_android.js
render ok
timer_ms=29719
pgm=/mnt/us/extensions/berrry-os/reports/berrry-os-last.pgm

js exit=0
```

The imported `hosts/kindle/artifacts/berrry-os-last.pgm` was converted to PNG
and visually inspected. It showed the Clock app tabs, live time, date, 24h
label, Cities section, and Add button sized for the Kindle's native framebuffer
and physical DPI.

Screen metric contract:

- `env.w` and `env.h` remain native framebuffer pixels, matching Android's
  widget slot contract.
- `env.screen.w`, `env.screen.h`, `env.screen.dpi`, `env.screen.scale`,
  `env.screen.physicalWidthMm`, `env.screen.physicalHeightMm`, and
  `env.screen.dpiSource` are reported.
- Screen-shape metadata uses the same names as Android:
  `safeInset{Left,Top,Right,Bottom}`, `cornerRadius`, the four
  `cornerRadius{TopLeft,TopRight,BottomRight,BottomLeft}` values, and
  `roundedCorners`. A top display cutout is reported as
  `cutout{Left,Top,Right,Bottom}` using the union of Android's bounding rect and
  cutout path. The host runner defaults these to zero; set
  `BERRRY_SCREEN_CORNER_RADIUS`, `BERRRY_SCREEN_SAFE_INSETS=l,t,r,b`, and
  `BERRRY_SCREEN_CUTOUT=l,t,r,b` to exercise shaped-screen layouts.
- `env.scale` is derived from physical display DPI, not from the overall
  framebuffer size. The Paperwhite-class `1236x1648` framebuffer reports
  `300dpi`, `scale=1.875`, and about `105x140mm`.
- `BERRRY_KINDLE_DPI` or `--dpi` override the inferred physical DPI. `--scale`
  remains a manual tuning override.
- After `_stdlib.js` loads, the runner applies the same idempotent scaling that
  Android applies: `PAD`, `GAP`, `RULE`, and every `FONT` token are multiplied by
  `env.scale`. The canvas itself is not logically rescaled.

Persistent install check on 2026-08-02 UTC:

```text
Berrry OS persistent runner
Sun Aug  2 07:20:54 UTC 2026
runner uid=0 gid=0
root=/mnt/us/extensions/berrry-os
rundir=/var/tmp/berrry-os
target=clock-app
widget=/mnt/us/extensions/berrry-os/apps/time/clock@full/index.js
state=/mnt/us/extensions/berrry-os/state/clock-app.json

== js output ==
berrry-js-runner
widget=/mnt/us/extensions/berrry-os/apps/time/clock@full/index.js
stdlib=/mnt/us/extensions/berrry-os/lib/_stdlib.js
module_root=/mnt/us/extensions/berrry-os
surface=1236x1648 stride=1248 bpp=8 fb=yes
screen_dpi=300 scale=1.875 source=kindle-300 physical=105x140mm
font=/usr/java/lib/fonts/Amazon-Ember-Regular.ttf
state=/mnt/us/extensions/berrry-os/state/clock-app.json
required ./_android.js -> /mnt/us/extensions/berrry-os/lib/_android.js
render ok
timer_ms=5098
pgm=/mnt/us/extensions/berrry-os/reports/berrry-os-last.pgm

js exit=0
```

State persistence check on 2026-08-02 UTC:

- Runner option: `--state /mnt/us/extensions/berrry-os/state/clock-app.json`.
- Imported state artifact:
  `hosts/kindle/artifacts/berrry-os-state-clock-app.json`.
- The imported JSON contained initialized Clock app state (`tab`, `hour24`,
  `zones`, `alarms`, timer fields, and alarm edit fields), proving `env.state`
  is saved under the persistent extension directory and survives extension
  updates.

Synthetic tap check on 2026-08-02 UTC:

```sh
BERRRY_OS_TAP=724,335 hosts/kindle/install-berrry-os-usbnet.sh clock-app
```

Fresh Kindle output:

```text
surface=1236x1648 stride=1248 bpp=8 fb=yes
screen_dpi=300 scale=1.875 source=kindle-300 physical=105x140mm
render ok
tap=724,335 hit=fmt_toggle
hit_zones=6 dropped=0
js exit=0
```

The runner now records `env.hitZone(x, y, w, h, id)` calls during render. For
`--tap x,y`, it first renders once with no input to collect hit zones, maps the
native framebuffer coordinate to the topmost hit zone, renders once with
`env.input.touch` and `env.input.hit`, then renders a final input-cleared frame
so state changes that happen after a control is drawn are visible. The imported
state changed `hour24` from `true` to `false`, and the imported PNG showed the
Clock app in `12h` mode.

KUAL/USBNet input knobs:

- `BERRRY_OS_TAP=x,y` injects a native-coordinate tap.
- `BERRRY_OS_HIT=id` injects a known hit ID directly.
- `BERRRY_OS_HIT_SEQ=id,id` injects a comma-separated hit sequence in one
  runner process, preserving the in-process route stack.
- `BERRRY_OS_INTERACTIVE=1` opens the Linux evdev touch device and dispatches
  real taps into `env.input`.
- `BERRRY_OS_INPUT=/dev/input/eventN` overrides the default touch device.
- `BERRRY_OS_DURATION_MS=n` caps an interactive run; `0` means no runner-side
  timeout.
- `BERRRY_OS_REPORT_EVERY_FRAME=1` keeps writing the PGM report after every
  interactive touch frame. The default live path skips per-frame PGM writes and
  logs `frame_timing` instead.

Interactive touch check on 2026-08-02 UTC:

```sh
BERRRY_OS_INTERACTIVE=1 BERRRY_OS_DURATION_MS=60000 \
  hosts/kindle/install-berrry-os-usbnet.sh clock-app
```

Successful Kindle output:

```text
interactive=1
hit_zones=5 dropped=0
interactive_input=/dev/input/event1
interactive_duration_ms=60000
abs ABS_MT_POSITION_X min=0 max=1235
abs ABS_MT_POSITION_Y min=0 max=1647
interactive_tap=1087,24 hit=tab_2
interactive_tap=626,1245 hit=(none)
interactive_tap=925,1071 hit=(none)
interactive_tap=1127,380 hit=(none)
interactive_tap=1199,558 hit=(none)
interactive_done events=210 taps=5 duration_ms=60034
js exit=0
```

The imported state changed to `"tab": 2`, proving real touchscreen input can
drive the unmodified Clock app through `env.hitZone()` and `env.input.hit`.
Before interactive runs the KUAL wrapper now wakes `powerd`, temporarily sets
`preventScreenSaver=1`, forces eips day mode with `eips -N 0`, grabs the touch
device with `EVIOCGRAB` while active, and restores the previous screen-saver
block value on exit. This avoids the practical failure modes seen during
bring-up: the device sitting in `screenSaver` state, which suppressed touch
events, a globally inverted display mode, and touches leaking into the Amazon
framework while the Berrry runner is foregrounded.

KUAL's clean return behavior is not just an e-ink refresh trick. PEKI installs
`KUALBooklet.jar` under `/opt/amazon/ebook/booklet/`, registers
`com.mobileread.ixtab.kindlelauncher` in `/var/local/appreg.db`, and launches it
with `lipc-set-prop com.lab126.appmgrd start app://...`. That makes KUAL a real
Kindle booklet with appmgr `go`/`pause`/`unload` lifecycle handling. Berrry OS is
currently an out-of-band framebuffer process, so appmgr does not naturally know
when to redraw Amazon UI after Berrry exits.

The current Berrry stop/recover path compensates for that gap:

```text
----------+       +---------------+       +------------------+
| start    | ----> | save appmgr    | ----> | raw fb runner     |
| command  |       | view/context   |       | grabs input/fb    |
+----------+       +---------------+       +------------------+
                                                      |
                                                      v
+----------+       +---------------+       +------------------+
| stop     | ----> | deliberate     | ----> | restore saved     |
| command  |       | stop marker    |       | appmgr surface    |
+----------+       +---------------+       +------------------+
                                                      |
                                                      v
                                             +------------------+
                                             | full panel refresh|
                                             +------------------+
```

The important rule is that normal `stop` must not call `eips -c` or paint a
debug status message. Those direct writes can leave a white/stale panel until
Amazon repaints. A Berrry launcher booklet registered through appmgr is now the
preferred long-term handoff and should replace this raw-fb restore shim after
on-device verification.

Experimental registered booklet path:

```text
Host build:
  hosts/kindle/build-berrry-booklet.sh
  hosts/kindle/build-berrry-os-extension.sh

Install/register:
  hosts/kindle/install-berrry-booklet-usbnet.sh --install-only

Launch:
  hosts/kindle/install-berrry-booklet-usbnet.sh home
  hosts/kindle/install-berrry-booklet-usbnet.sh terminal
  hosts/kindle/install-berrry-booklet-usbnet.sh codex

Kindle app id:
  com.berrry.os.booklet

On-device log:
  /mnt/us/extensions/berrry-os/reports/berrry-booklet.log
```

The booklet is currently a headless Java Kindle booklet. Appmgr owns the
lifecycle; the Berrry framebuffer runner owns the visible UI. The host launcher
writes the requested target to
`/mnt/us/extensions/berrry-os/state/booklet-target.txt` before starting the app,
so load-time launch still has the right target even if this firmware does not
deliver the URI to `b(URI)`.

Its lifecycle callbacks call `berrry-os-control.sh kill`, which only stops the
Berrry framebuffer runner; that leaves appmgr responsible for returning to the
Amazon-owned surface. The older KUAL/USBNet `stop` path remains available for
raw-fb sessions where Berrry must restore the saved surface itself.

KUAL's privileged command path was inspected locally from `KUALBooklet.jar`.
It writes a temporary `/tmp/klauncher_background-*.sh` script and runs it through
`/var/local/mkk/su -s /bin/ash -c <script>` when `/var/local/mkk/gandalf`
exists. The Berrry booklet mirrors that model with `/tmp/berrry-booklet-*.sh`;
this is required because a plain booklet shell cannot access `/dev/fb0` or
`/dev/input/event1` on this device.

Current status on 2026-08-04: `BerrryBooklet.jar` builds locally, is packaged
into `/mnt/us/extensions/berrry-os/bin/`, and appreg registration was verified
on-device. Home and Terminal launch through appmgr on the Paperwhite 5 test
device with `fb=yes`, `interactive_grab=1`, and `surface=1236x1648`; Terminal
starts the Alpine-backed shell. Stopping `app://com.berrry.os.booklet` kills the
root framebuffer runner through the booklet lifecycle and returns ownership to
appmgr. The first AWT UI attempt failed because this Kindle JVM lacks
`java.awt.Label`, so the wrapper is headless for now. Codex launch and longer
repeated launch/return/watchdog tests are still pending before this fully
replaces the raw KUAL live launcher.

Latest live verification on 2026-08-04 UTC: the pushed build was reinstalled
with `hosts/kindle/install-berrry-booklet-usbnet.sh terminal`.
`berrry-booklet.log` showed the KUAL-style privileged launch through
`/var/local/mkk/su -s /bin/ash -c /tmp/berrry-booklet-*.sh`, and the runner
report showed `mono_font=/mnt/us/extensions/berrry-os/fonts/mono.ttf`,
`term_start ok=1`, `fb=yes`, and `interactive_grab=1`.

Booklet smoke on 2026-08-04 UTC:

```sh
hosts/kindle/smoke-berrry-booklet-usbnet.sh
```

Result: passed appmgr Home launch, appmgr stop, Terminal launch, Terminal mono
font, and input grab. The smoke leaves Terminal running by default.

Terminal font parity:

```text
Android:
  ctx.setFont(size, "mono") -> terminal font renderer
  first choice: bundled Hack-Regular.ttf, then mono.ttf, then DroidSansMono.ttf

Kindle:
  ctx.setFont(size, "mono") -> Kindle runner mono_font
  packaged default: /mnt/us/extensions/berrry-os/fonts/mono.ttf
  source asset: testbed/fonts/DroidSansMono.ttf
  device fallback: /usr/java/lib/fonts/Cadia-Mono.ttf, then other Kindle mono faces
  override: BERRRY_KINDLE_MONO_FONT=/path/to/font.ttf
```

`measureText()` and `fillText()` both use the active face, so terminal cell
widths are measured with the same monospace font that renders the glyphs.

Live Home performance check on 2026-08-02 UTC:

```text
frame_timing render_ms=164 pgm_ms=669 state_ms=2 refresh_ms=13 total_ms=848 report=1
interactive_tap=1043,1496 hit=recent:4
frame_timing render_ms=144 pgm_ms=0 state_ms=4 refresh_ms=12 total_ms=160 report=0
input_hit_seq_step=1 hit=_page_next
frame_timing render_ms=52 pgm_ms=0 state_ms=5 refresh_ms=13 total_ms=70 report=0
input_hit_seq_step=2 hit=_page_next
frame_timing render_ms=48 pgm_ms=0 state_ms=6 refresh_ms=14 total_ms=68 report=0
input_hit_seq_step=5 hit=_page_prev
frame_timing render_ms=30 pgm_ms=0 state_ms=6 refresh_ms=13 total_ms=49 report=0
```

The startup inspection frame still writes `berrry-os-last.pgm`; live touch
frames now skip that 2 MB write by default. Use `BERRRY_OS_REPORT_EVERY_FRAME=1`
only when a fresh PGM after every tap is needed for debugging. Home icon/index
paths are also indexed once per runner process; before that cache, page-switch
render time ranged from about `662ms` to `1048ms` because each visible icon
could trigger a recursive filesystem scan.

Home launcher route/back check on 2026-08-02 UTC:

```sh
BERRRY_OS_HIT_SEQ=app:7,back_btn hosts/kindle/install-berrry-os-usbnet.sh home
```

Successful Kindle output:

```text
route=app.home.launcher@full+scroll(columns~int)
input_hit_seq_step=1 hit=app:7
navigate=app.clock@full()
navigate_path=/mnt/us/extensions/berrry-os/apps/time/clock@full/index.js state=/mnt/us/extensions/berrry-os/state/clock-app.json
input_hit_seq_step=2 hit=back_btn
back=1
back_path=/mnt/us/extensions/berrry-os/apps/system/home_launcher@full+scroll__columns~int/index.js state=/mnt/us/extensions/berrry-os/state/home.json
input_hit_seq_count=2
render ok
hit_zones=30 dropped=0
```

The Home launcher now runs from the persistent extension, stages real JS assets
for apps/controls/dev/widgets/lib/data providers, and resolves Home app specs
to staged `index.js` files. Missing or Android-only app routes are sent to
`app.kindle.unsupported@full()` instead of crashing the Kindle runner.

## Full Port Plan

Completion target:

```text
Goal
----
Run Berrry OS as a Kindle-native foreground runtime:
  - KUAL/USBNet launch during development.
  - Persistent extension install for daily use.
  - Full-screen Home, route stack, framebuffer output, evdev input.
  - Timers, state, child widgets, bounded fs, and Berrry-owned keyboard.
  - A useful offline app set enabled from Home.

Non-goals for this completion pass
----------------------------------
  - WebKit/WPE/WebView/browser.
  - Android ContentResolver/content-provider parity.
  - Running the Android APK on Kindle OS.
  - Amazon private keyboard/framework dependency.
  - Camera, phone, SMS, GPS, haptics, OpenGL, or Android media parity.

In scope and now done (M21): env.http (via curl), env.image*/dither,
env.clipboard, env.spec, real battery. Everything else Android-only needs a
JVM, a WebView, or hardware the Kindle does not have.
```

Design-required work is tracked separately in
[`docs/kindle-design-needed.md`](kindle-design-needed.md). Keep direct Android
ports in code; put provider, PTY, store, advanced keyboard, and lifecycle policy
choices in that doc until the contract is chosen.

ASCII plan to finish everything else:

```text
+----+----------------------+--------------------------------+--------------------------------+
| ID | Area                 | Work                           | Exit                           |
+----+----------------------+--------------------------------+--------------------------------+
| A  | Launch/update         | KUAL run/stop/restart, USBNet  | User can start Berrry Home,    |
|    |                       | install-only, log import,      | stop it back to Amazon, update |
|    |                       | rollback, watchdog, logrotate  | binaries, and read last logs.  |
+----+----------------------+--------------------------------+--------------------------------+
| B  | Screen/e-ink          | Stable fb/eips refresh policy, | No inverted white-screen trap; |
|    |                       | full/partial refresh choices,  | Home, apps, and recovery draw  |
|    |                       | inversion recovery, no debug   | predictably without PGM writes |
|    |                       | PGM cost in live frames        | in the live path.              |
+----+----------------------+--------------------------------+--------------------------------+
| C  | Metrics/layout        | Physical DPI/mm metrics,       | Apps keep 1236x1648 pixels but |
|    |                       | minimum touch target helpers,  | use Kindle-appropriate fonts,  |
|    |                       | font sizing, safe insets       | spacing, and tap sizes.        |
+----+----------------------+--------------------------------+--------------------------------+
| D  | Input/gestures        | Release-time taps, swipes,     | Home paging, Back, lists,      |
|    |                       | long-press, drag/scroll,       | buttons, keyboard dismissal,   |
|    |                       | repeat-safe hit dispatch       | and games work by touch.       |
+----+----------------------+--------------------------------+--------------------------------+
| E  | OS keyboard           | JS keyboard as system overlay, | Text fields use one OS-level   |
|    |                       | focus manager, hide/show, Esc, | keyboard with text/symbol      |
|    |                       | Shift/Ctrl, joystick arrows    | modes and reliable dismissal.  |
+----+----------------------+--------------------------------+--------------------------------+
| F  | Renderer parity       | Audit ctx APIs used by enabled | Enabled apps render icons,     |
|    |                       | apps: text, alpha, clips,      | text, images, rounded shapes,  |
|    |                       | images/icons, transforms       | and clipped children correctly.|
+----+----------------------+--------------------------------+--------------------------------+
| G  | Runtime/env core      | require/spec resolver parity,  | Widgets can be launched from   |
|    |                       | child lifecycle, cache/scratch,| Home or direct KUAL target and |
|    |                       | timer/cancel, route persistence| keep Android-like semantics.   |
+----+----------------------+--------------------------------+--------------------------------+
| H  | State/fs              | Bounded writes, per-route and  | Notes, Files, Settings, games, |
|    |                       | child state, atomic saves,     | Recipes, Reader-style data     |
|    |                       | imports/exports under data/    | survive restart safely.        |
+----+----------------------+--------------------------------+--------------------------------+
| I  | PTY/terminal          | Kindle Linux PTY bridge,       | Terminal can run shell commands|
|    |                       | output parser, input bridge,   | inside Berrry canvas without   |
|    |                       | scrollback, resize             | relying on KTerm UI.           |
+----+----------------------+--------------------------------+--------------------------------+
| J  | App enablement        | Promote offline apps by caps;  | Home shows only working apps;  |
|    |                       | fix each app's missing Kindle  | unsupported apps route to      |
|    |                       | dependency or keep hidden      | fallback by design.            |
+----+----------------------+--------------------------------+--------------------------------+
| K  | Test harness          | Host synthetic taps/swipes,    | One command runs host smokes;  |
|    |                       | Kindle USBNet smokes, app      | Kindle smoke matrix verifies   |
|    |                       | matrix, perf thresholds        | launch/back/input/perf.        |
+----+----------------------+--------------------------------+--------------------------------+
```

Requested implementation order under `/goal`:

```text
2. B: display/live refresh behavior.
3. C: physical metrics/layout helpers.
4. D: input gestures beyond tap/swipe.
5. E: OS keyboard focus/dismissal.
6. F/J: renderer API parity for enabled apps.
1. A: launch/recovery/update/logging workflow after 2-6.
7. G+H: child state persistence, route restore, atomic data writes.
8. I: PTY bridge and Terminal app after the UI/runtime base is stable.
9. K continuously: every stage gets host and Kindle smoke coverage.
```

App policy:

```text
Enable now/soon
---------------
Home, Settings, Clock, Stopwatch, Files, Notes, Reader, Recipes, Todo,
Habits, Manual, Calculator, Converter, Dictionary, Food from local data,
Gallery from staged/local files, Chords visual-only, and offline games.

Keep hidden until a real Kindle backend exists
----------------------------------------------
Terminal until PTY bridge, Weather/Map/Radio/Email until network/provider
design, Calendar/Contacts until a portable domain-store design is chosen.

Postponed explicitly
--------------------
Browser/WebKit/WebView and Android content providers. Apps must not depend on
those to be considered complete for this Kindle pass.
```

Current intentional limits:

- `require()` resolves relative files, bare files under the module root/lib,
  and `data/providers/<name>/index.js`. The extension now stages all JS under
  `apps`, `controls`, `dev`, `widgets`, `lib`, and `data/providers`, plus
  curated `vibe/data`. The runner has a small widget-spec resolver for staged
  `index.js` and `icon.js` files, but it is still a subset of Android
  `widget.c`.
- `env.fs` now implements the staged Kindle subset: `read`, `readAbs`,
  `readHead`, `readTail`, `stat`, `readDir`, `readDirStat`, `write`,
  `writeBytes`, and `unlink`. Relative writes are bounded to the staged
  extension `data/` directory. Android-style `/sdcard/berry-os/vibe/...` paths
  are mapped back into the staged Kindle root when possible.
- `env.render(spec, opts)` loads staged child widgets, clips them to their
  slot, applies local draw/touch coordinates, passes `env.embedded`, and keeps
  child state keyed by `spec + params`. Child state is persisted per route in
  sidecar files like `clock-app.children.json`.
- Text entry is Berrry-owned. Apps request it with `env.showKeyboard(mode)`;
  the Kindle runner clears the request at frame start, lets the foreground app
  render, then overlays `input.keyboard@medium()` as system chrome. Keyboard
  hits route back as `env.input.text`, `env.input.rawText`, or `env.input.key`.
  The keyboard now uses a physical-keyboard-like four-row layout with ABC and
  number/symbol modes, sticky Shift and Ctrl, Esc, Tab, Backspace, Enter, Hide,
  and one draggable joystick target for arrow-key movement. Shift+Backspace
  emits Delete. PageUp/PageDown are not visible keyboard keys; scrollable views
  use normal swipes. Standard `inputField()` users dismiss on Escape, and Notes
  treats Escape as "stop editing" until the
  document is tapped again. The Kindle runner also suppresses keyboard re-open
  after a `kbd:escape` hit or a swipe-down dismissal until the user taps back
  into non-keyboard content, so an app with stale focus cannot immediately
  force the overlay open again.
- `env.jni`, clipboard, Android intents, content providers, WPE, and PTY
  services are absent.
- Timers are scheduled during Linux interactive runs for the active foreground
  route. Non-interactive smoke renders still only report the requested
  `timer_ms`.
- Touch is wired through Linux evdev for one foreground app and grabs the touch
  fd during interactive runs. The runner classifies touch release as tap, hold,
  drag, or fast directional swipe. It exposes Android-style
  `env.input.touch.{active,down,downX,downY,type,x,y}`,
  `env.input.swipe.{active,dir}` plus start/end/delta coordinates, and
  `env.input.drag.{startX,startY,x,y,active,ended}`. There is still no
  launcher-wide app lifecycle integration with the Amazon framework.
- The runner implements every `ctx.*` method currently referenced by staged
  `apps`, `controls`, `widgets`, and `dev` JS. `hosts/kindle/audit-renderer-api.sh`
  is the regression check for this surface.
- Text uses `stb_truetype` when a TTF is loadable. On Kindle the default is
  `/usr/java/lib/fonts/Amazon-Ember-Regular.ttf`; on host the build script uses
  `testbed/fonts/default.ttf`. The bitmap font remains as a fallback.
- `env.navigate(spec, params)` and `env.back()` support an in-process route
  stack with params for staged routes. The active route and back stack persist
  per launcher target in sidecar files like `home.routes.json`, so
  Home -> app -> Back survives runner restart.
- Interactive sessions hot-reload JS from `inotify` watches over the staged
  module root, joined to the same `poll()` set as evdev and the PTY masters, so
  an edit wakes the loop instead of waiting for a timer. Non-`.js` event names
  are ignored (state sidecars, reports, live log), a ~120 ms debounce coalesces
  multi-file deploys, and an mtime scan confirms the change before work starts.
  A confirmed change saves state and route sidecars, destroys the JS app,
  rebuilds QuickJS/module caches, restores the active route, and renders a new
  frame. Directory create/move/delete re-arms the watch set. If `inotify` is
  unavailable or the watch quota runs out, the runner falls back to the previous
  mtime polling loop. Native PTYs remain in C and survive this reload;
  `env.cache`, `env.cacheShared`, and `env.scratch` reset with the JS context.
- Top-level `env.state` is persisted as one JSON file per persistent launcher
  target or staged app route under `/mnt/us/extensions/berrry-os/state`.
  Top-level route state, child state, and route-session sidecars are written
  through a temp-file-plus-rename path.

## Kindle Capability Matrix

The Kindle runner now exposes `env.capabilities` so Home and apps can make
runtime decisions without guessing from route names. Android remains unchanged:
when `env.capabilities` is missing, apps assume the Android reference runtime.

Current PW5 Kindle runner capabilities:

| Capability | Value | Notes |
| --- | --- | --- |
| `kindle`, `eink`, `framebuffer` | yes | Linux framebuffer plus `eips` refresh. |
| `touch`, `overlayKeyboard` | yes | evdev touch and Berrry-owned JS keyboard. |
| `fsRead`, `fsWrite` | yes | Staged reads plus bounded writes under extension data. |
| `timers`, `timeout` | yes | `env.timeout(ms)` aliases the Kindle timer primitive. |
| `childRender`, `routeStack` | yes | Staged child widgets and in-process route/back. |
| `audio`, `audioCapture` | no | This PW5 reports no usable PCM soundcard. |
| `androidJni`, `contentProvider` | no | No Android runtime on Kindle OS. |
| `contactsProvider`, `calendarProvider` | no | Re-enable after the portable local content store exists. |
| `browser`, `webview`, `network`, `maps` | no | Browser is postponed; no generic fetch/WebView API yet. |
| `camera`, `gps`, `telephony`, `sms` | no | Hardware/services absent for this target. |
| `wifiControl`, `bluetoothControl` | no | USBNet exists outside Berrry; no in-app control API yet. |
| `pty`, `terminal` | yes | Berrry PTY bridge starts Kindle `/bin/sh`; Alpine wrapper is planned. |
| `opengl`, `haptics`, `hardwareKeyboard` | no | Not present in this Kindle runner. |

Home filtering on Kindle:

| State | Apps |
| --- | --- |
| Enabled now | Bay Events, Calc, Chess, Chords, Clock, Convert, Demos, Dict, E-Ink FX, Files, FontTest, Food, Gallery, Grill, Habits, Light, Manual, Mines, Notes, PaperCiv, Reader, Recipes, Rogue, Sea Battle, Settings, Paper City, Solitaire, Structure, System, Terminal, Todo, TypeRPG, Words. |
| Enabled with degradation | Chords stays visible and works as a visual chord diagram/progression aid. Audio controls show a short visual-only notice on Kindle instead of starting Android AudioTrack. |
| Hidden by capability | Browser, Calendar, Camera, Contacts, Email, EGL Test, KeyDbg, Map, Music, Phone, Radio, Record, SMS, Soccer, Sound, Tuner, Weather, WiFi/BT. |

Direct hidden app launches still route to `app.kindle.unsupported@full()` for
debugging, but the visible Home grid is capability-filtered.

Provider fallback design:

- Android-facing provider helpers like `_content.js` remain Android-only.
- Portable apps should depend on domain providers, not raw Android URI,
  projection, selection, and permission shapes.
- The Kindle backend should start with small JSON stores under
  `/mnt/us/extensions/berrry-os/data`, then move to SQLite only when query
  shape, volume, or atomic writes justify it.
- Flipping `contactsProvider`, `calendarProvider`, or `localContentDb` to true
  should be the only launcher change required to re-enable those apps.

## Port Design

Berrry OS facts when the port was planned (historical: Android has since
become a host of the shared `engine/`, and the JavaScriptCore stack below,
`main.c`/`renderer.c`/`jsc_bridge.c`/`jni_bridge.c`, was deleted in October
2026; see `architecture.md`):

- The app is a C Android NativeActivity.
- `hosts/android/jni/main.c` owns the Android `ALooper`, activity lifecycle, JNI setup,
  `ANativeWindow`, hot reload, and render loop.
- `hosts/android/jni/renderer.c` owns the software framebuffer and drawing primitives.
- `hosts/android/jni/renderer.h` currently includes Android window types because
  `fb_present()` presents to `ANativeWindow`.
- `hosts/android/jni/jsc_bridge.c` runs widget JS through JavaScriptCore and exposes
  `ctx` and `env`.
- `hosts/android/jni/jni_bridge.c`, `net.c`, `webview.c`, Android paths, clipboard,
  content providers, and intent handling are Android-only.
- Widget assets live under `vibe/android/eink/minimal_phone/`.
- Runtime storage currently assumes `/sdcard/berry-os/vibe`.

Kindle port direction:

1. Keep the renderer and basic widget model.
2. Split Android presentation out of `renderer.h`:
   - `renderer_core`: framebuffer, shapes, text rasterization, PNG save.
   - `platform_android`: `ANativeWindow` presentation.
   - `platform_kindle`: `/dev/fb0` or `eips -g` presentation.
3. Add a Kindle main loop:
   - POSIX `poll()`/`select()`.
   - JS hot reload from `inotify` watches in the same `poll()` set, with an
     mtime scan as the confirm step and as the fallback when inotify is
     unavailable.
   - Linux evdev input from `/dev/input/event*`.
   - Render only on dirty state, matching the current E-Ink model.
4. Move Kindle paths to `/mnt/us/berry-os/vibe` or `/mnt/us/berrry-os/vibe`.
5. Stub Android-only `env` APIs at first:
   - no clipboard
   - no content providers
   - no Android intents
   - no WPE/WebView
   - terminal only after PTY support is confirmed
6. Decide JS runtime after device report:
   - Current Android `libjsc.so` will not run on Kindle.
   - QuickJS is the first bring-up engine for simple CommonJS widgets/apps.
   - JavaScriptCore can be revisited later if the toolchain and memory budget
     justify it.
7. Package the first native binary as a scriptlet launcher:
   - scriptlet calls `/mnt/us/berrry-os/bin/berrry-kindled`.
   - binary renders one full-screen page.
   - app registration through SH_Integration/appreg comes later, only if a
     long-running app needs tighter framework integration.

## Milestones

M0: jailbreak and scriptlet hello world.

- Output: `berrry-hello.txt`, `berrry-device-report.txt`, visible `eips` text.

M1: native Linux hello world.

- Cross-compile one binary for the reported CPU.
- Launch it from a scriptlet.
- Have it write a file and call `eips`.
- Status: passed with `native exit=0`.

M2: framebuffer hello world.

- Render a 1-bit or grayscale test image from our own code.
- Present through `/dev/fb0` if permissions and format are usable.
- Fall back to generating a PNG and calling `eips -g`.
- Status: passed with `framebuffer exit=0`.

M3: renderer extraction.

- Build `renderer.c` without Android headers.
- Render `hello from berrry os` into a framebuffer buffer.
- Save a PNG on macOS/Linux testbed and on Kindle.

M4: input probe.

- Read evdev key/touch events.
- Produce a stable key and tap event log.
- Status: passed with `input exit=0`.

M5: minimal widget runtime.

- Load one static Berrry CommonJS module.
- Evaluate `_stdlib.js`.
- Expose minimal `ctx` drawing plus `env.system`, `env.input`, `env.state`,
  no-op timers and no-op navigation/back.
- Render the module to a grayscale surface.
- Status: passed on Kindle over USBNet with the real `app.clock@full` JS file,
  `require('./_android.js')`, direct `/dev/fb0` rendering, `js exit=0`, and an
  imported `1236x1648` PGM. Follow-up passed with Kindle-native TTF text and
  physical metrics `screen_dpi=300 scale=1.875`.

M6: synthetic widget input.

- Record `env.hitZone()` rectangles during render.
- Inject `--hit id` or map `--tap x,y` to a hit zone.
- Render once with input, then render a final input-cleared frame and persist
  resulting state.
- Status: passed on host and Kindle. `BERRRY_OS_TAP=724,335` mapped to
  `fmt_toggle`, changed Clock `hour24` from `true` to `false`, and rendered the
  final Kindle frame in `12h` mode.

M7: real widget touch.

- Open `/dev/input/event1` in the persistent runner.
- Convert evdev multitouch coordinates to framebuffer coordinates.
- Map each touch-down to the current topmost `env.hitZone()` ID.
- Wake/block screen saver during timed interactive runs.
- Status: passed on Kindle. A 60-second Clock app session captured 210 evdev
  events, dispatched 5 taps, mapped one top-tab tap to `tab_2`, and persisted
  `clock-app.json` with `"tab": 2`.

M8: persistent launcher subset.

- Run the home launcher with a reduced app list.
- Add state persistence under `/mnt/us`.
- Stage app/control/dev `icon.js` files and resolve known app specs to staged
  `index.js` files.
- Status: persistent KUAL extension layout passed for Home and the Clock app.
  The extension installs under `/mnt/us/extensions/berrry-os`, KUAL menu
  metadata is present, and the app renders from persistent JS/lib paths with
  only the native executable copied to `/var/tmp/berrry-os`. State persistence
  is proven for `home.json` and `clock-app.json`. A scripted Kindle run passed
  `Home -> Clock -> Back` with `navigate_path`, `back=1`, and `back_path`.

M9: read-only filesystem and live timers.

- Mirror the Android read-only `env.fs` shape for staged Kindle paths:
  `read`, `readAbs`, `readHead`, `readTail`, `stat`, `readDir`, and
  `readDirStat`.
- Map Android-style `/sdcard/berry-os/vibe/...` paths into the staged Kindle
  extension root when possible.
- Schedule recurring `env.timer(ms)` redraws in Linux interactive sessions and
  make `env.cancelTimers()` clear the active foreground timer.
- Status: passed host build/render smoke and Kindle USBNet smoke on
  2026-08-02 UTC. A synthetic Stopwatch `startstop` run saved `timer_ms=1000`;
  a later `BERRRY_OS_INTERACTIVE=1 BERRRY_OS_DURATION_MS=2600` run logged two
  no-touch `interactive_timer interval_ms=1000` redraws and exited cleanly with
  `interactive_done events=0 taps=0`.

M10: bounded writes, child composition, and OS keyboard.

- Add bounded `env.fs.write`, `writeBytes`, and `unlink` for Berrry data paths.
  Relative writes land under `/mnt/us/extensions/berrry-os/data`; parent path
  references and unrelated absolute paths are rejected.
- Replace the Kindle `env.render()` placeholder with staged child widget
  loading, clipping, local draw offsets, local touch coordinates,
  `env.embedded`, and in-memory child state keyed by spec plus params.
- Add `controls/input/keyboard@medium/index.js` as a reusable JS keyboard
  control, but mount it at the Kindle OS layer. Apps request text entry with
  `env.showKeyboard('text')`; the runner overlays `input.keyboard@medium()`
  after the foreground app frame and maps `kbd:*` hits into `env.input`.
- Stage the full JS app/control/dev/widget/lib/data-provider tree in the
  persistent extension, plus curated `vibe/data`. Expose Notes/Files through
  USBNet/KUAL targets in addition to Home and the earlier Clock/Stopwatch
  smoke targets.
- Add `app.kindle.unsupported@full()` as the route fallback for missing or
  Android-only app surfaces. Route cleanup is best-effort, so an unsupported
  app's `destroy()` cannot prevent fallback recovery.
- Status: passed host smokes for Files and Notes on 2026-08-02 UTC. The Notes
  smoke ran `--hit-seq kbd:h,kbd:i,kbd:enter`, wrote
  `data/notes/1.txt` with `hi`, and persisted `activeId: 1`.
- Status: passed a host sweep for every sorted Home app index `0..50`. Every
  launch exited 0; unsupported routes such as Browser, Camera, Contacts,
  Terminal, and Wi-Fi were routed to `app.kindle.unsupported@full()`.
- Status: passed Kindle USBNet smoke on PW5 firmware 5.19.2. The report showed
  `surface=1236x1648`, `screen_dpi=300 scale=1.875`, `hit_zones=31`, and
  frame render times of roughly 38-73ms; PGM debug writes still cost about
  700ms and remain disabled during live interactive frames.
- Status: the full extension bundle was deployed to Kindle at about 9.3M with
  67 staged app `index.js` files. Home -> Clock -> Back passed on Kindle, then
  the live Home runner was relaunched from the new build with
  `interactive_grab=1` on `/dev/input/event1`.

M11: runtime capabilities and launcher gating.

- Add `env.capabilities` to the Kindle runner. This exposes the current PW5
  runtime truth: framebuffer/touch/fs/timers/child-render/route-stack are
  present; Android JNI, content providers, audio, camera, WebView, network
  fetch, PTY, phone/SMS, and control APIs are absent.
- Add capability metadata to Home entries. On Kindle, the visible grid hides
  routes whose required capabilities are false; direct hidden launches still
  route to `app.kindle.unsupported@full()` for debugging. Android launcher
  behavior is unchanged because Android currently has no `env.capabilities`
  object and therefore assumes the reference runtime.
- Keep Chords visible. On Kindle it degrades to visual-only: chord taps animate
  the diagram and audio controls show a short "Visual only on Kindle" notice
  instead of trying Android AudioTrack.
- Add `env.timeout(ms)` as a Kindle runner alias for the existing timer
  primitive, matching the Android widget API used by Chords and other apps.
- Add an `esc` key to `input.keyboard@medium()` and make Notes stop forcing the
  keyboard open after Escape until the document is tapped again.
- Status: host smokes passed on 2026-08-02 UTC:

  ```text
  Home default: render ok, hit_zones=3
  Home app:1 Browser: navigate=app.kindle.unsupported@full(), render ok
  Chords play:G: render ok, hit_zones=9, timer_ms=800
  Notes kbd:escape: render ok
  ```

M12: Kindle swipe input.

- Change interactive evdev handling from "tap on touch-down" to "classify on
  touch-up". Movement below threshold dispatches a tap at the original touch
  point; larger movement dispatches `env.input.swipe` with `left`, `right`,
  `up`, or `down`.
- Add host runner `--swipe <dir>` for regression testing the same JS input
  shape without a physical Kindle gesture. Add `BERRRY_OS_SWIPE=<dir>` to the
  KUAL/USBNet wrappers so the same path can be smoke-tested on Kindle.
- Status: host Home smoke passed on 2026-08-02 UTC. `--swipe left` changed
  `home.json` from page `0` to page `1`; `--swipe right` changed it back to
  page `0`.
- Status: Kindle USBNet smoke passed on PW5 firmware 5.19.2. Wrapper-driven
  `BERRRY_OS_SWIPE=left` logged `interactive_swipe=left` and persisted
  `"page": 1`; `BERRRY_OS_SWIPE=right` logged `interactive_swipe=right` and
  persisted `"page": 0`.

M13: 2-6 pass plus launch/recovery helper.

- Step 2 display: add explicit Kindle refresh modes
  `bare|partial|full|none`, live defaults of partial updates with a full first
  frame and every twentieth frame, and stale debug-PGM cleanup before importing
  reports. Interactive initial frames now honor `--no-frame-report`, so live
  sessions avoid the 2 MB PGM write unless explicitly requested. USBNet smoke
  on PW5 5.19.2 showed `refresh=partial full_first=1 full_every=20`,
  `pgm_ms=0`, and a bounded no-touch interactive exit.
- Step 3 metrics: add `env.metrics` with px/mm, physical minimum and
  comfortable touch sizes, hairline width, density scale, and font scale.
  `_stdlib.js` now exposes `uiPxPerMm`, `uiMm`, `uiMinTouchPx`, and
  `uiComfortTouchPx`; `registerHitZone()` expands hit targets to the physical
  minimum by default while leaving visual control sizes alone.
- Step 4 input: add long-press/hold classification to the evdev loop and host
  runner. Synthetic `--hold x,y` and wrapper `BERRRY_OS_HOLD=x,y` feed
  `env.input.touch.type="hold"`; interactive reports now count taps, holds, and
  swipes separately.
- Step 5 keyboard: track whether the OS-level JS keyboard actually rendered and
  let swipe-down suppress it at the runner level until the next non-keyboard
  tap, matching the existing Escape suppression path.
- Step 6 renderer/apps: add `ctx.blitLuma()` for grayscale image blits and a
  compatibility `ctx.fillTextRotated()` fallback. Add
  `hosts/kindle/audit-renderer-api.sh`; current audit reports no missing
  `ctx.*` methods across staged app/control/widget/dev JS.
- Step 1 launch/recovery: add `berrry-os-control.sh` to the persistent
  extension and `control-berrry-os-usbnet.sh` on the host. The new path supports
  `start`, `restart`, `stop`, `status`, `logs`, `recover`, and report import.
  KUAL now exposes `Start Home Live`, `Stop Live`, `Restart Home Live`, and
  `Live Status` in addition to the one-shot smoke targets.

M14: route/child persistence and smoke matrices.

- Persist route sessions beside the base launcher state. For example, Home now
  writes `home.routes.json` with the active route and route-stack specs/params;
  restart from the Home target restores the active app before `init()` and
  keeps Back wired to the previous Home frame.
- Persist embedded child widget state beside each route state. For example,
  `parent.json` gets `parent.children.json`, keyed by `spec + params`, and the
  child state is loaded whenever that route becomes active.
- Replace direct JSON state writes with atomic temp-file writes followed by
  `rename()`. This covers top-level `env.state`, child state sidecars, and
  route-session sidecars.
- Add `hosts/kindle/smoke-berrry-os-host.sh`. It builds the host runner and
  checks Home -> Clock route persistence, restored Back, child sidecar
  persistence, Notes keyboard dismissal, Home swipe paging, and renderer API
  coverage.
- Add `hosts/kindle/smoke-berrry-os-usbnet.sh`. It stops the live runner,
  installs the current extension, checks the same route restore/back class on
  the PW5 over USBNet, checks Notes Escape state, checks swipe input, verifies
  no `*.tmp.*` state files remain, then restarts live Home.
- Status: host smoke and Kindle USBNet smoke both passed on PW5 firmware
  5.19.2 on 2026-08-02. The Kindle route restore case logged
  `route_restore=app.clock@full() stack=1`; live Home was restarted after the
  matrix.

M15: Android-style drag input parity.

- Add `env.input.drag.{startX,startY,x,y,active,ended}` to the Kindle runner,
  matching the Android bridge shape used by Notes editor, KeyDebug, SimCity,
  TechDemo, and drag-based widgets.
- Add `env.input.touch.downX/downY` and `env.input.pressed` on the Kindle
  input object so touch consumers can reason about down/release geometry.
- Change interactive release classification to match Android's intent: fast
  movement is a swipe, slow deliberate movement is a drag, small displacement
  remains tap/hold.
- Add synthetic `--drag x1,y1:x2,y2` plus `BERRRY_OS_DRAG=x1,y1:x2,y2` for
  host and Kindle smokes.
- Expand child-render coordinate translation so embedded widgets receive
  touch down coordinates and drag coordinates in child-local space.
- Host smoke now verifies child-local drag active/end frames; Kindle USBNet
  smoke verifies the persistent extension accepts and reports synthetic drag.

M16: Berrry PTY Terminal and terminal keyboard.

- Add a Kindle/Linux `forkpty()` bridge inside `berrry-js-runner.c` and expose
  Android-style terminal calls to JS: `env.termStart`, `termWrite`,
  `termPaste`, `termKey`, `termCtrl`, `termGetLines`, `termResize`,
  `termScroll`, `termAlive`, `termKill`, `termConsumeOpenUrl`, and
  `termConsumeBell`.
- Keep terminal state native-side and heap-allocate the terminal buffers. The
  first implementation briefly embedded all terminal grids/history in `Runner`
  and overflowed the Kindle runner stack before QuickJS initialized; moving
  the buffers to heap fixed the ARM device regression.
- Add bounded PTY shutdown: stop/restart signals the PTY process group and
  reaps with nonblocking waits so shell cleanup cannot hang the host smoke or
  KUAL/USBNet restart path.
- Reuse the Android `app.terminal@full()` JS UI on Kindle. The app starts
  `/mnt/us/extensions/berrry-os/bin/berrry-alpine-shell` when present and
  otherwise falls back to Kindle `/bin/sh`.
- Add direct `terminal` targets to KUAL, USBNet install, USBNet control, and
  state import paths.
- Extend `input.keyboard@medium()` with the shared OS keyboard layout: Esc and
  Tab are packed into the QWERTY rows, Shift and Ctrl are sticky modifiers,
  Shift+Backspace emits Delete, and the bottom-row joystick emits terminal arrow
  keys from drag direction. Terminal requests this as OS-level chrome with
  `env.showKeyboard('terminal')`; the keyboard remains a reusable JS widget,
  not a per-app private keyboard.
- Status: host smoke passed on 2026-08-04 with route restore/back, child
  state, keymap, drag, Notes Escape, Terminal PTY startup, Terminal keyboard,
  swipe, Home drag, and renderer API audit. Kindle PW5 smoke passed with
  `clock-app`, live `terminal`, `term_start id=0 ok=1 shell=/bin/sh`, and a
  keyboard-open Terminal frame with `hit_zones=43 dropped=0`.
- Remaining Terminal gaps: the ANSI parser is minimal, deterministic command
  output smoke is still needed, scrollback persistence is not implemented, and
  Alpine/Node/Codex userland is planned in `docs/kindle-alpine-codex.md`.

M17: Batched JS input policy hook.

- Add optional `module.exports.onInput(events, env) -> bool`. It receives input
  events before render, owns state changes and side effects, and returns `true`
  only when the runner should render a new frame.
- Kindle batches queued touch/key events into one `events[]` call before
  rendering. If a foreground widget exports `onInput`, the runner does not fall
  back to render-time input dispatch for that widget.
- Android now exposes the same hook from `jsc_bridge.c`/`main.c`. The Android
  bridge currently sends one native event per `events[]` call, but the JS API is
  already batch-shaped for later coalescing.
- Port `app.terminal@full()` to `onInput` so OS-level keyboard taps, terminal
  writes, tab/page swipes, modal chips, and back/menu controls are handled
  outside `render()`.
- Remaining input-policy gaps: move more promoted apps off render-time input,
  add explicit smokes for `onInput` widgets on Android and Kindle, and preserve
  press-feedback visuals when a renderer clears the input pulse before drawing.

M18: registered appmgr booklet prototype.

- Add `hosts/kindle/booklet/src/com/berrry/os/booklet/BerrryBooklet.java`, an
  experimental headless Kindle booklet that launches Berrry Home, Terminal, or
  Codex through the persistent extension control script.
- Add `hosts/kindle/build-berrry-booklet.sh`; it compiles against the Kindle
  framework jar (`kaf.jar`) when present locally, or imports it over USBNet.
- Package `BerrryBooklet.jar` into the persistent extension bundle so the
  Kindle appreg row can point at `/mnt/us/extensions/berrry-os/bin/`.
- Add `hosts/kindle/install-berrry-booklet-usbnet.sh`; it installs the
  extension, registers `com.berrry.os.booklet` in `/var/local/appreg.db`, and
  writes `state/booklet-target.txt` before launching
  `app://com.berrry.os.booklet?target=...`.
- Add a runner-only `kill` action to `berrry-os-control.sh` for booklet
  stop/destroy callbacks. Normal raw-fb `stop` still performs saved-surface
  recovery.
- Add bounded USBNet connect timeouts to SSH/SCP helpers so disconnected
  installs fail quickly instead of hanging for minutes.
- Add a KUAL-style privileged launcher path inside the booklet:
  `/var/local/mkk/su -s /bin/ash -c /tmp/berrry-booklet-*.sh`.
- Stop and unload any already-loaded `com.berrry.os.booklet` instance during
  install so appmgr cannot keep running a stale Java class after the jar changes.
- Add Kindle runner mono font support. `ctx.setFont(size, "mono")` now selects a
  separate `mono_font` face and the host smoke verifies equal-width mono
  measurement.
- Add `hosts/kindle/smoke-berrry-booklet-usbnet.sh`; it verifies appmgr Home,
  appmgr stop, Terminal, mono font selection, and input grab over USBNet.
- Status: local booklet build, extension packaging, shell syntax checks, host
  smokes, on-device appreg registration, Home launch, Terminal launch, appmgr
  stop/return, and booklet smoke passed on 2026-08-04. The AWT UI prototype
  failed on device because `java.awt.Label` is absent; the current wrapper is
  headless. Codex and longer repeated watchdog smokes are still pending before
  promotion.

M19: terminal keyboard modes and JS hot reload.

- Fix the `onInput` terminal path so OS keyboard control hits still reach the
  keyboard overlay render. The foreground app receives the batched `kbd:*`
  event first, then the runner replays that keyboard hit only for
  `input.keyboard@medium()`. This restores `123`/`ABC`, Shift, and Ctrl visual
  state in Terminal without falling back to legacy render-time input in the
  foreground app.
- Extend the host smoke matrix so Terminal opens the OS keyboard, taps
  `kbd:symbols`, verifies the symbol-layer hit-zone count, then taps
  `kbd:abc` and verifies the text layer returns.
- Add default-on interactive JS hot reload to `berrry-js-runner.c`. It polls
  staged `.js` files once per second, saves state/routes, frees the full
  QuickJS context and CommonJS/path caches, reloads stdlib plus the active
  route, calls `init()`, and renders a fresh frame. It does not restart the
  runner process or destroy native PTYs.
- Status: host smoke passed on 2026-08-04. ARM hard-float static runner build
  passed. The updated extension was installed on the PW5 and Terminal was
  restarted as runner PID `26532`. Touching
  `apps/system/terminal@full/_inline_widgets.js` on-device logged
  `hot_reload changed`, re-required Terminal dependencies, restored
  `app.terminal@full()`, rendered `hot_reload_frame=1`, and kept PID `26532`
  running.

M21: Android platform-API parity for everything the Kindle can actually do.

Reviewed the whole Android `jsc_bridge.c` env/ctx surface against the Kindle
runner. Already at parity before this pass: all 22 `ctx.*` drawing calls
(including `fillTextRotated` and `blitLuma`), `env.state/cache/cacheShared/
scratch`, `env.render/renderIcon`, `env.navigate/back/close`, `env.timer/
timeout/cancelTimers`, all ten `env.fs.*` calls, all thirteen `env.term*`
calls, `env.hitZone`, `env.input` (Kindle adds swipe `dx/dy`), and
`env.showKeyboard/hideKeyboard`.

Implemented in this pass (Kindle has the underlying capability):

- `env.http(url, opts, cb)` — async, backed by the device's `/usr/bin/curl`
  child process. Status comes from a `-w` marker appended after the body;
  the reply object is `{status, body, json, error}`, same as Android. Request
  fds join the interactive `poll()` set, so a completion wakes the loop and
  repaints; one-shot renders settle in-flight requests (15s cap) and repaint
  once. Up to 8 concurrent requests; `capabilities.network` now reports
  whether curl was found instead of hardcoding false.
- `env.image / imageInfo / imageLuma / imagePixels` — stb_image (PNG, JPEG,
  BMP, GIF), same return shapes as Android including the `{width, height,
  format, data}` typed-array result. `env.image` fits to the box preserving
  aspect and centers, like `image_draw`.
- Dithering parity for `ctx.blitLuma` and `env.image`: the Kindle blit used to
  ignore the options object entirely. Ported Android's 8x8 Bayer (with
  power-of-two level normalization) and Atkinson error diffusion; option keys
  `dither` and `levels`/`ditherLevels`/`grayLevels` match.
- `env.clipboard.get/set` — file-backed (`state/clipboard.txt`), since the
  Kindle has no system clipboard; enough for copy/paste between Berrry apps.
- `env.spec` — was missing entirely; now set at load and threaded through
  every route swap.
- `env.system.battery` — was hardcoded to 100; now read from sysfs
  `power_supply/*/capacity`.

Deliberately not implemented (no capability on the device, `capabilities.*`
already reports false): `env.web.*` (25 calls, needs a WebView), `env.jni.*`
(23 calls) and `content.*` providers (need a JVM), and everything the JS
providers reach through JNI — audio, camera, GPS, telephony, SMS, haptics.
`env.consumeAlarmFire` is also skipped: there is no wake-alarm API to back it.

- Status: host smoke passed on 2026-08-04 with a new `platform-api` case
  asserting spec, clipboard round-trip, image info/luma/rgba, a missing-file
  null, and a successful dithered draw. ARM cross build passed. Device
  verification of the new bindings is pending — the PW5 usbnet link dropped
  after the runner was installed.

M20: event-driven hot reload watch.

- Replace the once-per-second `.js` mtime scan with `inotify` watches over the
  staged module root (and the stdlib directory when it sits outside the root),
  added to the interactive `poll()` set next to evdev and the PTY masters. The
  mask is `IN_CLOSE_WRITE|IN_CREATE|IN_DELETE|IN_MOVED_TO|IN_MOVED_FROM|
  IN_MOVE_SELF|IN_DELETE_SELF|IN_ATTRIB`; `IN_ATTRIB` is required because a bare
  `touch` on an existing file emits nothing else.
- Drop events whose name is not a `.js` file, so the per-frame state sidecar
  writes, reports, and the live log inside the extension root cost nothing.
  Directory-level events set a re-arm flag instead, and the watch set is rebuilt
  after a reload or a layout change.
- Debounce ~120 ms after the first event so a multi-file deploy collapses into
  one reload, then confirm with the existing mtime scan before tearing down
  QuickJS. Reload still only runs at an idle loop boundary.
- Fall back to the old polling loop when inotify is unavailable, when
  `inotify_add_watch` fails partway through the tree (a partial watch set would
  silently miss edits), or on `--hot-reload-poll` / `BERRRY_HOT_RELOAD_POLL=1`.
  `--hot-reload-ms` now only affects the fallback path.
- Status: host smoke passed on 2026-08-04. ARM cross build passed. Installed on
  the PW5 and Terminal restarted as runner PID `27242`, which logged
  `hot_reload_watch=1 mode=inotify watches=201 interval_ms=0 files=195`.
  Touching `reports/nonjs-probe.txt` produced no reload; touching
  `apps/system/terminal@full/_inline_widgets.js` produced exactly one
  `hot_reload changed` -> `hot_reload ok` -> `hot_reload_frame=1` in 95 ms with
  PID `27242` still running.

Remaining plan, excluding explicit postponements:

```text
+----+----------------------+--------------------------------+--------------------------------+
| ID | Area                 | Work                           | Exit                           |
+----+----------------------+--------------------------------+--------------------------------+
| P1 | App data stores      | Define portable named stores,  | Notes/Todo/Settings/Games use  |
|    |                      | migrations, quotas, backup,    | app-owned stores instead of    |
|    |                      | export/import, and fs rules.   | ad hoc path conventions.       |
|    |                      | See kindle-design-needed.md.   |                                |
+----+----------------------+--------------------------------+--------------------------------+
| P2 | App enablement       | Sweep visible offline apps,    | Every visible Home app has     |
|    |                      | fix Kindle-only UI/runtime     | launch/back/state/input smoke  |
|    |                      | gaps, hide the rest by caps.   | coverage or is hidden.         |
+----+----------------------+--------------------------------+--------------------------------+
| P3 | Input polish         | Add scroll semantics, repeat   | Lists, games, sliders, and     |
|    |                      | behavior, edge cases,          | multi-step controls work by    |
|    |                      | and per-app gesture smokes.    | touch without accidental hits. |
+----+----------------------+--------------------------------+--------------------------------+
| P4 | OS keyboard          | Finish cursor movement,        | Text fields share one OS-level |
|    |                      | selection, field navigation,   | keyboard with reliable focus   |
|    |                      | repeats, and URL/search modes. | and dismissal.                 |
|    |                      | Terminal mode baseline exists. |                                |
+----+----------------------+--------------------------------+--------------------------------+
| P5 | Terminal userland    | Add Alpine image, Node/npm,    | Terminal enters a real Linux   |
|    |                      | ripgrep, shell wrapper,        | userland and can run dev tools |
|    |                      | command smokes, and agent path.| without KTerm.                 |
+----+----------------------+--------------------------------+--------------------------------+
| P6 | Lifecycle/recovery   | Harden start/stop/restart,     | Berrry can be killed, updated, |
|    |                      | watchdog, screen recovery,     | relaunched, and returned to    |
|    |                      | powerd, logs, and failures.    | Amazon without SSH surgery.    |
+----+----------------------+--------------------------------+--------------------------------+
| P7 | Packaging/update     | Version extension bundles,     | KUAL/USBNet installs are       |
|    |                      | rollback, changelog, state     | repeatable, reversible, and    |
|    |                      | preservation, and cleanup.     | preserve user state.           |
+----+----------------------+--------------------------------+--------------------------------+
| P8 | Test matrix          | Grow host + Kindle smokes for  | One host command plus one      |
|    |                      | each promoted app and runtime  | USBNet command guard the whole |
|    |                      | feature with perf thresholds.  | non-postponed port.            |
+----+----------------------+--------------------------------+--------------------------------+
```

Explicitly postponed and excluded from this plan:

```text
- Browser/WebKit/WebView/WPE.
- Android ContentResolver/content-provider parity.
- Android JNI/framework integration as a requirement for app completion.
- Hardware/services absent on this PW5: camera, phone, SMS, GPS, haptics,
  OpenGL, and Android media parity.
```

## Stop Conditions

Stop and reassess if:

- The model or firmware is outside the supported SpringBreak path.
- The jailbreak succeeds but scriptlets do not run.
- The device report shows no practical framebuffer or `eips` path.
- Native binaries cannot execute from `/mnt/us` and there is no acceptable
  install location.
- The only viable JS engine exceeds memory or toolchain constraints.
