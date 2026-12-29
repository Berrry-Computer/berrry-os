# lib/objc: native iOS services ported to JS over env.objc

Each file re-implements one native service of the iOS host in JS on top of
`env.objc` (hosts/ios/ObjcBridge.m, docs/ios-berrry-os.md "env.objc") and
returns an object with the same methods and results as the `env.*` object the
libs use today. Nothing uses them yet. A lib switches by replacing `env.X` with
`require('objc/X').get(env)` (null where there is no `env.objc`: store builds,
standalone apps, every other host). `app.objcbench@full()` (os/dev/objcbench@full)
times both paths.

## Lines of code

Native = the .h + .m, plus the glue lines in hosts/ios/NativeServices.m (NS) and
hosts/ios/Runtime.m (RT) that exist only for that service. "code" = non-blank,
non-comment lines. Counted on branch ipad-deploy, 2026-12-29.

| Feature | Native .h + .m | Native glue | Native total (code) | JS port total (code) |
|---|---|---|---|---|
| light | 12 + 103 | 15 | 130 (125) | light.js 118 (89) |
| haptics | 8 + 77 | 14 | 99 (98) | haptics.js 90 (63) |
| contacts | 5 + 90 | 42, 19 of them DEBUG test fixture | 137 (136) | contacts.js 160 (124) |
| calendar | 6 + 145 | 48, 29 of them DEBUG test fixture | 199 (192) | calendar.js 156 (119) |
| clipboard | - | 6 | 6 (6) | clipboard.js 30 (14) |
| shared | - | - | - | _common.js 59 (35) |
| total | 446 | 125 | 571 (557) | 613 (444) |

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

- All: constants such as `AVMediaTypeVideo`, `CNLabelHome` or
  `EKEventStoreChangedNotification` are hardcoded as their string values: the
  bridge cannot read an exported C constant. The capability keys (`haptics`,
  `flashlight`, `contactsProvider`, `calendarProvider`) are still set by
  Runtime.m. The DEBUG test fixtures (`BERRRY_CONTACTS_FIXTURE`,
  `BERRRY_CALENDAR_FIXTURE`) are not ported. Port state lives in the JS
  context, so a hot reload starts a new one (light keeps its ownership in
  `env.cacheShared`; notification observers are pinned and replaced, not
  leaked).
- light: no `frame.stop`. The native torch and brightness reset at the end of
  any frame in which no widget called `light.*`. JS cannot see that frame
  boundary, so the port resets only on backgrounding or `reset()`; a lib must
  call `reset()` from `destroy`. Uses `UIScreen.mainScreen`, not the canvas
  window's screen. Torch level: `AVCaptureMaxAvailableTorchLevel` is passed
  as FLT_MAX, with 1.0 as the fallback if that throws.
- haptics: complete. Engine work runs on the JS thread; native ran it on main.
- contacts: `enumerateContactsWithFetchRequest:error:usingBlock:` takes a
  `(CNContact *, BOOL *)` block, and the bridge has no such shape. The port
  fetches each container with `unifiedContactsMatchingPredicate:` and dedupes
  by identifier. It sorts by given/family name with `NSSortDescriptor`
  (`localizedCaseInsensitiveCompare:`), which approximates
  `CNContactSortOrderUserDefault`. Search folds case and diacritics in JS
  (NFD); native uses `rangeOfString:options:`, which the port cannot call
  because NSString results always arrive as JS strings and never as handles.
  Work runs on the JS thread; native used a background queue, so a big
  address book blocks rendering while list() runs.
- calendar: `color` is always `0xff000000`. `EKCalendar.CGColor` is a
  `CGColorRef`, which the bridge can neither return nor pass to
  `UIColor colorWithCGColor:`. All-day date conversion uses JS `Date` local
  time where native used `NSTimeZone.defaultTimeZone` (the same zone unless
  the app changes the default). Work runs on the JS thread, where native used
  a serial queue. `revision()` restarts at 0 after a hot reload (native kept
  counting), which only causes one extra refetch.
- clipboard: complete. It adds `hasStrings()` and `changeCount()`, which read
  without the paste prompt.

## The benchmark

Run `app.objcbench@full()` (DIY iOS build). Results are in
`data/objcbench.json`, one row per call:
`{name, group, native_us, bridge_us, ratio, n, n_native, n_bridge, note}`,
where `ratio = bridge_us / native_us`.

Every native `env.*` call converts its arguments to JSON, `dispatch_sync`s to
main and converts the result back to JSON. `h.call` stays on the JS thread and
`h.main` hops to main, so the `(main)` rows show the cost of that hop.

QuickJS on iOS has no `performance.now`, and `Date.now` is in ms, so a row
repeats rounds of 200 calls until at least 50 ms have passed. A "first" row is
a single call and reads `<1000` when it took under 1 ms.
