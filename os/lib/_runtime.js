// _runtime.js -- the JS input kernel (architecture layer 3, step 2).
//
// One file, loaded by the shared QuickJS engine (engine/*.c) right after
// _stdlib.js, on every host: Android (hosts/android/jni/host_android.c), Kindle
// (hosts/kindle/kindle.c), iOS (hosts/ios/Runtime.m) and the Mac host runner.
//
// The rule (docs/architecture.md): native = mechanism, JS = policy. C still
// captures raw events, keeps the hit-zone table, the nav stack storage and the
// instance table, writes the state files, calls widget functions and runs the
// frame loop. Everything that DECIDES lives here:
//
//   (a) gestures     what a raw finger stream means: press / drag / dragend /
//                    swipe / tap / hold / cancel, and gestureId
//   (b) focus        who a key is for, what a tap does to focus, when focus
//                    expires, what Escape does to it
//   (c) dispatch     who sees an event (addressed child, nav top, bubbling),
//                    what an onInput return value means, and whether an
//                    unclaimed Back pops the nav stack
//   (d) navigation   the order env.navigate/env.back requests apply in, the
//                    depth cap, what Back does at the root (step 2b)
//   (e) instances    when one is created, which one the pool gives up when it
//                    is full, which ones die with the screen that showed them,
//                    what env.close does (step 2b)
//   (f) state saves  when a changed env.state is written: debounced, and at
//                    every lifecycle boundary (step 2b)
//
// Widgets never call this. It is not part of the widget contract; widgets see
// exactly the env.input / onInput(events, env) / claimed() surface they always
// did. Hosts call it through a handful of entry points, a few calls per input
// event and one pair per frame -- never per pixel, never per draw call.
//
// State lives here, in the JS context. A full JS reload (an edit to
// _stdlib.js or this file) therefore drops keyboard focus and any finger in
// flight; a reload of one widget does not touch it.
//
// Keep it ES5 (house style from when Android's now-deleted JavaScriptCore
// runtime also ran it), and it is evaluated before any widget, so it may use
// nothing from _stdlib.js.
var __runtime = (function () {
  'use strict';

  // ---------------------------------------------------------------- config
  // Per-host calibration. The RULES below are shared; the NUMBERS are the
  // host's (pixels and milliseconds of its own panel). Hosts call configure()
  // once at startup; any key left out keeps the default below.
  var cfg = {
    dragStart: 24,   // px a finger must travel before it is a drag
    dragStep: 24,    // px between reported drag moves (0 = report every move)
    tapSlop: 25,     // px an up may be from the down and still be a tap
    keySlop: 80,     // tapSlop for the on-screen keyboard's "kbd:" keys
    swipeMin: 70,    // px a fast stroke must cover to be a swipe
    flingMs: 300,    // a stroke shorter than this (down->up) may be a swipe
    holdMs: 500,     // a press held this long is a hold
    holdSlop: 20,    // px a hold may wander
    holdOnMove: true,// report a hold while the finger is still down
    doubleTapMs: 300,// a tap whose DOWN comes this soon after the last tap's
                     // UP, near it on the same zone, completes a double tap
    doubleTapSlop: 0,// px between the two taps' downs (0 = 4 x tapSlop)
    twoTapMs: 350,   // two fingers down and up within this, barely moved
                     // and not spread, are a two-finger tap
    broadcast: false,// --broadcast-input: every child sees every event
    navMax: 8,       // screens on the nav stack, the root included
    navSlide: true,  // slide screens on push (from the right) and pop (from
                     // the left). The host applies it only where frames are
                     // cheap: layer cadence "vsync"; e-ink panels never slide
    saveDebounceMs: 2000 // a dirty env.state is written this long after it
                     // first changed (0 = at the next save point: one-shot
                     // renders, whose state file IS the result)
  };

  function configure(o) {
    if (!o) return cfg;
    for (var k in o) if (Object.prototype.hasOwnProperty.call(o, k)) cfg[k] = o[k];
    return cfg;
  }

  // ------------------------------------------------------------ dispatch
  // One "dispatch" is one user-visible input event (or one batch of them,
  // drained together). Everything below is reset at begin().
  var target = null;      // owner the event is addressed to; '' = nav top only
                          // (an unfocused key), null = unaddressed (every
                          // child may see it: an injected hit with no owner)
  var skipTop = false;    // the nav top must not see it first (focused child)
  var sawBack = false;    // a Back/Escape is in this dispatch
  var backTapped = false; // ...and it was a tap on a Back zone, not a key
  var claimed = false;    // some onInput claimed the dispatch
  var pendingBubble = false; // an addressed child declined (handled:false)
  var topBubbled = false; // the nav top already got its bubbled turn
  var consumed = {};      // owner -> true: exactly-once delivery per dispatch
  var lastHandled = -1;   // last onInput's `handled`: -1 unsaid, 0, 1
  var overlayOn = false;  // the host is rendering its own input device (the
                          // on-screen keyboard): it sees its own key taps

  // ---------------------------------------------------------------- focus
  // One owner string, the same identity hit zones are tagged with.
  var focus = '';         // '' = nothing focused (keys go to the nav top)
  var focusFromTap = false; // the USER put it there (vs a {focus:true} seed)
  var focusSeen = false;  // the owner rendered this frame

  function isKeyboardHit(hit) {
    return typeof hit === 'string' && hit.lastIndexOf('kbd:', 0) === 0;
  }

  function isKeepHit(hit) {
    return typeof hit === 'string' && hit.lastIndexOf('keep:', 0) === 0;
  }

  // A key carries no position: no hit id at all (a hardware key) or a "kbd:x"
  // id belonging to the on-screen keyboard, which is the mechanism and not the
  // reader. `touch` is what tells a hardware key from a finger that landed on
  // bare space -- both arrive with no hit id, and only the second blurs.
  function isKeyOnly(hit, touch) {
    if (isKeyboardHit(hit)) return true;
    if (hit) return false;
    return !touch;
  }

  // Escape, the Android/hardware Back key, the soft keyboard's Escape/Back,
  // and a tap on the header's back zone are one gesture to the nav stack.
  function isBack(hit, key) {
    if (key === 'Escape' || key === 'Back') return true;
    return hit === 'back_btn' || hit === '_nav_back' ||
           hit === 'kbd:escape' || hit === 'kbd:back';
  }

  function begin() {
    target = null;
    skipTop = false;
    sawBack = false;
    backTapped = false;
    claimed = false;
    pendingBubble = false;
    topBubbled = false;
    consumed = {};
    lastHandled = -1;
  }

  // Account for one event of the current dispatch. Later events override
  // earlier ones: the pulse widgets read during render is the LAST event.
  //   kind   'tap' 'hold' 'press' 'cancel' 'drag' 'dragend' 'swipe' 'pinch' 'key'
  //   hit    zone id under the finger ('' or null for none)
  //   key    key name for a key event (null otherwise)
  //   touch  a finger is involved (touch.active)
  //   owner  owner of the zone under the finger, '' = the nav top or bare
  //          space, null = not resolvable (an injected id with no zone)
  function event(kind, hit, key, touch, owner) {
    // A cancel names the zone the revoked press started on (press feedback);
    // it is not a press of that zone, so a cancelled press on Back never pops.
    // A long press on the Back button is not Back: holds are their own
    // gesture (context menus). A held key (Escape, the overlay keyboard's
    // Back) still is.
    if (kind !== 'cancel' && !(kind === 'hold' && !key && !isKeyboardHit(hit)) && isBack(hit, key)) {
      sawBack = true;
      backTapped = hit === 'back_btn' || hit === '_nav_back';
    }
    // A cancel and a press are addressed to the zone the finger is on, even a
    // keyboard key: they are press feedback, not a character. A drag, its end
    // and a swipe are finger motion whatever the host reports for touch (the
    // finger is already up on a dragend), so they never follow focus.
    var motion = kind === 'drag' || kind === 'dragend' || kind === 'swipe' || kind === 'pinch';
    var positional = motion || kind === 'cancel' || kind === 'press' || !isKeyOnly(hit, touch);
    if (positional) {
      if (owner !== null && owner !== undefined) target = String(owner);
      skipTop = false;
      // A tap moves focus to whoever owns the zone under it -- including
      // nobody, which blurs. A cancel is not a new choice; nor are presses,
      // drags and swipes.
      // A "keep:" zone is focus-neutral: a game pad beside a terminal plays
      // without taking the keyboard away from it.
      if ((kind === 'tap' || kind === 'hold') && !isKeepHit(hit)) {
        focus = owner ? String(owner) : '';
        focusFromTap = focus !== '';
      }
      return;
    }
    // A key follows focus. With nothing focused it goes to the nav top ONLY
    // (target ''): a child the nav top renders sees a key when it holds focus
    // (a tap, or a {focus:true} seed from its parent) or when the key bubbles
    // up to it from a focused descendant that declined. It used to stay
    // unaddressed here, so every unfocused child typed the key too.
    if (focus) {
      target = focus;
      skipTop = true;
    } else {
      target = '';
      skipTop = false;
    }
  }

  // Should child `owner` be handed the event now, before it draws? Called for
  // every env.render(child). Also where focus is seeded and kept alive.
  //   wantFocus    the parent passed {focus:true}
  //   canDispatch  the child exports onInput and the input pulse is live
  // Returns bit 0 = dispatch now, bit 1 = the event is addressed to it.
  function enter(owner, wantFocus, canDispatch) {
    if (wantFocus && !focus) {
      focus = owner;
      focusFromTap = false;
    }
    if (focus && focus === owner) focusSeen = true;
    var addressed = overlayOn || cfg.broadcast || target === null || target === owner;
    var go = false;
    if (canDispatch && addressed && !consumed[owner]) {
      consumed[owner] = true;
      go = true;
    }
    return (go ? 1 : 0) | (addressed ? 2 : 0);
  }

  // After child `owner` (and everything below it) rendered: should it be
  // offered the event as an ANCESTOR of a declining child? Only children the
  // addressed gate skipped qualify; the addressed one already had its turn.
  function leave(owner, canDispatch) {
    if (!pendingBubble || !canDispatch) return false;
    var addressed = overlayOn || cfg.broadcast || target === null || target === owner;
    if (addressed || consumed[owner]) return false;
    consumed[owner] = true;
    return true;
  }

  // The onInput return-value contract, in one place for every engine:
  //   true / false        repaint or not; says NOTHING about handling
  //   {repaint, handled}  both answers; `changed` is an alias of `repaint`
  //   claimed()           = {handled:true, repaint:true}
  // role: 0 nav top, 1 addressed child, 2 bubbled ancestor, 3 nav top bubble.
  // Returns (repaint ? 1 : 0) | ((handled + 1) << 1).
  function result(ret, role) {
    var repaint = false;
    var handled = -1;
    if (ret !== null && typeof ret === 'object') {
      var rp = ret.repaint;
      if (rp === undefined) rp = ret.changed;
      repaint = !!rp;
      if (ret.handled !== undefined) handled = ret.handled ? 1 : 0;
    } else {
      repaint = !!ret;
    }
    lastHandled = handled;
    if (handled > 0) claimed = true;
    // Only an explicit `handled: false` starts a bubble; a bare boolean never
    // does. The first ancestor that claims ends it.
    if (role === 1) {
      if (handled === 0) pendingBubble = true;
      else if (handled > 0) pendingBubble = false;
    } else if (handled > 0) {
      pendingBubble = false;
    }
    return (repaint ? 1 : 0) | ((handled + 1) << 1);
  }

  // A child that the nav top stepped aside for (a focused child holding a
  // key) declined it: the nav top gets it now. True at most once a dispatch.
  function topBubble() {
    if (!skipTop || !pendingBubble || topBubbled) return false;
    topBubbled = true;
    pendingBubble = false;
    return true;
  }

  // Does this event need a render pass even if the nav top asked for none?
  // Children are dispatched from inside the render pass, so an event
  // addressed to a child that the nav top did not repaint for would otherwise
  // never reach it.
  function needFrame() {
    return skipTop || (target !== null && target !== '');
  }

  // Back/Escape by default. Unclaimed, it belongs to the nav stack; with focus
  // the USER set, a Back/Escape KEY leaves the field first. A tap on a Back
  // zone always pops: the tap itself just moved focus to the zone's owner (a
  // child drawing its own Back, like the map in a chromeless modal), so
  // treating it as "leave the field" swallowed every tap on that button.
  // A {focus:true} seed absorbs nothing, so Escape still closes a modal the
  // user never focused by hand.
  // Returns 0 nothing to do, 1 pop the nav stack, 2 focus blurred instead.
  // Decides at most once a dispatch.
  function back() {
    if (!sawBack || claimed) return 0;
    sawBack = false;
    if (backTapped) {
      backTapped = false;
      focus = '';
      focusFromTap = false;
      return 1;
    }
    if (focus && focusFromTap) {
      focus = '';
      focusFromTap = false;
      return 2;
    }
    return 1;
  }

  // Frame-scoped services: a lib registers stop() under a name and calls the
  // returned touch() whenever a widget uses it; one that was touched and then
  // sits a whole frame untouched is stopped at that frame's end. The JS twin of
  // the iOS host's per-frame services (Runtime.m note_service / frame.stop), for
  // the lib/objc ports (objc/light.js). Re-registering a name (hot reload of the
  // lib) replaces its stop().
  var frameSvc = {};
  function frameService(name, stop) {
    var svc = frameSvc[name] || (frameSvc[name] = { used: false, active: false });
    svc.stop = stop;
    return function () { svc.used = true; svc.active = true; };
  }
  function frameServicesEnd() {
    for (var name in frameSvc) {
      var svc = frameSvc[name];
      if (svc.active && !svc.used) {
        svc.active = false;
        try { svc.stop(); } catch (e) { /* a stop that throws must not end the frame */ }
      }
      svc.used = false;
    }
  }

  // Focus lives for a frame at a time: a holder that stopped rendering (a row
  // scrolled off, a tab switched, an instance a reload dropped) loses it.
  function frameBegin() { focusSeen = false; }
  function frameEnd() {
    frameServicesEnd();
    if (focus && !focusSeen) {
      focus = '';
      focusFromTap = false;
      return true;
    }
    return false;
  }

  // The status bar sits over the screen top: its icons go dark over a light
  // top and light over a dark one. A screen says which it is with
  // `surface: 'light' | 'dark'` in module.exports (a terminal, a camera);
  // otherwise THEME.bg decides. 1 = light, 0 = dark.
  function statusBar(mod) {
    var s = mod && mod.surface;
    if (s === 'light') return 1;
    if (s === 'dark') return 0;
    var bg = (typeof THEME === 'object' && THEME && THEME.bg) || '#FFFFFF';
    var m = /^#?([0-9a-f]{2})([0-9a-f]{2})([0-9a-f]{2})/i.exec(bg);
    if (!m) return 1;
    var y = parseInt(m[1], 16) * 299 + parseInt(m[2], 16) * 587 + parseInt(m[3], 16) * 114;
    return y >= 128000 ? 1 : 0;
  }

  // A screen change blurs. Liveness would catch it a frame later, but that is
  // long enough for a key to be addressed to a widget no longer on screen.
  function navigated() {
    focus = '';
    focusFromTap = false;
  }

  // env.hasFocus(): is the keyboard pointing at ME? With nothing focused the
  // nav top is the implicit answer, so a full-screen widget that never heard
  // of focus keeps behaving as it always did.
  function hasFocus(me, isChild) {
    if (!focus) return !isChild;
    return focus === me;
  }

  // The on-screen keyboard is the input DEVICE, not a reader of input: it needs
  // its own "kbd:x" tap (to latch shift, switch layer, draw feedback) while the
  // character goes to the focused widget. The host brackets its render with
  // overlay(true)/overlay(false) and addressing is lifted for it.
  function overlay(on) { overlayOn = !!on; }

  // --------------------------------------------------------------- gestures
  // What a raw finger stream MEANS. The host reports the physical phases of
  // one finger -- down, move, up, cancel -- with its own coordinates and a
  // millisecond clock, plus the zone id it found under the finger at DOWN (a
  // hit-zone lookup is mechanism and stays in C). The kernel answers with what
  // the host should deliver. One state machine, every host; only the numbers
  // in cfg differ per panel.
  //
  //   touch(0, x, y, t, hit)  DOWN    -> gestureId (bumped on every DOWN)
  //   touch(1, x, y, t)       MOVE    -> bits: 1 report a drag now
  //                                            2 the drag started now
  //                                            4 report a hold now
  //   touch(2, x, y, t)       UP      -> code | dir << 4 | 256 if the host must
  //                                      check the target did not change
  //                                      code: 0 nothing, 1 tap, 2 hold,
  //                                      3 dragend, 4 swipe, 5 release (the
  //                                      hold was already reported on MOVE)
  //                                      dir:  0 left 1 right 2 up 3 down
  //   touch(3)                CANCEL  -> 0, the gesture is over
  //
  // The rules, in the order UP applies them:
  //   swipe     a stroke of at least swipeMin px on one axis that took less
  //             than flingMs. Never from the keyboard's joystick key.
  //   key tap   a "kbd:" key (not kbd:joy) is a keystroke: released within keySlop
  //             is a tap (or hold), never a drag, and its target is not
  //             re-checked (the keyboard repaints its own keys).
  //   tap/hold  released within tapSlop of the down: tap, or hold after
  //             holdMs. Drift that briefly crossed dragStart and settled back
  //             is still a tap -- fat fingers on e-ink do that constantly.
  //   dragend   anything else that moved: the end of a drag.
  // id starts somewhere new in every context: marks keyed by it in env.cache
  // (spendGesture) survive a hot reload, and a counter restarting at 1 would
  // find the next finger already spent.
  var G = { down: false, x0: 0, y0: 0, t0: 0, hit: '', drag: false,
            held: false, rx: 0, ry: 0, x: 0, y: 0, id: (Date.now() % 1000000) * 1000 };
  var DIRS = ['left', 'right', 'up', 'down'];

  function swipeDir(dx, dy) {
    var adx = Math.abs(dx), ady = Math.abs(dy);
    if (adx < cfg.swipeMin && ady < cfg.swipeMin) return -1;
    if (adx >= ady) return dx < 0 ? 0 : 1;
    return dy < 0 ? 2 : 3;
  }

  function touch(phase, x, y, t, hit) {
    if (phase === 0) {
      G.down = true;
      G.x0 = x; G.y0 = y; G.t0 = t;
      G.hit = hit ? String(hit) : '';
      G.drag = false; G.held = false;
      G.rx = x; G.ry = y;
      G.x = x; G.y = y;
      G.id++;
      return G.id;
    }
    if (phase === 3) {
      G.down = false; G.drag = false;
      return 0;
    }
    if (!G.down) return 0;
    G.x = x; G.y = y;
    var dx = x - G.x0, dy = y - G.y0;
    var adx = Math.abs(dx), ady = Math.abs(dy);
    var dt = t - G.t0;
    var kbd = isKeyboardHit(G.hit);
    var joy = G.hit === 'kbd:joy';
    if (phase === 1) {
      var bits = 0;
      // A hold is reported while the finger is still down, once. Keyboard keys
      // commit on release, so their hold waits for UP.
      if (cfg.holdOnMove && !G.held && !kbd && dt >= cfg.holdMs &&
          adx < cfg.holdSlop && ady < cfg.holdSlop) {
        G.held = true;
        bits |= 4;
      }
      if (!G.drag && (!kbd || joy) && (adx > cfg.dragStart || ady > cfg.dragStart)) {
        G.drag = true;
        G.rx = G.x0; G.ry = G.y0;
        bits |= 2;
      }
      if (G.drag && (cfg.dragStep <= 0 ||
                     Math.abs(x - G.rx) > cfg.dragStep || Math.abs(y - G.ry) > cfg.dragStep)) {
        G.rx = x; G.ry = y;
        bits |= 1;
      }
      return bits;
    }
    // phase 2: UP
    G.down = false;
    G.drag = false;
    var dir = swipeDir(dx, dy);
    if (dir >= 0 && dt < cfg.flingMs && !joy) return 4 | (dir << 4);
    var kind = dt >= cfg.holdMs ? 2 : 1;
    if (kbd && !joy && adx < cfg.keySlop && ady < cfg.keySlop) return kind;
    if (adx < cfg.tapSlop && ady < cfg.tapSlop) {
      if (G.held) { T.upT = -1e9; return 5; }
      if (kind === 1) noteTap(t); else T.upT = -1e9;
      return kind | 256;
    }
    // Moved past tapSlop: the end of a drag, whether or not the host saw it
    // start. The joystick key never gets keySlop's leeway: moving it is the
    // point, so past tapSlop it is a drag (terminal reads drag.ended).
    T.upT = -1e9;
    return 3;
  }

  // ------------------------------------------------- double and two-finger tap
  // Recognised here, delivered nowhere by default: no host waits to see
  // whether a second tap follows, so a tap is never late. The first tap of a
  // double tap is an ordinary tap; the second is an ordinary tap too, and
  // doubleTap() names its gestureId. A widget opts in by asking (stdlib
  // tapGesture(env, ev)), so only it pays for the meaning.
  //   doubleTap()                 -> gestureId of the last tap that completed
  //                                  a double tap (0 = none yet)
  //   pinchTap(phase, scale, x, y, t)  a pinch's phases (0 began, 1 moved,
  //                                  2 ended, 3 cancelled) -> 1 at the end of
  //                                  one that was a two-finger tap: over
  //                                  within twoTapMs, scale within 15%, the
  //                                  midpoint within 4 x tapSlop
  var T = { upT: -1e9, x: 0, y: 0, hit: '', dbl: 0 };
  function noteTap(t) {
    var slop = cfg.doubleTapSlop || cfg.tapSlop * 4;
    if (G.t0 - T.upT <= cfg.doubleTapMs && Math.abs(G.x0 - T.x) <= slop &&
        Math.abs(G.y0 - T.y) <= slop && G.hit === T.hit) {
      T.dbl = G.id;
      T.upT = -1e9;   // a third tap starts a new pair
      return;
    }
    T.upT = t; T.x = G.x0; T.y = G.y0; T.hit = G.hit;
  }
  var P = null;
  function pinchTap(phase, scale, x, y, t) {
    if (phase === 0) { P = { t0: t, x0: x, y0: y, out: false }; return 0; }
    if (!P) return 0;
    var slop = cfg.tapSlop * 4;
    if (Math.abs(Math.log(scale > 0 ? scale : 1)) > 0.15 ||
        Math.abs(x - P.x0) > slop || Math.abs(y - P.y0) > slop || t - P.t0 > cfg.twoTapMs) P.out = true;
    if (phase === 1) return 0;
    var ok = phase === 2 && !P.out;
    P = null;
    return ok ? 1 : 0;
  }

  // ------------------------------------------------------------- navigation
  // env.navigate(spec, params) and env.back() are REQUESTS. They queue here in
  // the order they were made and the host drains them at its own safe point
  // (Android: as soon as the call returns; QuickJS: after the dispatch or frame
  // that made them), asking navNext() once per request. The stack itself --
  // entries, params, what is drawn -- stays in C.
  //
  //   navRequest('push', spec, paramsJson)   env.navigate, a deep link
  //   navRequest('pop')                      env.back, an unclaimed Back
  //   navNext(depth) -> null when nothing is pending, else
  //                     {op, spec, params, ok, why}
  //       depth   screens on the stack now, the root included (1 = only it)
  //       ok      apply it; false = refused, `why` says so:
  //               'full'  a push with navMax screens already up
  //               'root'  a pop with only the root left: Back at home is a
  //                       no-op, never an exit
  //               'empty' a push with no spec
  //       slide   1 slide the new screen in from the right (push), -1 from
  //               the left (pop), 0 cut. Policy only: the host's compositor
  //               decides whether it can (VSYNC layer cadence, nothing else
  //               in flight).
  //   navClear()       drop what is pending (a deep link replaces the journey)
  //   navPending()     how many requests wait
  //
  // Every request counts. A widget that both recognises Back and calls
  // env.back() itself asks for two pops, and gets two: that is the double-pop
  // bug, and back-double-pop-audit.sh can only see it if it stays visible.
  // Pushing the spec that is already on top pushes it again (both engines
  // always did; an instance is still found by spec + params, not by depth).
  var navQ = [];

  function navRequest(op, spec, params) {
    if (op !== 'push' && op !== 'pop') return false;
    navQ.push({ op: op, spec: spec ? String(spec) : '',
                params: params ? String(params) : '' });
    return true;
  }

  function navNext(depth) {
    if (!navQ.length) return null;
    var r = navQ.shift();
    r.ok = true;
    r.why = '';
    if (r.op === 'push') {
      if (!r.spec) { r.ok = false; r.why = 'empty'; }
      else if (depth >= cfg.navMax) { r.ok = false; r.why = 'full'; }
    } else if (depth <= 1) {
      r.ok = false;
      r.why = 'root';
    }
    r.slide = r.ok && cfg.navSlide ? (r.op === 'push' ? 1 : -1) : 0;
    return r;
  }

  // -------------------------------------------------------------- instances
  // An instance is one (spec, params) the host has loaded: a nav screen, an
  // env.render child, a service. Its id is the host's own key (Android:
  // "spec" / "spec/hash"; QuickJS: "spec|params", children scoped under the
  // screen that drew them). The host keeps the table and calls the widget; the
  // kernel keeps the registry that decides lifetime:
  //
  //   instance(id, service, t) -> 1 new (create it, run init) / 0 alive.
  //                               Called on every render or call: it is
  //                               also the LRU stamp. `service`: never the
  //                               LRU victim.
  //   pin(id)                     never the LRU victim, across destroy and
  //                               re-create too (Android: the boot widgets
  //                               and services/*; a reload re-pins)
  //   instInited(id)              init ran (once per lifetime)
  //   instGone(id, scoped)        the host destroyed or dropped it; with
  //                               `scoped`, ids under it ("id>...") go too
  //   instAlive(id)
  //   victim(protect) -> id       the host's table is full: who goes. The
  //                               least recently used instance that is not a
  //                               service, not pinned and not in `protect` (newline-
  //                               separated: the one running now, every nav
  //                               stack entry). '' = nobody may go.
  //   screenLeave(id, how, hasParams) -> true: destroy it now
  //        how 'cover'    something was pushed over it    -> keep
  //            'pop'      popped: a parameterized (document) screen dies with
  //                       its entry; an app singleton stays in the pool, so
  //                       going back to it later does not run init again
  //            'replace'  the host swapped it for a fallback screen -> destroy
  //   close(id) -> true: env.close -- the instance is alive, destroy it. Its
  //                pending save is dropped first, because the host deletes
  //                the state file and a late write would bring it back.
  //
  // Nothing expires by idleness yet (docs/instance-keys.md has the proposal);
  // an instance lives until close, a pop that ends it, the pool needing its
  // slot, or a reload.
  var inst = {};
  var instSeq = 0;
  var pinned = {};

  function instance(id, service, t) {
    id = String(id);
    var e = inst[id];
    instSeq++;
    if (!e) {
      inst[id] = { service: !!service, t: +t || 0, seq: instSeq, inited: false };
      return 1;
    }
    e.seq = instSeq;
    if (service) e.service = true;
    if (t) e.t = +t;
    return e.inited ? 0 : 1;
  }

  function instInited(id) {
    var e = inst[String(id)];
    if (e) e.inited = true;
  }

  function instGone(id, scoped) {
    id = String(id);
    delete inst[id];
    if (!scoped) return;
    var pre = id + '>';
    for (var k in inst) {
      if (k.lastIndexOf(pre, 0) === 0) delete inst[k];
    }
  }

  function victim(protect) {
    var keep = {};
    var list = protect ? String(protect).split('\n') : [];
    for (var i = 0; i < list.length; i++) if (list[i]) keep[list[i]] = true;
    var best = '';
    var bestSeq = Infinity;
    for (var id in inst) {
      var e = inst[id];
      if (e.service || keep[id] || pinned[id]) continue;
      if (e.seq < bestSeq) { bestSeq = e.seq; best = id; }
    }
    return best;
  }

  function screenLeave(id, how, hasParams) {
    if (how === 'cover') return false;
    if (how === 'replace') return true;
    return !!hasParams;
  }

  function close(id) {
    id = String(id);
    stateForget(id);
    return !!inst[id];
  }

  // ------------------------------------------------------------ state saves
  // The host captures env.state after init / render / onInput and tells the
  // kernel it may have changed; the kernel says when to write. The writing --
  // JSON, paths, atomic rename -- is the host's.
  //
  //   stateDirty(id, t)    it may have changed (the first call starts the clock)
  //   stateDue(t) -> [id]  dirty for saveDebounceMs: write these now
  //   stateFlush(id) -> true: dirty, write it now (a lifecycle boundary: the
  //                    instance is being destroyed or its screen switched)
  //   stateForget(id)      never write it (env.close deleted its file)
  //
  // Rules, every host: (1) a change is written saveDebounceMs after it began,
  // even if nothing else happens; (2) a destroyed or switched-away instance is
  // written first if dirty; (3) a host tearing down the JS context or exiting
  // writes everything without asking -- the kernel goes with the context.
  var dirtyAt = {};

  function stateDirty(id, t) {
    id = String(id);
    if (!Object.prototype.hasOwnProperty.call(dirtyAt, id)) dirtyAt[id] = +t || 0;
  }

  function stateDue(t) {
    var out = [];
    t = +t || 0;
    for (var id in dirtyAt) {
      if (t - dirtyAt[id] >= cfg.saveDebounceMs) {
        out.push(id);
        delete dirtyAt[id];
      }
    }
    return out;
  }

  function stateFlush(id) {
    id = String(id);
    if (!Object.prototype.hasOwnProperty.call(dirtyAt, id)) return false;
    delete dirtyAt[id];
    return true;
  }

  function stateForget(id) { delete dirtyAt[String(id)]; }

  return {
    touch: touch,
    gestureId: function () { return G.id; },
    // The finger that is down right now, or null: the zone it landed on, where
    // it is (screen pixels), its gesture id and whether it has become a drag
    // (a swipe or drag shows no press). Read-only; for controls that
    // act while held (a game pad: stdlib fingerDown()). No event reports a
    // finger that has not moved yet, and press feedback is a render pulse
    // some hosts clear before the next frame, so this is the one reliable
    // "still held" signal.
    finger: function () {
      return G.down ? { hit: G.hit, x: G.x, y: G.y, x0: G.x0, y0: G.y0, t0: G.t0, id: G.id, drag: G.drag } : null;
    },
    swipeDirName: function (i) { return DIRS[i] || ''; },
    doubleTap: function () { return T.dbl; },
    pinchTap: pinchTap,
    configure: configure,
    begin: begin,
    event: event,
    target: function () { return target; },
    skipTop: function () { return skipTop; },
    needFrame: needFrame,
    enter: enter,
    leave: leave,
    result: result,
    lastHandled: function () { return lastHandled; },
    topBubble: topBubble,
    back: back,
    frameBegin: frameBegin,
    frameEnd: frameEnd,
    frameService: frameService,
    statusBar: statusBar,
    navigated: navigated,
    overlay: overlay,
    hasFocus: hasFocus,
    focusOwner: function () { return focus; },
    focusSource: function () { return focus ? (focusFromTap ? 'tap' : 'seed') : ''; },
    isBack: isBack,
    navRequest: navRequest,
    navNext: navNext,
    navClear: function () { navQ = []; },
    navPending: function () { return navQ.length; },
    instance: instance,
    instInited: instInited,
    instGone: instGone,
    instAlive: function (id) { return !!inst[String(id)]; },
    pin: function (id) { pinned[String(id)] = true; },
    victim: victim,
    screenLeave: screenLeave,
    close: close,
    stateDirty: stateDirty,
    stateDue: stateDue,
    stateFlush: stateFlush,
    stateForget: stateForget
  };
})();
