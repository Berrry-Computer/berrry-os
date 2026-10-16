# Widget Composition: Params as Identity

How Berrry OS gets multi-instance widgets with one small bridge change:
**different params = different instance.**

## The one change

Today `env.render(spec, {x, y, w, h, params})` always maps to the same
singleton per spec. The params are passed through but don't affect identity.

New rule: **the instance key is `(spec, params)`**. Same spec + same params =
same instance. Different params = different instance. No params = singleton,
same as today.

```js
// singleton -- no params, same as today
env.render('display.clock@small', {x: 10, y: 10, w: 200, h: 80})

// two independent instances -- different params, different state
env.render('display.weather@small', {x: 10, y: 10, w: 200, h: 80,
  params: {city: 'NYC'}})
env.render('display.weather@small', {x: 300, y: 10, w: 200, h: 80,
  params: {city: 'SF'}})

// browser tabs -- tabId is just a param
env.render('view.browser.page', {params: {tabId: 't1'}, ...})
env.render('view.browser.page', {params: {tabId: 't2'}, ...})
```

No new API concept. `params` already exists. The bridge just starts using
it as part of the lookup key.

## Params are identity, state is mutable

This is the one design rule:

- **Params** = "which thing" -- the city, the tab id, the note id, the file
  path. Stable. Set by the caller. Changing params = different instance.
- **State** = "what's inside the thing" -- scroll position, cursor, undo
  history, cached content. Mutable. Owned by the widget. Persisted per
  instance.

If you want to change something without creating a new instance (units F->C,
theme, zoom level), put it in state, not params. If it identifies *which*
thing you're looking at, it's a param.

```
params: {city: 'NYC'}           <-- identity: which city
state:  {units: 'F', scrollY: 0}  <-- mutable: how to display it
```

Every distinct param *value* is a new instance and a new state file, so never
put a per-keystroke or per-frame value (a search query, a clock) in params.
Proposal to separate identity from props: `docs/instance-keys.md`.

## State paths

```
no params    ->  state/{spec}.json                  (today, unchanged)
with params  ->  state/{spec}/{params_hash}.json    (new)
```

The hash is deterministic (sorted keys, JSON-serialized, then hashed). The
widget doesn't need to know or care about the path -- `env.state` works the
same either way.

## Composition is recursive

Any widget can embed any widget. Nesting is unlimited because each embedded
widget is just another `(spec, params)` entry in a flat pool:

```
app.map@full()
  |
  +-- env.render('display.weather@small', {params: {city: 'NYC'}, ...})
  |     weather widget embedded in map
  |
  +-- env.render('view.place', {params: {placeId: 'cafe-123'}, ...})
        |
        +-- env.render('display.rating@tiny', {params: {placeId: 'cafe-123'}, ...})
        |
        +-- env.render('view.photo', {params: {photoId: 'photo-7'}, ...})
```

Instances inside instances. The pool is flat -- `(spec, params_hash)` pairs,
not a tree. The bridge doesn't track parent/child. Each widget sees local
coordinates and its own state regardless of depth.

## Typical patterns

### Browser: container + per-tab pages

```js
// app.browser@full() -- singleton (no params), owns tab chrome
render(ctx, env) {
  var s = env.state    // {tabs: [{id, title}], activeIdx}
  drawTabBar(ctx, env, s.tabs, s.activeIdx)
  if (s.tabs.length > 0) {
    var tab = s.tabs[s.activeIdx]
    env.render('view.browser.page', {
      params: {tabId: tab.id},
      x: 0, y: TAB_H, w: env.w, h: env.h - TAB_H,
    })
  }
}

// view.browser.page -- instance per tab
render(ctx, env) {
  // env.params.tabId tells us which tab we are
  // env.state is per-tab: {url, scrollY, history}
  // doesn't know about other tabs or chrome
}
```

### Weather embedded in map

```js
// app.map@full()
render(ctx, env) {
  drawMap(ctx, env)
  env.render('display.weather@small', {
    params: {city: env.state.currentCity},
    x: 380, y: 10, w: 200, h: 80,
  })
}
```

### Notes: list + per-note editor

```js
// app.notes@full()
render(ctx, env) {
  var s = env.state    // {notes: [{id, title}], activeId}
  if (s.activeId) {
    env.render('view.notes.entry', {
      params: {noteId: s.activeId},
      x: 0, y: 0, w: env.w, h: env.h,
    })
  } else {
    drawNoteList(ctx, env, s.notes)
  }
}
```

### Live tiles on launcher

```js
// display.home.launcher@full()
render(ctx, env) {
  // embed today's journal as a tile -- view.notes.entry doesn't
  // care that it's not inside app.notes
  env.render('view.notes.entry', {
    params: {noteId: 'journal-' + today()},
    x: 10, y: 400, w: 280, h: 200,
  })
}
```

## Container/instance state split

When a widget manages instances of another widget:

| In the container's state | In the instance's state |
|---|---|
| List of instance params (ids, metadata) | Content / data of one instance |
| Which instance is active | Cursor, scroll, selection |
| Workspace UI: tab bar, search | Per-instance undo history |
| Recently closed list | The instance's actual contents |

Browser example:

```
app.browser state =                  view.browser.page state =
{                                    {  (per tabId)
  tabs: [                              url: 'https://...',
    {id:'t1', title:'Vibe'},           scrollY: 480,
    {id:'t2', title:'GH'},            history: [...],
  ],                                   forms: {...}
  activeIdx: 0,                      }
  bookmarks: [...]
}                                    file: state/view.browser.page/{hash}.json
file: state/app.browser@full().json
```

## Lifecycle

```
  render w/ params  ->  key = (spec, hash(params))
                        find in pool
                        miss -> load state/{spec}/{hash}.json
                        call init() if first access
                        render

  close instance    ->  container calls env.close(spec, params)
                        bridge: destroy(), flush, free slot, unlink json

  pool full         ->  evict oldest non-active (LRU)
                        flush state to disk first
                        next access reloads from disk

  hot reload        ->  destroy all
                        reinit JS
                        containers reload own state (has param lists)
                        instances lazily recreated on next render
```

## What the bridge needs (~150 LOC)

```
1. find_widget(spec, params_hash)
   null hash -> singleton (today's code path)
   non-null  -> instance

2. State path
   no params  -> state/{spec}.json
   params     -> state/{spec}/{hash}.json
   ~5 lines in state_save / state_load.

3. env.render reads opts.params for keying
   Hashes params, passes to find_widget.
   Sets env.params on the child (already happens today).

4. env.close(spec, params)
   find -> destroy -> flush -> free slot -> unlink state file.

5. LRU eviction
   last_access timestamp per WidgetData entry.
   When pool full, evict oldest non-active, flush first.

6. (orthogonal) env.scratch(key)
   Per-widget in-memory map. Dies on hot reload.
   For press feedback, modal toggles, blink phase.
```

## What's unchanged

- **No-params widgets** -- every existing widget unchanged. Zero breakage.
- **Controls** (`drawButton`, `scrollList`) -- same stdlib functions.
- **`env.fs` / `env.http` / `env.input`** -- untouched.
- **Hot reload** -- same destroy-all-then-reinit.
- **Nav stack** -- same 8-deep stack.
- **`env.render` without params** -- exact same singleton behavior.
- **`env.params`** -- already exists, already passed through. The only change
  is that it also affects which instance you get.

## Payoff

```
                  TODAY                AFTER
                  -----                -----
  browser tabs    1                    N
  notes open      1                    N
  terminals       1                    N
  email drafts    1                    N
  weather in map  impossible           just env.render w/ params
  live tiles      impossible           embed anything anywhere
  nested widgets  1 level              unlimited

  THE RULE:  same params = same instance
             diff params = diff instance
             no params   = singleton (today)
```

## What this is *not*

- **Not React.** No hooks, reconciliation, callback trees. Widgets stay pure
  render functions.
- **Not a tree.** State pool is flat: `(spec, params_hash)`. Nesting happens
  in render calls, not in the state model.
- **Not a focus model.** Input goes to whichever widget is currently rendering.
- **Not a rewrite.** Additive. `params` already exists. The bridge just starts
  using it as part of the lookup key.
- **Not a new concept.** No `id`, no `type: 'document'`, no special
  declarations. Just: params are identity.
