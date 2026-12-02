# Web host conformance (design)

Status: W0's C side is built (November 2026): the engine switches
(`engine/trace.c`), the host runner's `--timeline`/`--caps`, `run-c.sh`,
`diff.mjs`, `dev/apidump@full`, `docs/api/manifest.json`. The formats are
pinned in [hosts/web/conform/README.md](../hosts/web/conform/README.md); where this doc
and that file differ, the README wins. Companion to
[web-berrry-os.md](web-berrry-os.md).

The web host reimplements the engine's ctx/env API in JS. The last time the
repo had two implementations of that API (the Android JavaScriptCore stack:
`main.c` + `jsc_bridge.c` + `renderer.c`), they drifted until the second was
deleted in October 2026. The browser testbed drifted the same way: it
implements 13 of the engine's 52 ctx functions and loads stdlib from a path
that no longer exists [verified, `testbed/index.html`]. This doc is how the
web host is kept equal to the C engine, mechanically, on every change.

Tags: **[verified]** = measured here, November 2026; **[inferred]** =
reasoning, not tested.

## TL;DR

```
          timeline.json (state, fixtures, input, virtual clock, seeded random)
                 |                                 |
     run-c.sh: C engine = oracle         run-web.mjs: JS host in headless Chrome
     (regenerated every run,             (no deps, drives the installed Chrome)
      no conformance goldens in git)
                 +------------> diff.mjs <---------+
                                   |  first divergence + HTML contact sheet
   +-------------------------------+--------------------------------------+
   | T0 API manifest   docs/api/manifest.json vs the web host      GATE   |
   | T1 call trace     ctx/env calls, args + returns, normalized   GATE   |
   | T2 hit zones      ids + rects                                 GATE   |
   | T3 layer scene    cards, z, opacity, targets after settle     GATE   |
   | T4 state          env.state, route stack, files written       GATE   |
   | T5 JS errors      none allowed                                GATE   |
   | T6 pixels         tolerance; fails only above 5% / missing    report |
   +----------------------------------------------------------------------+
   corpus   portable apps x 600x800 / 1084x2412 / 1236x1648 x INK / VSYNC (~300 runs)
   fuzz     test-layer-model.sh random ops replayed on the JS layer model
   rule     engine API change -> web host or not-on-web.json in the same commit
            (check-api-touch.sh); known diffs need a reason and an expiry date
```

## The principle: differential testing, the C engine is the oracle

```
              timeline.json  (state, params, fixtures, events, clock, seed)
                    |
        +-----------+------------+
        v                        v
   C engine                  web host
   host runner (Mac)         headless Chrome
   tools/conform/run-c.sh    tools/conform/run-web.mjs
        |                        |
        v                        v
   out/c/<case>/             out/web/<case>/
     api.json  calls.jsonl  zones.json  scene.json  state.json  frame.png
        \                        /
         +----> tools/conform/diff.mjs ----> pass / first divergence
```

- The reference is computed live from the current C engine, not stored.
  Both sides run the same timeline from the same commit, so there are no
  conformance goldens in git to update or bloat.
- The comparison is semantic first (what the widget asked for), pixels
  last (how it looked).
- Every difference is either fixed or listed, with a reason, in a file
  that is reviewed like code.

## What is compared, and what gates

Cheapest and most robust first. Tiers 0-5 gate; tier 6 reports.

```
  tier  artifact      what it catches                           gate
  ----  ------------  ----------------------------------------  ---------
  0     api.json      missing / extra / wrong-arity functions,   exact
                      properties, env.screen + stdlib constants
                      per geometry
  1     calls.jsonl   every ctx and env call the widget made,    exact after
                      with args and return values, per frame     normalizing
  2     zones.json    hit zones after each frame: id, rect,      exact
                      owner
  3     scene.json    layer scene after settle: cards, rects,    exact (floats
                      matrix, z, opacity, clip, parent, version  to 1e-3)
  4     state.json    env.state of every instance, cacheShared,  exact
                      route stack, files written, after the run
  5     log.txt       JS exceptions, "require missing"           none allowed
  6     frame.png     pixels                                     report;
                                                                 fail > 5%
```

Why the call trace is the backbone. A layout is a function of the widget
JS and the values the host returns (`measureText`, `env.w/h`, `env.screen`,
time, random, state, http). With those equal, the call stream must be equal,
and the first differing line points at the cause: "frame 3, call 1287:
`fillText('Weather', 212, 40)` vs `('Weather', 213, 40)`; 3 calls earlier
`measureText('Weather')` returned 92 vs 93". Pixels can only say "something
near the top is off".

It is achievable for text, which is the hard part: the same TTFs as
webfonts at the engine's size rule gave the engine's `measureText` width in
115 of 115 samples in headless Chrome 158 (Latin, accents, symbol and emoji
fallback faces; sizes 14-48) [verified; web-berrry-os.md, "Text and
fonts"].

Normalization before diffing (in `diff.mjs`, nowhere else):

- numbers: ints as is; floats rounded to 1e-3;
- colors: canonical `#rrggbb` (the engine accepts several spellings);
- typed arrays: length + FNV-1a hash, not contents;
- functions passed as args (layer paint callbacks): `<fn>`;
- calls whose results the widget cannot observe and that only one side
  makes are never traced (the engine's own overlay-keyboard drawing is C,
  not a ctx call, so it never shows in the trace; it is covered by pixels).

Pixels (tier 6): both PNGs at raster size; `magick compare -metric AE
-fuzz 25%` [magick verified installed] counts pixels off by more than
the fuzz. Text antialiasing and path antialiasing (the engine is aliased by
default, Canvas2D is not) differ by design, so pixels never gate exactly. A
case fails only above 5% of pixels or when an 8x8 block flips from ink to
paper (a missing element). The report shows C | web | diff side by side.

## Tier 0: the API manifest

### Source of truth: `docs/api/manifest.json`

Generated from the C engine, committed, reviewed. It lists every path on
the objects a widget gets (`ctx.*`, `env.*`, `env.layers.*`, `env.fs.*`,
`env.midi.*`, `env.system.*`, `env.screen.*`, ...) with its kind
(`fn/<arity>`, `object`, `number`, `string`, `boolean`, `array`), plus the
values of `env.screen`, `env.metrics` and the stdlib constants (`PAD`,
`GAP`, `RULE`, `FONT`, which `apply_stdlib_scale` rewrites per density) for
each conformance geometry.

How it is generated: by introspecting the live objects, not by grepping C.
A portable widget, `dev/apidump@full`, walks `ctx` and `env` with
`Object.getOwnPropertyNames` (depth 3) and prints one JSON line. Prototyped
in the scratchpad and run on the host runner: **52 ctx functions, 200 env
functions, 349 env leaves** [verified]. As built (`dev/apidump@full`, `_` members and
the data objects state/params/input left out): 237 paths, 52 ctx and 113
env functions at 600x800 [verified, `docs/api/manifest.json`]. The
manifest's `hooks` lists what only the static scan sees (`env.touches`,
`env.termExecute`, `env.keepalive`, Android `pcm.*`, iOS `text.*`). Introspection sees what the widget
sees, including members installed by `_stdlib.js` and `_runtime.js`, and
the same widget runs unchanged on the web host, Android and iOS (via
`vibe-data`), so it doubles as a host-drift matrix across all four.

A static scan backs it up: `tools/conform/c-api-scan.mjs` lists every name
in `JS_SetPropertyStr(..., "name", JS_NewCFunction...)` sites in
`engine/*.c` (95 `JS_NewCFunction*` sites [verified]). A name the scan
finds but the dump does not is a member installed only under a host hook
(`env.touches`, `env.termExecute`, `env.keepalive`); the manifest records
it with the hook that installs it.

### `hosts/web/conform/not-on-web.json`

Every manifest path the web host does not implement, with the capability
that says so:

```
  {
    "env.termStart":      {"cap": "pty"},
    "env.termWrite":      {"cap": "pty"},
    "env.midi":           {"cap": "midiSynth", "until": "W9 audio"},
    "env.jni":            {"cap": "androidJni"},
    "env.layers.upload":  {"reason": "GLES worker texture path; web uses paint", "issue": "..."}
  }
```

### Checks (`tools/conform/api-check.mjs`, gate)

```
  missing    in manifest, not on web, not in not-on-web.json      FAIL
  extra      on web, not in manifest                              FAIL
  arity      fn/<n> differs                                       FAIL
  stale      in not-on-web.json but implemented on web            FAIL
  honesty    a not-on-web entry whose cap is true on web          FAIL
             a cap true on web whose API paths are missing        FAIL
  values     env.screen / metrics / stdlib constants differ       FAIL
             per geometry
  manifest   docs/api/manifest.json differs from a fresh dump     FAIL
             of the current engine (someone changed the engine
             without regenerating it)
```

`tools/conform/api-manifest.sh --update` regenerates the manifest; its diff
in review is the API change, stated explicitly.

## Determinism: what both hosts must hold equal

A trace is only comparable if the inputs are equal. The timeline fixes:

```
  clock      virtual epoch + steps: Date.now(), new Date(),
             env.system.time, timers fire on virtual time
  random     Math.random replaced by xorshift128+ seeded from the timeline
  geometry   w, h, dpi, ui_scale, safe area; same env.screen
  fonts      the same files (testbed/fonts), full, never subset
  caps       the same capability profile on both sides (below)
  data       --state, --fixture, --fakes, HTTP fixtures; no live network
  async      an http fixture answers on the next tick, not inline
```

One source file, `tools/conform/determinism_prelude.js`, implements the
clock and random overrides. The engine embeds it (generated header, the
same way `testbed/fake_jni_prelude.h` is embedded) and installs it when
`BERRRY_CONFORM=1`; the web host imports the same file. Host-neutral, so no
`#ifdef` in engine/.

Capability profile: apps branch on `env.capabilities`, and the host runner
reports `kindle` caps while the web reports `web` caps. Conformance runs
both sides with one profile from the timeline (`"caps": "web"` by default:
the web's computed set, forced on the C side with a `--caps file.json` flag
on the host runner). Honesty (that the web's real caps match its API) is
tier 0's job, separately.

## The timeline format

One format for the C runner, the browser runner and later the Mac host. It
extends the schema already used by `dev/testbed_runner@full`
(`testbed-run.json`: `spec`, `params`, `cacheShared`, `clock`, `events`
with `tap`/`tapAt`/`swipe`/`key`/`drag`/`gesture`) [verified, header of
that widget]:

```
  hosts/web/conform/cases/weather-tap-day.timeline.json
  {
    "v": 1,
    "spec": "app.weather@full",
    "params": {},
    "geometry": {"w": 600, "h": 800, "dpi": 160},
    "cadence": "ink",                      // or "vsync"
    "caps": "web",
    "seed": 7,
    "clock": {"start": 1780000000000, "dt": 16},
    "state": "fixtures/weather/state.json",
    "fixture": "weather",                  // data/ + http/ answers
    "cacheShared": {},
    "events": [
      {"t": 0},
      {"t": 100,  "tap": "day_2"},
      {"t": 400,  "drag": [500,400, 100,400], "steps": 8, "dragEnd": true},
      {"t": 900,  "key": "Escape"},
      {"t": 2600, "settle": true}          // run timers + layers until idle
    ],
    "compare": ["api","calls","zones","scene","state","pixels"],
    "frames": "each"                       // or "last"
  }
```

The C side maps it onto the host runner. Most of it already exists as
flags (`--state`, `--params`, `--cache-shared`, `--data-root`, `--fakes`,
`--hit`, `--hit-seq`, `--tap`, `--swipe`, `--drag`, `--drag-steps`,
`--hold`, `--press`, `--after-ms`, `--step-ms`, `--settle-ms`,
`--dump-zones`, `--w/--h/--dpi/--scale`, `--out-png`) [verified, option
list in `hosts/kindle/kindle.c`]. Built: the setup fields (geometry,
caps, state, params, fixture, cacheShared, seed, clock.start) become those
flags and env vars in `run-c.sh`, and the events are played by one
`--timeline file.json` flag in the host runner on the virtual clock
(mixed taps, keys, drags and timer waits in one run cannot be expressed as
the one-input-per-run flags). Added in implementation: `tapAt: [x,y]`,
`settleMax`, `widget` (a directory instead of a spec), `caps` as a profile
name, an inline object or `"host"`, and per-event marks in every stream
(`{"f":N,"mark":"e<i>"}`). Exact play order: hosts/web/conform/README.md, "How a
run is played".

## The two runners

### C: `tools/conform/run-c.sh <case|dir> --out out/c`

Builds `hosts/kindle/artifacts/berrry-js-runner-host` if any engine source
is newer (and regenerates `engine/conform_js.h` if stale), then per case
runs `dev/apidump@full` at the case's geometry/caps (api.json) and the
timeline with
`BERRRY_CONFORM=1 BERRRY_TRACE_CALLS=out/c/<case>/calls.jsonl
BERRRY_LAYER_CADENCE=<ink|vsync>`, the mapped flags, `--dump-zones`, a scene
dump and `--out-png`.

New engine switches it needs, all host-neutral (env vars read by the
engine, NULL/off by default):

```
  BERRRY_CONFORM=1          install determinism_prelude.js
  BERRRY_TRACE_CALLS=path   wrap every function on the ctx and env objects
                            (at make_ctx / make_env) with one generic
                            JS_NewCFunctionData trampoline that appends
                            {f, frame, name, args, ret} to path, then calls
                            the original; ~100 lines in a new engine/trace.c
  BERRRY_DUMP_SCENE=path    after each frame, write the layer scene from
                            the LayerEngine (cards, rects, matrix, z,
                            opacity, clip, parent, texture version) as JSON
  BERRRY_DUMP_ZONES=path    after each frame, hit zones + focus as JSON
                            (added: --dump-zones only prints text)
  BERRRY_TRACE_FILES=1      log env.fs reads/writes and image loads (shared
                            with the closure tool, web-berrry-os.md);
                            =path writes the JSONL there
```

As built: all in `engine/trace.c` (~500 lines with the scene/zone writers),
read once per process, each hook one branch when off; hooks in
`render_frame`, `load_js_app` and the two `fs.c` path resolvers. The
virtual clock is `g_berrry_vclock_ms` in `util.c` (`monotonic_ms()` returns
it while set); only a timeline turns it on, so `BERRRY_CONFORM=1` alone
never freezes a wall-clock wait. Traced functions are those present on ctx
and env when the engine builds them, which is every `fn/*` manifest path
except `env.ui.*` (stdlib JS). The output dir also has `errors.json`
(tier 5's input) and, with `"frames": "each"`, `frames/eNNN.png`.
`tools/conform/test-diff.sh` checks determinism (two runs byte-identical)
and that a perturbation of each tier fails at that tier.

### Web: `tools/conform/run-web.mjs <case|dir> --out out/web`

Node 24, no dependencies. It starts the installed Chrome headless with
remote debugging, opens `hosts/web/conform/runner.html` from a tiny local static
server, and talks the DevTools protocol over node's built-in `WebSocket`.
The page loads the web host plus the same `determinism_prelude.js`, wraps
ctx/env with the same trampoline shape in JS, runs the timeline, and
returns `{api, calls, zones, scene, state, log}` plus the stage as a PNG
(`Page.captureScreenshot` clipped to the stage, or `canvas.toDataURL` of a
flattened stage). One browser instance serves every case (a new page per
case).

What is installed here [verified, `which` / app folders, nothing installed]:

```
  node v24.21.0          yes (built-in fetch, WebSocket)
  Google Chrome 158      yes; --headless=new --dump-dom and --screenshot
                         work from the CLI
  WebGL2 in headless     yes with --use-angle=metal; no with
                         --use-angle=swiftshader --enable-unsafe-swiftshader
                         (on this Mac)
  Firefox, Safari        apps present; safaridriver present (needs
                         "Allow Remote Automation"); no geckodriver
  ImageMagick            yes (magick, compare)
  playwright/puppeteer   not installed (a puppeteer copy exists only inside
                         an unrelated build/wa-* checkout; do not use it)
  bun                    yes (not needed)
```

So the gate needs no installs on this Mac. A Linux CI runner would need
Chrome, and WebGL2 there would need SwiftShader or a GPU (to verify).
Playwright is optional, only for Firefox/WebKit reports.

### Diff: `tools/conform/diff.mjs out/c out/web [--html build/conform/report.html]`

Per case and tier: pass, or the first divergence with 5 lines of context
from both sides. Writes `build/conform/report.html` with a contact sheet
(C | web | diff heatmap) per case and the tier table. Applies
`hosts/web/conform/known-diffs.json`:

```
  [{"case": "app.orrery@full/*", "tier": "pixels",
    "why": "Canvas2D antialiases arcs; engine is aliased by default",
    "until": "2027-02-01"}]
```

An entry needs a reason; an entry past `until` fails the run, so the list
cannot only grow.

## Per-API micro-tests

Fixtures that pin one area each. Existing ones first [verified that they
exist]:

```
  fixture                      pins                              tiers
  ---------------------------  --------------------------------  ---------
  app.canvas@full              every ctx call, one page per       calls px
  (apps/tools/canvas@full)     group: 1 case per page
  dev/fonttest, dev/shaping,   text metrics, fallback faces,      calls px
  dev/glyphcompare             shaping
  dev/layertest@full           env.layers API, hits, damage,      scene
                               INK vs VSYNC, pages, nav slide     zones
  dev/layerparent@full         retained child under a host        scene
                               group (matrix, clip, taps)
  dev/uitree, dev/uipager      layout() reconciler, pager         scene calls
  dev/gesturetest(+ app.       one finger = one page change       state calls
  gesturetest@full)            (scripts/test-gestures.sh's
                               timeline, ported)
  dev/navtest, dev/owner_lock  nav depth 8, instance lifetime,    state
                               focus ownership
  dev/bubble_host/mid/leaf     claim / bubble / decline           state calls
  dev/fieldtest, keydebug      text fields, key text per          state calls
                               dispatch
  dev/testbed_runner@full      its own timelines run as-is        all
```

New, small, one file each under `dev/`:

```
  dev/apidump@full        tier 0 (prototype exists in the scratchpad)
  dev/conform_text@full   measureText corpus: strings x sizes x faces
                          (Inter R/B, Hack, fallback chain), maxWidth
                          ellipsis, align, baseline; prints a table, so a
                          text mismatch is one line, not a layout shift
  dev/conform_fs@full     env.fs sandbox rules, absolute vs relative,
                          readHead/readTail UTF-8 cuts, stat, readDirStat
  dev/conform_state@full  save debounce on virtual time, save before
                          destroy, params instances, env.close
  dev/conform_timers@full timer/timeout/cancel order on virtual time
```

Layer model, differential fuzz: `scripts/test-layer-model.sh` already
fuzzes the C model with random ops and checks damage-limited == full
redraw [verified, CLAUDE.md]. Add `--emit-ops file` to
`engine/layers/tests/layer_model_test.c` so it writes its op sequence and
the scene after each op. `tools/conform/layer-fuzz.mjs` replays the ops on
`hosts/web/host/layers.js` in node (the model has no DOM) and compares scenes
after every op. 10k ops per run, seeds from the CLI. This is the test that
decides whether the JS model is viable (web-berrry-os.md, section 1).

## The corpus

Every portable app x 3 geometries x 2 cadences:

```
  geometries  600x800 (MP01), 1084x2412 dpi 420 (A142), 1236x1648 dpi 300
              (Kindle)
  cadences    ink, vsync
  apps        apps whose requires the web profile meets; the list comes
              from the launcher's s.apps + requires, not a hand list;
              games one level deeper (apps/games/<sub>/<name>@full)
  timeline    per app: open, settle, then the app's own
              hosts/web/conform/cases/<app>.timeline.json if present (taps
              that reach its main screens), else a generic one: open,
              tap each of the first 3 zones, Back, settle
```

About 50 apps x 6 = ~300 runs [inferred count]. Host runner frames are
tens of ms; a reused headless Chrome page is well under a second per case,
so `--full` is a few minutes [inferred]. Two sizes of run:

```
  --quick   tier 0 + micro-tests + 10 apps at 600x800 ink     < 1 min
  --full    everything above                                  minutes
```

Goldens and git: conformance stores none (the C side is regenerated per
run). Outputs go to `build/conform/` (gitignored). The only committed
artifacts are text: `docs/api/manifest.json` (a few hundred lines),
timelines (`hosts/web/conform/cases/`), fixtures, `not-on-web.json`,
`known-diffs.json`. For "did the C
engine itself change?" a run can be compared with the previous run's
`build/conform/out/c` (`diff.mjs --against build/conform/prev/c`); keep the
last one locally, or as a CI artifact, never in git.

## Process rules

1. **An engine API change touches the web host in the same commit.**
   `tools/conform/check-api-touch.sh` (pre-commit and CI): if the staged
   diff adds or removes a `JS_SetPropertyStr`/`JS_NewCFunction*` name in
   `engine/*.c`, or an `env.<name> =` install in `lib/_stdlib.js` /
   `lib/_runtime.js`, then the commit must also touch `hosts/web/host/` or
   `hosts/web/conform/not-on-web.json`, and `docs/api/manifest.json`. Otherwise
   it fails with the list of names.
2. **The manifest is the API's single source of truth.** Regenerated by
   `api-manifest.sh --update`, checked stale in CI. CLAUDE.md's ctx/env
   lists can later be checked against it (every manifest function
   documented, nothing documented that does not exist).
3. **Capabilities are honest.** The web sets a capability true only if
   tier 0 finds its API (above). Adding to `not-on-web.json` requires a
   capability key or an issue link.
4. **No silent known-diffs.** Every entry has a reason and an `until` date.
5. **The C engine stays the oracle.** When the two disagree, the default
   assumption is the web host is wrong. A fix on the C side (a real engine
   bug the comparison found) goes in its own commit, and the Android/iOS
   hosts get the same fix by construction.
6. **CLAUDE.md gets one line** next to "Adding a ctx or env method in
   engine/ adds it on every host": "...and must be added to hosts/web/host or to
   hosts/web/conform/not-on-web.json with its capability; run
   `scripts/test-web-conformance.sh --quick`."

## CI wiring

The repo has no CI and no git hooks today (no `.github/workflows`, no
`core.hooksPath`) [verified]. So:

```
  scripts/test-web-conformance.sh [--quick|--full] [--only tier|case]
        the one entry point; exit 1 on any gating failure; writes
        build/conform/report.html and a summary to stdout
  scripts/hooks/pre-commit
        opt-in: git config core.hooksPath scripts/hooks
        runs check-api-touch.sh always; --quick when the commit touches
        engine/, lib/, web/ or a dev/conform_* fixture
  scripts/release.sh
        runs --full before tagging (next to its other prechecks)
  .github/workflows/web-conformance.yml   (when the repo gets CI)
        macos runner; build the host runner with
        hosts/kindle/build-berrry-js-runner.sh host; --full on PRs that
        touch engine/, lib/, web/, apps/; upload build/conform/ as an
        artifact; Chrome is on GitHub's macOS images [inferred]
```

Agents (Claude/Codex) run `--quick` before committing any change under
`engine/` or `web/`, the same way `tools/lint-render-input.sh` is run
before committing a widget.

## Known sources of divergence

Things the harness will find early, with the planned answer:

- **Microtask timing.** The browser drains promise jobs after every host
  callback; the engine drains at its `drain_jobs` points. An app that
  awaits inside `onInput` could see a different order. Answer: the web host
  runs widget calls from its own tick and the C side drains after each
  widget call in conform mode; if traces still differ, align the engine.
- **Path antialiasing.** Engine aliased by default, Canvas2D always AA.
  Pixels only; calls are equal. A known-diffs entry per affected app.
- **Integer coercion.** The engine truncates fractional args under
  identity (`js_int_arg`); Canvas2D takes floats. The web ctx must truncate
  the same way, or a 0.5 px shift becomes a different pixel row. Tier 1
  sees the args, tier 6 the result.
- **Gray reduction.** E-ink mode reduces colors at `setColor`; the web must
  use the engine's exact formula (copied from canvas.c, asserted by
  `app.canvas@full` pages run in e-ink mode).
- **Other browsers.** Only Chrome gates. Safari and Firefox runs (via
  safaridriver / Playwright later) are reported, mainly for text width.

## Milestones (folded into web-berrry-os.md, section 6)

```
  W0  manifest + apidump + timeline + run-c/run-web/diff + trace switch
      + determinism prelude. The web host has only what app.clock needs,
      and the report lists everything else as missing: the API gap is a
      number from day one.
  W1  dev/conform_text + app.canvas pages gate.
  W2  micro-tests for fs/state/timers/nav + 10 apps gate (--quick exists).
  W3  gesture timelines gate.
  W4  layer differential fuzz + layer fixtures gate.
  W8  full corpus, pre-commit hook, release precheck, CI workflow.
```
