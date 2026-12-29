# Input & Event System

Status: **design**, plus a record of what exists today and what is measurably
broken about it. The proposal in "Target-addressed dispatch" is not built.

Companion to [gpu-layer-engine.md](gpu-layer-engine.md), which
specs the retained layer/animation engine and assumes an input model without
specifying one. This doc is that missing half. The two have to agree, because
the layer engine removes the thing today's input model is built on: a
full-tree `render()` on every frame.

## Today

Three pieces, in the runtime (the QuickJS engine in `engine/`; Android's
since-deleted JavaScriptCore runtime, `hosts/android/jni/jsc_bridge.c`, had the same
shape, and the line references to it below are historical).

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

### Measured again after step 3: rows 3 and 4 are still dead

`dev/bubble_{host,mid,leaf}@full` is a three-level chain (the leaf owns the
only zone, the middle owns none, each records what it saw):

```
  host WITHOUT onInput    leaf=1  mid=0    dispatch works, and addressed
                                           delivery correctly skips mid
  host WITH onInput       leaf=0  mid=0    nothing reaches any child
```

The runtime clears `env.input` before `render` when the top-level widget
exports `onInput`, so `env_input_is_live` is already false when `js_env_render`
runs and the child dispatch never fires. **The Aug fix only ever helped
unconverted hosts.** That is why `modal_host` must stay unconverted and why
`terminal@full`'s inline widgets are still dead.

This blocked bubbling outright: there is no chain to walk while a converted host
blinds its children. **Fixed** in 859c489 (runner) and 3a59c8f (Android).

Two things about the fix were not what they looked like.

The render-time `env.input` reads were *not* the obstacle. All eight in
converted widgets are `env.input.pressed === id` for press feedback — drawing,
not acting, so there is no side effect to double. The early clear was not
protecting them, it was breaking them: press inversion has been silently dead
in `gallery`, `reader`, `settings`, `dictionary` and `files`, which read an
already-cleared pulse. The fix revives it.

The real obstacle was double delivery. The runtime renders more than once per
input, so a surviving pulse re-dispatches the child on every render —
`dev/collide_host` went `A=1` to `A=2`. That is the `2` row of the re-arm table
above, hit in the runtime rather than in a host. It needs a per-child consume
guard: an event sequence number plus the last id each owner consumed.

Both acceptance tests have to pass together, because either alone is
satisfiable by a wrong fix:

```
  collide_host   tap A -> A=1 B=0    exactly-once, still addressed
  bubble         host=1 mid=0 leaf=1 child alive under a converted host
```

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
stale if layout moved. `hit_zone_at` already scans last frame's zones, so it
is not a *new* risk — but it is a real one, and the fix is to stop
re-resolving the target at all. See "Streams, not pulses" below.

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
parent.

**Resolved (c), not (a).** An earlier draft here recommended collapsing the
two — boolean means handled, repaint whenever handled — on the grounds that a
redundant repaint is cheap. It is not: a full-screen GC16 is ~200ms and
flashes, and `docs/animation-vs-android.md` makes damage the cost model. So
the two stay separate:

```
  bare boolean      still means only "repaint me"   <- every existing widget
  { handled, repaint }                              <- opt-in, both answers
```

`scrollListInput`, `pageListInput` and `fieldInput` return both;
`eachInputEvent` folds them independently and degrades to a bare boolean when
no handler reported `handled`, so nothing observes a change until something
asks for it. Shipped in c463352.

Caveat on (a): it is right for taps and keys, and wrong for drags the moment
gestures nest — a scroll needs to report *how much of the delta it consumed*,
not merely that it participated. See "Claiming and consumption" below. The
object form therefore arrives eventually; (a) is correct until it does.

## Streams, not pulses

The single rule the rest of this section falls out of:

```
   hit-test WHAT IS ON GLASS, not what is in the model.
```

It answers two otherwise separate problems with one mechanism: a tap during an
animation lands on the button where the user *sees* it, and a tap during
e-ink's ~200ms refresh window resolves against the frame actually displayed
rather than the one already computed.

That second case is ours today, and it is not hypothetical:

```
  t=0      render -> zone list becomes frame N
  t=200    panel finally SHOWS frame N

  in between:  zones = N     glass = N-1
               zones LEAD the glass by one refresh
```

Which is the impatient-double-tap: nothing appears to happen, the user taps
again aiming at the old image, and the second tap resolves against zones that
have already moved on.

### What a stream is

Today an input event is a fact with no memory. `env.input` is one mutable
object, filled, read, cleared. The relationship between a down and its up
lives in C locals (`touch_start_x/y`, `touch_pressed_hit`, `touch_start_ms`)
and is discarded — JS only ever sees the conclusion.

Hence every widget that needs press state keeps a shadow copy
(`env.scratch('pressing', ...)`) of state C already had, and nothing can be
told a press was revoked, because there is no object to revoke.

A stream is that bookkeeping promoted to something addressable:

```
  Stream {
    id           1, 2, 3...     so CANCEL can name which press
    owner        widget         LOCKED AT DOWN. never re-resolved.
    startX/Y     where it began
    x/y          where it is now
  }

  DOWN --------- MOVE ---- MOVE ----+---- UP       committed
   |                                |
   +-- owner chosen HERE, once      +---- CANCEL   revoked
```

This is `UITouch` (a persistent object compared across callbacks) and Android
`MotionEvent` pointer ids. Neither platform models a touch as a pulse.

### Owner locked at down

The load-bearing property. Before step 3' the target was re-derived at up-time:

```c
/* DOWN: remembered, then never used for this */
touch_pressed_hit = hit_zone_at(r, sx, sy);

/* UP: re-resolved against the CURRENT zone list */
const char *mapped = hit_zone_at(r, touch_start_x, touch_start_y);
```

If anything repainted during the press, that list is not the one the user
aimed at, and the tap fires whatever is there now. Locking the owner at down
picks the target at the one instant we know intent was correct — the user was
looking at the screen and committed — and never revises it.

```
  before      up -> hit_zone_at(start) against the current list
                    -> fires whatever is there NOW
  now         up -> deliver to the DOWN-locked owner
                    -> gone? CANCEL, not a wrong click
```

Step 3' ships that contract without waiting for a full stream object. Both
runtimes retain `{hit, owner}` from DOWN and reuse the owner for MOVE, UP,
swipe, drag and platform CANCEL. The UP-time validity check compares both
fields: two siblings may register the same stdlib id, so an id-only comparison
would still commit to the wrong instance. If either field changed, `cancel`
is delivered to the original owner and the replacement receives nothing.

Gate: `hosts/kindle/owner-lock-test.sh` renders two children with the same
`_page_next` id, swaps their positions between DOWN and UP, and requires one
cancel at the original owner, no delivery to the replacement, and zero fires.

### Cancel

Cancel does not suppress the up; it *replaces* it, and means something else.

```
  normal      DOWN ---- MOVE* ---- UP        "do the thing"
  cancelled   DOWN ---- MOVE* ---- CANCEL    "undo your press
                                              feedback, do nothing"
```

The down stays real — the press feedback was correct at the time. Only the
commitment is revocable. Android delivers `ACTION_CANCEL` in place of
`ACTION_UP`; iOS calls `touchesCancelled` instead of `touchesEnded`.

Without it, a press is committed the moment it lands, so every "should this
still count?" question has to be pre-empted rather than undone. That is what
the existing guards are, hand-rolled and one widget deep:

```
  modal_host scratch('ready')   pre-empt: draw no zones until the
                                finger that opened the modal lifts
  scrollList raw drag coords    sidesteps zones entirely; a tap that
                                scrolled can still register as a tap
```

A v1 needs no new machinery at all — the down-time id is already captured:

```
  at UP:   now = hit_zone_at(start_x, start_y)
           now == touch_pressed_hit  ->  hit          (unchanged)
           now != touch_pressed_hit  ->  cancel       (new)
```

Different id, or gone entirely, both mean the same thing: what you pressed is
not what is under your finger any more. That covers the vanished row, the
repaint-shifted list, and the nav-push click-through, without gesture
machinery. On the JS side it is an event with `kind: 'cancel'` and no `hit`;
most widgets ignore it, and only ones holding press state in `scratch` react.

### Claiming and consumption

Deliberately *not* v1. Today arbitration is a single global rule applied at
up-time — small displacement is a tap, large is a drag — and it works because
there is exactly one gesture in the system (scroll), implemented once in
`scrollList`, reading `env.input.drag` regardless of who owns the touch. One
claimant needs no arbitration.

It stops working when one finger movement has two plausible meanings:

```
  list inside a pager        scroll or page turn?
  carousel inside a feed     horizontal or vertical?
  swipe-to-dismiss row       dismiss or scroll?
  bottom sheet over content  drag sheet or scroll content?
  long-press then drag       scroll candidate became drag-and-drop
  grab a flinging list       stop the motion -- and NOT a click
```

Two timing changes come with it: the decision moves from up-time to mid-stream
(the moment slop is exceeded), and feedback is revoked *then* — the row
un-inverts as the scroll starts, instead of staying pressed through the whole
drag as it can today.

The trap, which both platforms hit first:

```
  naive claim   winner takes the stream forever
                -> nested scroll BREAKS. the child scrolls to its
                   end and the parent never gets the remainder.
```

Android shipped `onInterceptTouchEvent` (winner-take-all), then had to add
`NestedScrollingParent/Child` on top, plus `requestDisallowInterceptTouchEvent`
for a child to veto a steal. iOS went the other way: a recognizer dependency
graph with require-to-fail and simultaneous recognition. The lesson is that
scrolling is not ownership, it is a **delta budget**:

```
  MOVE dy=30
    row      consumes 0    (not dismissing yet)
    list     consumes 22   (hits its bottom)
    pager    consumes 8    (starts turning)
```

So when this lands, the stream's mid-flight state is closer to
`{claimant, remainingDelta}` than a single owner id, and a drag's `onInput`
returns what it consumed. Do not ship winner-take-all and assume it
generalises.

## One finger, one navigation

The end of a drag is reported twice: the drag event with `ended`, and a separate
swipe/fling pulse for the same finger. A widget that runs its own live
transition off the drag consumes the gesture there, and a shared helper then
counts the fling as a *second* step — swiping out of a page skipped the next
one:

```
  drag  ------------> widget commits page 1 -> 2   (live transition)
  fling -----------> pageListInput pages   2 -> 3   same finger, twice counted
```

The fix is a gesture identity plus a spend marker:

```
  touch.gestureId          int, bumped on every DOWN     (input.c)
  spendGesture(env)        "I handled this finger"       (_stdlib)
  gestureSpent(env)        scrollListInput/pageListInput consult it
                           and report handled, changed:false
```

`gestureId` exists because down coordinates do **not** identify a gesture. The
first version of this compared `touch.downX/downY`, which is stable within one
gesture but identical across two swipes made the same way — the marker then
matched the *next* gesture too and ate its page. Scripted input (`adb shell
input swipe`, which repeats exact pixels) makes that failure deterministic;
a finger makes it rare and confusing. Anything asking "is this still the finger
I already handled?" compares `gestureId`.

This one shipped broken twice, both times found by hand, so it now has a test:

```
  bash scripts/test-gestures.sh
    dev/testbed_runner@full  plays  drag -> dragEnd -> fling (same gesture id)
    app.gesturetest@full     publishes every page decision it makes
    asserts  start:0, drag:1, helper:1, helper:2, helper:3, helper:0
             ^ the fling on the spent finger must NOT step
```

`_tbInput` grew `{gesture, drag:[sx,sy,x,y], dragEnd}` for it, so any
gesture-ordering bug is now scriptable rather than swipe-and-squint.

## Worked sequences

Legend: `USER | C (source -> stream -> dispatch) | JS`. Sequences 1–6 are the
zone-list design (steps 1–6 of the change list); 7 needs PRESENT, 8 needs
claiming.

```
 1. TAP ON A BUTTON -- happy path
 --------------------------------
 USER          C                                   JS
  |
  |-- down --> source.point(100,400)
  |            -> {owner: ask@full, id:"opt:1"}
  |            stream#1 { owner=ask@full,          <- LOCKED HERE
  |                       hit="opt:1" }
  |            deliver(ask@full, down) ----------> onInput [down]
  |                                                scratch(pressing)
  |            <----------------------- handled -- true
  |            render ask@full -----------------> button inverted
  |
  |-- up ----> stream#1.owner still exists?
  |            zone "opt:1" still under start?  YES
  |            deliver(ask@full, up) ------------> onInput [up]
  |                                                emitEmbedResult
  |            <----------------------- handled -- true
  |            render


 2. TAP THAT LANDS ON NOTHING -- JS never wakes
 ----------------------------------------------
 USER          C                                   JS
  |-- down --> source.point() -> MISS
  |            no stream. no dispatch.
  |-- up ----> (nothing)                           ...asleep...

  cost model: a miss is not a change.


 3. CANCEL -- repaint moved the target under the finger
 ------------------------------------------------------
 USER          C                                   JS
  |-- down --> stream#2 { owner=sms_convo,
  |                       hit="msg:3" }
  |            deliver(down) --------------------> pressing="msg:3"
  |
  |            [ env.timer(300) fires ]
  |            new message arrives -------------->  render
  |            <------------------ zones rebuilt -- rows shifted
  |            "msg:3" now at a different y
  |
  |-- up ----> zone at stream#2.startXY == "msg:4"
  |            != stream#2.hit ("msg:3")
  |            deliver(CANCEL) -------------------> pressing=null
  |                                                 NO click fires
  |
  TODAY: fires msg:4. the user opens a message they never touched.


 4. NAV PUSH WITH THE FINGER STILL DOWN
 --------------------------------------
 USER          C                                   JS
  |-- down --> stream#3 { owner=terminal,
  |                       hit="chip:modal" }
  |            deliver(down) --------------------> terminal
  |-- up ----> deliver(up) ----------------------> navigate(modal_host)
  |            <------------------------ handled -- true
  |            nav top = modal_host
  |            render -------------------------->  child zones exist
  |
  |            stream#3 ENDED at the up.
  |            no live stream -> nothing to deliver.
  |
  TODAY: the still-active touch re-resolves against the NEW zones
         and clicks the child. modal_host pre-empts it by hand
         (scratch('ready'): draw no zones until release).
  TARGET: streams end where they began. the guard is unnecessary.


 5. DRAG / SCROLL -- v1, single claimant
 ---------------------------------------
 USER          C                                   JS
  |-- down --> stream#4 { owner=list_row }
  |            deliver(down) --------------------> pressing="row:2"
  |
  |-- move --> |dy| > slop
  |            stream#4 reclassified: drag
  |            deliver(CANCEL) to row -----------> pressing=null
  |                                                (row un-inverts
  |                                                 AS the scroll
  |                                                 starts, not at
  |                                                 the end)
  |            deliver(move) to scroller --------> scrollListInput
  |-- move --> deliver(move) --------------------> scrollY += dy
  |-- up ----> deliver(up) ----------------------> settle
  |                                                NO click


 6. KEY INTO A FIELD INSIDE A MODAL -- bubbling
 ----------------------------------------------
 USER          C                                   JS
  |-- 'a' ---> focus = textfield (inside ask@full)
  |            deliver(textfield, key) ----------> onInput
  |                                                text += 'a'
  |            <----------------------- handled -- true   STOP
  |
  |-- Esc ---> deliver(textfield, key) ----------> not mine
  |            <--------------------- unhandled -- false
  |            bubble -> ask@full ---------------> not mine
  |            <--------------------- unhandled -- false
  |            bubble -> modal_host -------------> handled: env.back()
  |
  TODAY: Esc is special-cased in every widget via handleBack().


 7. TAP DURING AN ANIMATION -- why PRESENT
 -----------------------------------------
                model says button is at  x=400 (destination)
                PRESENT says it is at    x=250 (on glass, mid-flight)
 USER          C                                   JS
  |-- down --> source = PRESENT
  |            AABB reject -> inverse(mat4)
  |            point(250,y) -> owner = button      <- what they SAW
  |            stream#5 { owner=button }
  |            deliver(down) --------------------> pressing
  |
  |            [ C keeps interpolating. JS ASLEEP. ]
  |
  |-- up ----> deliver(up) to stream#5.owner -----> click
  |
  hit-testing the MODEL would have missed by 150px.


 8. NESTED SCROLL -- claim + delta consumption  (step 8)
 -------------------------------------------------------
 USER          C                                   JS
  |-- move --> deliver(move dy=30) --------------> row:    consumed 0
  |            remaining 30 -> bubble -----------> list:   consumed 22
  |                                                        (hit bottom)
  |            remaining 8  -> bubble -----------> pager:  consumed 8
  |                                                        (turn starts)
  |
  winner-take-all would give all 30 to the list and stall at its
  end -- the bug Android added NestedScrolling to fix.
```

The through-line in 3, 4 and 5: each is a case where the frame changed for a
reason other than this touch, and each is fixed by the same two properties —
the owner is chosen at down, and a stream can end in cancel instead of up.

## Fit with the layer engine

Two claims, in order: the layer engine *breaks* the current model, and it
*supplies* what the proposed one needs.

### Why it breaks the current model

Under [gpu-layer-engine.md](gpu-layer-engine.md) the two loops are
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
- `_focused` param threading -> `env.hasFocus()` (done, step 6)
- `terminal@full`'s `inlineFocusRow` bookkeeping (done, step 6)
- "a converted host blinds its children" as a category

## The design, in one picture

```
  RULE: hit-test what is ON GLASS, not what is in the model.

  +- INPUT --------------------------------------------------+
  |  evdev / touch / keys                                    |
  +--------------+-------------------------------------------+
                 |
  +- HIT SOURCE -+---------------- swappable, one contract --+
  |   point(x,y) -> { owner, localX, localY } | miss         |
  |                                                          |
  |   TODAY   ZoneList of last presented frame               |
  |           HitZone{x,y,w,h,id,OWNER}   backward scan      |
  |   LATER   PRESENT buffer (C, interpolated)               |
  |           AABB reject -> inverse(mat4) -> owner          |
  |           hidden / opacity-0 are NOT hittable            |
  +--------------+-------------------------------------------+
                 |
  +- STREAM -----+-------------------------------------------+
  |   { id, owner, startX/Y, x/y }     owner LOCKED at DOWN  |
  |                                                          |
  |   DOWN -- MOVE* --+-- UP       committed                 |
  |    |              +-- CANCEL   revoked                   |
  |    + target chosen once, when the user could SEE it      |
  |                                                          |
  |   cancel when: owner vanished / zone id changed /         |
  |                nav pushed under the finger /              |
  |                (later) an ancestor claimed it             |
  +--------------+-------------------------------------------+
                 |
  +- DISPATCH ---+-------------------------------------------+
  |   widget_stack[]  = live composition chain, from render  |
  |   focus + ring    = tab order, runtime-owned             |
  |                                                          |
  |   touch  -> stream.owner                                 |
  |   keys   -> focus || nav_top                             |
  |                                                          |
  |        CAPTURE  host -------------> owner                |
  |        BUBBLE   host <------------- owner                |
  |                 stop when handled                        |
  |        unhandled Esc/Back at nav_top -> pop              |
  +--------------+-------------------------------------------+
                 |
  +- WIDGET -----+-------------------------------------------+
  |   onInput(events, env) -> handled                        |
  |       mutate state, navigate, side effects               |
  |       kind: down | move | up | cancel | key              |
  |   render(ctx, env)                                       |
  |       state -> pixels. registers zones. draw-only.       |
  +--------------+-------------------------------------------+
                 |
                 +--> frame --> panel --> feeds HIT SOURCE
                                          (closes the loop on
                                           GLASS, not on model)
```

Between the two loops the engine introduces:

```
   LOGICAL (JS)     runs on CHANGE      input, data, nav
   VISUAL  (C)      runs on VSYNC       interpolate, composite

   dispatch lives in C, between them:
     miss        -> resolved in C, JS never wakes
     hit         -> wake JS, deliver to a NAMED owner
     motion      -> C keeps animating, owner identity stable
```

## The change list

Everything above, as one sequence. Steps 1–6 work against today's zone list
and need no layer engine; step 7 swaps the hit source without changing the
dispatch contract above it. Doing 7 first means writing focus and bubbling
twice.

```
 #  CHANGE                     WHERE                        SIZE  BREAKS
 -  ------                     -----                        ----  ------
 1  CANCEL from down/up        runner: touch up path        S     no
    zone compare                                                  DONE
    + touch.type 'cancel'      98cd364

 2  owner on HitZone           runner bdcf20d               S     no
    + widget_stack push/pop      + Android f32d8e5                DONE

 3  addressed touch delivery   runner + jsc_bridge          M     no*
    owner resolved by POSITION  --broadcast-input escape         DONE
    at dispatch, not by id      hatch                      3813b0b
                               *taps only; keys/swipes unchanged

 3' owner locked at DOWN       runner + input/jsc_bridge    S     no
    move/up/cancel keep it;     same-id sibling swap gate       DONE
    replacement gets nothing   owner-lock-test.sh

 4  return-value audit         every converted widget       M     yes
    true = repaint, NOT a      sub-view Backs now claim;       DONE
    claim. claimed() to KEEP     gate: subview-back-audit.sh
    the screen

 3.5 pulse lifetime           runner 859c489               M     no
    + per-child consume guard   + Android 3a59c8f                DONE
    a converted host no longer  obsolete early-clear path deleted
    blinds its children

 5  bubbling                   runner 2ffcae1               M     no
    unhandled -> ancestors      + Android 95ebd01                DONE
                               taps only; Back/Escape still
                               go through handleBack per widget

 6  runtime-owned focus        runner + jsc_bridge          M     yes
    keys -> focus || nav_top   dropped _focused params,        DONE
    tap moves focus, Escape      publishEmbedFocus and the
    blurs before it pops         terminal's inlineFocusRow

 7  hit source -> PRESENT      layer engine                 L     no
    AABB + inverse transform    PARTIAL: DONE for env.layers nodes;
                               legacy widgets fall back to zones

 8  claim / delta consumption  runner + stdlib scroll       L     yes
    (only when gestures nest)  NOT winner-take-all
```

Sizes are relative, and the honest split is that the C is small and the audit
is not: step 4 touches every widget already converted to `onInput`, and step 3
is where a missed one shows up as a dead button.

What each step buys, and what it unblocks:

```
 1 CANCEL        closes repaint-under-finger, nav-push click-through,
                 and the impatient-double-tap. Independent of all
                 the rest -- shippable on its own, today.
 2 owner         kills id collisions between sibling children.
                 no behaviour change by itself.
 3 addressed     DONE -- id collisions between sibling children are
                 gone. Verified with dev/collide_host@full.
 4 handled       precondition for 5. DONE -- the two answers are
                 separate values now, not one overloaded bool.
 5 bubbling      Back/Escape stop being special-cased per widget.
 6 focus         keys can reach something other than the nav top.
                 unblocks text fields inside modals.
 7 PRESENT       DONE for retained env.layers nodes: correct under motion;
                 JS sleeps through misses. Generic layer-tree/mat4 coverage
                 follows the full engine rather than duplicating dispatch.
 8 claim         nested gestures. required for any real
                 animated-mobile-UI surface, not before.
```

Two invariants to hold across all of it:

```
  ANDROID PARITY  runner and jsc_bridge land together, or hosts
                  behave differently per platform. HOLDING: child
                  dispatch (3b38600), ownership (f32d8e5), addressed
                  delivery (3813b0b), pulse+guard (3a59c8f) and
                  bubbling (95ebd01) all shipped on both.

                  FIRST DEVICE PASS 2026-08-12, Minimal Phone
                  ($MP01_SERIAL), loader .so swap (APK untouched):
                    boots clean on the new .so   no crash, JSC ok
                    one tap  -> one nav push     depth=1, no double
                    one Back -> one pop          depth=0, no double
                    terminal renders correctly
                  The no-double results are the consume guard working
                  on hardware -- the failure it prevents would have
                  shown as a doubled push or a two-level pop.

                  CANCEL PATH: VERIFIED ON HARDWARE, 3/3 REPRODUCIBLE
                  (2026-08-12, after the harness below was fixed)

                    run 1: interactive_cancel was=btn:b now=btn:a
                    run 2: interactive_cancel was=btn:a now=btn:b
                    run 3: interactive_cancel was=btn:b now=btn:a

                  Harness: hosts/kindle/kindle-cancel-test.sh. Two
                  things had to be right, and both were invisible from
                  the runner side:
                    - the kernel drops ABS values that repeat, so a
                      held contact must JITTER its position or it is
                      silently dropped after the first packet
                    - the probe's ids swap every render, so an EVEN
                      number of repaints between down and up restores
                      the mapping. env.timer(2000) gives the release a
                      window wide enough to land in, where 300ms was
                      shorter than one poll iteration and raced.

                  Earlier entry, kept for the record:
                  OBSERVED ONCE ON HARDWARE
                  2026-08-12, Kindle PW5 over usbnet. Touch injected
                  into /dev/input/event1 (pt_mt, type B multitouch):

                    interactive_cancel=600,180 was=btn:b now=btn:a

                  NOT reproducible. Later runs -- held contact,
                  continuous MT reports, repaint-synchronised release
                  -- produced no gesture at all (taps=0, holds=0,
                  drags=0, and no cancel), with events=4 constant
                  regardless of what was injected.

                  That constant is now explained: reading
                  /dev/input/event1 in parallel while injecting
                  captures exactly 64 bytes = 4 events. The kernel
                  accepts only 4 of the 9 packets written (it drops
                  ABS values that do not change, e.g. SLOT=0), so the
                  runner IS seeing the injection -- events=4 is those
                  packets. Injection works; what varies is whether the
                  thinner-than-real contact forms a gesture the
                  classifier accepts.

                  So: the cancel LOGIC is verified, by the host
                  fixture (--tap-repaint: log:[] cancels:1 versus
                  log:["btn:b"]), which is deterministic. The hardware
                  claim is one observation, not a test. The next step
                  is to make the injected contact look like a real one
                  through the kernel's filter -- vary the coordinates
                  slightly per packet so ABS values actually change
                  and survive -- then re-run.

                  INLINE WIDGETS: NOW EXERCISED, AND THEY WERE
                  BROKEN. hosts/kindle/inline-widget-test.sh drives
                  the composed path off-device -- real PTY, real tap,
                  reply read back as PTY input -- for both the box and
                  the url form. 10 assertions; 7 of them failed before
                  the fixes below. See "What the inline widgets were
                  doing wrong".

                  ON HARDWARE 2026-08-12, Kindle PW5 over usbnet,
                  arm runner built from that same commit. Repeatable:
                  hosts/kindle/kindle-dispatch-gate.sh, 18 assertions,
                  all green (13 at first; the modal row was added with
                  --cache-shared and re-run on the same device).

                    collide   tap A -> A=1 B=0
                    bubble    leaf handles  -> mid=0 leaf=1
                              leaf declines -> mid=1 leaf=1
                    inline    box and url form, each:
                              cold FIRST tap on a drawn choice -> reply
                              key without focus -> reaches the shell
                              tap field, type, Enter -> typed reply
                    modal     seeded child renders, its zones are its
                              own, focus published, tap -> result token
                              with the payload cleared behind it
                    cancel    3/3 (separate harness)

                  Host and device agree exactly, down to identical zone
                  rects at the same resolution -- which is the parity
                  claim actually being tested rather than asserted.

                  The soft-keyboard row is the one that had to run
                  here. Defect 4 exists BECAUSE the keyboard is a
                  widget, and this is the panel where that keyboard is
                  the only way to type; proving it on the host proves
                  the logic, not the platform.

                  Getting a fixture on screen needs the Alpine chroot's
                  /etc/profile.d: the terminal's shell there is chroot
                  + `env -i`, so $ENV cannot reach it. It lands twice
                  (outer and exec'd login shell both source profile),
                  which incidentally confirms two instances of one spec
                  get distinct owners -- and makes the old double
                  offset vivid: +238px on this panel is EXACTLY the
                  second widget's slot, so widget 1's buttons were
                  registering on top of widget 2's.

  NOTHING REPAINTS between the user deciding and the tap landing.
                  event-driven gives this for free; a frame clock
                  takes it away. That is why step 7 is not optional
                  once the layer engine exists.
```

## What the inline widgets were doing wrong

The terminal's inline widgets are the only surface where a converted host, an
embedded child, addressed delivery and focus all meet at once. Every piece
passed its own audit; composed, the thing did not work. Four defects, found by
driving it rather than reading it:

```
 1  THE FIRST TAP WAS DROPPED, always. Focus was threaded to the child
    as a param (_focused). params ARE the child's identity -- the owner
    tag on every zone it registers and the key its state is stored
    under. The tap set focus, focus renamed the child, and addressed
    delivery then looked for an owner that no longer existed:

      settle    zone opt:0 owner=app.ask@full()#<hash _focused:false>
      tap       terminal's onInput sets inlineFocusRow = that row
      deliver   child is now #<hash _focused:true>  -> addressed=0
                nothing declined it, so it did not bubble -> DROPPED

    Only the second tap ever worked, and the rename also handed the
    child a fresh state object, discarding anything typed into it.
    First fix: publishEmbedFocus/hasEmbedFocus in the stdlib -- focus
    travelled out of band through cacheShared, exactly like embed
    results, and for the same reason. Nothing an embedder tells a child
    may change what the child IS. Step 6 then deleted that too: focus is
    runtime state now, and no JS publishes it at all.

 2  EVERY ZONE SAT ONE SLOT BELOW ITS BUTTON. registerHitZone added
    env.params._hitOffsetX/Y, which embedders passed alongside the SAME
    x/y they handed env.render -- and env.hitZone already applies the
    draw offset on both platforms. Measured: slot y=69..216, field
    drawn at 156, zone registered at 225.

    This dates to 4c27c32 (July) and had been papered over three times
    locally -- drawPageIndicator, map@full's controls, and whatever
    else went untested -- each time by calling env.hitZone directly and
    noting that "registerHitZone double-offsets in a modal". Taps still
    mostly worked because drawButton ALSO hit-tests geometrically via
    tapped(), which is single-offset and correct, so the zone list was
    quietly wrong while the buttons responded. Addressed delivery is
    what made it bite: a zone in the wrong place addresses the wrong
    widget, and the phantom sits over live terminal text.
    Fix: registerHitZone stops adding it; the param is deleted from
    modal_host, the terminal, pager and mermaid.

 3  THE URL FORM COULD NEVER TAKE THE KEYBOARD. scanWidgets reported a
    row count for the box form only, so the terminal's focus test
    compared the touch against `undefined` -- NaN, false, every time.
    Taps worked (ask replies on tap regardless of focus), typing could
    not. Fix: the reserved row count is computed once in scanWidgets,
    where both the renderer and the focus test read it.

 4  THE SOFT KEYBOARD WAS ADDRESSED TO ITSELF. On this panel the
    keyboard is an ordinary widget, so a typed character arrives as a
    tap on a "kbd:x" zone owned by input.keyboard. Addressed delivery
    narrowed on that owner and handed the letter to the KEYBOARD -- no
    embedded child could receive a single character. A hardware key
    carries no hit id, so it was never affected, which is why this hid.
    Fix: a keystroke is never addressed by position, in the runner and
    in Android's input.c. This is the one that should make step 6 feel
    overdue: it is exactly the hole focus exists to fill.
```

Defects 1 and 3 are focus problems that step 6 will delete outright -- the
runtime will own focus and no embedder will hand it to anyone. They are fixed
here anyway, because "the first tap on every inline widget does nothing" cannot
wait for a step that reworks key routing. Defect 2 is independent of all of it
and was simply a long-standing bug that addressed delivery finally made visible.

Four runner capabilities were added to make any of this testable, and step 6
needs all of them:

```
  --settle-ms n   render, wait, render again before input resolves.
                  A PTY-backed widget publishes nothing on frame 1 --
                  terminal@full only starts the shell during that
                  render -- so a tap aimed at an inline widget was
                  resolving against a screen nothing had written to.

  --dump-zones    print id, rect and owner for every zone, per frame.
                  Ownership is otherwise invisible from outside, so a
                  test could neither aim at a specific widget's zone
                  nor prove which widget owned it. Defect 2 is a
                  two-line diff of this output.

  --hit-seq       now takes positional steps: '250,182;kbd:z' taps,
                  then types, in ONE process. Focus is set from a live
                  touch, so tap-then-type cannot be staged across runs,
                  and id-only steps carry no coordinates.

  --cache-shared  seed cacheShared before the first render (inline
                  JSON or a .json path), and dump it afterwards to
                  <state>.shared.json. The modal path was unreachable
                  without it: modal_host reads its child spec from
                  cacheShared('_modalData'), because a nav push carries
                  only a key, so the runner could render nothing but
                  the "No modal data" branch. The dump is the other
                  half -- a modal child with no PTY tab replies into
                  '_result:<token>' and focus lives in '_inlineFocus',
                  neither of which appears in a state file.
                  Gate: hosts/kindle/modal-host-test.sh

  --batch-hit     deliver ids through the BATCH dispatch path, the
                  one a real finger takes. Everything else injects
                  through the single-event path, which is how a dead
                  Back survived on hardware with every host gate
                  green. Comma-separated ids arrive in ONE batch, the
                  way a burst of taps does from the panel.
                  Gate rows: hosts/kindle/back-claim-test.sh
```

## Bubbling: how it actually works

No module cache was needed. `js_env_render` loads a child per call and drops
it, so there is no persistent handle to an ancestor — but there does not need
to be, because the ancestors are live on the C stack while a leaf dispatches:

```
  host.render -> env.render -> mid.render -> env.render -> leaf
                     ^                           ^
                     |                           +-- leaf declines,
                     |                               sets pending_bubble
                     +-- checks the flag after its child's render
                         returns, and offers the event to `mid`
```

A single flag rides that structure. Each enclosing frame checks it *after*
`call_render` returns, by which point the whole subtree below has had its say.
The first ancestor to claim the event clears it.

Only an explicit `handled: false` bubbles. A bare boolean says nothing about
handling — it means "repaint me" — so an unconverted widget never starts a
bubble it did not ask for.

```
  leaf handles    host=1 mid=0 leaf=1    chain stops at the leaf
  leaf declines   host=1 mid=1 leaf=1    event reaches the ancestor
```

**Still to do:** Back and Escape do not use this yet. Every widget calls
`handleBack(env)` itself, which is the special-casing bubbling was meant to
delete. Routing them through the chain is the visible half of step 5.

### The return-value audit (step 4, done)

`true` from `onInput` means *repaint*. It has never meant *handled*, and an
unclaimed Back belongs to the nav stack -- so every widget that closes a
sub-view and returns `true` closes the sub-view AND loses the screen. One press,
two effects. The four Back double-pops fixed earlier were the same defect seen
from the other side; this is the sweep.

What it found, in rough order of how badly it bit:

```
 1  THE TERMINAL COULD NOT CLAIM ANYTHING. Its onInput ran a
    hand-rolled event loop -- a byte-for-byte copy of the stdlib's
    applyInputEvent, plus `if (handleTerminalInput(...)) needsRender
    = true`. That `if` collapses {handled, repaint} to a boolean, so
    every claimed() inside the app was silently downgraded to
    "repaint me" before the runtime ever saw it. The info overlay,
    the header menu, the soft keyboard and the setup step each
    closed and popped the terminal off the nav stack with them.
    Fix: use eachInputEvent (which aggregates the two answers
    separately) and delete the copy. The copy was the bug: the
    reason to share that helper is that it is the only place the
    return-value contract is implemented.

 2  handleBack() RAN FIRST AND ANSWERED WRONG. chess and battleship
    both open with `if (handleBack(env)) return true;` -- so Escape
    popped the game before the half-typed move or coordinate ever
    saw it. The buffer is a sub-view: clear it and claim, and only
    an Escape with nothing pending means "leave".

 3  A claim RETURNED FROM render() IS NOT A CLAIM. Only onInput's
    return value is read. browser, contacts and eventedit each had a
    `return claimed()` sitting in render, doing nothing: closing the
    tab overview, the add-contact form or the title field also left
    the app. browser additionally called env.back() there -- a
    double pop, invisible to back-double-pop-audit.sh because the
    browser needs JNI and is a SKIP there.
    Fix: a Back-only onInput. The rest of those apps still read
    env.input during render, which keeps working -- the pulse
    survives the render pass.

 4  SUB-VIEW BACKS THAT SIMPLY RETURNED true: clock's ringing alarm
    (Escape silenced it and left the app), alarm's add form,
    paperciv's city/tech/help screens, typingrpg's combat, and the
    terminal's four. All now claimed().
```

The rule, stated once:

```
  return true        I changed something; repaint. The event is NOT
                     handled -- an unclaimed Back still pops.
  return claimed()   I handled it; do not bubble, do not pop.
                     Use it whenever the screen must STAY.
  return false       Not mine. Bubbles to the ancestors.
```

And the correction that came out of testing it (the JNI fixtures, below): in a
**hybrid** widget -- a Back-only `onInput` over a render that still reads
`env.input` -- `false` is the wrong answer for everything else. Both runtimes
render after `onInput` only if somebody asked for a repaint:

```
  onInput returns nothing-to-repaint  ->  no render this frame
                                      ->  the render-time handler
                                          never sees the pulse
```

So the five widgets converted in step 4 stopped responding to *every* tap that
was not Back -- the tab overview button, the url bar, add-contact, compose,
the title field -- until some later event forced a frame. `return true` is the
hybrid's decline: repaint, so the render pass happens, and still unhandled, so
Back keeps popping. A fully converted widget (nothing left in render) may
return `false` freely.

The general shape of the mistake is worth naming, because step 3.5 is the same
one from the runtime side: *a return value that answers only "did you handle
it" cannot also schedule the frame that does the handling.*

Gate: `hosts/kindle/subview-back-audit.sh` drives each widget the way a user
does -- open the sub-view with a real tap or keystroke, then press Escape -- and
requires all three of: sub-view closed, `handled=1` in the dispatch trace, and
zero pops. Plus a control row (plain Escape with nothing open must still pop),
without which a widget that started claiming *every* Back would pass.

Seeding state instead of driving the widget does not work here, and the failed
attempt is worth recording: `init()` runs before the injected state is used, so
a partial seed comes back as a fresh instance with the sub-view already closed
-- the test then passes for the wrong reason. Same trap as the testbed's
`--fakes` caveat: fixtures fix data, not init-forced state.

#### The JNI fixtures, and what they immediately caught

The paragraph that used to sit here said browser, contacts, email, map and
eventedit were "uncovered on the host, read on the device instead". That was
the whole problem: the code those widgets shipped with was written blind, and
one device pass over Back is not the same as running them.

The Kindle/host runner (`engine/`) now takes `--fakes fx.json` -- the same
fixture format and the same prelude the old JSC offscreen testbed used
(`testbed/fake_jni_prelude.h`, now included by the engine itself; the
on-device `vibe-testbed` is this same runner), plus a headless `env.web` with a real tab model, because the tab
overview is one of the sub-views under test. Three things had to change before
any of it ran:

```
  {cls, field} URIs     _content.js accepts a uri as {cls, field},
                        which the real bridge resolves through a
                        static field. The fake has no JVM, so it
                        names the table after the last segment of
                        the class: ...CommonDataKinds$Phone ->
                        "phone". Without it every provider that
                        addresses its table the documented way
                        queried null and read back an empty result
                        that looks exactly like an empty device.

  pending jobs          NOTHING in the runner drained QuickJS's job
                        queue, and QuickJS does not drain it itself.
                        Every provider under providers/ is
                        Promise-based, so a widget could hold a
                        resolved fixture and still render its empty
                        state forever, with no error to show for it.

  the hybrid decline    see the correction above -- found by the
                        first tap the fixtures made possible.
```

Both audits now run every one of those widgets, with zero SKIPs, and
`subview-back-audit.sh` grew a second section that taps to OPEN each sub-view
and asserts the state changed -- the section the sub-view rows cannot replace,
since a tap that fails to open reads as "already closed" and passes.

Still uncovered, knowingly: map's `s.mode` search/results branch. Search is a
separate nav-stack widget now (`app.mapsearch@full`), the in-app search and
results renderers are unreachable from the UI, and `init()` forces
`s.mode = 'map'` so the state cannot be seeded into them either.

### Keyboard focus: runtime-owned (step 6, done)

A key carries no position, so nothing in the zone list can say who it is for.
Until step 6 each host answered that for itself: the terminal tracked which
screen row held a focused inline widget and gated its own PTY writes on it,
`modal_host` published an `_embedId` through `cacheShared`, and children asked
`hasEmbedFocus()`. Before that, focus was a `_focused` param -- which renamed
the child mid-tap, because params are the instance identity, and cost the first
tap on every inline widget.

The runtime owns it now. One owner string, the same identity zones are tagged
with:

```
  nothing focused   keys -> nav top ONLY           (unchanged for every
                                                    full-screen widget; a
                                                    child it renders sees
                                                    none of them)
  tap               focus = owner of the zone under the finger
                    no zone / a nav-top zone -> blur
                    a "keep:x" zone           -> unchanged, still a tap
                                                   for its owner (a game pad
                                                   beside a terminal pane)
                    a "kbd:x" zone            -> unchanged (see below)
  key               addressed to the focused owner, exactly as a tap is
                    addressed to a zone owner: current_hit_owner / hit_owner
  render            {focus:true} SEEDS focus if nothing holds it
  Escape            user-set focus absorbs it: blur, no pop
  end of frame      focus whose owner did not render is dropped
```

Three details carry the design:

**A key is never addressed by position.** On this panel the soft keyboard is an
ordinary widget, so a typed character arrives as a tap on a `kbd:x` zone owned
by `input.keyboard`. Addressing that by position hands the letter to the
keyboard. So `kbd:` hits are keys, never touches: they route by focus and never
move it. A tap that resolves no zone at all is still a touch -- it blurs --
which is why the classifier reads `touch.active`, not just the hit id.

**The nav top steps out of the way.** It runs *before* the children it renders,
so if it stayed in the path it would swallow every character meant for a
focused child. When a focused child owns the key, the nav-top dispatch is
skipped; the child is dispatched during the render, and the nav top still gets
the event by bubbling if the child declines. This is the whole of the
terminal's deleted `inlineFocusRow` gate, applied once for every host.

**Lifetime is a frame.** `focusSeen` is cleared before each render pass and set
when the focused owner renders. A row that scrolled off, a tab that was
switched away from, an instance a hot reload dropped -- all blur by themselves,
so no widget has to remember to. Focus lives in the input kernel
(`lib/_runtime.js`, see "The input kernel" below), so a reload of one widget
keeps it as long as the holder keeps rendering, and a full JS reload (an edit
to `_stdlib.js` or `_runtime.js`) drops it. Until step 2 it was C state and
survived the full reload too; nothing relied on that.

**Escape blurs before it pops**, but only focus the *user* set. One press leaves
the field, a second leaves the screen; without that, finishing with an inline
text field would drop you out of the terminal. A host's `{focus:true}` seed is
tagged differently (`src=seed` in `--dump-zones`) and absorbs nothing, so Escape
still closes a modal the user never focused by hand.

What JS sees is one call, and it is about drawing, not routing:

```js
  hasFocus(env)   // stdlib -> env.hasFocus(): draw a caret / highlight
```

A widget handed a key event may assume the key was meant for it. Hosts hand out
default focus with `env.render(spec, {focus: true})` and do nothing else.

**Unfocused children get no keys.** With nothing focused a key is addressed to
the nav top alone; a child sees a key only when it holds focus or when one
bubbles up to it from a focused descendant that declined. Until December 2026
an unfocused key was left unaddressed, so the nav top AND every child it
rendered typed it (found by the web conformance `focus` case: both fields of
`dev/conform_focus@full` collected every unfocused key). Composites that
relied on that now seed focus, so the Minimal Phone (keys, often no tap) keeps
working: notes (the editor; it declines Escape / Back / `kbd:hide` so they
bubble back to the list), structure, architecture, mermaid, showdemo (the
embedded `app.pager`, for arrow-key paging), and the home launcher's
type-anywhere jump, which hands its first character to the agent panel
through `cacheShared('agentPanelType')` (the panel's `{focus:true}` seed lands
in the render after the key was already addressed to the launcher).

Gate: `hosts/kindle/focus-test.sh` (plus the modal half in
`modal-host-test.sh` and the composed path in `inline-widget-test.sh`).

### Back / Escape: opt-out, not opt-in

The current design is backwards. A widget must *remember* to call
`handleBack`, so forgetting it means that screen has no Back at all, and the
same decision is re-made in ~40 places.

Bubbling supplies the inversion: **an event that reaches the top unclaimed
belongs to the nav stack.**

```
  Escape / Back / back-zone tap
      |
      v
  deliver to focus (or the owner)
      |
      +-- text field focused?   blur, claim it        no pop
      +-- modal child open?     close subview, claim  no pop
      +-- game menu open?       dismiss, claim        no pop
      |
      v   nobody claimed
  nav.pop()                     <- the DEFAULT, in C, not in JS
```

Three inputs collapse onto one path: the Escape key, the Android Back key, and
a tap on the header's back zone. The third needs a reserved id — `_nav_back`,
registered by `drawHeader` — so the runtime can treat it as Escape before any
JS runs. Then it cannot be forgotten, because no widget is involved.

A widget only writes code to *prevent* a pop:

```js
if (isEscape(env) && s.menu) { s.menu = null; return { handled: true } }
```

`modal_host`'s `_modalSubview` / `_modalBackToChild` protocol was exactly this,
hand-built through `cacheShared` because there was no way to say "the child
claimed it". **Deleted** — no child ever published `_modalSubview`, so it had
never actually fired; a child that wants to keep the modal open returns
`claimed()` from its own `onInput` instead.

Two things bit during that deletion, both worth knowing before writing a Back
interceptor:

- **The chevron was not a zone.** `backPressed()` hit-tested the back button's
  rectangle in JS, so the runtime could not see a tap on it as a Back at all —
  only the Escape key reached the default. `drawHeader` now registers a real
  `back_btn` zone.
- **Detect-and-pop double-pops.** Any widget that both recognises Back *and*
  calls `env.back()` now pops two screens, because the unclaimed event also
  pops. Either claim it or let it go; never both. `modal_host` was the only
  offender, and only a *count* of pops revealed it — a single-pop assertion
  looks identical to a double one.

- **The rule lived on the wrong path.** Every injected input (`--hit`,
  `--tap`, `--hit-seq`) enters the runner's *single-event* dispatch, and that
  is where back-by-default was implemented. A real finger enters the *batch*
  path (`dispatch_input_batch`), which ran `onInput` and went straight to
  `handle_pending_navigation` without ever setting `lastBack` — so on hardware
  an unclaimed Back in a converted widget did nothing at all, while all eight
  host assertions passed. Found by tapping Back on a Kindle reader seven times
  and watching the stack not move: `interactive_tap=… hit=back_btn` every
  time, `back_path=` never. The batch path also never reset `g_frame_claimed`,
  so a claim from an earlier frame could veto a later Back.
  Fix + regression rows: `--batch-hit id,id` injects through the batch path,
  and `back-claim-test.sh` now asserts all three shapes there. Android was
  always correct here — it applies the rule once, centrally, in
  `main.c:apply_default_back`, rather than per dispatch path. Since step 2
  both engines ask the same `__runtime.back()` for that decision.

- **`modal_host` was not the only offender, and the audit could not have said
  so.** `back-double-pop-audit.sh` counted `back_empty=1` lines, but the runner
  stored the pending pop in `env.lastBack` as a *boolean*: a widget's own
  `env.back()` and the runtime's default-back wrote the same flag, and two pops
  collapsed into one before anything could count them. `lastBack` is now a
  **count** (`push_pending_back` / `take_pending_back`), and
  `handle_pending_navigation` runs one `switch_route` per pending pop. (Since
  step 2b the count is the kernel's nav queue: `env.back()` and default-back
  each call `__runtime.navRequest('pop')`, and the engine drains
  `navNext(depth)` one request at a time on both engines, so two pops are
  still two entries and a refused pop at the root still prints
  `back_empty=1`.) The
  audit also takes a **baseline** run with a hit nothing listens for and looks
  at the delta, because some widgets pop for reasons unrelated to Back
  (`gallery_image` bails out on an empty camera roll, which is every host run).
  With both changes it fails on the pre-fix `clock` and `simcity`.
  Four widgets were fixed: `terminal`, `clock`, `simcity`, `typingrpg` dropped
  their `env.back()`; `clock` and `simcity` additionally had sub-view
  dismissals returning a bare `true`, which is *not* a claim — closing the
  menu also popped the app. `browser` was already correct (it pops itself
  because the WebView overlay must come down first, and returns `claimed()`).

- **Verified on the phone, not just the Kindle** (2026-08-12, loader build):
  `default_back: candidate hit=back_btn key=- claimed=0` → `Navigate back` for
  a modal opened from a terminal inline widget — the case that had been stuck
  on `Modal / No modal data` with a dead Back, because the phone was still
  running a release APK from before back-by-default existed. After the fix the
  terminal's own Back logs the candidate *first* and exactly one
  `Navigate back`; before it, the JS pop came first and the runtime's pop was
  swallowed only because the terminal happened to sit at depth 1.

- **Android key UP must not replay key DOWN.** `input_handle_key()` ignored
  `ACTION_UP`, but `vibe_handle_input()` still dispatched after that no-op. If
  DOWN and UP arrived before the render loop cleared the input pulse, the UP
  callback delivered the still-live DOWN a second time against already changed
  state. The phone exposed it in every hybrid Back screen: DOWN closed Browser
  tabs / Contacts add / Email compose / Event Edit title with `claimed=1`, then
  UP saw the restored parent state and popped it with `claimed=0`. Dispatching
  only non-repeat `ACTION_DOWN` events fixes both Back and ordinary duplicate
  key delivery; the Java activity already used the same rule. Hardware proof:
  each of those four screens now logs one `key down raw`, one `claimed=1`, no
  `Navigate back`, and remains on its parent view.

**Decided: at depth 0, go home.** Not exit — the app is the launcher (the
manifest declares HOME), so leaving it is meaningless. Back from a
depth-1 screen returns to the launcher; Back *on* the launcher is a no-op,
since going home from home is already there.

**Still open: double-claim ordering.** A focused text field inside an open
menu — Escape blurs the field and leaves the menu up, because delivery starts
at the focus. Innermost-wins is the UIKit answer and is probably right, but it
means two Escapes to leave that screen. Worth feeling on the device before
committing to it.

Migration needs no flag day:

```
  1  runtime: unclaimed Escape/Back at nav_top -> pop (or home at depth 0)
  2  handleBack() becomes a shim returning false -- it can, because the
     runtime now does the popping. All ~40 call sites go inert, not wrong.
  3  ast-grep-delete the dead calls at leisure
  4  reserved _nav_back id in drawHeader
```

Step 2 is what makes it safe: nothing has to land atomically.

## The input kernel: lib/_runtime.js (architecture step 2, done)

Everything above that *decides* -- what a finger stream means, who a key is
for, whether a return value claims, whether an unclaimed Back pops -- used to
be written twice in C (`engine/input.c` + `engine/widgets.c` for QuickJS,
`hosts/android/jni/jsc_bridge.c` + `input.c` + `main.c` for Android) and three times for
gestures (Android `input.c`, the Kindle evdev loop, iOS `berrry_touch`). It is
one ES5 file now, `os/lib/_runtime.js`, evaluated
by the engine on every host right after `_stdlib.js` (and by Android's JSC
runtime too, until that was deleted). C keeps mechanism: raw capture, the
hit-zone table and its lookup, the nav stack, calling widget functions, the
frame loop.

Widgets never call it and see no change: same `env.input` fields, same
`onInput(events, env)` batches, same `true` / `claimed()` / `{handled:false}`
meanings. It is the hosts' API:

```
  __runtime.configure(cfg)            per-host numbers, once at load
                                      (kernel_configure_gestures +
                                      BerrryHost.gestures, Android included)

  gestures (a)
  touch(0, x, y, t, hit)   DOWN    -> gestureId (bumped every DOWN)
  touch(1, x, y, t)        MOVE    -> bits 1 report drag | 2 drag started
                                           | 4 hold (holdOnMove hosts)
  touch(2, x, y, t)        UP      -> code | dir << 4 | 256 re-check target
                                      code 1 tap 2 hold 3 dragend 4 swipe
                                           5 release (hold already sent)
                                      dir  0 left 1 right 2 up 3 down
  touch(3)                 CANCEL
  gestureId()  swipeDirName(i)
  finger()                 the finger down now or null: {hit (zone at
                           DOWN), x, y (now), x0, y0, t0, id}. Read-only;
                           widgets use stdlib fingerDown(env) from render
                           for controls that act while held (wine's game
                           pad): no event reports a finger that has not
                           moved, and iOS clears press feedback before the
                           next frame
                           env.touches() (a BerrryHost hook: Android, iOS)
                           is every finger instead, [{id, x, y, x0, y0}]
                           widget-local; while a widget calls it a second
                           finger does not start a pinch, and the kernel's
                           gesture stays the first finger's

  dispatch + focus (b, c)
  begin()                             a new dispatch (event or batch)
  event(kind, hit, key, touch, owner) account one event; moves focus on tap
  skipTop()  needFrame()  target()    should the nav top go first / is a
                                      frame needed for an addressed child
  enter(owner, wantFocus, canDispatch) -> bit0 dispatch now, bit1 addressed
  leave(owner, canDispatch)           -> offer it as a bubbling ancestor?
  result(ret, role)                   -> repaint | (handled+1) << 1
  topBubble()                         nav top gets a declined focused key
  back()                              -> 0 nothing, 1 pop, 2 blurred instead
  frameBegin()  frameEnd()            focus liveness, one pair per frame
  navigated()                         a screen change blurs
  hasFocus(me, isChild)  focusOwner()  focusSource()  overlay(on)  isBack()
```

**Double tap and two-finger tap (opt-in, no latency).** The kernel recognises
both but no host waits for them: a tap is delivered the moment it lifts, as
always, so no app pays a double-tap delay. A widget that wants the meaning
asks for it from `onInput` with the stdlib's `tapGesture(env, ev)`, fed every
event (pinches included):

```
  tapGesture(env, ev) -> {kind:'doubletap', x, y}  the second of two taps:
                                                   its DOWN within doubleTapMs
                                                   (300) of the first's UP,
                                                   within doubleTapSlop (0 =
                                                   4 x tapSlop) and on the
                                                   same zone. Both taps also
                                                   arrive as plain taps; a
                                                   third tap starts a new pair
                      -> {kind:'twotap', x, y}     on a pinch's end event: two
                                                   fingers down and up within
                                                   twoTapMs (350), scale within
                                                   15%, midpoint within 4 x
                                                   tapSlop
                      -> null                      anything else
  kernel side:  doubleTap() -> gestureId of the last tap that completed a
                double tap; pinchTap(phase, scale, x, y, t) -> 1 at the end
                of a pinch that was a two-finger tap
```

The first tap of a double tap therefore does whatever a tap does there:
pick a gesture for bare space where a single tap is harmless (the map zooms
in on a double tap over the map, never over a pin or a key). `app.map@full`
is the reference: double tap = zoom in one level about the tap, two-finger
tap = zoom out about the fingers.

Per event a host makes a handful of these calls (touch + begin + event, then
enter/leave per rendered child); per frame one frameBegin/frameEnd pair.
Nothing runs per pixel or per draw call.

**Thresholds are calibration, rules are shared.** Each host passes its own
numbers; the state machine is the same everywhere:

```
                 Android       Kindle/mac       iOS (x ui_scale)
  dragStart      10            24               24
  dragStep       0 (every)     24               0 (every)
  tapSlop        25            25               24 (<=)
  keySlop        25            80               80
  swipeMin       50            max(70, short/8) 60 (>)
  flingMs        300           300              500
  holdMs         500           500 (--hold-ms)  500
  holdOnMove     yes           no               no
```

`holdOnMove` is a capture fact, not taste: Android delivers MOVEs for a still
finger, so it can report a hold while the finger is down; evdev and UIKit do
not, so those hosts decide hold at release.

**Where the engines disagreed, and what won.** Documented behavior where the
docs said something, otherwise the stricter host:

```
  (b)+(c) focus, bubbling, Back
  key declined by a focused child   Android: lost.  QuickJS: climbed to the
                                    nav top.        -> climbs (documented)
  claim / repaint / bubble values   one result() in both; bare true/false
                                    never claims and never bubbles
  event addressed to a child, nav
  top asked for no repaint          Android: no frame, child never saw it
                                    -> a frame always runs (needFrame)
  synthetic swipe on a child's zone iOS/host skipped the nav top -> nav top
                                    first, as Android and Kindle batch
  Back inside a batch               recognised anywhere, kbd:escape included
  nav push/pop with focus held      Android blurred a frame later -> blurs now
  --batch-hit (host runner)         now addressed like the single-hit path
  focus state                       C in both -> JS; lost on a full JS reload
  (a) gestures
  touch.gestureId                   Android only -> every host
  hold threshold                    Android 500, Kindle/iOS 650 -> 500 (docs)
  "kbd:" key moved past dragStart   Android/iOS: became a drag -> never a drag
  keyboard tap slop                 Kindle only -> every host (keySlop)
  drift past dragStart, back within
  tapSlop at UP                     Kindle/iOS: dragend -> tap (Android rule)
  target re-check on a key tap      Android checked -> skipped (Kindle rule)
  swipe with |dx| == |dy|           iOS vertical -> horizontal
  kbd:joy moved 25-80px             Kindle: a no-op key tap -> dragend, which
                                    is what the terminal joystick reads
```

Left as they were (noted, not unified): the Android nav top still sees a
`press` on DOWN where the Kindle nav top sees none; a Kindle child's event kind
is always `tap`; iOS renders a press frame before the tap.

Gates: everything under "Keyboard focus" and "Back / Escape" above
(`focus-test.sh`, `back-claim-test.sh`, `back-double-pop-audit.sh`,
`inline-widget-test.sh`, `modal-host-test.sh`) plus `scripts/test-gestures.sh`
on Android. `focus-test.sh` has two rows for the declined-key climb
(`dev/bubble_{host,mid,leaf}@full`).

## Open questions

- ~~Focus lifetime across hot reload~~ — settled in step 6: focus is keyed by
  owner and expires at the end of any frame in which its owner did not render.
  Nothing clears it explicitly. Since step 2 it is kernel (JS) state: a
  one-widget reload keeps it as long as the holder keeps rendering, a full JS
  reload drops it.
- Swipes have a location *and* a direction. Proposal: started inside a zone ->
  that zone's owner then bubble; started on bare space -> focus then bubble.
  Unvalidated against the terminal's gesture handling.
- Does `hitZone`'s 128-per-frame cap need to become per-widget once zones are
  owned?
- ~~Android and Kindle must land together or hosts will behave differently per
  platform~~ — moot since Android became a host of the shared engine and its
  JSC runtime was deleted.
- Hit-test rejection structure at 16k layers: per-layer screen AABB is the
  cheap answer, but a coarse grid or BVH may be needed if deep trees put many
  layers under one point. Unmeasured — the engine doesn't exist yet.
- Ordering between the two designs — settled, see "The change list":
  owner-tagged zones work against today's zone list; the layer engine then
  replaces the zone list with PRESENT without changing the dispatch contract.
  The other order means writing focus and bubbling twice.
- Should the hit source be the last *presented* frame rather than the last
  *rendered* one? On e-ink they differ by a full refresh (~200ms), which is
  exactly the impatient-double-tap window. PRESENT gives this for free later;
  doing it before then means the runner tracking which frame is actually on
  glass, which it does not today.
- Does cancel need to fire on a repaint *during* the press, or only at up?
  Firing at up is one comparison and no new plumbing. Firing immediately is
  better feedback (the button un-inverts as the row moves) but needs the
  zone-list rebuild to diff against live streams.
- Multi-touch: streams have ids so the model admits it, but nothing in the
  runner tracks more than one contact today. Worth confirming the panel even
  reports a second pointer before designing for it.
