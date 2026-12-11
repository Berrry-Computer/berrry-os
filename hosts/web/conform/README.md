# hosts/web/conform: conformance formats (pinned)

The design is [docs/web-conformance.md](../../docs/web-conformance.md). This
file fixes the formats both runners use: `tools/conform/run-c.sh` (the C
engine, the oracle) and `tools/conform/run-web.mjs` (the web host). When the
two need to change a format, change it here first.

```
  hosts/web/conform/
    cases/*.timeline.json   the timelines (one case each; name = file name
                            without .timeline.json)
    cases/fixtures/<name>/  "fixture": data/ (VIBE_DATA) + fakes.json
    caps/web.json           the capability profile both sides run with
    not-on-web.json         manifest paths the web host does not implement
    known-diffs.json        accepted differences, each with why + until
  docs/api/manifest.json    tier 0 source of truth (api-manifest.sh --update)
  tools/conform/
    run-c.sh                timelines -> out/c/<case>/
    diff.mjs                out A vs out B, tier by tier, HTML report
    test-diff.sh            the tooling tested on itself (determinism,
                            one perturbation per tier)
    api-manifest.sh         docs/api/manifest.json (--update / --check)
    c-api-scan.mjs          static list of native functions in the C sources
    determinism_prelude.js  Date + Math.random for a run (both hosts)
    trace_format.js         one calls.jsonl line (both hosts)
    gen-conform-header.mjs  embeds the two .js files in engine/conform_js.h
```

## Running

```
tools/conform/run-c.sh hosts/web/conform/cases --out build/conform/out/c
node tools/conform/run-web.mjs hosts/web/conform/cases --out build/conform/out/web
node tools/conform/diff.mjs build/conform/out/c build/conform/out/web \
     --html build/conform/report.html
tools/conform/test-diff.sh               # tooling self-test, ~5 s
tools/conform/api-manifest.sh --check    # manifest matches the engine
```

`diff.mjs A B` exits 0 when tiers 0-5 pass (or are known); pixels (tier 6)
are reported and gate only with `--gate-pixels`. Other flags: `--case glob`,
`--known file`, `--not-on-web file`, `--quiet`, `--today YYYY-MM-DD`,
`--cases dir` (where the timelines' `expect` blocks are read; default
`hosts/web/conform/cases`).

## Timeline (`v: 1`)

```
{
  "v": 1,                                    required
  "spec": "app.canvas@full",                 required (or "widget": "dev/x@full",
                                             a directory under the JS root)
  "about": "free text",
  "params": {},                              env.params of the route top
  "geometry": {"w": 600, "h": 800, "dpi": 160, "scale": 1.0},   scale optional
  "cadence": "ink",                          "ink" | "vsync" (layer cadence)
  "platform": "web",                         env.system.platform (default "web" under
                                             the web caps profile, else the host's)
  "panel": "eink",                           "eink" (default: the Kindle host's
                                             panel, whatever the cadence) | "lcd"
  "caps": "web",                             profile name under caps/, an inline
                                             object, or "host" (the host's own)
  "seed": 1,                                 Math.random seed
  "clock": {"start": 1780000000000, "dt": 16},  epoch ms at t=0; step ms
  "state": {"page": 2} | "fixtures/x.json",  the route top's env.state
  "fixture": "weather",                      cases/fixtures/weather/{data/,fakes.json}
  "fakes": "fixtures/x-fakes.json",          fake env.jni (testbed fixtures shape)
  "cacheShared": {},
  "events": [ ... ],
  "compare": ["api","calls","zones","scene","state","errors","pixels"],
  "frames": "last",                          "last" | "each"
  "expect": {"state": {...}}                 what state.json must contain (a
                                             subset: objects match key by key);
                                             diff.mjs checks both sides and a
                                             miss fails T4 even when A == B
}
```

Defaults: geometry 600x800 dpi 160, cadence ink, caps "web", seed 1,
clock start 1780000000000 (2026-05-28 20:26:40 UTC) dt 16, frames last.
`compare` is informational for now; diff.mjs compares every tier whose file
exists on either side.

Events, in order; `t` is virtual ms since the run began and never goes back:

```
  {"t": 0}                                   advance only
  {"t": 100, "tap": "zone_id"}               tap a hit zone by id (retained layer
                                             hits included)
  {"t": 100, "tapAt": [x, y]}                tap at a point
  {"t": 100, "key": "Escape"}                DOM key names: Escape Enter Backspace
                                             Tab ArrowLeft/Right/Up/Down PageUp
                                             PageDown Home End Delete Back " ";
                                             anything else is one character
  {"t": 100, "swipe": "left"}                left|right|up|down, from 3/4 to 1/4
                                             of the screen through the middle
  {"t": 100, "drag": [x1,y1,x2,y2], "steps": 8, "dragEnd": true}
                                             steps samples (default 8), one clock
                                             step apart; dragEnd (default true)
                                             lifts at x2,y2
  {"t": 100, "settle": true, "settleMax": 5000}
                                             one step (a due timer fires in
                                             it), then step until no render is
                                             queued and the layers are idle, at
                                             most settleMax ms (default 5000)
```

`gesture` (from dev/testbed_runner@full) is not supported yet.

### How a run is played (both hosts must do exactly this)

```
  clock    virtual; t=0 before any JS is evaluated. Date.now(), new Date(),
           env.system.time, timers and layer animation all read it.
  open     mark "open", render frame 1 (init runs inside it), one step's
           host work at t=0
  event i  step the clock by dt up to t (the last step may be shorter); at
           each step: drain jobs, pump http, tick services, render if a
           render is queued or env.timer/env.timeout is due, composite a
           layer frame if one is due. Then mark "e<i>", apply the event,
           re-arm the timer from now, and do one more step's host work
           without moving the clock.
  end      mark "end"; frame.png is the last composited frame (no extra
           render); state.json is read now
```

The timer is re-armed (next fire = now + interval) after every frame a
timeline renders and after every event, as the interactive loop does.

### Determinism

Both hosts install `tools/conform/determinism_prelude.js` before the stdlib
with `globalThis.__berrryConform = {seed, start}` and
`globalThis.__berrryClockMs()` (virtual ms since t=0). The time zone is UTC
(C: `TZ=UTC`; web: CDP `Emulation.setTimezoneOverride`). Fonts are
`testbed/fonts` (full files). No live network: the web profile has
`network: false`.

C switches (env vars, host-neutral, off by default; engine/trace.c):
`BERRRY_CONFORM=1` (+ `BERRRY_CONFORM_SEED`, `BERRRY_CONFORM_START`),
`BERRRY_TRACE_CALLS=path`, `BERRRY_DUMP_ZONES=path`,
`BERRRY_DUMP_SCENE=path`, `BERRRY_TRACE_FILES=1|path`. Under `BERRRY_CONFORM`
env.fs answers only what a browser host can answer too (engine/fs.c): listings
in name order, a directory as `size 0, mtime 0`, a written file's mtime from
the virtual clock, and writes land under `--data-root` (the timeline runner
always passes a fresh `work/data`, so a run never writes into the repo).
`BERRRY_CONFORM_PLATFORM` sets `env.system.platform` (timeline `platform`). Host runner flags:
`--timeline file.json`, `--caps file.json`; `BERRRY_TIMELINE_FRAMES=dir`
(PNG per event when `frames` is `each`) and `BERRRY_TIMELINE_STATE=path`.

## Out dir: `out/<side>/<case>/`

```
  api.json      tier 0: dev/apidump@full at the case's geometry and caps
  calls.jsonl   tier 1
  zones.json    tier 2
  scene.json    tier 3
  state.json    tier 4
  errors.json   tier 5
  frame.png     tier 6: last frame at raster size (w x h)
  frames/eNNN.png   after event NNN, when "frames": "each" (not diffed yet)
  log.txt       the side's own log (not diffed)
  work/         side-private scratch (not diffed)
```

### api.json

The line dev/apidump@full logs after `APIDUMP `:

```
  {"v":1,
   "paths":  {"ctx.arc":"fn/5", "env.w":"number", "env.fs":"object", ...},
   "caps":   {...env.capabilities} | null,
   "values": {"env.w":600, "env.h":800, "env.screen":{...},
              "env.metrics":{...}, "PAD":20, "GAP":8, "RULE":2, "FONT":{...}}}
```

Paths: own property names of ctx and env, sorted, to depth 3
(`env.layers.gl.repeat`). Kinds: `fn/<length>`, `object`, `number`,
`string`, `boolean`, `array`, `null`, `undefined`. Names starting with `_`
are left out; `env.state`, `env.params`, `env.input` are listed but not
walked; `env.capabilities` is in `caps`. The web host runs the same widget.
diff.mjs T0 fails on: a path missing in B (unless it, or a parent, is in
not-on-web.json), a path extra in B, a kind/arity difference, any caps or
values difference.

### calls.jsonl

One line per ctx/env call, written when the call returns (so a nested
call's line comes before its parent's), formatted by
`tools/conform/trace_format.js` `__berrryTraceLine`:

```
  {"f":1,"i":4,"d":0,"fn":"ctx.fillText","a":["Layer test",20,20],"r":{"$":"u"}}
  {"f":1,"i":9,"d":0,"fn":"env.fs.read","a":["x.json"],"x":"message"}   threw
  {"f":1,"mark":"e0"}                                                    event mark
```

- `f` JS frame number: 1 is the first render; it counts every `render_frame`
  of the route top (children render inside their parent's frame).
- `i` call sequence number at entry, from 1, over the run; `d` nesting depth
  (a ctx call inside `env.render`'s child is `d:1`).
- `fn` the path from the widget's objects. Traced: every function present on
  ctx and env when the engine builds them (the `fn/*` paths of api.json
  except `env.ui.*`, which `_stdlib.js` defines in JS). Calls the engine
  makes for its own overlay keyboard are not traced.
- `a` args, `r` return value. Values JSON cannot hold are tagged:
  `{"$":"u"}` undefined, `{"$":"n","v":"NaN"|"Infinity"|"-Infinity"}`,
  `{"$":"fn"}`, `{"$":"<TypedArrayName>"|"ArrayBuffer","n":len,"h":fnv1a32}`,
  `{"$":"date","v":ms}`, `{"$":"error","m":msg}`, arrays and objects over
  64 items `{"$":"array"|"object","n":count,"h":hash}`, `{"$":"deep"}`
  past depth 6, `{"$":"cycle"}`, `{"$":"bigint","v":"..."}`.
- Mark lines `{"f":N,"mark":"open"|"e<i>"|"end"}` are compared like calls,
  so the frame counts per event must agree.

### zones.json, scene.json

A JSON array, one record per line. After each JS frame a record is written
only when it differs from the previous one; a mark resets that, so the
first frame after a mark always writes. Marks are the same records as in
calls.jsonl.

```
  zones.json  {"f":1,"focus":"<owner>"|null,
               "zones":[{"id":"lt_step","x":440,"y":20,"w":140,"h":72,"owner":"..."}]}
  scene.json  {"f":1,"layers":[{"key":"lt:a","owner":"","hit":"lt_card_0","z":0,
               "x":300,"y":400,"w":160,"h":160,"ax":0.5,"ay":0.5,
               "m":[16 floats, only when not identity],"o":1,
               "clip":[x,y,w,h],"parent":"<key>","radius":8,
               "fill":"#rrggbbaa","border":"#rrggbbaa","label":"A","font":22,
               "tex":{"w":160,"h":160,"v":0}}]}
```

Zones are in screen pixels, in registration order. Layers are in paint
order (z, then creation). `x`,`y` are the presented position of the anchor
point, `w`,`h` the bounds; optional keys are absent when unset (`hit`,
`m`, `clip`, `parent`, `radius`, `fill`, `border`, `label`/`font`, `tex`).

### state.json

```
  {"state":       {...},                     the route top's env.state
   "children":    {"<spec>|<params json>": {...}},   embedded children's state
                                             (the overlay keyboard excluded)
   "cacheShared": {...},
   "route":       {"version":1,"active":{"spec":"app.x@full()","params":{}},"stack":[]},
   "files":       {"written":["notes.json", ...]}}   env.fs write args, sorted
```

### errors.json

A JSON array of JS error messages (C: `JS exception: <msg>` lines in the
log; `require missing` / `cannot find module`). Any entry on either side
fails tier 5.

## Normalization (diff.mjs only)

Floats rounded to 1e-3, `-0` to `0`, hex color strings lowercased to
`#rrggbb` (`#rgb` expanded; an `ff` alpha dropped), object keys compared
sorted. Pixels: `|A-B| > 64` of 255 in gray (25% fuzz) counts a pixel; a
case fails above 5% of pixels or when an 8x8 block has ink (8+ pixels
below 96) on one side and only paper (none below 160) on the other.

## known-diffs.json

```
  [{"case": "app.orrery@full*", "tier": "pixels",
    "why": "Canvas2D antialiases arcs; engine is aliased by default",
    "until": "2027-02-01"}]
```

`case` is a glob over case names; `tier` one of api calls zones scene state
errors pixels. An entry without `why`/`until`, or past `until`, fails the
run.
