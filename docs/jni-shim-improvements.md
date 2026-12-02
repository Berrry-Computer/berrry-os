# JNI Shim Improvements

Ergonomic + correctness gaps in `env.jni` (registered in
`hosts/android/jni/jni_bridge_qjs.c` now; line references below are to the old
JavaScriptCore `jni_bridge.c` this was written against). Companion to
`docs/jni-bridge-extensions.md`, which already covers proxy /
sync-call / ByteBuffer primitives. This doc is about DX and
real callsite bugs.

## Surface today

```
env.jni.findClass        getActivity / getService
        newObject        newArray / setElement
        call             getArrayLength / getArrayElement
        callStatic       readBuffer / writeBuffer
        callSync         createProxy
        callStaticSync
        getField / getStaticField
        release
```

All async calls are `function(err, result)` callbacks. Every
jobject return is a handle that JS must `release()` or leak.

## Real bugs hit at callsites

### 1. `newArray` length-vs-values mismatch

`newArray(type, length, cb)` (`jni_bridge.c:1257-1336`) takes
a length. Both call shapes appear in the codebase:

```
// lib/_android.js:26 — correct
env.jni.newArray('long', pattern.length, function(err, arr) {
  for (i=0; i<n; i++) env.jni.setElement(arr, i, vals[i], ..)
})

// lib/_content.js:40 — broken
env.jni.newArray('java/lang/String', columns, function ...)
//                                   ^^^^^^^ passes JS array;
//   C does (int)JSValueToNumber(array) → 0 → empty projection
```

Result: every `_content.query(...)` returns rows with no
columns. The contacts/sms/calllog providers all silently
return blank rows.

Fix: accept either `(type, length, cb)` or `(type, [vals],
cb)` in the C shim. When arg is array, allocate + populate
in one call. Eliminates N+1 round-trips per array.

### 2. Two `_content.js` files race the scan

```
lib/_content.js              -> spec "_content"  (impl)
data/providers/_content.js   -> spec "_content"  (stub)
```

Both files start with `_` so the lib branch of the old JSC runtime's
widget scanner (`widget.c:196`)
unconditionally appends a map entry. `find_path_for_spec`
returns first match, scan order is filesystem-defined. On
this device `data/` is scanned before `lib/`, so the stub
wins. Providers `require('./_content.js')` get the stub,
which `Promise.reject`'s every call.

Fix options:
- Detect duplicate specs in `widget_scan_init` and warn.
- Namespace lib by entity prefix: `lib._content` so leaf
  collisions can't happen.
- Just delete the provider-side stub (its 30 lines tell the
  reader the API is unimplemented when it isn't).

### 3. Resolver/cursor/uri handles leak on partial failure

`lib/_content.js:108-131` releases handles in the success
path of the `.then` chain. If the resolver-get rejects, the
URI handle from a parallel branch leaks. Pattern repeats in
every provider/helper.

Fix: handle arena per Promise chain (see Promise wrappers
below) that releases at chain end regardless of resolution.

## Callback pyramid pattern

Every multi-step JNI flow today looks like:

```
env.jni.getActivity (sync)
env.jni.call(activity, getContentResolver, .., (e, cr) =>
  env.jni.callStatic(Uri.parse, .., (e, u) =>
    env.jni.newArray(String, n, (e, p) =>
      [setElement loop wrapped in counter]
        env.jni.call(cr, query, .., (e, cur) =>
          [moveToNext loop with N×getString per row]
            env.jni.call(cur, close, ..)
            env.jni.release(cur); release(cr); release(u);)))
```

Concrete cases:
- `apps/media/gallery@full:11-44` — 5-deep nest for
  one directory walk (per directory, × N scan dirs).
- `apps/media/music@full:20-66` — same pattern, plus
  pending-counter bookkeeping at every level.
- `lib/_android.js:118-150` — clipboard read is 5 deep
  for `getPrimaryClip → getItemAt → coerceToText →
  toString`.
- `apps/system/sound@full:14-40` — counter-based fan-out
  over four stream queries.

Every one of these is the same shape. The shim should make
it disappear.

## Proposal: Promise variants + handle arena

Add a parallel async surface that returns Promises and
auto-releases handles:

```
env.jni.p.call(handle, name, sig, args)        -> Promise
env.jni.p.callStatic(cls, name, sig, args)     -> Promise
env.jni.p.newObject(cls, sig, args)            -> Promise
env.jni.p.getField / getStaticField            -> Promise
env.jni.p.newArray(type, lenOrVals)            -> Promise
env.jni.p.getArrayElement / getArrayLength     -> Promise
```

Each returned handle is registered in a frame-scoped
arena. When the outermost Promise settles, all arena
handles get released. Opt out with `env.jni.retain(h)` to
keep a handle alive across frames (e.g. `_player`,
`_audioManager`).

Effect on gallery scan:

```
async function scanDir(dir) {
  const f = await jp.newObject('java/io/File',
                                '(Ljava/lang/String;)V', [dir])
  const files = await jp.call(f, 'listFiles',
                               '()[Ljava/io/File;', [])
  const n = await jp.getArrayLength(files)
  const out = []
  for (let i=0; i<n; i++) {
    const fh = await jp.getArrayElement(files, i)
    const name = await jp.call(fh, 'getName',
                                '()Ljava/lang/String;', [])
    if (isImageFile(name)) {
      out.push({name,
        path: await jp.call(fh, 'getAbsolutePath', ..)})
    }
  }
  return out
}
```

5-deep nest → flat. Arena releases f / files / fh /
intermediate strings automatically.

Implementation hook: tag every returned handle with the
arena id from `asyncContext`. Settle handler walks arena +
calls `release` on each. The engine's microtask queue is already
wired (native QuickJS Promises, drained by the host after each
call; under JSC it was a Promise polyfill in `_stdlib.js`), so no new
queueing infra needed.

## High-value targeted helpers

These are repeated enough across the codebase that they
deserve direct methods (skip the Promise dance entirely):

### `env.jni.content.query(uri, columns, sel, args, sort)`
Replaces all of `lib/_content.js`. Native impl can iterate
the cursor in one pthread hop and marshal an array of
arrays back. Saves N×(round-trip per column) per row;
`sms.threads()` with 200 messages × 6 columns = 1200 round-
trips today → 1.

### `env.jni.content.insert/update/delete`
Provider-as-main-store needs writes. Currently impossible
because nobody writes ContentValues from JS. One-shot
helper that accepts an object → marshals to ContentValues.

### `env.jni.intent.view(url)` / `intent.dial(number)`
`lib/_android.js:openUrl` is 30 lines of nested calls for
one `Intent.ACTION_VIEW`. Same pattern repeats for
`tel:`, `sms:`, `mailto:`, `geo:`, `Intent.ACTION_SEND`.
Single helper taking `(action, uri, extras?)` covers it.

### `env.jni.listDir(path)`
The pattern in gallery/music/files is identical. Already
have `env.fs.readDirStat` for sandboxed paths; this is the
absolute-path version for places like `/sdcard/DCIM`.
Plain C — doesn't need JNI at all.

### `env.jni.systemService(name)` (cached)
Most widgets call `getSystemService('audio'/'wifi'/'camera')`
once at init and retain forever. Cache by service name in
the shim so repeated callers don't each pay a JNI call +
handle slot.

## Permission helpers

`lib/_android.js` has 4 near-identical permission shims
(location / camera / audio / + the runtime poll pattern).
The "Android delivers the result via
`onRequestPermissionsResult` which we don't observe" comment
appears 3 times. Worth wiring the activity callback to
the bridge and exposing:

```
env.jni.requestPermission(['CAMERA','RECORD_AUDIO'])
  -> Promise<{granted: boolean, results: {perm: bool}}>
```

Removes the polling pattern + four copy-pasted permission
shims.

## Ranking by value / cost

```
            value  cost  notes
            -----  ----  ------
newArray    HIGH   S     1-line C tweak,
 overload                fixes content.query
_content    HIGH   S     delete provider stub
 dedupe                  + rename lib namespace
Promise +   HIGH   M     biggest DX win, no
 arena                   new C primitives
                         needed (pure JS over
                         existing callbacks)
content.    HIGH   M     unblocks contacts as
 query in C              main store + 100x
                         faster cursor reads
intent.*    MED    S     wrapper, JS-only
listDir     MED    S     C helper, no JNI
systemSvc   LOW    S     micro-opt, cache
 cache                   adds complexity
perm async  MED    M     needs activity hook
```

Recommend tackling in order: newArray overload + `_content`
dedupe (one PR, fixes broken providers today) → Promise
arena (separate PR, JS-only) → `content.*` C impl + intent
helpers (third PR, performance + new-feature unlock).

## See also

- `docs/jni-bridge-extensions.md` — listener proxies,
  ByteBuffer, sync calls (Camera2 driver).
- `hosts/android/jni/jni_bridge_qjs.c` — current implementations (QuickJS port of `jni_bridge.c`).
- `lib/_android.js`, `lib/_content.js` — current pure-JS
  wrappers; these are the shape Promise variants should
  replace.
- `data/providers/{contacts,sms,calllog}/index.js` — the
  callers that break when `_content.query` returns nothing.
