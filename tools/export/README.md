# tools/export: the app closure, icons and capability scan

Shared by the Mac exporter (`docs/mac-berrry-os.md` §3, §6) and the Web
packager (`docs/web-berrry-os.md` §3). Node 24, no npm packages. The renders
use the Mac host runner (`hosts/kindle/artifacts/berrry-js-runner-host`,
built on first use by `hosts/kindle/build-berrry-js-runner.sh host`;
`BERRRY_RUNNER` picks another build). Temp dirs go to `$BERRRY_EXPORT_TMP`
(default the OS temp dir).

```
app-closure.mjs <spec> [--json] [--stage DIR]   files one app needs (static + dynamic)
verify-closure.mjs <spec...> [--all-widgets]    stage a copy, render repo vs copy, compare pixels
caps-scan.mjs <spec> [--json] [--flavor F]      capabilities -> plist keys, entitlements, web permissions
render-icon.sh <spec> <size...> [--out DIR]     icon.js -> PNGs through the engine
render-icon.sh <spec> --icns out.icns           macOS icon grid -> .iconset -> iconutil
render-icon.sh <spec> --web DIR [--name N]      favicons, PWA icons, manifest.webmanifest
lib/                                            the same as modules (import from an exporter)
```

## What an exporter calls

```
Mac (scripts/export-mac-app.sh)                 Web (scripts/export-web.sh)
------------------------------------------      ------------------------------------------
node tools/export/app-closure.mjs <spec> \      node tools/export/app-closure.mjs <spec> \
  --strict --stage Contents/Resources \           --strict --stage <out> --widgets-dir app \
  --out build/<name>.closure.json                 --out <out>/closure.json
  (exit 3 = fail the export)
node tools/export/caps-scan.mjs <spec> --json \ node tools/export/caps-scan.mjs <spec> --json
  --flavor diy|store   (exit 4 = flavor lacks     --flavor web
  a required capability)
tools/export/render-icon.sh <spec> \            tools/export/render-icon.sh <spec> --web <out>
  --icns Contents/Resources/AppIcon.icns          (+ paste icons-head.html into index.html)
```

`--stage DIR` writes `DIR/widgets/` (or `--widgets-dir`), `DIR/fonts/` (with a
`fallback.conf` naming exactly the staged fallback faces), `DIR/data/` (only
export.json `data` seeds) and `DIR/closure.json`. Point the runtime at
`--module-root DIR/widgets` and its fonts dir at `DIR/fonts`. Name, bundle
id, version, window, category and runtime for `Info.plist` /
`berrry-app.json` come from `closure.json` (`name`, `bundleId`, `version`,
`manifest.window`, ...). `--no-optional-fonts` leaves the symbol/emoji faces
out (about 3.4 MB).

`scripts/export-mac-app.sh` also takes:
- `--runtime APP`: use that runtime binary instead of building one.
- `--angle`: bundle ANGLE.
- `--include PATH`: extra closure roots; `app-closure.mjs` takes the same flag.
- `--app-json FILE`: fields merged into `berrry-app.json`.

`scripts/build-app.sh` drives all four from `release/apps/<id>.json`
(`app-manifest.mjs`; see `docs/standalone-apps.md`).

## Resolution rules (the engine's, ported)

`lib/engine-resolve.mjs` is a line-for-line port of `engine/modules.c`; change
both together. When the host runner gains `--resolve-spec`, the spec half can
defer to it.

- **Spec -> dir:** every `index.js`/`icon.js`/`link-params` under
  `apps/ widgets/ controls/ dev/`, keyed by `derive_spec(dir)`:
  `apps/<cat...>/<name>@<size>[+feat][__params]` -> `app.<name>@<size>[+feat](params)`,
  `widgets|controls/<cat>/<name>@..` -> `<cat>.<name>@..`, the `fixup_name`
  table (`home_launcher` -> `home.launcher`, `sms_convo` -> `sms.convo`, ...),
  `dev/` -> `app.` (`test.`/`tool.` for three names). Lookups are exact
  (`app.orrery@full()`); a literal without `()` is completed (the terminal
  does the same for inline specs), and a unique match on the part before `(`
  is accepted. Duplicate specs are warned about (the engine keeps the first
  in readdir order).
- **require(id), from the requiring file's dir:** `./` `../` `/` relative or
  absolute first (exact, `+.js`, `/index.js`); then `_android` special case
  -> `lib/_android.js`; then `<root>/id`, `<root>/lib/id`,
  `<root>/providers/id`; then (non-relative) `<dir>/id`. So the
  terminal's `require('./_intents.js')` lands in `lib/`.

## The closure

1. **Seed:** `lib/_stdlib.js`, `lib/_runtime.js`, every file in the root app
   dir (recursively, stopping at nested `x@size/` widget dirs; `export.json`
   and dotfiles are skipped), export.json `nav`, `inline` and `files`.
2. **Static scan** (`lib/jsscan.mjs`: a tokenizer, so comments do not count):
   `require(...)` literals, recursively; a non-literal require contributes
   every string literal inside its parens and a warning. Spec literals in
   `env.render` / `env.navigate` / `ui.widget` add the whole widget dir
   (navigates to another app are warned: "added to the closure");
   `env.renderIcon('x')` adds only that spec's `icon.js`. A first argument
   that is a file constant (`var X = '...'`, `X + '...'`) or an element of a
   constant string array (`FONTS[i]`) counts as a literal. Non-literal spec
   calls are listed under `notes` (cover them with `nav`/`inline`).
3. **Host widgets:** when a widget calls `env.showKeyboard` or
   `drawTextField`, the overlay keyboard `input.keyboard@medium()` (drawn by
   `engine/runtime.c` on hosts without a hardware keyboard) is added. A Mac
   export may `exclude` it.
4. **Dynamic pass** (`lib/dynamic.mjs`): the static closure is copied to a
   scratch dir and every widget in it is rendered from there by the host
   runner (fixed clock `BERRRY_KINDLE_FAKE_TIME`, empty data dir, fresh
   state). A `require missing: X from D` that is not an export.json exclusion
   is resolved against the repo with the rules above, added, and the pass
   repeats until nothing new appears (`dynamic.dynamicOnly`). JS the first
   frame never loaded is listed as `staticOnlyJs` (kept). Loads from outside
   the copy are listed in `outside`. With `BERRRY_TRACE_FILES` in the engine
   (being added), any module-root or data-root path the log names is also
   collected (`dataTraced`); without it only `require` loads are visible.
   `--strict` fails on an unexpected miss, a JS exception or a dynamic-only
   file.
5. **Fonts** (from `vibe/fonts`): Inter Regular + Bold always; Hack Regular +
   Bold when a closure file calls `setFont(.., 'mono')` (or export.json
   `fonts` has `mono`); the symbol fallback chain from `fallback.conf` (or
   the engine's default list when there is none), flagged `optional`; the
   16 MB CJK face only with `fonts: ["cjk"]`.
6. **Data paths:** `env.fs.*`, `env.fileExists`, `env.image*` calls with a
   statically known path are listed (`data[]`: op, path, kind `data` /
   `vibe-root` / `absolute`, whether it exists in `vibe/data`). They are
   information: nothing under `vibe/data` is bundled unless export.json
   `data` names it.

## export.json (optional, next to the app's index.js)

```json
{
  "name": "Berrry Agent",
  "bundleId": "com.berrry.agent",
  "version": "0.1",
  "root": "app.claude@full()",
  "nav": ["app.terminal@full()", "app.modal_host@full()"],
  "inline": ["app.ask@full", "app.pick@full", "app.citypick@full"],
  "exclude": ["providers/contacts", "lib/_android.js", "app.browser@full()"],
  "files": ["lib/_md.js"],
  "capabilities": ["pty", "terminal"],
  "fonts": ["mono", "symbols"],
  "data": ["synthwave/soundfont.sf2"],
  "runtime": "diy",
  "category": "public.app-category.developer-tools",
  "window": { "w": 900, "h": 1000, "minW": 480, "minH": 600 }
}
```

| key | meaning |
| --- | --- |
| `name` | display name. Default: the launcher tile label, else the dir name |
| `bundleId` | Default `com.berrry.app.<dirname>` |
| `version` | marketing version; the build number is the exporter's (git rev count) |
| `root` | root spec, if not the app this file sits in |
| `nav` | specs the app navigates to that the scan cannot see (computed specs). Added with their own closure. At runtime a navigate outside `root ∪ nav ∪ inline` is refused |
| `inline` | specs rendered by spec strings that arrive at runtime (terminal berrry boxes, modal host). `()` optional |
| `exclude` | module-root paths (a file, a dir, or a path without `.js`) or specs. Excluded files are not added or scanned; a `require` of one is the expected `require missing` (the module gets `undefined`); an excluded spec is not added even when navigated to |
| `files` | extra module-root files or dirs (scanned if JS) |
| `capabilities` | capability keys the app requires beyond the launcher's `requires` |
| `fonts` | font groups: `mono`, `symbols`, `emoji`, `cjk` (`ui` is always in) |
| `data` | seed files for the data dir, relative to `vibe/data` (or the repo); staged to `DIR/data/` |
| `window`, `category`, `runtime`, `services`, `description` | passed through for the platform exporter (`runtime`: `diy`/`store`) |

Unknown keys are warned about; keys starting with `_` are ignored (comments).
Examples in the tree: `apps/system/claude@full/export.json`,
`apps/time/orrery@full/export.json`.

## closure.json

```
spec, requested, entry, dir, icon, moduleRoot, fontsDir, manifest, manifestPath,
name, bundleId, version, launcher {label, section, requires},
widgets[]   {spec, dir, why: root|nav|inline|render|navigate|icon|host, from, iconOnly}
files[]     {path (module-root relative), why, from, bytes, sha256}
fonts[]     {file, src, bytes, why, optional}
data[]      {op, path, kind, exists, from}       dataSeed[] {path, src}
excluded[]  {path, spec?, why, from}
mentions[]  spec literals that are not followed (not in a render/navigate call)
caps        {requires[], uses{key:[evidence]}, checks{..}, libUses{..}, libChecks{..}}
uses        {http, gl, audio, mic, camera, location, contacts, calendar, pty, jni, webview, mono}
warnings[], notes[], totals {files, bytes, fonts, fontBytes, optionalFonts, optionalFontBytes}
dynamic     {traceFiles, runs[], dynamicOnly[], staticOnlyJs[], missing[], outside[], dataTraced[]}
```

## Capabilities (`caps-scan.mjs`)

- `requires`: the launcher tile's `requires` (`home_launcher` `s.apps`) plus
  export.json `capabilities`. Hard.
- `uses`: the app's own files call the API (`env.http` -> network,
  `env.layers.gl`/`layerGL` -> appGl, `env.term*` -> pty/terminal,
  `env.microphone` -> audioCapture, ...) or require a layer-4 lib or provider
  (`_mic`, `_tone`, `location`, `contacts`, ...).
- `checks`: the app's own files feature-detect it (`hostSupports`,
  `hasJni`, `env.capabilities.x`): it degrades without it, so no permission
  is requested up front.
- `libUses`/`libChecks`: the same seen only inside shared `lib/` or
  `providers` modules. Hints: `_android.js` touches many APIs; the app
  may call one function.

`caps-scan` maps `requires` + `uses` to Mac `Info.plist` usage strings,
sandbox entitlements and bundled pieces (ANGLE for appGl), and to web
permissions/APIs. `--flavor diy|store|web` exits 4 if a required key cannot
work there (pty/terminal need the DIY runtime).

## Icons

`icon.js` is drawn by the engine: a scratch widget calls
`env.renderIcon('<spec>()', {...})` under the host runner (`--color`,
`BERRRY_PAPER=0`). Each size is rendered directly, so small sizes get the
stroke widths `icon.js` computes for them. Mac: the art inside an
824/1024 white rounded rect (radius 185) with a transparent margin, sizes
16-1024 into `AppIcon.iconset`, then `iconutil -c icns`. (Assets.car via
`xcrun actool` is the Mac exporter's step.) Web: `favicon-16/32.png`,
`apple-touch-icon.png` (180), `icon-192/512.png`, `icon-maskable-512.png`
(art inside the 80% safe zone), `manifest.webmanifest`, `icons-head.html`.

## Copy-and-render check

`verify-closure.mjs <spec...> [--all-widgets] [--out DIR]` stages the closure
like an exporter, renders each widget from the repo and from the copy with
the same runner, clock and font files, and requires identical pixels. Repo
and copy renders, logs and the staged tree are kept under `--out`.

Limits: one frame, no input, empty data dir. A deeper screen (reached by
taps) can still need a file the first frame never loads; drive it with
runner flags (`--hit-seq`) or list it in export.json. Network apps (weather)
render live data, so two runs straddling a data update can differ.
