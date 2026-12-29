# lib/objc: native iOS services ported to JS over env.objc

Each file re-implements one native service of the iOS host in JS on top of
`env.objc` (hosts/ios/ObjcBridge.m, docs/ios-berrry-os.md "env.objc") and
returns an object with the same methods and results as the `env.*` object the
libs used. A lib switches by replacing `env.X` with `require('objc/X').get(env)`
(null where there is no `env.objc`: store builds, standalone apps, every other
host). `app.objcbench@full()` (os/dev/objcbench@full) times both paths.

## Which libs use them

| Port | Used by | When |
|---|---|---|
| light | `lib/_light.js` (torch, brightness: `app.flashlight@full`) | `Objc.portsOn(env)` |
| haptics | `lib/_android.js` `vibrate`, `vibratePattern`, `stopVibrate` (clock alarm, timers) | `Objc.portsOn(env)` |
| clipboard | nothing: 29 call sites use `env.clipboard` directly, no single lib | - |
| contacts | nothing yet (`providers/contacts` keeps `env.contacts`) | - |
| calendar | nothing yet (`providers/calendar` keeps `env.calendar`) | - |

`Objc.portsOn(env)` (lib/_objc.js) is true when `env.capabilities.objc` is
true (the DIY iOS build) and the kill switch is not set. Android, the Kindle,
store builds and standalone apps have no `capabilities.objc` and keep their
old path unchanged. If `get(env)` throws, the lib logs it once and uses the
native object for the rest of the context.

Kill switch, either of:

- `env.cacheShared('objcPorts', false)`: until the app process restarts (a hot
  reload keeps it). `true` or `null` turns the ports back on.
- `"objcPorts": false` in `data/settings.json` (Documents/data on iOS): kept
  across restarts, re-read once a second. app.settings rewrites that file from
  its own settings object, so set it again after changing a setting there.

Flipping it while the torch is on leaves the torch with the side that turned
it on: the other one does not know. Turn the light off first.

## Lines of code

Native = the .h + .m, plus the glue lines in hosts/ios/NativeServices.m (NS) and
hosts/ios/Runtime.m (RT) that exist only for that service. "code" = non-blank,
non-comment lines. Counted on branch ipad-deploy, 2026-12-29, after the bridge
gained answering blocks, CF handles, constants and raw results.

| Feature | Native .h + .m | Native glue | Native total (code) | JS port total (code) |
|---|---|---|---|---|
| light | 12 + 103 | 15 | 130 (125) | light.js 130 (97) |
| haptics | 8 + 77 | 14 | 99 (98) | haptics.js 92 (64) |
| contacts | 5 + 90 | 42, 19 of them DEBUG test fixture | 137 (136) | contacts.js 146 (109) |
| calendar | 6 + 145 | 48, 29 of them DEBUG test fixture | 199 (192) | calendar.js 164 (124) |
| clipboard | - | 6 | 6 (6) | clipboard.js 30 (14) |
| shared | - | - | - | _common.js 70 (41) |
| total | 446 | 125 | 571 (557) | 632 (449) |

The ports also use lib/_objc.js (114 lines, 72 code; `constant`,
`constantNumber`, `portsOn`, `errorText`), the kernel's `frameService` (lib/
_runtime.js, about 20 lines) for light's per-frame reset, and the bridge itself
(hosts/ios/ObjcBridge.m: 723 lines / 643 code before this round, 950 / 817
after).

The glue lines, by file and line number:

- light: NS 14 (import), 57 (property), 538-543 (`light.*` dispatch), 556
  (`frame.stop` reset); RT 163 (`note_service`), 1696-1699 (`env.light`),
  1779 (`flashlight` capability).
- haptics: NS 12, 54, 346-352 (`haptics.*`); RT 1692-1695 (`env.haptics`), 1765
  (capability).
- contacts: NS 1 (`<Contacts/Contacts.h>`, used only by `contacts.status`), 15, 61,
  66 (fixture property), 316-334 (`contacts.*` requests; 317-330 fixture),
  430-442 (`contacts.status`; 432-435 fixture); RT 1720-1724 (`env.contacts`),
  1781 (capability).
- calendar: NS 16, 62, 67-68 (fixture properties), 287-315 (`calendar.*`
  requests; 288-311 fixture), 417-424 (`timezone`, `revision`; 419-421
  fixture); RT 1725-1730 (`env.calendar`), 1782 (capability).
- clipboard: NS 603-604; RT 1660-1663 (`env.clipboard`). The Mac host has 4 more
  (RT 1611-1614) that a port does not replace (no bridge on the Mac).

Not counted for any feature: the shared `native_call` / `native_request` /
`call_native` machinery in Runtime.m (JSON in and out, the main-thread hop, the
promise plumbing), which every native service uses.

## What each port does not cover

- All: exported constants (`AVMediaTypeVideo`, `CNLabelHome`,
  `EKEventStoreChangedNotification`, `CHHapticTimeImmediate`,
  `AVCaptureMaxAvailableTorchLevel`, the notification names) are read with
  `env.objc.constant` / `constantNumber`; the header values are only the
  fallback for an older bridge. Enum values stay numbers. The capability keys
  (`haptics`, `flashlight`, `contactsProvider`, `calendarProvider`) are still
  set by Runtime.m. The DEBUG test fixtures (`BERRRY_CONTACTS_FIXTURE`,
  `BERRRY_CALENDAR_FIXTURE`) are not ported. Port state lives in the JS
  context, so a hot reload starts a new one (light keeps its ownership in
  `env.cacheShared`; notification observers are pinned and replaced, not
  leaked).
- light: resets the way native does: the kernel's `frameService`
  (lib/_runtime.js) stops it at the end of a frame in which no widget called
  `status`/`torch`/`brightness` after a frame that did (native: Runtime.m
  `note_service` + `frame.stop`), plus on backgrounding and `reset()`. One
  difference: a call from `onInput` counts for the next frame (native forgets
  it at the frame start). Uses `UIScreen.mainScreen`, not the canvas window's
  screen (the same screen on an iPad without an external display).
- haptics: complete. Engine work runs on the JS thread; native ran it on main.
- contacts: the same walk as native: `enumerateContactsWithFetchRequest:
  error:usingBlock:` with `CNContactSortOrderUserDefault`, a `v@^B` block
  that stops at the limit, and the name filter through `-[NSString
  rangeOfString:options:]` on a `callRaw` NSString. It depends on
  CNContactStore calling the block on the calling thread (it does; objctest
  checks the same mechanism with NSArray). If it ever called it elsewhere,
  the rows would arrive after list() resolved and list() would return [] (the
  bridge logs "a v@^B block ran off the JS thread"). Work runs on the JS
  thread; native used a background queue, so a big address book blocks
  rendering while list() runs (about 5 bridge calls per contact).
- calendar: `color` comes from `EKCalendar.CGColor` through `env.objc.color`,
  in extended sRGB like `getRed:green:blue:alpha:`. A component below 0
  (wide-gamut colors) is clamped to 0 where native's `(uint32_t)` cast of a
  negative double is undefined. All-day date conversion uses JS `Date` local
  time where native used `NSTimeZone.defaultTimeZone` (the same zone unless
  the app changes the default). Work runs on the JS thread, where native used
  a serial queue. `revision()` restarts at 0 after a hot reload (native kept
  counting), which only causes one extra refetch.
- clipboard: complete. It adds `hasStrings()` and `changeCount()`, which read
  without the paste prompt. Not wired in: widgets call `env.clipboard`
  directly.

## The benchmark

Run `app.objcbench@full()` (DIY iOS build). Results are in
`data/objcbench.json`, one row per call:
`{name, group, native_us, bridge_us, ratio, n, n_native, n_bridge, note}`,
where `ratio = bridge_us / native_us`.

Every native `env.*` call converts its arguments to JSON, `dispatch_sync`s to
main and converts the result back to JSON. `h.call` stays on the JS thread and
`h.main` hops to main, so the `(main)` rows show the cost of that hop.

Rows are timed with `performance.now()` (sub-microsecond, installed by the
engine on every host). With an older engine that lacks it the bench falls back
to `Date.now` in ms and repeats rounds of 200 calls until at least 50 ms have
passed; a "first" row then reads `<1000` when it took under 1 ms. New rows time
`callRaw`, `constant`, a 10-element enumeration through a `v@Q^B` block and a
10-element sort through a `q@@` comparator.
