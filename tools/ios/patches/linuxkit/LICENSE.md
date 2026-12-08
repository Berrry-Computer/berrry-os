# License of this directory: GPL-3.0-or-later

This is the one GPL-licensed directory in the Berrry OS repository. Everything
else is MIT (see `LICENSE` at the repository root).

The files here are changes to, and glue for,
[ios-linuxkit](https://github.com/rcarmo/ios-linuxkit) (an iSH fork, GPLv3
with parts GPLv2; its `LICENSE.IOS` waives only the App Store conflict). They
are licensed like their base, under the GNU General Public License version 3
or later:

- `0001-agy-ldapr-exit-hwcap.patch`: LDAPR, guest exit status, exit hang, lock
  starvation, opt-in `ISH_HWCAP`, Darwin `posix_spawn` fix.
- `0002-asbestos-timer-exit-after-chain.patch`: the timer exit that chained
  blocks leave at cycle % 1024 was lost, so a looping thread never dropped the
  mem read lock and mmap waited forever (with 0001's writer wait: hang -> 0.13 s).
- `berrry_linuxkit.c`: boots the linuxkit kernel inside the Berrry app and
  runs guest commands on Berrry terminal jobs.

They are used only by the optional GPL build flavor (`BERRRY_LINUXKIT=1`,
`scripts/build-ios.sh`), which links linuxkit into the app as
`LinuxkitEmbedded.framework`. That build, as a whole, is distributed under the
GPL; the source is this repository at the built commit plus ios-linuxkit at
the revision pinned in `tools/ios/fetch-linuxkit.sh`. The default build
contains no linuxkit code and stays MIT.
