# Input & Event System

Status: **design**, plus a record of what exists today and what is measurably
broken about it. The proposal in "Target-addressed dispatch" is not built.

Companion to [gpu-layer-engine.md](../vibe/docs/gpu-layer-engine.md), which
specs the retained layer/animation engine and assumes an input model without
specifying one. This doc is that missing half. The two have to agree, because
the layer engine removes the thing today's input model is built on: a
full-tree `render()` on every frame.

## Today

Three pieces, in both runtimes (`tools/kindle/berrry-js-runner.c`,
`app/jni/jsc_bridge.c`).

**Hit zones.** A widget calls `env.hitZone(x, y, w, h, id)` while drawing.
The runtime stores `{x, y, w, h, id}` and nothing else —
`js_env_hit_zone` (runner `:3890`) opens with `(void)this_val;`, discarding the
widget. `hit_zone_at` (`:3869`) scans backwards, so the last zone registered
under the finger wins; since children register after their parents, that is an
implicit and correct z-order.

**The pulse.** One shared `env.input` object holds the current event. It is set
when input arrives and cleared afterwards, so a single tap isn't counted twice.
Widgets read it.

**`onInput(events, env)`.** When the top-of-nav-stack widget exports it, the
runtime calls it with the event batch and then clears `env.input` before
calling `render()` (runner `:7432`). That makes `render` draw-only, which is
the point of the conversion.

```
  tap ---> hit_zone_at() ---> "opt:1" ---> env.input.hit = "opt:1"
                                              |
                                    everyone who renders
                                    can read it and guess
                                    whether it was theirs
```

The design is location-in / string-out. Nothing addresses a widget.

## What that costs

Only the nav-stack widget gets `onInput` (runner `:8377`; Android
`jsc_call_on_input` -> `call_widget_on_input(..., top_level=1)`,
`jsc_bridge.c:3936`). `env.render` runs only the child's `render`
(`jsc_bridge.c:1479`). So:

| host | child | before Aug 2026 | after |
| --- | --- | --- | --- |
| no `onInput` | reads `env.input` in render | works | works |
| no `onInput` | all input in `onInput` | **dead** | works |
| has `onInput` | reads `env.input` in render | **dead** | dead |
| has `onInput` | all input in `onInput` | **dead** | dead |

Row 2 was `app.ask@full` and `app.pick@full` — the canonical modal and inline
children, i.e. the documented ask-the-user loop in
[inline-widgets.md](inline-widgets.md). Measured with a probe widget counting
its own handler calls: embedded `onInput` calls were 0 on a tap.

Rows 3 and 4 are why `app.modal_host@full` must not be converted: as a
converted host it would move every child from a working row to a dead one.
`app.terminal@full` is already converted and hosts inline widgets, so its
inline widgets are in row 3/4 today. **Open bug.**

### The shipped mitigation

`env.render` now dispatches a child's `onInput` before its `render`, when a
live pulse is present (runner `:5826`, guard `env_input_is_live` at `:5515`).
That fixes row 2 and is additive — row 1 still works. Verified: embedded
`onInput` calls 0 -> 1 on a tap, 0 on an input-free frame.

It is a **broadcast, not a dispatch**. Every embedded child with `onInput`
sees the same event and filters by matching the id string itself. Two children
using the same stdlib control therefore share an id:

```
   child 1: drawPageIndicator -> "_page_next"
   child 2: drawPageIndicator -> "_page_next"
   tap child 2's arrow  ->  both children page forward
```

Latent while a host renders one child; reachable from the terminal, which
renders several inline widgets at once. Not fixable by string matching.

### The host-side workaround, and why it isn't the answer

A converted host *can* serve both child kinds by stashing the event in
`onInput` and re-applying it with `applyInputEvent` during `render`. Measured,
one tap, hits counted per child:

```
  host style                child reading      child with
                            env.input          onInput only
  ------------------------------------------------------------
  no onInput (today)             1                  1
  onInput, naive                 0                  0
  onInput + re-arm               2                  2
  onInput + re-arm + consume     1                  1
```

The `2` is the trap: `applyInputEvent` leaves the pulse set, the runtime
renders again within the same input cycle, and both children fire twice. In
`ask@full` multi-select that is a select followed by a deselect — the tap
reads as dead. Six invariants have to hold (which event of the batch, deep
copy, stash survival, arm before any `env.render`, keep host chrome outside
the armed window, consume on *every* exit path including early returns). A
stdlib wrapper can absorb all six, but it is opt-in and its failure mode is
silence: nothing in the runtime knows a host had children at all.

## Target-addressed dispatch (proposed)

Add ownership and a composition stack; everything else follows.

```
 STATE

   widget_stack[]   pushed/popped in env.render = live composition chain
                    [modal_host, ask@full]

   HitZone { x,y,w,h, id, owner }      <- owner is the new field

   focus            one widget ref, or null
   focus_ring[]     focusable widgets in registration order (= tab order)

 TOUCH -- location decides

   tap(x,y) -> hit_zone_at() -> zone{ id:"opt:1", owner: ask@full }
                                     |
                                     | focus = zone.owner
                                     v
                                deliver(ask@full, ev)
                                     |
                        handled? stop : bubble to parent

 KEYS -- focus decides

   key/swipe -> deliver(focus || nav_top, ev) -> bubble up the chain
   nav_top unhandled + Escape|Back -> pop nav stack

 DELIVERY

   deliver(w, ev):
       w.onInput ? w.onInput([ev], env)
                 : arm env.input around THAT widget's render only
```

The load-bearing property is that the target is known **before any drawing**,
because zones and the widget stack persist from the previous frame. That is
what makes focus storable (you can only hold a reference to something you can
name), bubbling possible (you need a chain), and the legacy path safe (arm per
widget instead of per frame).

Note this resolves against the previous frame's zones, so a target can be
stale if layout moved. Not a new risk — `hit_zone_at` already scans last
frame's zones.

### Return-value semantics: the real migration cost

```
  today          return true  = "repaint me"
  bubbling wants return true  = "handled, stop here"
                 return false = "not mine, try my parent"
```

Not the same claim, and handled-but-nothing-changed is the common case. From
`app.paperciv@full`:

```js
return scrollListInput(env, { stateKey: 'techScroll' }).changed;
```

At the bottom of the list a swipe returns `false` meaning "nothing moved";
under bubbling that reads as "not mine" and the swipe is handled again by the
parent. Options: (a) boolean means handled, repaint whenever handled;
(b) return `{handled, render}`; (c) boolean plus an opt-in object form.

Recommend (a) — on e-ink a redundant repaint is cheap and rare, and it keeps
one meaning per return value. Cost is an audit of every converted widget for
`return false` after a state mutation; expect hits in the `scrollListInput` /
`pageListInput` pass-throughs and in no-op guards like `wordchain`'s.

That audit, not the C, is the bulk of the work.

## Fit with the layer engine

Two claims, in order: the layer engine *breaks* the current model, and it
*supplies* what the proposed one needs.

### Why it breaks the current model

Under [gpu-layer-engine.md](../vibe/docs/gpu-layer-engine.md) the two loops are
decoupled — JS sets targets on change, C interpolates every vsync, and only a
content change triggers a one-shot `render` for one layer.

```
  LOGICAL (JS)                 VISUAL (C, every vsync)
  ------------                 -----------------------
  state change                 advance anims
    -> layout(), set targets   write PRESENT
    -> commit           ====>  backend.draw
  nothing changed -> JS idle   JS never runs
```

So there may be **no full-tree render between one input and the next**. Every
mechanism above is phrased in terms of one:

```
  the global pulse        set env.input ... render ... clear
  arming around render    applyInputEvent, then draw
  env.render broadcast    dispatch while descending the tree
                          ^ requires the descent to happen at all
```

All three stop working. Dispatch must be resolvable from retained state.

### Why it supplies the fix

PRESENT already *is* that retained state. Its per-layer record holds exactly
what a hit test needs, maintained by C without JS:

```
  PRESENT record (24 f32, SoA)
      posX posY   boundsW boundsH   anchorX anchorY
      transform mat4    opacity    texId

  a hit test needs
      ...that. exactly that.
```

So the hit zone stops being something you declare and becomes a property of a
layer that already exists:

```
  TODAY                          WITH LAYERS

  render() must run              layer exists in the tree
    env.hitZone(x,y,w,h,id)        hittable flag + owner id
    -> zone list rebuilt           -> already in PRESENT
       every single frame          -> no rebuild, no JS

  no render -> no zones          layer persists until removed
```

`owner` from the proposal above is then literally two more floats in the layer
record; the spec already allows "bump to 32 if needed".

### Dispatch path

```
  touch(x, y)
     |
     v
  read FRONT PRESENT buffer        <- already double-buffered,
     |                                so the read is lock-free
     v
  front-to-back over candidates:
        reject on screen-space AABB           (cheap)
        p_local = inverse(mat4) * (x, y)      (exact)
        inside bounds, given anchor?
        opacity > 0 && hittable?
     |
     +-- no hit --> drop.  JS NEVER RUNS.
     |
     v
  layer.owner -> widget
     |
     v
  WAKE JS:  w.onInput([ev])
     |
  handler mutates model, set()s targets, commit()
     |
     v
  C animates from PRESENT.  no full-tree render required.
```

Two consequences worth stating outright:

**JS stops waking for input it doesn't own.** Today every tap sets `env.input`
and drives a render pass. Here a tap that lands on nothing hittable is
resolved entirely in C. That is consistent with the engine's cost model — JS
scales with changes, and a miss is not a change.

**Un-transform replaces coordinate subtraction.** `js_env_render` currently
translates a child's touch by subtracting `draw_offset_x/y`, which can only
express translation. `inverse(mat4)` handles a scaled, rotated or in-flight
layer for free — which the current scheme cannot, and which the engine will
start producing the moment anything moves.

### Presentation vs model

The one genuinely new design question the engine introduces:

```
  a button is animating A ---------> B
                            ^
                       user taps here (where they SEE it)

  hit-test PRESENT   -> what the user aimed at      <- correct
  hit-test the model -> where it will end up        <- surprising
```

CoreAnimation calls these the presentation and model layers. Same choice, same
answer: **PRESENT**. Mostly moot on e-ink, where the present path is
`readback+dither` with motion snapped so the two coincide; it matters on the
LCD/OLED path the backend interface is built for.

### Risks to design in, not discover

```
  16384 layers, linear scan = 16k inverse-transform tests
      -> C writes a screen-space AABB per layer while it
         writes PRESENT; reject on that first, exact test
         only on survivors.

  opacity 0 / clipped / offscreen must be non-hittable,
      or invisible layers silently eat taps.

  the input thread reads PRESENT while the render thread
      writes it -> front/back buffer discipline becomes
      correctness-critical, not just a rendering nicety.
```

Net: these are not two systems to reconcile. The layer engine supplies the
retained state that makes addressed dispatch possible, and addressed dispatch
is what lets the layer engine keep JS asleep.

## What this would delete

- the broadcast in `env.render`
- the host-side stash/arm/consume dance (never gets written)
- `_focused` param threading -> `env.hasFocus()`
- `terminal@full`'s `inlineFocusRow` bookkeeping
- "a converted host blinds its children" as a category

## Migration order

1. `owner` on `HitZone` + push/pop the widget stack in `env.render`, both
   runtimes. No behaviour change yet.
2. Switch touch to addressed delivery; keep broadcast as a fallback behind a
   flag until the apps are audited.
3. Return-value audit across converted widgets; adopt "true = handled".
4. Bubbling, then Back/Escape via the chain. Retest nav depth.
5. Runtime-owned focus; drop `_focused` params and `inlineFocusRow`.
6. Remove the broadcast fallback.

## Open questions

- Focus lifetime across hot reload — must survive like `env.cache`, not
  `env.scratch`. Who clears it when the focused widget stops being rendered?
- Swipes have a location *and* a direction. Proposal: started inside a zone ->
  that zone's owner then bubble; started on bare space -> focus then bubble.
  Unvalidated against the terminal's gesture handling.
- Does `hitZone`'s 128-per-frame cap need to become per-widget once zones are
  owned?
- Android and Kindle must land together or hosts will behave differently per
  platform; today's `env.render` fix is Kindle-only and that divergence
  already exists.
- Hit-test rejection structure at 16k layers: per-layer screen AABB is the
  cheap answer, but a coarse grid or BVH may be needed if deep trees put many
  layers under one point. Unmeasured — the engine doesn't exist yet.
- Ordering between the two designs. Owner-tagged zones (steps 1–6 below) work
  against today's zone list and do not require the layer engine; the layer
  engine then replaces the zone list with PRESENT without changing the
  dispatch contract. Doing them in the other order means writing focus and
  bubbling twice.
