# Animation: e-ink vs Android

Status: comparison + design record. The layer engine this doc argued
for is built (August 2026) and specified in `docs/gpu-layer-engine.md`:
a C frame clock, animation advanced off the JS thread, INK cadence on
e-ink (Minimal Phone, Kindle) and VSYNC cadence on LCD (Android touch
phones, iPad/iPhone, Mac). "Where Vibe is today" below describes the
runtime before the engine and is kept as the starting point. This doc
is the *why*: what Android's animation stack does, which parts an e-ink
panel invalidates, which parts it makes more important, and what we
should copy versus skip.

Companion: `docs/input-event-system.md` (the same model/presentation
question, from the input side).

## TL;DR

```
Android                          Vibe before engine    Vibe now (layer engine)
-------                          ------------------    -----------------------
vsync clock (Choreographer)      no clock              C clock: AChoreographer on
                                                       Android, display link on iOS
RenderThread animates            nothing animates      Android: GLES render thread;
                                                       iOS/Kindle/Mac: C steps the
                                                       scene, no JS call per frame
property animators mutate model  n/a                   model/present split
invalidate(rect) is an optim.    full-screen repaint   damage tracked per frame
free frames                      ~200ms per frame      INK snaps, VSYNC tweens
```

Built today: pages that follow the finger (`pageSwipeInput`), nav
push/pop slides and layer animations on VSYNC; one frame per gesture
on INK. Still open: waveform choice per rect and the ghost-debt
policy below. Damage is tracked and INK skips frames that change
nothing.

The headline: on Android a frame is nearly free, so the animation
system optimises for *smoothness*. On e-ink a frame costs a physical
waveform pass, so the same system has to optimise for *how few
regions change, and with which waveform*. Same architecture, inverted
cost function.

## The panel constraint

The Kindle PW5 panel is driven through the EPDC. The Kindle host
(`hosts/kindle/kindle.c`) talks to it two ways: shelling out to `eips` (default, ~10ms of
fork+exec per frame) or the raw `_IOW('F', 0x2E, ...)` MTK ioctl
(opt-in behind `--refresh ioctl`, because a wrong field is a live call
into the display controller — it took a device off the network once).

Waveform selection, as shipped:

```
region area * 8 < screen   ->  A2    2-level, fastest, ghosts
otherwise (partial)        ->  DU    fast grey-ish
full update                ->  GC16  16 grey, slow, clears ghosting
```

That table is the whole animation budget. What it implies:

```
small + high frequency  ->  A2, viable ~10-20Hz, leaves ghosts
                            (cursor, pressed button, spinner)
large + any frequency    ->  GC16, ~200ms, visible flash
                            (page turn, nav push)
anything in between      ->  DU, tolerable but muddy
```

So "animation" on e-ink is not a continuous function of time. It is a
choice of *which small rectangle to re-run a waveform over, and how
often you can afford to pay the GC16 cleanup that undoes the ghosting*.

## Android's stack, layer by layer

Android does not have one animation system; it has four, at different
distances from the app thread.

```
 1. Animation (pre-3.0, android.view.animation)
    tween drawn at draw time. PRESENTATION ONLY.
    the View's real bounds never moved.
    -> the classic bug: the button doesn't work where it looks.

 2. Animator / ObjectAnimator / ViewPropertyAnimator (3.0+)
    ticks on Choreographer, UI thread, SETS THE REAL PROPERTY.
    model == presentation, so hit testing just works.
    cost: blocked by any jank on the UI thread.

 3. RenderNode / RenderThread animators
    ripple, circular reveal: run on RenderThread from committed
    render-node properties. survive a stalled UI thread.
    this is the CoreAnimation-shaped tier.

 4. WindowManager / SurfaceFlinger
    window + activity transitions animate in system_server,
    entirely outside the app process.
```

Compose sits on top of (2)-ish: animation state recomposes on the
frame clock, so motion still costs main-thread work per frame, and
`graphicsLayer` is how you get down to (3).

The historically interesting bit is the 1 -> 2 transition. Android
*abandoned* the presentation/model split because presentation-only
animation broke input, and it fixed that by making animators mutate
the real property. CoreAnimation kept the split and instead required
hit tests to consult `presentationLayer`. Two valid answers to the
same question; we have to pick one, and the picking is an open
question in `docs/input-event-system.md`.

## Where Vibe was before the layer engine

This section is the pre-engine record (mid 2026). `env.timer` still
works this way; motion now goes through `env.layers`.

There was no animation system. There is `env.timer(ms)`, a recurring
repaint request, used in 48 files. Reading what they actually do:

```
env.timer(1000)   clock, stopwatch, music, grill    a CLOCK, not motion
env.timer(500)    autosave, cursor blink            state flush / blink
env.timer(250)    terminal                          POLLING a PTY
env.timer(50)     calendar, eventedit               settle after input
env.timer(10)     flashlight                        the one real animation
```

Almost none of it is animation. It is: wall-clock display, polling an
external source, and post-input settling. That is the correct amount
of animation for the panel — but it means the timer is doing four
unrelated jobs under one name, and every one of them wakes JS and
repaints the whole screen.

Also note what is missing: there is no frame clock. `needs_render` is
set, one frame is drawn, the loop sleeps. Nothing interpolates.
Anything that *looks* animated today is a widget hand-rolling a
counter in `env.state` and asking for another repaint.

## What the layer engine copies, and what it drops

Copy from Android/CoreAnimation:

```
+ a real frame clock in C (AChoreographer), not a JS timer
+ animation advanced on the render thread with JS asleep
+ committed targets: JS writes an endpoint, C walks toward it
+ "moving a layer is not redrawing it" -- the single biggest win,
  because on e-ink redrawing is what costs, not moving
+ a dirty/damage notion per layer, feeding the update region
```

Drop / invert:

```
- 60fps as the default target. e-ink's timing engine SNAPS;
  tween is the LCD/OLED path. Same API, gated at one place.
- easing curves as the interesting problem. On a panel that
  ghosts, ease-in-out buys nothing; choosing A2 vs GC16 buys
  everything.
- window/activity transitions (tier 4). We have a nav stack
  and one process. A push is a full GC16 and should look like
  a page turn, not a slide.
- overdraw as the perf metric. Our metric is
  (waveform passes) x (area), not fragments shaded.
```

The panel difference is meant to live in exactly two places, per the
engine spec: the timing engine (snap vs tween) and the present path
(swap vs readback+dither). Everything above that is identical across
e-ink, LCD, and OLED.

## Damage is the whole game

On Android, `invalidate(rect)` is an optimisation you can skip; the
GPU will redraw the screen either way and nobody notices. On e-ink,
the damage rectangle *is* the visible cost — it selects the waveform,
which selects the latency and whether the user sees a flash.

```
Android            small damage -> fewer fragments   (nice to have)
e-ink              small damage -> A2 instead of GC16 (10x latency,
                                   and no full-screen flash)
```

Which reorders the engine's priorities against its Android ancestry:

```
priority 1   know precisely which layers changed
priority 2   union them into as few rectangles as possible
priority 3   pick the waveform per rectangle
priority 4   ...everything Android calls animation
```

A retained layer tree gives priority 1 and 2 for free — that, not
60fps, is the argument for building it on this device. The GPU
backend is what makes the same tree pay off on LCD later.

## Ghosting is state, not a rendering detail

Nothing in Android's model has an analogue for this: the panel
remembers. A2 updates accumulate artifacts, and the fix is a periodic
full GC16 pass, which is exactly the flash you were avoiding.

```
frames of A2 since last GC16   ->  visible ghosting
GC16                           ->  clean, but a full-screen flash
```

So the timing engine needs a debt counter, not just a clock: how much
fast-waveform debt has accrued, and when to pay it down. The runner
already has the crude version (`full_refresh_every`,
`full_refresh_first`, both env-tunable). A layer engine should own
this properly, because it is the one place that knows *what* changed
and therefore how much of the screen is dirty in the ghosting sense.

Open: should paying the debt be scheduled (every N updates), idle-
triggered (on the first quiet moment after a burst), or explicit (a
widget says "this next frame is a page turn, take the flash")? Idle-
triggered looks right for a device that is idle most of the time, and
it has no Android precedent to copy.

## What this means for input

Two questions collide once anything moves:

```
model/presentation   Android tier 1 broke input by animating
                     presentation only; tier 2 fixed it by
                     mutating the model. CoreAnimation kept the
                     split and hit-tests the presentation layer.

zone staleness       our hit zones come from the LAST frame's
                     render. Under animation "last frame" and
                     "what the user sees" diverge -- which is
                     the same bug as tier 1, arrived at from a
                     different direction.
```

The engine's answer is to hit-test the PRESENT buffer (the C-owned
interpolated state) rather than a JS-published zone list, which is the
CoreAnimation answer. That is written up in `docs/input-event-system.md`
under "Fit with the layer engine", along with the ordering constraint:
owner-tagged zones first (works against today's list), PRESENT-based
hit testing second (swaps the source, same dispatch contract).

## Open questions

- Ghost-debt policy: scheduled, idle-triggered, or widget-declared.
- Does a snap-timing engine still need easing metadata, or does it
  discard the curve entirely and jump to the target? (Affects whether
  ease belongs in the patch record at all.)
- Per-layer waveform hints: does a layer declare "I am cursor-like,
  use A2" or does C infer it from area + change frequency?
- `env.timer`'s four jobs (clock / poll / settle / animate) probably
  want to be separate APIs; animation moves into the engine, and the
  other three have nothing to do with frames.
- Nav transitions: a page-turn flash may be *desirable* as an
  affordance rather than something to minimise.

See also: `docs/gpu-layer-engine.md` (engine spec),
`docs/input-event-system.md` (dispatch), `docs/design-system.md`
(visual language; its "no animations" rule is the e-ink half).
