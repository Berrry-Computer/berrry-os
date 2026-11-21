// PRESENT Lab — four toys for the retained-layer engine.
//
// Immediate-mode JS draws each page's stage once. Cached card layers then move,
// rotate, scale and fade in C. On fast-refresh panels, the whole composed scene
// tracks a horizontal drag and settles at vsync; e-ink retains one-refresh page
// snaps. The selected dot follows through the same retained engine.
//
// Every page has a gesture as its primary verb and a number only the engine
// could make true: caught cards, CPU repaints, instances at frame rate, GL
// commands. The header action is the secondary control.

var DEMOS = [
  { title: 'Catch', action: 'Retarget',
    copy: 'Tap a card in flight. Retarget picks new slots now; the cards keep travelling.' },
  { title: 'Shuffle', action: 'Shuffle',
    copy: 'Tap two stacks to swap them. Keys hold identity, so reordering costs no repaint.' },
  { title: 'Storm', action: 'Deal',
    copy: 'Deal collapses the table into one stack and fans it back. Drag is a loupe, tap cuts the deck, and the readout toggles the 16368-card stress run.' },
  { title: 'Portal', action: 'Warp',
    copy: 'A live GLSL layer: the render worker re-runs it every vsync on its own clock. Drag to steer, pinch to zoom, Warp to jump.' }
];

// A compositor demo only means anything if the things it moves are the things
// a real app moves. Every travelling object here is an ordinary playing card
// -- rank in the corners, pips in the middle, a lattice back -- painted once
// into a texture and thereafter moved, spun and scaled entirely in C.
var SUITS = ['\u2660', '\u2665', '\u2666', '\u2663'];

function suitIsRed(s) { return s === 1 || s === 2; }

var CATCH_CARDS = [
  { key: 'as', rank: 'A',  suit: 0 },
  { key: 'kh', rank: 'K',  suit: 1 },
  { key: 'qd', rank: 'Q',  suit: 2 },
  { key: 'jc', rank: 'J',  suit: 3 },
  { key: '7h', rank: '7',  suit: 1 }
];

function catchLabel(c) { return c.rank + SUITS[c.suit]; }

// A full deck, in dealing order. The storm table walks this, so a card in the
// field is a real card and repeats only after 52 of them.
var DECK_FACES = (function() {
  var ranks = ['A','2','3','4','5','6','7','8','9','10','J','Q','K'], out = [];
  for (var st = 0; st < 4; st++)
    for (var r = 0; r < ranks.length; r++) out.push({ rank: ranks[r], suit: st });
  return out;
})();

// Module scope, not env.cache: an engine handle (texture, GL program, buffer,
// surface) is only valid for the engine that minted it. env.cache deliberately
// outlives a hot reload, so a handle parked there can name a resource the
// current engine never created -- and, worse, one it did create for someone
// else, which is how the portal came back showing the queen of diamonds. A
// module-scope map dies exactly when the handles do: a stdlib reload or a .so
// swap tears down the JS context and re-evaluates this file.
var _faceTextures = {};
var _shaderRes = null;

var DECK_MOVE = { duration: 760, ease: 'spring', enterScale: 0.92 };

var DECK_IDS = ['A', 'B', 'C', 'D', 'E', 'F'];

// Each shuffle slot is a stack: two cards face down and the one you can read on
// top. The id is the layer key and never changes; only the slot it sits in does.
var DECK_STACKS = {
  A: { rank: 'A',  suit: 0 }, B: { rank: 'K',  suit: 1 },
  C: { rank: 'Q',  suit: 2 }, D: { rank: 'J',  suit: 3 },
  E: { rank: '10', suit: 0 }, F: { rank: '8',  suit: 2 }
};

// Red suits have no ink on e-ink, so the glyph is printed black and then hatched
// with white -- the same trick solitaire uses. On a colour panel it is just red.
function drawSuitInk(ctx, env, ch, x, y, red) {
  if (!red) { ctx.setColor('#111111'); ctx.fillText(ch, x, y); return; }
  if (!isEinkSlow(env)) {
    ctx.setColor('#B23A2E'); ctx.fillText(ch, x, y); ctx.setColor('#111111'); return;
  }
  var m = ctx.measureText(ch);
  ctx.setColor('#111111'); ctx.fillText(ch, x, y);
  ctx.clip(x, y, m.width, m.height);
  ctx.setColor('#FFFFFF');
  for (var d = -m.height; d < m.width; d += 3)
    ctx.drawLine(x + d, y, x + d + m.height, y + m.height);
  ctx.unclip();
  ctx.setColor('#111111');
}

function drawPip(ctx, env, suit, cx, cy, size) {
  ctx.setFont(size);
  var ch = SUITS[suit], m = ctx.measureText(ch);
  drawSuitInk(ctx, env, ch, Math.round(cx - m.width / 2), Math.round(cy - m.height / 2),
              suitIsRed(suit));
}

// Pip field for a number card: two columns, plus a centre column when the rank
// is odd -- close enough to a real face that nobody reads it as an abstract box.
function drawPips(ctx, env, card, x, y, w, h) {
  var n = parseInt(card.rank, 10);
  var rows = Math.ceil(n / 2);
  // The pip field lives inside the corner indices, so a ten has to give up pip
  // size rather than borrow the space its own rank is printed in.
  var size = Math.max(8, Math.round(Math.min(w * 0.28, (h / rows) * 0.78)));
  var colL = x + w * 0.30, colR = x + w * 0.70;
  var top = y + h * 0.12, span = h * 0.76;
  var pairs = Math.floor(n / 2);
  for (var i = 0; i < pairs; i++) {
    var py = top + (pairs === 1 ? span / 2 : span * (i / (pairs - 1 || 1)));
    drawPip(ctx, env, card.suit, colL, py, size);
    drawPip(ctx, env, card.suit, colR, py, size);
  }
  if (n % 2) drawPip(ctx, env, card.suit, x + w / 2, top + span / 2, size);
  return rows;
}

function drawCardFace(ctx, env, card, x, y, w, h) {
  var r = Math.max(4, Math.round(w * 0.10));
  ctx.setColor('#111111');
  ctx.fillRoundRect(x, y, w, h, r);
  ctx.setColor('#FFFFFF');
  ctx.fillRoundRect(x + 2, y + 2, w - 4, h - 4, Math.max(2, r - 2));

  var red = suitIsRed(card.suit);
  var corner = Math.max(10, Math.round(h * 0.16));
  var inset = Math.max(3, Math.round(w * 0.08));
  ctx.setFont(corner);
  var rm = ctx.measureText(card.rank);
  ctx.setColor(red && !isEinkSlow(env) ? '#B23A2E' : '#111111');
  ctx.fillText(card.rank, x + inset, y + inset);
  ctx.setColor('#111111');
  ctx.setFont(Math.round(corner * 0.8));
  drawSuitInk(ctx, env, SUITS[card.suit], x + inset, y + inset + corner, red);

  // Mirrored corner, bottom right -- the engine rotates the whole card, so this
  // is the only place the second index can come from.
  ctx.setFont(corner);
  ctx.setColor(red && !isEinkSlow(env) ? '#B23A2E' : '#111111');
  ctx.fillText(card.rank, x + w - inset - rm.width, y + h - inset - corner * 1.85);
  ctx.setColor('#111111');
  ctx.setFont(Math.round(corner * 0.8));
  drawSuitInk(ctx, env, SUITS[card.suit], x + w - inset - rm.width,
              y + h - inset - Math.round(corner * 0.85), red);

  // The court frame has to clear both corner indices, which are corner + suit
  // tall -- a flat 0.6 box printed straight through the K.
  var fx = x + w * 0.26, fy = y + h * 0.27, fw = w * 0.48, fh = h * 0.46;
  if (/^[AJQK]$/.test(card.rank)) {
    if (card.rank !== 'A') {
      ctx.setColor('#111111');
      ctx.setLineWidth(Math.max(2, Math.round(w * 0.02)));
      ctx.strokeRect(fx, fy, fw, fh);
      ctx.setLineWidth(1);
    }
    drawPip(ctx, env, card.suit, x + w / 2, y + h / 2,
            Math.max(14, Math.round(w * (card.rank === 'A' ? 0.62 : 0.40))));
  } else {
    drawPips(ctx, env, card, fx, fy, fw, fh);
  }
}

function drawCardBack(ctx, env, x, y, w, h) {
  var r = Math.max(4, Math.round(w * 0.10));
  ctx.setColor('#111111');
  ctx.fillRoundRect(x, y, w, h, r);
  ctx.setColor('#FFFFFF');
  ctx.setLineWidth(2);
  ctx.strokeRect(x + 5, y + 5, w - 10, h - 10);
  var step = Math.max(6, Math.round(w * 0.14));
  ctx.clip(x + 6, y + 6, w - 12, h - 12);
  for (var d = -h; d < w; d += step) {
    ctx.drawLine(x + d, y, x + d + h, y + h);
    ctx.drawLine(x + d, y + h, x + d + h, y);
  }
  ctx.unclip();
  ctx.setLineWidth(1);
  ctx.setColor('#111111');
}

// A card-shaped slot: what the model says, drawn where the card is going.
function drawCardSlot(ctx, x, y, w, h, strong) {
  var r = Math.max(4, Math.round(w * 0.10));
  ctx.setLineWidth(strong ? Math.max(2, RULE) : 2);
  ctx.strokeRect(x, y, w, h);
  ctx.setLineWidth(1);
  return r;
}

// Every page declares its body through layout(): a tree under its own root key
// ('catch:root', 'deck:root', ...), whose layers the reconciler keys by path
// ('root/catch:root/catch:table'). What a page still declares by hand (the
// flying catch cards, the storm field) keeps a bare prefix. Leaving a page
// discards both.
var PAGE_PREFIX = [
  ['catch:', 'root/catch:'],
  ['root/deck:'],
  ['storm:', 'root/storm:'],
  ['shader:', 'root/shader:']
];

// Tree keys a page still drives imperatively by path.
var PORTAL_KEY = 'root/shader:root/shader:portal';
var PROBE_KEY = 'root/shader:root/shader:probe';

// layout() has no ctx, so a tree that sizes a chip from its own text measures
// with the last render's ctx (measureText reads the runner's font, not frame
// state). Before the first render it falls back to an estimate.
var _measureCtx = null, _measureGuessed = false;
function textWidth(text, size) {
  if (_measureCtx) { _measureCtx.setFont(size); return _measureCtx.measureText(text).width; }
  _measureGuessed = true;
  return text.length * size * 0.62;
}

// The reconciler rewrites env.cache('_ui.textures') to just the textures of the
// tree it reconciled, which used to be fine while only the deck had a tree.
// With a tree on every page, the deck's canvases (and the neighbour prewarm)
// would be forgotten on the first frame of any other page and painted again
// into fresh textures on return. Texture handles are never recycled, so a
// remembered entry stays valid: put back what the reconcile pruned. Module
// scope, so a reload (new engine, new handles) starts empty.
var _uiTextureKeep = {};
function keepUiTextures(env) {
  var tex = env.cache('_ui.textures') || {}, changed = false, k;
  for (k in _uiTextureKeep) if (!tex[k]) { tex[k] = _uiTextureKeep[k]; changed = true; }
  for (k in tex) _uiTextureKeep[k] = tex[k];
  if (changed) env.cache('_ui.textures', tex);
}

// A discarded page's layers are gone, but the reconciler still remembers them
// in '_ui.prev' and would re-declare each one to play its exit fade over the
// next page. Forget them with the layers.
function forgetUiKeys(env, prefix) {
  var names = ['_ui.prev', '_ui.exits'];
  for (var n = 0; n < names.length; n++) {
    var m = env.cache(names[n]), changed = false;
    if (!m) continue;
    for (var k in m) if (k.indexOf(prefix) === 0) { delete m[k]; changed = true; }
    if (changed) env.cache(names[n], m);
  }
}

// E-ink has no hue and about four usable greys, so a pastel fill lands as a
// mid-grey wash: the cards stop reading as separate objects, the label loses
// its contrast, and the wash is exactly the kind of large flat area that
// ghosts. On e-ink the cards are white with a black outline and the LABEL is
// what tells them apart -- the same information, carried by something the
// panel can actually print. Everything here is a paint decision only; the
// layer keys, motion and counters are identical on both panels.
function inkCard(env, fill, border) {
  if (!isEinkSlow(env)) return { fill: fill, border: border };
  return { fill: '#FFFFFF', border: '#000000' };
}

// Cream/paper backgrounds and warm greys are decoration on a colour panel and
// noise on e-ink: white ground, black ink, one light grey for guides.
function inkBg(env, color) { return isEinkSlow(env) ? '#FFFFFF' : color; }
function inkMuted(env, color) { return isEinkSlow(env) ? '#000000' : color; }
function inkGuide(env, color) { return isEinkSlow(env) ? '#AAAAAA' : color; }

module.exports = {
  name: 'app.present_lab',

  init(env) {
    initState(env, { demoPage: 0, catches: 0, stormBlur: false, shaderPhase: 0,
                     deckOrder: DECK_IDS.slice(), deckSel: '', deckMoves: 0 });
    // Texture handles do not survive a widget reload, but env.cache does, and a
    // remembered id can name a texture that now holds something else -- the
    // felt canvas came back painted with the ace of spades. Binding cannot
    // report that (the bind succeeds), so drop the ids and repaint once.
    _faceTextures = {};
    _shaderRes = null;
    _uiTextureKeep = {};
    if (env.cache) env.cache('_ui.textures', null);
    if (!Array.isArray(env.state.deckOrder) || env.state.deckOrder.length !== DECK_IDS.length)
      env.state.deckOrder = DECK_IDS.slice();
  },

  onInput(events, env) {
    var self = this;
    // A finger produces touch samples faster than a 16K field can turn them
    // into layer patches, and every event we accept has to be finished before
    // the system's 5s input timeout — a backlog is exactly what it reports as
    // "not responding". Only the newest drag sample in a batch can still be
    // true, so find it once and drop the rest before they cost anything.
    var lastDrag = -1;
    for (var di = 0; events && di < events.length; di++)
      if (events[di] && events[di].drag && events[di].drag.active &&
          !events[di].drag.ended) lastDrag = di;
    var eventIndex = -1;
    return eachInputEvent(env, events, function() {
      eventIndex++;
      if (lastDrag >= 0 && eventIndex < lastDrag && env.input.drag &&
          env.input.drag.active && !env.input.drag.ended) return claimed(false);
      var s = env.state;
      var page = clamp(s.demoPage || 0, 0, DEMOS.length - 1);
      var drag = env.input.drag || {};
      var swipe = env.input.swipe || {};
      var pageGesture = env.cache('presentLabPageGesture') || null;
      var swipeRegion = env.cache('presentLabSwipeRegion') || { y: 0, h: env.h };
      // Who won this gesture on a toy page. Cleared the moment the finger is
      // no longer down, so the next drag arbitrates from scratch.
      var dragOwner = env.cache('presentLabDragOwner') || '';
      if (!drag.active && dragOwner) env.cache('presentLabDragOwner', null);
      var canSceneSwipe = env.layers && typeof env.layers.swipe === 'function' &&
                          typeof env.layers.swipeReveal === 'function' &&
                          typeof env.layers.swipeEnd === 'function' &&
                          typeof env.layers.swipeHeader === 'function' &&
                          typeof env.layers.swipeMove === 'function';
      function trackSceneSwipe(dx) {
        var prevX = drag.prevX == null ? drag.x : drag.prevX;
        var prevDx = (prevX || 0) - (drag.startX || 0);
        return env.layers.swipe(dx, swipeRegion.y, swipeRegion.h,
                                drag.timeMs, prevDx, drag.prevTimeMs);
      }

      if (page === 3 && env.input.pinch) {
        self._pinchPortal(env, env.input.pinch);
        return claimed(false);
      }

      if (ui && ui.dispatch) {
        var declarativeAction = ui.dispatch(env);
        if (declarativeAction) return declarativeAction === true ? claimed(true) : declarativeAction;
      }

      // Storm and Portal want the drag inside their stage — bending a field and
      // steering a shader are the point of those pages — but the stage is
      // almost the whole screen, so handing it every drag left those two pages
      // with no swipe paging at all. Arbitrate by direction instead: a
      // decisive horizontal drag pages, anything else drives the toy, and
      // whoever wins the first ~20px keeps the rest of the gesture.
      // The loupe magnifies where the finger is, so the field has to be put
      // back when it leaves -- the last window it touched is still enlarged.
      if (page === 2 && drag.ended && dragOwner === 'toy') self._settleStorm(env);

      if (!pageGesture && drag.active && (page === 2 || page === 3) &&
          self._inStage(env, drag.startX, drag.startY)) {
        var owner = env.cache('presentLabDragOwner');
        if (!owner) {
          var odx = (drag.x || 0) - (drag.startX || 0);
          var ody = (drag.y || 0) - (drag.startY || 0);
          if (Math.abs(odx) + Math.abs(ody) < 20) return claimed(false);
          owner = Math.abs(odx) > Math.abs(ody) * 2 ? 'page' : 'toy';
          env.cache('presentLabDragOwner', owner);
        }
        if (owner === 'toy') {
          if (page === 2) self._lensStorm(env, drag.x, drag.y);
          else self._steerPortal(env, drag.x, drag.y);
          return claimed(false);
        }
      }

      // Live horizontal paging, app-specific here because the header labels
      // and pager chrome scrub with the page (swipeHeader/swipeMove). Plain
      // lists get the same slide from the shared helper (stdlib
      // pageSwipeInput, used by pageListInput); both stay one-refresh on INK.
      if (drag.active) {
        var dragDx = (drag.x || 0) - (drag.startX || 0);
        var dragDy = (drag.y || 0) - (drag.startY || 0);
        if (pageGesture) {
          pageGesture.dx = dragDx;
          env.cache('presentLabPageGesture', pageGesture);
          if (canSceneSwipe && trackSceneSwipe(dragDx)) {
            return claimed(false);
          }
        } else if (Math.abs(dragDx) > 10 && Math.abs(dragDx) > Math.abs(dragDy) * 1.15) {
          var dragStep = dragDx < 0 ? 1 : -1;
          var dragTo = ((s.demoPage + dragStep) % DEMOS.length + DEMOS.length) % DEMOS.length;
          if (canSceneSwipe &&
              trackSceneSwipe(dragDx) &&
              env.layers.swipeReveal(dragStep)) {
            pageGesture = { from: s.demoPage, to: dragTo, direction: dragStep, dx: dragDx };
            env.cache('presentLabPageGesture', pageGesture);
            env.cache('presentLabHeaderTransition', {
              from: s.demoPage, to: dragTo, direction: dragStep, interactive: true
            });
            // Render the neighbor now, while the finger is still down. The
            // compositor retained the outgoing scene before this state change.
            self._discardPageBody(env, s.demoPage);
            s.demoPage = dragTo;
            return claimed(true);
          }
        }
      }

      if ((swipe.active || drag.ended) && pageGesture) {
        var threshold = Math.max(72, Math.round(env.w * 0.16));
        var sameDirection = pageGesture.direction > 0 ? pageGesture.dx < 0 : pageGesture.dx > 0;
        var flingMatches = swipe.active &&
          ((pageGesture.direction > 0 && swipe.dir === 'left') ||
           (pageGesture.direction < 0 && swipe.dir === 'right'));
        var commitPage = sameDirection &&
          (Math.abs(pageGesture.dx) >= threshold || flingMatches);
        env.layers.swipeEnd(commitPage ? pageGesture.direction : 0);
        if (!commitPage) {
          s.demoPage = pageGesture.from;
        }
        env.cache('presentLabPageGesture', null);
        // This gesture has now been spent on a page change. A fling event can
        // still arrive for it in a later pulse — that used to commit a *second*
        // page, so leaving a page by dragging could skip one.
        spendGesture(env);
        // Cancellation keeps the existing outgoing/incoming pair alive until
        // C completes the return; the layer engine requests one cleanup JS
        // render afterwards. Repainting here would swap the neighbor mid-slide.
        return claimed(false);
      }

      // A fling the toy already claimed was spent on that page's own verb, and
      // so was one whose drag already committed a page.
      var flingSpent = gestureSpent(env);
      if (swipe.active && (swipe.dir === 'left' || swipe.dir === 'right') &&
          dragOwner !== 'toy' && !flingSpent) {
        var flingStep = swipe.dir === 'left' ? 1 : -1;
        var flingFrom = s.demoPage;
        if (canSceneSwipe &&
            env.layers.swipe(0, swipeRegion.y, swipeRegion.h) &&
            env.layers.swipeReveal(flingStep) && env.layers.swipeEnd(flingStep)) {
          var flingTo = ((flingFrom + flingStep) % DEMOS.length + DEMOS.length) % DEMOS.length;
          env.cache('presentLabHeaderTransition', {
            from: flingFrom, to: flingTo, direction: flingStep, interactive: true
          });
          self._discardPageBody(env, flingFrom);
          s.demoPage = flingTo;
          // Same gesture, same rule as a drag commit: one fling advances one
          // page. A second swipe event for this finger (they can arrive twice
          // in one gesture) must not page again.
          spendGesture(env);
          return claimed(true);
        }
      }

      if (pageGesture && env.input.touch && env.input.touch.type === 'cancel') {
        if (canSceneSwipe) env.layers.swipeEnd(0);
        s.demoPage = pageGesture.from;
        env.cache('presentLabPageGesture', null);
        return claimed(false);
      }

      var beforePage = s.demoPage;
      // pageListInput skips swipes belonging to a gesture spendGesture() marked
      // above, so the live page transition this widget ran is not paged again.
      // Keys and pager taps still go through it.
      var nav = pageListInput(env, {
        stateKey: 'demoPage', totalPages: DEMOS.length, wrap: true
      });
      if (nav.handled) {
        if (nav.changed) {
          var forward = env.input.hit === '_page_next' ||
                        env.input.key === 'ArrowRight' || env.input.key === 'ArrowDown';
          env.cache('presentLabHeaderTransition', {
            from: beforePage, to: s.demoPage, direction: forward ? 1 : -1, cancel: false
          });
          self._discardPageBody(env, beforePage);
        }
        return { handled: true, repaint: nav.changed };
      }
      if (nav.repaint) return { handled: false, repaint: true };

      var numericPage = Number(env.input.text);
      if (Number.isInteger(numericPage) && numericPage >= 1 && numericPage <= DEMOS.length) {
        var next = numericPage - 1;
        var changed = next !== s.demoPage;
        if (changed) env.cache('presentLabHeaderTransition', {
          from: s.demoPage, to: next, direction: next > s.demoPage ? 1 : -1, cancel: false
        });
        if (changed) self._discardPageBody(env, s.demoPage);
        s.demoPage = next;
        return { handled: true, repaint: changed };
      }

      var hit = env.input.hit || '';
      if (hit === 'demo_action' || env.input.key === 'Enter' || env.input.key === ' ') {
        return self._activate(env);
      }

      if (hit.indexOf('catch:') === 0) return self._catchCard(env, hit.slice(6));

      // The readout chip carries the filter toggle now that the header action
      // deals. It names the mode it is in, so it is its own affordance.
      if (hit === 'storm:filter') {
        s.stormBlur = !s.stormBlur;
        env.log('present_lab: storm filter=' + (s.stormBlur ? 'blur25' : 'none'));
        return claimed(true);
      }
      // A tap anywhere on the table cuts the deck there. Coordinates, not a
      // hit id: see the grid declaration for why the field registers none.
      var tch = env.input.touch || {};
      if (page === 2 && tch.type === 'tap' && self._inStage(env, tch.x, tch.y)) {
        self._cutStorm(env, tch.y);
        return claimed(false);
      }

      if (hit === 'shader:portal') return self._activate(env);
      return false;
    });
  },

  _activate(env) {
    var page = clamp(env.state.demoPage || 0, 0, DEMOS.length - 1);
    if (page === 0) return this._retargetCatch(env);
    if (page === 1) return this._shuffleDeck(env);
    if (page === 2) return this._dealCollapse(env) ? claimed(true) : claimed(false);
    env.state.shaderPhase = (env.state.shaderPhase || 0) + 1;
    this._paintShader(env, true);
    // Steering never repaints, so the commit meter is only as fresh as the
    // last JS frame. Warp is the one place that can honestly refresh it.
    return claimed(true);
  },

  // Page geometry from env alone, because layout() runs before render() and
  // has no ctx. The header height is drawHeader's own arithmetic; render
  // records what drawHeader really returned, and that wins from then on, so a
  // drift in the stdlib header costs one frame, not a misplaced page.
  _geom(env, headerBottom) {
    if (headerBottom == null) {
      var seen = env.cache('presentLabHeaderBottom');
      headerBottom = seen && seen.w === env.w && seen.h === env.h ? seen.v
        : isEmbedded(env) ? PAD
        : uiHeaderTopInset(env) + PAD - 4 + FONT.back + 14 + GAP + uiPx(env, 2) +
          RULE + GAP * 2;
    }
    var pagerH = uiCompactPagerHeight(env);
    var pagerY = env.h - uiFooterBottomPad(env) - pagerH;
    var copyH = FONT.small * 2 + GAP * 3;
    var titleY = headerBottom + GAP * 2;
    var bodyY = titleY + FONT.title + GAP * 2;
    var bodyBottom = pagerY - copyH - GAP;
    return {
      headerBottom: headerBottom, pagerH: pagerH, pagerY: pagerY,
      titleY: titleY, bodyY: bodyY, bodyBottom: bodyBottom,
      frame: { x: PAD, y: bodyY, w: env.w - PAD * 2, h: Math.max(160, bodyBottom - bodyY) }
    };
  },

  _frame(env) { return this._geom(env).frame; },

  _inStage(env, x, y) {
    var f = this._frame(env);
    return x != null && y != null &&
           x >= f.x && x <= f.x + f.w && y >= f.y && y <= f.y + f.h;
  },

  _discardPageBody(env, page) {
    if (!env.layers || typeof env.layers.discard !== 'function') return 0;
    var prefixes = PAGE_PREFIX[page] || [], n = 0;
    for (var i = 0; i < prefixes.length; i++) {
      n += env.layers.discard(prefixes[i]) || 0;
      if (prefixes[i].indexOf('root/') === 0) forgetUiKeys(env, prefixes[i]);
    }
    return n;
  },

  // ---- 1. Catch -----------------------------------------------------------
  // MODEL is the empty slot, PRESENT is the card. Retarget moves the slots on
  // the same frame the cards are still in the air, so the split is something
  // you watch rather than something the copy claims.

  // Height of the legend + score strip at the top of the catch stage. The slots
  // used to be placed as a flat fraction of the frame, so the top one reached
  // up through the score line.
  _catchHeaderH() { return GAP + FONT.tiny + GAP + FONT.section + GAP; },

  _catchDocks(env) {
    var f = this._frame(env);
    var top = this._catchHeaderH();
    var size = this._catchSize(env);
    // Slots are card-shaped now, so the band has to keep half a card clear on
    // every side -- a card parked on the top slot must not reach the score.
    var pad = Math.round(size.h * 0.5 + GAP);
    var bandY = f.y + top + pad;
    var bandH = Math.max(0, f.h - top - pad * 2 - FONT.tiny - GAP);
    return [
      { x: f.x + f.w * 0.26, y: bandY + bandH * 0.06 },
      { x: f.x + f.w * 0.76, y: bandY },
      { x: f.x + f.w * 0.78, y: bandY + bandH * 0.94 },
      { x: f.x + f.w * 0.24, y: bandY + bandH },
      { x: f.x + f.w * 0.50, y: bandY + bandH * 0.50 }
    ];
  },

  _catchTargets(env) {
    var t = env.cache('presentLabCatchTargets');
    if (!Array.isArray(t) || t.length !== CATCH_CARDS.length) {
      t = [];
      for (var i = 0; i < CATCH_CARDS.length; i++) t.push((i * 2 + 1) % 5);
      env.cache('presentLabCatchTargets', t);
    }
    return t;
  },

  // Playing-card proportions (2.5 x 3.5), capped so five of them plus their
  // slots still fit the stage on the small panel.
  _catchSize(env) {
    var f = this._frame(env);
    // The bounds are dpi-scaled: a flat 132px cap left the cards reading as
    // tokens on the 1084px panel, which is the opposite of the point.
    var w = clamp(Math.round(f.w * 0.20), uiSize(74, env), uiSize(132, env));
    var h = Math.round(w * 1.4);
    var maxH = Math.round((f.h - this._catchHeaderH()) * 0.30);
    if (h > maxH && maxH > 40) { h = maxH; w = Math.round(h / 1.4); }
    return { w: w, h: h };
  },

  // Card faces are painted once into a texture and shared by every layer that
  // shows the same card at the same size; the engine refcounts them. A remembered
  // handle can outlive the engine (JS context reload, .so swap), and binding is what
  // reports that -- so a failed bind means repaint, not an empty card.
  _faceTexture(env, layerKey, card, w, h) {
    if (!env.layers || !env.layers.paint || !env.layers.useTexture) return;
    var sig = card.rank + card.suit + '@' + w + 'x' + h;
    var id = _faceTextures[sig];
    if (id && !env.layers.useTexture(layerKey, id)) { delete _faceTextures[sig]; id = 0; }
    if (!id) { this._warmFace(env, card, w, h); id = _faceTextures[sig]; }
    if (id) env.layers.useTexture(layerKey, id);
  },

  // Rasterise a face into the shared cache without binding it to anything, and
  // hand it to the GPU. Both halves matter: the paint is JS-thread time and the
  // upload is draw time, and on a cold page they land on the same frame.
  _warmFace(env, card, w, h) {
    var sig = card.rank + card.suit + '@' + w + 'x' + h;
    if (_faceTextures[sig]) return 0;
    var id = env.layers.paint(w, h, function(c) {
      drawCardFace(c, env, card, 0, 0, w, h);
    }, 0);
    if (!id) return 0;
    _faceTextures[sig] = id;
    if (env.layers.upload) env.layers.upload(id);
    return 1;
  },

  // The table's card size. The prewarm paints faces at exactly this size, so
  // having one definition is what stops the warm cache missing by a pixel.
  _stormTileSize(env) {
    var f = this._frame(env);
    var columns = 14;
    var tableH = f.h - ((FONT.tiny + GAP) * 2 + GAP);
    var cellW = f.w / columns;
    var count = columns * Math.max(3, Math.floor(tableH / (cellW * 1.42)));
    var cellH = tableH / Math.ceil(count / columns);
    var tileW = Math.max(12, Math.round(cellW - GAP / 2));
    return { w: tileW, h: Math.max(16, Math.round(Math.min(tileW * 1.4, cellH - GAP / 2))) };
  },

  // A page's first frame pays for everything it has never drawn. Measured on
  // arrival: the storm table rasterises 52 card faces (42ms of JS) and then
  // spends 52ms uploading them, the portal compiles its shader (29ms), the deck
  // paints six stack canvases (69ms of reconcile). That is the pause you feel
  // at the end of a swipe -- and none of it has to happen then.
  //
  // So once a page has settled and nothing is moving, paint what the pages
  // either side of it will ask for. Arriving is then a bind.
  _warmNeighbours(env, page) {
    if (!env.layers || !env.layers.paint) return;
    if (env.cache('presentLabWarmed') === page) return;
    // Only the page transition has to be over. Cards still easing into place do
    // not matter -- C runs those without JS -- and gating on stats().animating
    // instead turned this into a render every 400ms that never warmed anything,
    // because the storm table is never entirely still.
    if (env.layers.settling && env.layers.settling()) {
      if (env.layers.whenIdle) env.layers.whenIdle();
      return;
    }
    // One idle beat after the page lands, so the arrival frame is never the one
    // that pays for the next page either.
    if (env.cache('presentLabWarmDue') !== page) {
      env.cache('presentLabWarmDue', page);
      env.timeout(240);
      return;
    }
    env.cache('presentLabWarmed', page);
    var n = DEMOS.length, painted = 0;
    for (var step = -1; step <= 1; step += 2)
      painted += this._warmPage(env, ((page + step) % n + n) % n);
    if (painted) env.log('present_lab: prewarmed ' + painted + ' around page ' + page);
  },

  _warmPage(env, page) {
    var painted = 0, i;
    if (page === 0) {
      var size = this._catchSize(env);
      for (i = 0; i < CATCH_CARDS.length; i++)
        painted += this._warmFace(env, CATCH_CARDS[i], size.w, size.h);
    } else if (page === 1) {
      painted += uiPrewarm(env, this._deckTree(env));
    } else if (page === 2) {
      // Only the readable table is warmed. STRESS shares one spec across 16368
      // instances, so it has exactly one texture and nothing to paint ahead.
      var tile = this._stormTileSize(env);
      for (i = 0; i < DECK_FACES.length; i++)
        painted += this._warmFace(env, DECK_FACES[i], tile.w, tile.h);
    } else if (page === 3) {
      // Not a texture: compiling the shader and creating its surface is the
      // portal's whole arrival cost.
      if (!_shaderRes && this._shaderResources(env)) painted++;
    }
    return painted;
  },

  _sendCatch(env, i, dock, caught) {
    var key = 'catch:' + CATCH_CARDS[i].key;
    var d = this._catchDocks(env)[dock];
    var p = env.layers.present(key);
    env.layers.to(key, {
      cx: d.x, cy: d.y,
      rotation: (p ? p.rotation : 0) + (i % 2 ? -150 : 150),
      scale: caught ? 1.2 : 0.9 + i * 0.05,
      opacity: 1,
      duration: caught ? 950 : 3200 + i * 380,
      ease: caught ? 'spring' : 'ease'
    });
  },

  _retargetCatch(env) {
    var docks = this._catchDocks(env).length;
    var targets = this._catchTargets(env);
    var phase = (env.cache('presentLabCatchPhase') || 0) + 1;
    env.cache('presentLabCatchPhase', phase);
    for (var i = 0; i < targets.length; i++) {
      targets[i] = (targets[i] + 1 + ((i + phase) % 3)) % docks;
      this._sendCatch(env, i, targets[i], false);
    }
    env.cache('presentLabCatchTargets', targets);
    // The crosshairs are immediate-mode, so this asks for exactly one JS
    // repaint. Every frame of travel after it belongs to C.
    return claimed(true);
  },

  _catchCard(env, key) {
    var i = -1;
    for (var n = 0; n < CATCH_CARDS.length; n++) if (CATCH_CARDS[n].key === key) i = n;
    if (i < 0) return claimed(false);
    var at = env.layers.present('catch:' + key);
    var targets = this._catchTargets(env);
    targets[i] = (targets[i] + 2) % this._catchDocks(env).length;
    env.cache('presentLabCatchTargets', targets);
    env.state.catches = (env.state.catches || 0) + 1;
    this._sendCatch(env, i, targets[i], true);
    env.log('present_lab: caught ' + key + ' at ' +
            Math.round(at ? at.cx : 0) + ',' + Math.round(at ? at.cy : 0));
    return claimed(true);
  },

  // ---- 2. Shuffle ---------------------------------------------------------

  _shuffleDeck(env) {
    var order = env.state.deckOrder.slice();
    order.push(order.shift());
    order.push(order.shift());
    env.state.deckOrder = order;
    env.state.deckSel = '';
    env.state.deckMoves = (env.state.deckMoves || 0) + 1;
    return claimed(true);
  },

  _tapDeckCard(env, id) {
    var order = env.state.deckOrder.slice();
    var sel = env.state.deckSel || '';
    if (!sel) { env.state.deckSel = id; return; }
    if (sel === id) { env.state.deckSel = ''; return; }
    var a = order.indexOf(sel), b = order.indexOf(id);
    if (a >= 0 && b >= 0) { order[a] = id; order[b] = sel; env.state.deckOrder = order; }
    env.state.deckSel = '';
    env.state.deckMoves = (env.state.deckMoves || 0) + 1;
  },

  // ---- 3. Storm -----------------------------------------------------------

  _stormField(env) {
    var f = this._frame(env);
    var count = env.cache('presentLabStormCount') || 0;
    return count > 0 ? { f: f, count: count, batch: layerBatch(env) } : null;
  },

  // grid() allocates its slots in one pass, so the whole field is almost always
  // one contiguous run. Confirming that once turns the per-particle key hash +
  // strcmp (a native call and a string allocation each) into arithmetic.
  _stormBase(env, batch, count) {
    var cached = env.cache('presentLabStormBase');
    var first = batch.slot('storm:0');
    if (first < 0) return -1;
    if (cached && cached.first === first && cached.count === count)
      return cached.contiguous ? first : -1;
    var contiguous = batch.slot('storm:' + (count - 1)) === first + count - 1 &&
                     batch.slot('storm:' + (count >> 1)) === first + (count >> 1);
    env.cache('presentLabStormBase',
              { first: first, count: count, contiguous: contiguous });
    return contiguous ? first : -1;
  },

  // Patch a rotating window of the field instead of all of it: one sample stays
  // far under the patch ring, and consecutive samples sweep the whole 16K so
  // the wake still reaches every particle. Only particles the force actually
  // reaches are written — an untouched particle costs two typed-array reads,
  // while writing it would cost three patches and three live C animations.
  _sweepStorm(env, px, py, opts) {
    var s = this._stormField(env);
    if (!s || !s.batch) return false;
    var f = s.f, batch = s.batch, count = s.count;
    var base = this._stormBase(env, batch, count);
    var window = Math.min(count, opts.window);
    var start = (env.cache('presentLabStormCursor') || 0) % count;
    var reach = Math.max(f.w, f.h) * opts.reach;
    var floor = reach * (opts.floor || 0);
    var minX = f.x + 4, maxX = f.x + f.w - 4;
    var minY = f.y + 4, maxY = f.y + f.h - 4;
    var touched = 0;
    // Everything the loop needs is hoisted: reading PRESENT through
    // batch.get() cost a call plus a string->field lookup per particle, and at
    // 4,096 particles a sample that was ~50ms of JS. Touch samples arrive far
    // faster than that, so the unfinished input piles up until the system
    // calls the app unresponsive. Direct indexing keeps a sample at ~5ms.
    var present = batch.present, cap = batch.capacity;
    var fx = batch.fields.posX * cap, fy = batch.fields.posY * cap;
    var FPX = batch.fields.posX, FPY = batch.fields.posY;
    var FOP = batch.fields.opacity;
    var ease = batch.ease[opts.ease] || 0, dur = opts.duration;
    var reach2 = reach * reach, force = opts.force;
    for (var n = 0; n < window; n++) {
      var i = start + n;
      if (i >= count) i -= count;
      var slot = base >= 0 ? base + i : batch.slot('storm:' + i);
      var x = present[fx + slot], y = present[fy + slot];
      var dx = px - x, dy = py - y;
      var d2 = dx * dx + dy * dy;
      if (d2 >= reach2) continue;
      var d = Math.sqrt(d2) || 0.001;
      var near = 1 - d / reach;
      // Move along the radius and stop at a floor distance instead of pulling
      // everything onto the finger. A well that collapses is not just uglier:
      // thousands of blended quads landing on the same pixels serialise in the
      // GPU's per-tile blending and cost more than the whole rest of the frame.
      var nd = d - d * near * near * force;
      if (nd < floor) nd = floor;
      var nx = px - dx / d * nd, ny = py - dy / d * nd;
      if (nx < minX) nx = minX; else if (nx > maxX) nx = maxX;
      if (ny < minY) ny = minY; else if (ny > maxY) ny = maxY;
      var op = 0.2 + near * 0.72;
      if (op > 1) op = 1;
      batch.set(slot, FPX, nx, dur, ease)
           .set(slot, FPY, ny, dur, ease)
           // Opacity lands immediately: a third animation record per particle
           // costs as much per frame as the two that carry the motion.
           .set(slot, FOP, op, 0, 0);
      touched++;
    }
    env.cache('presentLabStormCursor', (start + window) % count);
    env.cache('presentLabStormTouched', touched);
    if (touched) batch.commit();
    return true;
  },

  // Direct manipulation writes PRESENT with duration 0 instead of easing to a
  // target. An eased bend leaves three live C animations per touched particle,
  // and at ~3,000 touched per sample that reached ~35,000 concurrent records —
  // the per-frame animation tick alone took the compositor from 90 to 45 FPS.
  // The finger already provides the motion; the field just follows it.
  // Coalescing keeps two sweeps from landing inside one displayed frame.
  _bendStorm(env, x, y) {
    var last = env.cache('presentLabBendAt') || 0;
    var now = Date.now();
    if (now - last < 12) return false;
    env.cache('presentLabBendAt', now);
    return this._sweepStorm(env, x, y,
      { window: 4096, reach: 0.34, force: 0.5, floor: 0.2,
        duration: 90, ease: 'ease' });
  },

  // The burst is a one-shot, so it can afford real animation records: they all
  // retire within the second and nothing else is competing for the tick.
  _burstStorm(env, x, y) {
    return this._sweepStorm(env, x, y,
      { window: 4096, reach: 0.5, force: -0.85, duration: 800, ease: 'spring' });
  },

  // ---- Deal: the whole field as one gesture --------------------------------
  // Every card in the field animates at once, from a single commit. 16368
  // cards x 2 fields is 32,736 patch entries, which fits the 65,536-entry ring
  // with room to spare; the cost lands as live animation records in C, and the
  // readout says how many. This is the page's actual claim, performed.

  // Resting opacity depends on the density: a quad field reads as weather at
  // 0.42, but a card you are meant to read has to be opaque.
  _stormRest(env) { return env.state.stormBlur ? 0.42 : 1; },

  _stormHome(L, i) {
    return { x: L.x + (i % L.columns + 0.5) * L.cellW,
             y: L.y + (Math.floor(i / L.columns) + 0.5) * L.cellH };
  },

  // Walk every card in the field once, handing the callback its slot and index
  // and taking back a target. One commit for the lot.
  _stormAll(env, fn) {
    var L = env.cache('presentLabStormLayout');
    var batch = layerBatch(env);
    if (!L || !batch) return 0;
    var count = L.count;
    var base = this._stormBase(env, batch, count);
    var moved = 0;
    var t0 = Date.now();
    for (var i = 0; i < count; i++) {
      var slot = base >= 0 ? base + i : batch.slot('storm:' + i);
      if (slot < 0) continue;
      if (fn(batch, slot, i, L) !== false) moved++;
    }
    if (moved) batch.commit();
    env.log('present_lab: stormAll cards=' + moved + ' base=' + base +
            ' ms=' + (Date.now() - t0));
    env.cache('presentLabStormTouched', moved);
    return moved;
  },

  // Phase one: the table collapses into a stack. Each card lands a little
  // further down-right than the one above it, so the pile shows an edge --
  // 16368 cards landing on one exact point is a single card. The spread used
  // to be a 9x23 lattice 2.4 cells wide, which read as a block of cards
  // three across rather than one deck.
  _dealCollapse(env) {
    var self = this;
    var moved = this._stormAll(env, function(batch, slot, i, L) {
      var cx = L.x + L.w / 2, cy = L.y + L.h / 2;
      var dur = 380 + (i % 64) * 3;
      // Later slots draw on top: the top card sits up-left, the bottom of the
      // pile peeks out down-right. A pixel of wobble keeps it hand-squared.
      var edge = L.cellW * 0.2;
      var rank = i / Math.max(1, L.count - 1);
      if (L.faces) {
        var groups = Math.ceil(L.count / L.faces);
        rank = ((i % L.faces) * groups + Math.floor(i / L.faces)) / Math.max(1, L.count - 1);
      }
      var depth = (0.5 - rank) * edge;
      var wobble = (i * 7) % 3 - 1;
      batch.set(slot, batch.fields.posX, cx + depth + wobble, dur, batch.ease.ease)
           .set(slot, batch.fields.posY, cy + depth, dur, batch.ease.ease);
    });
    if (!moved) return false;
    // Phase two runs from a timer: the fan has to start from where the collapse
    // left the cards, so it cannot be queued in the same commit. It is a
    // deadline, not a flag -- the tap itself asks for a repaint, and a bare
    // flag was consumed by that frame 60ms later, before anything had moved.
    env.cache('presentLabDealFan', Date.now() + 620);
    env.timeout(640);
    env.log('present_lab: deal collapse cards=' + moved);
    return true;
  },

  // Phase two: back to the table. The duration walks with the index, so the
  // field opens as a wave instead of a single sheet.
  _dealFan(env) {
    var self = this, rest = this._stormRest(env);
    var moved = this._stormAll(env, function(batch, slot, i, L) {
      var home = self._stormHome(L, i);
      var dur = 700 + (i % 128) * 3;
      batch.set(slot, batch.fields.posX, home.x, dur, batch.ease.spring)
           .set(slot, batch.fields.posY, home.y, dur, batch.ease.spring)
           .set(slot, batch.fields.opacity, rest, dur, batch.ease.ease);
    });
    env.log('present_lab: deal fan cards=' + moved);
    return moved > 0;
  },

  // A cut: the deck splits at the tap and the halves slide apart, then square
  // themselves back up. Reuses the fan for the second half of the gesture.
  _cutStorm(env, y) {
    var moved = this._stormAll(env, function(batch, slot, i, L) {
      var present = batch.present, cap = batch.capacity;
      var py = present[batch.fields.posY * cap + slot];
      var px = present[batch.fields.posX * cap + slot];
      var dir = py < y ? -1 : 1;
      // Wrap the half round the table instead of clamping it at the edge.
      // Clamping looked harmless and cost 350ms a frame: every card that ran
      // off the side landed on the same few columns, and a thousand blended
      // quads on one pixel serialise in the GPU's per-tile blending. Wrapping
      // keeps the density even -- and it is what a riffle looks like anyway.
      var to = px + dir * L.w * 0.16;
      if (to > L.x + L.w) to -= L.w;
      if (to < L.x) to += L.w;
      batch.set(slot, batch.fields.posX, to, 240, batch.ease.ease);
    });
    if (!moved) return false;
    env.cache('presentLabDealFan', Date.now() + 300);
    env.timeout(320);
    env.log('present_lab: storm cut at y=' + Math.round(y) + ' cards=' + moved);
    return true;
  },

  // Drag is a loupe, not a wind: cards near the finger grow and darken where
  // they stand. Direct manipulation again -- duration 0, so no animation
  // record survives the sample -- and the window rotates, so cards the finger
  // has left are returned to size by a later sample rather than by bookkeeping.
  _lensStorm(env, px, py) {
    var last = env.cache('presentLabLensAt') || 0;
    var now = Date.now();
    // Coalesce to the rate the compositor is actually achieving. A fixed 12ms
    // gate queues two or three samples per displayed frame when the scene is
    // heavy: the extra commits are never seen, and they push the finger's real
    // position further behind what is on screen.
    // Gate at roughly one sample per displayed frame. This used to follow p95
    // with a 32ms ceiling, which fed back on itself: a slow deal pushed p95 up,
    // the gate throttled the loupe to 30 samples/s, and the FPS meter -- which
    // counts frames that changed -- then reported the throttle as the frame
    // rate. Frames cost ~10ms now, so the ceiling belongs near a vsync.
    var stats = env.layers.stats();
    var gate = clamp(Math.round(stats.p95Ms || 10), 8, 16);
    if (now - last < gate) return false;
    // ...and skip samples the finger has barely moved through. Measured: a
    // sample that touches ONE card costs the same frame as one that touches
    // 2048 of them (27 FPS either way), so the frame is a per-change constant
    // -- a full-scene recomposite -- and the only lever this page has is to
    // ask for fewer of them.
    var at = env.cache('presentLabLensXY');
    if (at && Math.abs(at.x - px) + Math.abs(at.y - py) < 2) return false;
    env.cache('presentLabLensXY', { x: px, y: py });
    env.cache('presentLabLensAt', now);
    var s = this._stormField(env);
    if (!s || !s.batch) return false;
    var f = s.f, batch = s.batch, count = s.count;
    var base = this._stormBase(env, batch, count);
    // Three fields per card, not five: the field is dealt square and never
    // rotated, so mat1/mat4 are already zero and writing them again is pure
    // cost.
    //
    // Measured, because the guesses were all wrong: with a finger down this
    // page runs at ~37 FPS, and that number does not move whether the window
    // is 1024 or 2048, whether cards magnify 1.4x or not at all. It is not the
    // patches and it is not the fill -- it is one full-scene redraw per touch
    // sample with 16368 instances in the scene. The old bend paid exactly the
    // same; nobody had measured it mid-gesture, only after.
    var window = Math.min(count, 2048);
    var start = (env.cache('presentLabStormCursor') || 0) % count;
    var reach = Math.max(f.w, f.h) * 0.17, reach2 = reach * reach;
    var present = batch.present, cap = batch.capacity;
    var fx = batch.fields.posX * cap, fy = batch.fields.posY * cap;
    var M0 = batch.fields.mat0, M5 = batch.fields.mat5;
    var FOP = batch.fields.opacity;
    var rest = this._stormRest(env);
    var stressField = !!env.state.stormBlur;
    // One sample interval, measured, so the glide always lands about when the
    // next sample arrives -- no lag, no overshoot if the finger stops.
    var glide = clamp(now - last, 16, 40);
    var EASE = batch.ease.ease;
    var touched = 0;
    for (var n = 0; n < window; n++) {
      var i = start + n;
      if (i >= count) i -= count;
      var slot = base >= 0 ? base + i : batch.slot('storm:' + i);
      var x = present[fx + slot], y = present[fy + slot];
      var dx = px - x, dy = py - y;
      var d2 = dx * dx + dy * dy;
      var near = d2 >= reach2 ? 0 : 1 - Math.sqrt(d2) / reach;
      // Magnification is paid in fill, and fill is paid per magnified card:
      // 2.9x linear over a 0.22 reach was ~8x the area on ~2000 cards and cost
      // two thirds of the frame rate. 1.55x over a smaller reach reads as the
      // same loupe and costs about a tenth of the fill.
      // Stress tiles are already five cells wide -- that oversizing IS the
      // fill test -- so magnifying them further multiplies the one cost the
      // mode exists to measure. There the loupe is opacity only.
      var mag = stressField ? 1 : 1 + near * near * 1.4;
      // Ease to the finger over one sample interval instead of snapping to it.
      // Touch arrives ~36 times a second, so a snap can only ever show 36
      // distinct images however fast the panel runs; handing C a short
      // animation lets it fill the gaps at panel rate. This is the engine's
      // entire premise applied to its own input path.
      batch.set(slot, M0, mag, glide, EASE)
           .set(slot, M5, mag, glide, EASE)
           .set(slot, FOP, rest + near * (1 - rest), glide, EASE);
      touched++;
    }
    env.cache('presentLabStormCursor', (start + window) % count);
    env.cache('presentLabStormTouched', touched);
    if (touched) batch.commit();
    return true;
  },

  // The finger leaves mid-window, so whatever it was over stays magnified.
  // One pass over the whole field puts it back: 3 fields x 16368 is 49,104
  // patch entries, still inside the ring, and it is the only place this page
  // writes every card without the user asking for it.
  _settleStorm(env) {
    var rest = this._stormRest(env);
    var moved = this._stormAll(env, function(batch, slot, i, L) {
      batch.set(slot, batch.fields.mat0, 1, 220, batch.ease.ease)
           .set(slot, batch.fields.mat5, 1, 220, batch.ease.ease)
           .set(slot, batch.fields.opacity, rest, 220, batch.ease.ease);
    });
    if (moved) env.log('present_lab: lens settle cards=' + moved);
    return moved > 0;
  },

  _gustStorm(env) {
    var phase = (env.cache('presentLabStormPhase') || 0) + 1;
    env.cache('presentLabStormPhase', phase);
    var f = this._frame(env);
    var cx = f.x + f.w / 2, cy = f.y + f.h / 2;
    var count = env.cache('presentLabStormCount') || 48;
    var movers = Math.min(count, 1024);
    var batch = layerBatch(env);
    // Same contiguous-slot trick the drag sweep uses: 1,024 hashed key lookups
    // (with a string built for each) cost more than the 7,168 field writes.
    var base = batch ? this._stormBase(env, batch, count) : -1;
    // Same hoisting as the drag sweep: numeric field ids and direct PRESENT
    // indexing instead of a call plus a string lookup per field per particle.
    var present = batch ? batch.present : null, cap = batch ? batch.capacity : 0;
    var FLD = batch ? batch.fields : null;
    var fx = batch ? FLD.posX * cap : 0, fy = batch ? FLD.posY * cap : 0;
    var EASE = batch ? batch.ease.ease : 0, SPRING = batch ? batch.ease.spring : 0;
    for (var i = 0; i < movers; i++) {
      var a = phase * 0.83 + i * 1.91;
      var key = 'storm:' + i;
      if (batch) {
        var slot = base >= 0 ? base + i : batch.slot(key);
        var oldX = present[fx + slot];
        var oldY = present[fy + slot];
        var duration = 12000 + (i % 8) * 120;
        var ease = i % 5 === 0 ? SPRING : EASE;
        var angle = (phase * 190 + i * 23) * Math.PI / 180;
        var scale = 0.82 + ((i * 7 + phase) % 8) * 0.045;
        batch.set(slot, FLD.posX, clamp((oldX || cx) + Math.sin(a) * f.w * 0.055,
                                     f.x + 8, f.x + f.w - 8), duration, ease)
             .set(slot, FLD.posY, clamp((oldY || cy) + Math.cos(a * 1.17) * f.h * 0.075,
                                     f.y + 8, f.y + f.h - 8), duration, ease)
             .set(slot, FLD.mat0, Math.cos(angle) * scale, duration, ease)
             .set(slot, FLD.mat1, Math.sin(angle) * scale, duration, ease)
             .set(slot, FLD.mat4, -Math.sin(angle) * scale, duration, ease)
             .set(slot, FLD.mat5, Math.cos(angle) * scale, duration, ease)
             .set(slot, FLD.opacity, 0.28 + ((i * 5 + phase) % 7) * 0.035,
                  duration, ease);
      } else {
        var p = env.layers.present(key);
        env.layers.to(key, {
          cx: clamp((p ? p.cx : cx) + Math.sin(a) * f.w * 0.055,
                    f.x + 8, f.x + f.w - 8),
          cy: clamp((p ? p.cy : cy) + Math.cos(a * 1.17) * f.h * 0.075,
                    f.y + 8, f.y + f.h - 8),
          rotation: (p ? p.rotation : 0) + (i % 2 ? -1 : 1) * (190 + i % 7 * 23),
          scale: 0.82 + ((i * 7 + phase) % 8) * 0.045,
          opacity: 0.28 + ((i * 5 + phase) % 7) * 0.035,
          duration: 12000 + (i % 8) * 120,
          ease: i % 5 === 0 ? 'spring' : 'ease'
        });
      }
    }
    if (batch) batch.commit();
    env.log('present_lab: storm gust phase=' + phase +
            ' movers=' + movers + ' retained=' + count);
  },

  // ---- 4. Portal ----------------------------------------------------------

  _shaderResources(env) {
    var gl = env.layers && env.layers.gl;
    if (!gl || !gl.createProgram || !gl.createSurface) return null;
    var ink = isEinkSlow(env) ? 1 : 0;
    var r = _shaderRes;
    if (r && r.version === 5 && r.ink === ink &&
        r.program && r.vertices && r.surface && r.texture) return r;
    var vs =
      'attribute vec2 a_position;\n' +
      'varying vec2 v_uv;\n' +
      'void main(){ v_uv=a_position*.5+.5; gl_Position=vec4(a_position,0.,1.); }\n';
    // Both programs compute the same field; they differ only in what the panel
    // can print. A colour panel gets the colour ramp. E-ink has no hue and
    // about four usable greys, so the ramp lands as mud -- there the field is
    // thresholded against a rotated dot screen and comes out 1-bit, with
    // density carrying tone. It is the same real GLES program either way.
    // u_time is written by the engine every frame while the batch repeats, so
    // the field moves on its own; u_phase stays the user's Warp control and
    // rides on top of it.
    var field =
      ' float t=u_time+u_phase;\n' +
      ' vec2 p=(v_uv-u_center)*vec2(u_resolution.x/u_resolution.y,1.)/u_zoom;\n' +
      ' float a=atan(p.y,p.x), r=length(p);\n' +
      ' float rings=.5+.5*cos(42.*r-2.2*t+7.*sin(a*3.+t*.6));\n' +
      ' float spokes=.5+.5*cos(a*12.-t*.9+r*13.);\n' +
      ' float halo=exp(-10.*abs(r-.28-.06*sin(t*1.7)));\n';
    var fs = ink
      ? 'precision highp float;\n' +
        'uniform vec2 u_resolution; uniform vec2 u_center; uniform float u_phase;\n' +
        'uniform float u_time; uniform float u_zoom;\n' +
        'varying vec2 v_uv;\n' +
        'void main(){\n' + field +
        ' float g=clamp(pow(rings*spokes,.7)+halo,0.,1.);\n' +
        ' vec2 q=gl_FragCoord.xy;\n' +
        ' float dot=.5+.25*sin((q.x+q.y)*.7)+.25*sin((q.x-q.y)*.7);\n' +
        ' float pen=step(dot,g);\n' +
        ' gl_FragColor=vec4(vec3(1.-pen),1.);\n' +
        '}\n'
      : 'precision highp float;\n' +
        'uniform vec2 u_resolution; uniform vec2 u_center; uniform float u_phase;\n' +
        'uniform float u_time; uniform float u_zoom;\n' +
        'varying vec2 v_uv;\n' +
        'void main(){\n' + field +
        ' vec3 cold=vec3(.03,.12,.28), hot=vec3(1.,.31,.08);\n' +
        ' vec3 c=mix(cold,hot,pow(rings*spokes,.7));\n' +
        ' c+=vec3(.1,.5,1.)*halo;\n' +
        ' gl_FragColor=vec4(c,1.);\n' +
        '}\n';
    var surface = gl.createSurface(512, 768);
    if (!surface) return null;
    r = {
      version: 5, ink: ink,
      program: gl.createProgram(vs, fs),
      vertices: gl.createBuffer(new Float32Array([-1,-1, -1,1, 1,-1, 1,1])),
      surface: surface.surface, texture: surface.texture,
      resolution: 0, center: 0, phase: 0, time: 0, zoom: 0
    };
    r.resolution = gl.uniform(r.program, 'u_resolution');
    r.center = gl.uniform(r.program, 'u_center');
    r.phase = gl.uniform(r.program, 'u_phase');
    r.time = gl.uniform(r.program, 'u_time');
    r.zoom = gl.uniform(r.program, 'u_zoom');
    _shaderRes = r;
    return r;
  },

  // Pinch zoom: the live factor while fingers are down, the settled one in
  // state after. 1 = the field as designed.
  _portalZoom(env) {
    var z = env.cache('presentLabPortalPinchZoom');
    return z != null ? z : (env.state.portalZoom || 1);
  },

  // Like steering, a pinch only rewrites the command stream: no JS frame.
  _pinchPortal(env, pinch) {
    var base = env.state.portalZoom || 1;
    var z = clamp(base * (pinch.scale || 1), 0.4, 5);
    if (pinch.ended) {
      env.cache('presentLabPortalPinchZoom', null);
      if (!pinch.cancelled) env.state.portalZoom = z;
    } else {
      env.cache('presentLabPortalPinchZoom', z);
    }
    return this._paintShader(env, false);
  },

  _portalCenter(env) {
    var c = env.cache('presentLabPortalCenter');
    return (c && c.u != null) ? c : { u: 0.5, v: 0.5 };
  },

  _paintShader(env, pulse) {
    var r = this._shaderResources(env), batch = layerGL(env);
    if (!r || !batch) return false;
    var c = this._portalCenter(env);
    batch.target(r.surface)
      .clear(0.015, 0.02, 0.04, 1)
      .use(r.program)
      .bind(r.vertices, 2, 0)
      .uniform(r.resolution, [512, 768])
      .uniform(r.center, [c.u, c.v])
      .uniform(r.phase, [env.state.shaderPhase || 0])
      .uniform(r.zoom, [this._portalZoom(env)])
      .uniformTime(r.time)
      .draw(batch.modes.TRIANGLE_STRIP, 0, 4)
      .commit();
    // From here the worker re-runs exactly this batch every vsync with a new
    // u_time. The page stops needing JS at all -- the commits counter below
    // will sit still while the shader keeps moving, which is the point.
    if (batch.repeat) batch.repeat(true);
    env.cache('presentLabGlCommits', (env.cache('presentLabGlCommits') || 0) + 1);
    if (pulse && env.layers.present(PROBE_KEY)) {
      var p = env.layers.present(PROBE_KEY);
      var phase = env.state.shaderPhase || 0;
      // Where the chip goes is declared: the tree places it at this spot with
      // this transition on the repaint Warp asks for. The spin is not a
      // position, and the tree has no rotation, so it stays a to().
      env.cache('presentLabProbe', {
        u: phase % 2 ? 0.77 : 0.23, v: phase % 3 ? 0.30 : 0.70,
        duration: 1700, ease: 'spring'
      });
      env.layers.to(PROBE_KEY, {
        rotation: (p ? p.rotation : 0) + 360, duration: 1700, ease: 'spring'
      });
    }
    env.log('present_lab: app GL command stream phase=' + (env.state.shaderPhase || 0));
    return true;
  },

  // Steering repaints the shader and drags the GL chip along with the finger,
  // both from the input pulse. No JS render frame is involved: the command
  // stream marks the scene dirty and the render worker picks it up at vsync.
  _steerPortal(env, x, y) {
    var f = this._frame(env);
    env.cache('presentLabPortalCenter', {
      u: clamp((x - f.x) / Math.max(1, f.w), 0.05, 0.95),
      v: clamp(1 - (y - f.y) / Math.max(1, f.h), 0.05, 0.95)
    });
    // A live drag has no layout() run behind it (steering asks for no JS
    // frame), so the chip follows the finger with a to() from input. The spot
    // is also recorded, so the next layout declares the chip where the finger
    // left it instead of snapping it home.
    env.cache('presentLabProbe', {
      u: (x - f.x) / Math.max(1, f.w), v: (y - f.y) / Math.max(1, f.h),
      duration: 130, ease: 'ease'
    });
    if (env.layers.present(PROBE_KEY))
      env.layers.to(PROBE_KEY, { cx: x, cy: y, duration: 130, ease: 'ease' });
    return this._paintShader(env, false);
  },

  // ---- layout: every page's retained body ---------------------------------
  //
  // Each page returns its tree here; the reconciler turns it into keyed cards
  // before render() runs. What is NOT in a tree, and why (see the report in
  // the commit that made this split):
  //   - header chrome (nav title, action, page title, FPS badge): its motion is
  //     bound to the native swipe (swipeHeader/swipeMove) and the FPS badge is
  //     a native `metric` card the reconciler cannot declare.
  //   - the five flying catch cards: C flies them with rotation and scale from
  //     onInput to(); a tree node is re-targeted to its laid-out spot on every
  //     reconcile, which would stop them mid-air.
  //   - the storm field: a 16K grid()/keep() run moved by SoA patches; same
  //     re-targeting problem, and a node per card would not fit a frame.

  layout(env) {
    if (!env.ui) return null;
    var page = clamp(env.state.demoPage || 0, 0, DEMOS.length - 1);
    if (page === 0) return this._catchTree(env);
    if (page === 1) return this._deckTree(env);
    if (page === 2) return this._stormTree(env);
    return this._portalTree(env);
  },

  // Nodes that should simply appear where they are declared: no enter fade, no
  // travel. (A zero duration falls back to the default in the reconciler's
  // enter path, so the entrance is made invisible by starting at rest instead.)
  _still(opts) {
    opts.transition = { duration: 0, ease: 'ease', enterScale: 1 };
    opts.enter = { opacity: 1, scale: 1 };
    return opts;
  },

  // Catch: the table (empty slots, the slot each card is headed for, the score)
  // is MODEL, so it is one retained canvas repainted only when a target or the
  // score changes. The cards it is about stay imperative (see layout()).
  _catchTree(env) {
    var f = this._frame(env), self = this;
    var docks = this._catchDocks(env);
    var targets = this._catchTargets(env).slice();
    var size = this._catchSize(env);
    var catches = env.state.catches || 0;
    // Two cards headed for one slot stack their labels downward, and the
    // bottom slot's can run past the stage. The canvas is transparent and
    // reaches a few label lines below the stage so those still print over the
    // page copy, exactly as the immediate-mode table did.
    var spill = FONT.tiny * 4;
    return env.ui.zstack({ key: 'catch:root', x: f.x, y: f.y, w: f.w, h: f.h }, [
      env.ui.canvas(this._still({
        key: 'catch:table', x: f.x, y: f.y, w: f.w, h: f.h + spill, z: 5,
        deps: [targets, catches, size.w, size.h, f.w, f.h, isEinkSlow(env)],
        draw: function(ctx) {
          self._drawCatchTable(ctx, env, f, docks, targets, size, catches);
        }
      }))
    ]);
  },

  // Storm: the two readout chips. The table itself is declared in render.
  _stormTree(env) {
    var f = this._frame(env);
    var kids = [];
    if (!this._stormDeferred(env)) {
      var stats = env.layers.stats();
      var plan = this._stormPlan(env, stats);
      var head = plan.stress ? plan.count + ' CARDS  /  1 BATCH  /  25-TAP  /  STRESS'
                             : plan.count + ' CARDS  /  TAP HERE FOR STRESS';
      // Two lines, and the second one is the interesting one. "16368 instances"
      // is a claim about a number; draw calls, live animation records and how
      // many cards the last touch actually reached are what the number costs.
      var cost = [];
      if (stats.drawCalls != null) cost.push(stats.drawCalls + ' DRAW');
      if (stats.activeAnimations != null) cost.push(stats.activeAnimations + ' ANIM');
      var moved = env.cache('presentLabStormTouched');
      if (moved != null) cost.push(moved + ' MOVED');
      // Retained chips above the field: grid() spends z from its base upward,
      // one per instance, so they ride above the whole run.
      var hudH = FONT.tiny + GAP;
      var hudZ = 100 + plan.count + 8;
      var chip = function(key, text, row, hit) {
        if (!text) return;
        kids.push(env.ui.text(text, this._still({
          key: key,
          x: f.x + GAP, y: f.y + GAP + row * (hudH + Math.round(GAP / 2)),
          w: Math.round(textWidth(text, FONT.tiny)) + GAP * 2, h: hudH,
          radius: Math.round(hudH / 2),
          fill: '#FFFFFF', border: '#111111', color: '#111111', fontSize: FONT.tiny,
          hit: hit || '', z: hudZ + row
        })));
      }.bind(this);
      chip('storm:hud0', head, 0, 'storm:filter');
      chip('storm:hud1', cost.join('  /  '), 1);
    }
    return env.ui.zstack({ key: 'storm:root', x: f.x, y: f.y, w: f.w, h: f.h }, kids);
  },

  _portalLive(env) {
    // appGl: the host really runs env.layers.gl (Android's GLES worker, the
    // iOS GL thread). Absent capabilities = Android, which has it.
    return hostSupports(env, 'appGl') && !!env.layers.gl && !!env.layers.stats().gpu;
  },

  // Portal: the shader's layer and the ordinary chrome riding above it.
  _portalTree(env) {
    var f = this._frame(env), kids = [];
    var r = this._portalLive(env) ? this._shaderResources(env) : null;
    if (r) {
      kids.push(env.ui.image(r.texture, this._still({
        key: 'shader:portal', x: f.x, y: f.y, w: f.w, h: f.h, radius: 24,
        // A blank label: an image node without one is labelled 'IMAGE', which
        // only shows if the bind fails -- and then it should show nothing.
        label: ' ', fill: '#111111', border: '#111111',
        hit: 'shader:portal', z: 100,
        anchorX: 0.5, anchorY: 0.5, clip: { x: 0, y: 0, w: f.w, h: f.h }
      })));
      // Chips are sized from their own type, not from a scaled pixel slab: at
      // 2.6x a "108px" pill came out 283px wide and read as a button, not a tag.
      var probeH = FONT.small + GAP * 2;
      var probeW = Math.round(FONT.small * 3.4);
      var at = env.cache('presentLabProbe') || { u: 0.23, v: 0.70 };
      kids.push(env.ui.text('GL', {
        key: 'shader:probe',
        x: Math.round(f.x + f.w * at.u - probeW / 2),
        y: Math.round(f.y + f.h * at.v - probeH / 2),
        w: probeW, h: probeH, radius: Math.round(probeH / 2),
        fill: '#FFFFFF', border: '#111111', color: '#111111', fontSize: FONT.small, z: 110,
        transition: { duration: at.duration || 0, ease: at.ease || 'ease', enterScale: 1 },
        enter: { opacity: 1, scale: 1 }
      }));

      // The claim of this page is composition: the render worker paints a
      // shader into ONE retained layer, and ordinary widgets sit on top of it
      // at the same vsync. A page that is nothing but the shader cannot show
      // that, so here is a piece of ordinary app chrome doing exactly that.
      var sheetW = Math.min(f.w - GAP * 4, uiSize(520, env));
      var titleH = FONT.body + GAP;
      var subH = FONT.tiny + GAP;
      var sheetH = titleH + subH + GAP * 2;
      var sheetCy = f.y + f.h - sheetH / 2 - GAP * 2;
      var sheetX = f.x + (f.w - sheetW) / 2, sheetY = sheetCy - sheetH / 2;
      kids.push(env.ui.box(this._still({
        key: 'shader:sheet', x: sheetX, y: sheetY, w: sheetW, h: sheetH,
        radius: Math.round(FONT.body * 0.7), fill: '#FFFFFF', border: '#111111', z: 111
      })));
      kids.push(env.ui.text('Warp field', this._still({
        key: 'shader:title', x: sheetX + GAP, y: sheetY + GAP, w: sheetW - GAP * 2, h: titleH,
        fill: '#FFFFFF', border: '#FFFFFF', color: '#111111', fontSize: FONT.body, z: 112
      })));
      kids.push(env.ui.text('ONE GL LAYER  ·  CHROME ABOVE IT', this._still({
        key: 'shader:sub', x: sheetX + GAP, y: sheetY + sheetH - GAP - subH,
        w: sheetW - GAP * 2, h: subH,
        fill: '#FFFFFF', border: '#FFFFFF', color: '#111111', fontSize: FONT.tiny, z: 112
      })));
      // The meter rides above the sheet as its own layer: it is the only thing
      // here whose text changes, and only it repaints when it does.
      var meterLabel = 'GL COMMITS  ' + (env.cache('presentLabGlCommits') || 0);
      var meterH = FONT.tiny + GAP * 2;
      var meterW = Math.round(meterLabel.length * FONT.tiny * 0.62) + GAP * 4;
      kids.push(env.ui.text(meterLabel, this._still({
        key: 'shader:meter', x: f.x + f.w - meterW - GAP * 2, y: sheetY - meterH - GAP,
        w: meterW, h: meterH, radius: Math.round(meterH / 2),
        fill: '#111111', border: '#111111', color: '#FFFFFF', fontSize: FONT.tiny, z: 112
      })));
    }
    return env.ui.zstack({ key: 'shader:root', x: f.x, y: f.y, w: f.w, h: f.h }, kids);
  },

  // Split out of layout() so the prewarm can build the same tree while the deck
  // is not the page on screen.
  _deckTree(env) {
    if (!env.ui) return null;
    var f = this._frame(env);
    var order = env.state.deckOrder || DECK_IDS;
    var sel = env.state.deckSel || '';
    var moves = env.state.deckMoves || 0;
    var self = this;
    var kids = [env.ui.canvas({
      key: 'deck:canvas', x: f.x, y: f.y, w: f.w, h: f.h, z: 5,
      // A deps-less canvas paints once per process, and env.cache outlives a
      // hot reload -- so an edit to the felt kept showing the old texture.
      // Keying on the stage rectangle repaints when the panel changes and
      // leaves the repaint counter at 1 the rest of the time.
      deps: [f.w, f.h, isEinkSlow(env)],
      draw: function(ctx) {
        var n = (env.cache('presentLabDeckRepaints') || 0) + 1;
        env.cache('presentLabDeckRepaints', n);
        ctx.clear(inkBg(env, '#F4F1EA')); ctx.setColor(inkGuide(env, '#D1CCC1'));
        // Parallel diagonals read as felt; the starburst they replaced pointed
        // at nothing and pulled the eye off the table.
        var step = Math.max(28, Math.round(f.w / 10));
        for (var x = -f.h; x < f.w; x += step) ctx.drawLine(x, 0, x + f.h, f.h);
        ctx.setColor(inkMuted(env, '#8A8479')); ctx.setFont(FONT.tiny);
        ctx.fillText('CPU REPAINTS  ' + n, GAP, GAP);
      }
    }).transition(env.ui.FADE)];

    // Six stacks on the felt: two face down and a readable card on top. The
    // stack is a painted texture (deps = its own identity + selection), so a
    // reorder moves textures the C engine already holds and repaints nothing.
    var cols = 2, rows = Math.ceil(order.length / cols);
    var band = f.h * 0.80, cellH = Math.floor(band / rows);
    var depth = Math.max(5, Math.round(f.h * 0.011));
    var cardW = Math.min(Math.round(f.w * 0.32),
                         Math.round((cellH - depth * 2 - GAP * 2) / 1.4));
    cardW = Math.max(48, cardW);
    var cardH = Math.round(cardW * 1.4);
    var itemW = cardW + depth * 2, itemH = cardH + depth * 2;
    for (var i = 0; i < order.length; i++) {
      var id = order[i], face = DECK_STACKS[id] || DECK_STACKS.A;
      var col = i % cols, row = Math.floor(i / cols);
      var cx = f.x + f.w * (col ? 0.70 : 0.30);
      var picked = sel === id;
      // A picked stack lifts off the table -- the engine animates the move, so
      // selection is a position, not a colour swap that would cost the face.
      var cy = f.y + f.h * 0.14 + cellH * (row + 0.5) - (picked ? depth * 3 : 0);
      kids.push(env.ui.canvas({
        key: 'deck:' + id,
        x: Math.round(cx - itemW / 2), y: Math.round(cy - itemH / 2),
        w: itemW, h: itemH, z: 20 + i,
        deps: [id, picked, cardW],
        draw: (function(stackFace, isPicked) {
          return function(c) {
            drawCardBack(c, env, depth * 2, 0, cardW, cardH);
            drawCardBack(c, env, depth, depth, cardW, cardH);
            drawCardFace(c, env, stackFace, 0, depth * 2, cardW, cardH);
            if (isPicked) {
              // Selection is a lift ring around the whole stack, not a colour
              // swap: on e-ink a filled card would lose its own face.
              c.setColor('#111111');
              c.setLineWidth(Math.max(3, RULE));
              c.strokeRect(1, 1, cardW + depth * 2 - 2, cardH + depth * 2 - 2);
              c.setLineWidth(1);
            }
          };
        })(face, picked),
        // ui.SPRING is 420ms -- right for a control settling, too quick for a
        // hand moving a stack of cards. A swap you can follow with your eye is
        // also the only way to see that the stacks travel rather than redraw.
        transition: DECK_MOVE
      }).enter({ x: i % 2 ? -200 : 200, scale: 0.72, duration: 760, ease: 'spring' })
        .exit({ y: 120, scale: 0.6, duration: 420, ease: 'ease' })
        .on({ tap: (function(cardId) {
          return function(e) { self._tapDeckCard(e, cardId); e.invalidate(); return claimed(true); };
        })(id) }));
    }

    // Only this badge names the move count, so only this one layer repaints
    // when the deck reorders. The felt backdrop keeps its first texture.
    // Top right, out of the stacks' way: the bottom row of a six-stack table
    // reaches within a card of the stage floor.
    var badgeLabel = 'REORDERS  ' + moves;
    var badgeW = Math.min(Math.round(f.w * 0.45),
                          Math.round(badgeLabel.length * FONT.tiny * 0.62) + GAP * 4);
    kids.push(env.ui.text(badgeLabel, {
      key: 'deck:badge',
      // Sized from its own text, not from a scaled 210px slab: at 420dpi that
      // slab was 450px wide and ran straight over the repaint counter.
      x: Math.round(f.x + f.w - badgeW - GAP), y: Math.round(f.y + GAP),
      w: badgeW, h: Math.round(FONT.tiny * 2.2), fill: '#111111', border: '#111111', color: '#FFFFFF',
      radius: 23, fontSize: FONT.tiny, z: 60, deps: [moves]
    }));

    return env.ui.zstack({ key: 'deck:root', x: f.x, y: f.y, w: f.w, h: f.h }, kids);
  },

  render(ctx, env) {
    env.log('present_lab: JS render page=' + (env.state.demoPage || 0));
    _measureCtx = ctx;
    // A chip layout() had to guess the width of is re-laid out from real
    // metrics on the next frame.
    if (_measureGuessed) { _measureGuessed = false; env.timeout(1); }
    keepUiTextures(env);
    ctx.clear(inkBg(env, '#FAFAF7'));
    var page = clamp(env.state.demoPage || 0, 0, DEMOS.length - 1);
    env.state.demoPage = page;
    var demo = DEMOS[page];

    // Swipes discard the page they leave, but layers outlive the widget: a hot
    // reload (or a restored state) can put a different page on screen with the
    // last one's layers still retained -- the portal's shader surface painting
    // straight over the deck. Reconcile against what is actually on screen.
    var lastPage = env.cache('presentLabLivePage');
    if (lastPage !== page) {
      for (var gone = 0; gone < DEMOS.length; gone++)
        if (gone !== page) this._discardPageBody(env, gone);
      env.cache('presentLabLivePage', page);
      // A repeating GL batch keeps the worker drawing every vsync forever.
      // That is the point on the portal page and a battery leak on any other,
      // so leaving switches it off; _paintShader turns it back on.
      if (page !== 3 && env.layers.gl && env.layers.gl.repeat)
        env.layers.gl.repeat(false);
    }
    var pendingHeader = env.cache('presentLabHeaderTransition');
    if (pendingHeader && (pendingHeader.from < 0 || pendingHeader.from >= DEMOS.length ||
                          pendingHeader.to < 0 || pendingHeader.to >= DEMOS.length))
      env.cache('presentLabHeaderTransition', null);
    var retainedHeader = !!env.layers && !isEinkSlow(env);
    var navTitleSlot = {};
    var headerBottom = drawHeader(ctx, env, 'PRESENT Lab', {
      action: { label: demo.action, id: 'demo_action', filled: true, reserveOnly: true },
      titleReserveOnly: retainedHeader,
      titleSlot: navTitleSlot
    });

    // layout() already placed this frame's tree from its own estimate of the
    // header; if drawHeader disagrees, remember the real value and lay out
    // again on the next frame.
    var guess = this._geom(env);
    env.cache('presentLabHeaderBottom', { w: env.w, h: env.h, v: headerBottom });
    if (guess.headerBottom !== headerBottom) {
      env.log('present_lab: header estimate ' + guess.headerBottom + ' != ' + headerBottom);
      env.timeout(1);
    }
    var g = this._geom(env, headerBottom);
    var pagerH = g.pagerH, pagerY = g.pagerY, titleY = g.titleY;
    var bodyY = g.bodyY, bodyBottom = g.bodyBottom;
    // Header action, page heading and FPS are fixed chrome whose state is
    // scrubbed/faded. Only the body below them moves horizontally.
    env.cache('presentLabSwipeRegion', {
      y: bodyY, h: Math.max(1, pagerY - bodyY)
    });

    this._drawNavTitle(env, page, navTitleSlot, retainedHeader);
    this._drawHeaderAction(ctx, env, page);
    this._drawPageTitle(ctx, env, page, titleY);

    // Page bodies are layout()'s. What is left here is what cannot be a node
    // yet (see layout()) and the parts of a page that are plain pixels.
    if (page === 0) this._declareCatchCards(env);
    else if (page === 2) this._drawStorm(ctx, env);
    else if (page === 3) this._drawPortal(ctx, env);

    ctx.setFont(FONT.small);
    // The page copy is the only explanation of what the demo is doing, so it
    // has to be black on e-ink -- grey text dithers to mud on the panel.
    ctx.setColor(inkMuted(env, '#555555'));
    var lines = wrapText(ctx, demo.copy, env.w - PAD * 2);
    var copyY = bodyBottom + GAP;
    for (var li = 0; li < lines.length && li < 2; li++) {
      var tm = ctx.measureText(lines[li]);
      ctx.fillText(lines[li], Math.floor((env.w - tm.width) / 2), copyY + li * (FONT.small + 4));
    }

    ctx.setColor('#111111');
    this._drawFps(ctx, env, titleY, page);
    var pagerTransition = env.cache('presentLabHeaderTransition');
    drawPageIndicator(ctx, env, page, DEMOS.length, PAD, pagerY,
                      env.w - PAD * 2, pagerH,
                      { transition: pagerTransition, wrap: true });
    if (pagerTransition) env.cache('presentLabHeaderTransition', null);
    this._warmNeighbours(env, page);
    keepUiTextures(env);
  },

  _headerActionRect(ctx, env, page) {
    ctx.setFont(FONT.back);
    var m = ctx.measureText(DEMOS[page].action);
    var h = FONT.back + 14;
    var w = Math.ceil(m.width) + 24;
    return {
      cx: env.w - PAD - w / 2,
      cy: uiHeaderTopInset(env) + PAD - 4 + h / 2,
      w: w, h: h
    };
  },

  _drawNavTitle(env, page, slot, enabled) {
    if (!enabled || !slot || slot.w == null) return;
    var key = 'chrome:navtitle';
    var rect = {
      cx: slot.x + slot.w / 2,
      cy: slot.y + slot.h / 2,
      w: Math.ceil(slot.w) + 10,
      h: Math.max(FONT.title + 8, Math.ceil(slot.h) + 8)
    };
    env.layers.card(key, {
      cx: rect.cx, cy: rect.cy, w: rect.w, h: rect.h, radius: 0,
      fill: '#FAFAF7', border: '#FAFAF7',
      label: slot.text || 'PRESENT Lab', labelColor: '#111111',
      fontSize: FONT.title, z: 32000
    });

    var previous = env.cache('presentLabNavTitleSlot');
    var tr = env.cache('presentLabHeaderTransition');
    if (previous && tr && tr.from !== tr.to) {
      var fromCx = previous.x + previous.w / 2;
      var fromCy = previous.y + previous.h / 2;
      if (tr.interactive && typeof env.layers.swipeMove === 'function') {
        // The title text is stable, but its center shifts when the right action
        // changes width. Move that one retained texture with the page timeline
        // instead of crossfading two copies or redrawing at the new x.
        env.layers.swipeMove(key, fromCx, fromCy, rect.cx, rect.cy);
      } else {
        env.layers.to(key, {
          cx: rect.cx, cy: rect.cy, duration: 210, ease: 'ease'
        });
      }
    } else {
      // First render and post-settle cleanup both land exactly on layout.
      env.layers.to(key, { cx: rect.cx, cy: rect.cy, opacity: 1, duration: 0 });
    }
    env.cache('presentLabNavTitleSlot', slot);
  },

  _headerActionCard(env, page, rect, hit, initial) {
    env.layers.card('chrome:action:' + page, {
      cx: initial ? initial.cx : rect.cx,
      cy: initial ? initial.cy : rect.cy,
      w: rect.w, h: rect.h, radius: 0,
      fill: '#111111', border: '#111111',
      label: DEMOS[page].action, labelColor: '#FFFFFF', fontSize: FONT.back,
      opacity: initial && initial.opacity != null ? initial.opacity : 1,
      hit: hit ? 'demo_action' : '', z: 31000
    });
  },

  _drawHeaderAction(ctx, env, page) {
    if (!env.layers || isEinkSlow(env)) {
      // E-ink keeps one-refresh semantics; drawHeader reserved the geometry,
      // so paint the static action directly with the same dimensions.
      var sr = this._headerActionRect(ctx, env, page);
      ctx.setColor('#111111');
      ctx.fillRect(sr.cx - sr.w / 2, sr.cy - sr.h / 2, sr.w, sr.h);
      ctx.setColor('#FFFFFF'); ctx.setFont(FONT.back);
      var sm = ctx.measureText(DEMOS[page].action);
      ctx.fillText(DEMOS[page].action, sr.cx - sm.width / 2, sr.cy - sm.height / 2);
      ctx.setColor('#111111');
      return;
    }

    var tr = env.cache('presentLabHeaderTransition');
    if (!tr || tr.from === tr.to) {
      var r = this._headerActionRect(ctx, env, page);
      this._headerActionCard(env, page, r, true, null);
      // card() seeds position and opacity only for a layer it creates. A
      // repaint that lands while a crossfade is still scrubbing would
      // otherwise leave this label parked at whatever opacity the gesture had
      // reached, so pin it whenever no transition is in flight.
      env.layers.to('chrome:action:' + page,
                    { cx: r.cx, cy: r.cy, opacity: 1, duration: 0 });
      return;
    }

    var fromRect = this._headerActionRect(ctx, env, tr.from);
    var toRect = this._headerActionRect(ctx, env, tr.to);
    var rects = env.cache('presentLabHeaderRects') || {};
    rects[tr.from] = fromRect;
    rects[tr.to] = toRect;
    env.cache('presentLabHeaderRects', rects);
    // The action is fixed navbar chrome. Its right edge and vertical position
    // must not wander with page direction; only the differently sized cards
    // crossfade as swipe progress changes.
    var lift = 0;
    this._headerActionCard(env, tr.from, fromRect, false, null);
    this._headerActionCard(env, tr.to, toRect, true, null);
    if (tr.interactive && typeof env.layers.swipeHeader === 'function') {
      // The native swipe position is already resampled at display time. Bind
      // both cards to that exact progress so a slow drag scrubs the crossfade,
      // release settles it with the page, and cancellation reverses it without
      // an independent timer or another JS frame. A zero lift pins their Y.
      env.layers.swipeHeader('chrome:action:' + tr.from,
                             'chrome:action:' + tr.to,
                             tr.direction, lift);
      return;
    }
    // Reset the incoming label just off its slot before animating it in.
    env.layers.to('chrome:action:' + tr.to, {
      cx: toRect.cx, cy: toRect.cy + lift * tr.direction,
      opacity: 0, duration: 0
    });
    env.layers.to('chrome:action:' + tr.from, {
      cx: fromRect.cx, cy: fromRect.cy - lift * tr.direction,
      opacity: 0, duration: 160, ease: 'ease'
    });
    env.layers.to('chrome:action:' + tr.to, {
      cx: toRect.cx, cy: toRect.cy, opacity: 1, duration: 210, ease: 'ease'
    });
  },

  _pageTitleLabel(page) {
    return (page + 1) + '. ' + DEMOS[page].title;
  },

  _pageTitleRect(ctx, page, titleY) {
    ctx.setFont(FONT.title);
    var m = ctx.measureText(this._pageTitleLabel(page));
    var h = Math.max(FONT.title + 8, Math.ceil(m.height) + 8);
    var w = Math.ceil(m.width) + 10;
    return { cx: PAD + w / 2, cy: titleY + h / 2, w: w, h: h };
  },

  _pageTitleCard(env, page, rect) {
    env.layers.card('chrome:title:' + page, {
      cx: rect.cx, cy: rect.cy, w: rect.w, h: rect.h, radius: 0,
      fill: '#FAFAF7', border: '#FAFAF7',
      label: this._pageTitleLabel(page), labelColor: '#111111',
      fontSize: FONT.title, z: 30000
    });
  },

  _drawPageTitle(ctx, env, page, titleY) {
    var tr = env.cache('presentLabHeaderTransition');
    if (!env.layers || isEinkSlow(env)) {
      ctx.setColor('#111111');
      ctx.setFont(FONT.title, 'bold');
      ctx.fillText(this._pageTitleLabel(page), PAD, titleY);
      if (tr) env.cache('presentLabHeaderTransition', null);
      return;
    }
    if (!tr || tr.from === tr.to) {
      var rect = this._pageTitleRect(ctx, page, titleY);
      this._pageTitleCard(env, page, rect);
      env.layers.to('chrome:title:' + page,
                    { cx: rect.cx, cy: rect.cy, opacity: 1, duration: 0 });
      return;
    }

    var fromRect = this._pageTitleRect(ctx, tr.from, titleY);
    var toRect = this._pageTitleRect(ctx, tr.to, titleY);
    // Keep the two long labels spatially distinct while they crossfade. A
    // shallow action-label lift works for short words, but page titles need
    // most of a text line or they read as one garbled jumping label.
    var lift = Math.max(28, Math.round(fromRect.h * 0.72));
    this._pageTitleCard(env, tr.from, fromRect);
    this._pageTitleCard(env, tr.to, toRect);
    if (tr.interactive && typeof env.layers.swipeHeader === 'function') {
      env.layers.swipeHeader('chrome:title:' + tr.from,
                             'chrome:title:' + tr.to,
                             tr.direction, lift);
    } else {
      env.layers.to('chrome:title:' + tr.to, {
        cx: toRect.cx, cy: toRect.cy + lift * tr.direction,
        opacity: 0, duration: 0
      });
      env.layers.to('chrome:title:' + tr.from, {
        cx: fromRect.cx, cy: fromRect.cy - lift * tr.direction,
        opacity: 0, duration: 160, ease: 'ease'
      });
      env.layers.to('chrome:title:' + tr.to, {
        cx: toRect.cx, cy: toRect.cy,
        opacity: 1, duration: 210, ease: 'ease'
      });
    }
  },

  _drawFps(ctx, env, titleY, page) {
    var perf = page === 2;
    var h = clamp(Math.round(FONT.small * 1.55), 42, 64);
    // The native metric layer rewrites the label every frame, so measure the
    // widest string it can produce instead of guessing: an under-sized badge
    // draws its centered text straight off the right edge of the screen.
    ctx.setFont(FONT.tiny);
    var widest = perf ? '16384L  120 FPS  120 UPD  P95 120ms' : '120 FPS  120 UPD';
    var w = Math.min(Math.round(ctx.measureText(widest).width + h),
                     env.w - PAD * 2);
    var cx = env.w - PAD - w / 2;
    var cy = titleY + FONT.title / 2;
    if (isEinkSlow(env) || !env.layers) {
      ctx.setColor('#111111');
      ctx.setFont(FONT.small);
      var label = 'E-INK';
      var m = ctx.measureText(label);
      ctx.fillText(label, cx - m.width / 2, cy - m.height / 2);
      return;
    }
    env.layers.card('chrome:fps', {
      cx: cx, cy: cy, w: w, h: h, radius: Math.round(h / 2),
      fill: '#111111', border: '#111111',
      label: perf ? '-- FPS  -- UPD  P95 --ms' : '-- FPS  -- UPD',
      labelColor: '#FFFFFF', fontSize: FONT.tiny,
      metric: perf ? 'perf' : 'fps', z: 29000
    });
    // One retained badge serves every page and the perf page needs a wider box
    // than the rest, so the declared center changes under a live layer. That is
    // the case card() re-seeds: nothing else ever moves this badge.
  },

  // The catch table, painted into the 'catch:table' canvas in stage-local
  // coordinates over a transparent texture (the page ground shows through):
  // an empty card slot at every dock, exactly the size of the card that can
  // land on it.
  _drawCatchTable(ctx, env, f, docks, targets, size, catches) {
    var ox = f.x, oy = f.y;
    ctx.setColor(inkGuide(env, '#C8C8C2'));
    for (var d = 0; d < docks.length; d++)
      drawCardSlot(ctx, Math.round(docks[d].x - size.w / 2) - ox,
                   Math.round(docks[d].y - size.h / 2) - oy, size.w, size.h, false);

    // MODEL: the slot each card is headed for right now. Retarget moves these
    // on one frame while the retained cards are still in flight.
    ctx.setColor('#111111');
    ctx.setFont(FONT.tiny);
    // Two cards can be headed for the same slot, which used to overprint their
    // labels. Keep the boxes we've already placed and nudge a colliding label
    // down a line at a time.
    var labelBoxes = [];
    function placeLabel(cx, cy, w, hgt) {
      for (var pass = 0; pass < 6; pass++) {
        var clash = false;
        for (var b = 0; b < labelBoxes.length; b++) {
          var o = labelBoxes[b];
          if (cx - w / 2 < o.x + o.w && cx + w / 2 > o.x &&
              cy < o.y + o.h && cy + hgt > o.y) { clash = true; break; }
        }
        if (!clash) break;
        cy += hgt + Math.round(GAP / 2);
      }
      labelBoxes.push({ x: cx - w / 2, y: cy, w: w, h: hgt });
      return cy;
    }
    // A targeted slot is drawn heavier and named, so an empty slot and a claimed
    // one are different things on the table.
    for (var i = 0; i < CATCH_CARDS.length; i++) {
      var t = docks[targets[i] % docks.length];
      var sx = Math.round(t.x - size.w / 2), sy = Math.round(t.y - size.h / 2);
      ctx.setColor('#111111');
      drawCardSlot(ctx, sx - ox, sy - oy, size.w, size.h, true);
      var label = catchLabel(CATCH_CARDS[i]);
      var lm = ctx.measureText(label);
      var ly = placeLabel(t.x, sy + size.h + Math.round(GAP / 2), lm.width + GAP, FONT.tiny);
      ctx.fillText(label, t.x - lm.width / 2 - ox, ly - oy);
    }
    ctx.setLineWidth(1);

    ctx.setFont(FONT.tiny);
    ctx.setColor(inkMuted(env, '#77716A'));
    ctx.fillText('Model = slot   Present = card', GAP, GAP);
    ctx.setColor('#111111');
    ctx.setFont(FONT.body, 'bold');
    ctx.fillText('Caught ' + catches, GAP, GAP + FONT.tiny + GAP);
  },

  // PRESENT: the five cards. Declared by hand, not by the tree: C flies them
  // (cx, cy, rotation, scale) from to() calls made in onInput, and a tree node
  // is re-targeted to its laid-out rect on every reconcile, which would stop
  // every card mid-air on the next repaint.
  _declareCatchCards(env) {
    var docks = this._catchDocks(env);
    var size = this._catchSize(env);
    var fresh = !env.layers.present('catch:' + CATCH_CARDS[0].key);
    for (var n = 0; n < CATCH_CARDS.length; n++) {
      var c = CATCH_CARDS[n];
      var start = docks[(n + 2) % docks.length];
      var key = 'catch:' + c.key;
      env.layers.card(key, {
        cx: start.x, cy: start.y,
        w: size.w, h: size.h, radius: Math.max(4, Math.round(size.w * 0.10)),
        fill: '#FFFFFF', border: '#111111',
        label: '', labelColor: '#111111', fontSize: FONT.small,
        hit: key, z: 20 + n
      });
      // The declared card is only the shape; the face is a painted texture, so
      // what flies across the table is a real ace of spades and not a chip.
      this._faceTexture(env, key, c, size.w, size.h);
    }
    if (fresh) this._retargetCatch(env);
  },

  // Declaring 16K layers is ~15ms of JS thread, and the frame that first shows
  // this page is the frame a page swipe is animating on. Skip the field (and
  // its readout) for exactly that frame and ask for another one: the gesture
  // keeps panel cadence and the field lands ~11ms later, while the swipe is
  // still settling.
  //
  // Only STRESS is that expensive. A table of ~210 cards declares in well
  // under a millisecond, and deferring it meant swiping onto this page showed
  // an empty stage until the gesture finished -- paying the price of a cost
  // the default density does not have.
  _stormDeferred(env) {
    return !!(env.state.stormBlur && env.layers.settling && env.layers.settling() &&
              !env.layers.present('storm:0'));
  },

  // Two densities, and the readable one is the default. A capacity run puts
  // 16368 cards on a stage this size, which makes each one an 8x12px fleck --
  // and a touch sample that has to walk all of them was slow enough to earn a
  // "not responding" warning. The table deals cards you can actually read;
  // STRESS is still one tap away, and is what the capacity claim is for.
  // Shared by layout() (the readout) and render() (the field).
  _stormPlan(env, stats) {
    var f = this._frame(env);
    var stress = !!env.state.stormBlur;
    // The readout chips are opaque and sit at the top of the stage. A quad
    // field can be read through them; a table of cards you are meant to read
    // cannot, so it starts below them.
    var hudReserve = (FONT.tiny + GAP) * 2 + GAP;
    var tableY = stress ? f.y : f.y + hudReserve;
    var tableH = f.h - (tableY - f.y);
    var count, columns;
    if (stress) {
      count = stats.gpu ? Math.max(48, stats.capacity - 16) : 48;
      columns = count > 48 ? 128 : 8;
    } else {
      columns = 14;
      count = columns * Math.max(3, Math.floor(tableH / ((f.w / columns) * 1.42)));
    }
    return { f: f, stress: stress, tableY: tableY, tableH: tableH,
             count: count, columns: columns };
  },

  _drawStorm(ctx, env) {
    var f = this._frame(env);
    if (this._stormDeferred(env)) {
      ctx.setColor(inkMuted(env, '#555555'));
      ctx.setFont(FONT.tiny);
      ctx.fillText('DEALING...', f.x + GAP, f.y + GAP);
      // The engine owns the transition, so it can say exactly when this frame
      // stops belonging to the gesture. This used to read three app-private
      // cache keys, retry on a guessed 16ms timer, and cap itself at 8 tries
      // because a stale marker was indistinguishable from a live one.
      env.layers.whenIdle();
      return;
    }
    // The plan reads only gpu and capacity, which the reconcile that just ran
    // cannot change, so it is the same plan layout() sized the readout from.
    var plan = this._stormPlan(env, env.layers.stats());
    var stress = plan.stress, tableY = plan.tableY, tableH = plan.tableH;
    var count = plan.count, columns = plan.columns;
    var rows = Math.ceil(count / columns);
    var cellW = f.w / columns, cellH = tableH / rows;
    ctx.setColor(inkGuide(env, '#D4D4CE'));
    if (count === 48) {
      for (var col = 1; col < columns; col++)
        ctx.drawLine(f.x + col * cellW, f.y, f.x + col * cellW, f.y + f.h);
      for (var row = 1; row < rows; row++)
        ctx.drawLine(f.x, f.y + row * cellH, f.x + f.w, f.y + row * cellH);
    }

    // Smooth mode sizes each particle to about its own cell. Bending piles
    // thousands of them into narrow bands, and every extra pixel of quad is
    // paid again for each layer stacked there: at 1.5x cells a drape took the
    // compositor from 90 to under 20 FPS on overdraw alone. Stress mode keeps
    // the deliberately oversized quads — that is what it exists to measure.
    var densityScale = stress ? 5 : 1;
    var tileW, tileH;
    if (!stress) {
      // Playing-card proportions, inset so neighbours do not touch.
      var tile = this._stormTileSize(env);
      tileW = tile.w; tileH = tile.h;
    } else if (count > 48) {
      tileW = Math.max(8, Math.ceil(cellW * densityScale));
      tileH = Math.max(8, Math.ceil(cellH * densityScale));
    } else {
      tileW = clamp(Math.round(f.w * 0.23), 160, 240);
      tileH = clamp(Math.round(f.h * 0.095), 110, 180);
    }
    // Changing density is not a re-layout, it is a different field. card()
    // seeds a position only for a layer it creates, so re-declaring 210 keys
    // that already exist as stress quads left every card parked wherever the
    // 16368-grid had put it -- a band across the top -- while the other 16158
    // stayed retained and held the capacity. Drop the field and deal it again.
    var mode = stress ? 'stress' : 'table';
    if (env.cache('presentLabStormMode') !== mode) {
      // The field only: the readout is the tree's, declared this frame.
      env.layers.discard('storm:');
      env.cache('presentLabStormMode', mode);
      env.cache('presentLabStormSpec', null);
      env.cache('presentLabStormBase', null);
    }

    var fresh = !env.layers.present('storm:0');
    var declared = 0;
    env.cache('presentLabStormCount', count);
    // The deal computes every card's home from this, off the render path.
    env.cache('presentLabStormLayout', {
      x: f.x, y: tableY, w: f.w, h: tableH,
      columns: columns, cellW: cellW, cellH: cellH, count: count,
      // The readable table stacks by face (see its z below); the deal needs
      // the same order to put the top card on top.
      faces: stress ? 0 : DECK_FACES.length
    });
    // Liveness frees anything a full render did not declare, so a 16K field
    // would have to be re-declared card by card on every repaint — 13ms of
    // hashing and spec copying for cards that did not change, which lands as a
    // dropped frame when the repaint happens during a page swipe. keep() just
    // stamps the current generation over the run. Re-declare only when the
    // spec genuinely changes (tile size, filter, layout).
    var specSig = [count, columns, Math.round(cellW * 10), Math.round(cellH * 10),
                   tileW, tileH, stress ? 1 : 0,
                   Math.round(f.x), Math.round(tableY)].join(':');
    if (count > 48 && !fresh && env.layers.keep &&
        env.cache('presentLabStormSpec') === specSig) {
      declared = env.layers.keep('storm:');
      if (declared < count) declared = 0;   // fall through to a full declare
    }
    if (declared) {
      // nothing to do: the field is unchanged and now lives another frame
    } else if (!stress) {
      // Declared one at a time, because that is the only way a card can carry
      // its own face: grid() shares one spec, and therefore one texture, with
      // every instance it makes. A few hundred declares is well under a
      // millisecond, and the 52 faces are painted once and shared by handle.
      var faceW = tileW, faceH = tileH;
      for (var d = 0; d < count; d++) {
        var dk = 'storm:' + d;
        var col2 = d % columns, row2 = Math.floor(d / columns);
        if (!env.layers.card(dk, {
          cx: f.x + (col2 + 0.5) * cellW, cy: tableY + (row2 + 0.5) * cellH,
          w: faceW, h: faceH, radius: Math.max(3, Math.round(faceW * 0.10)),
          fill: '#FFFFFF', border: '#111111', label: '',
          labelColor: '#111111', fontSize: FONT.tiny,
          // z groups by FACE, not by position. The compositor batches runs of
          // consecutive layers that share a texture, so dealing A,2,3,4... in
          // z order gave it 234 runs of one and 234 separate draws. Ordering
          // by face gives it 64. The cards do not overlap on the table, so the
          // stacking order this implies is invisible -- and during a deal,
          // when they do overlap, one arbitrary order is as good as another.
          z: 100 + (d % DECK_FACES.length) * 8 + Math.floor(d / DECK_FACES.length)
        })) continue;
        this._faceTexture(env, dk, DECK_FACES[d % DECK_FACES.length], faceW, faceH);
        declared++;
      }
      env.cache('presentLabStormSpec', specSig);
    } else if (count > 48 && env.layers.grid) {
      env.cache('presentLabStormSpec', specSig);
      declared = env.layers.grid('storm:', count, {
        x: f.x, y: tableY, columns: columns, cellW: cellW, cellH: cellH,
        w: tileW, h: tileH, radius: 3,
        // Miniature card faces, so the stress field is a blizzard of the same
        // objects the other pages deal one at a time.
        fill: inkCard(env, '#FFFFFF', '#163A63').fill,
        border: inkCard(env, '#FFFFFF', '#163A63').border,
        label: '', labelColor: '#111111',
        scale: 1, opacity: 0.42,
        filter: env.state.stormBlur ? 'blur' : 'none',
        // No per-card hit zones. The page never needs to know WHICH card was
        // touched -- a cut wants the y, a loupe wants the point -- and 16368
        // hit-registered layers make every touch event walk and project the
        // whole field. That walk was a 334ms frame on tap.
        z: 100
      });
    } else {
      for (var i = 0; i < count; i++) {
        var c = i % columns, r = Math.floor(i / columns);
        if (env.layers.card('storm:' + i, {
          cx: f.x + (c + 0.5) * cellW,
          cy: tableY + (r + 0.5) * cellH,
          w: tileW, h: tileH, radius: 18,
          fill: inkCard(env, '#FFFFFF', '#163A63').fill,
          border: inkCard(env, '#FFFFFF', '#163A63').border,
          label: '', labelColor: '#111111', scale: 0.42, opacity: 0.12,
          filter: 'blur', z: 100 + i
        })) declared++;
      }
    }
    // The readout chips are layout()'s ('storm:root' tree): layers composite
    // above the immediate frame, so a readout drawn with ctx would sit under
    // the field. Presented frames vs app updates ride on the engine's own
    // metric badge, which C keeps current.

    // Phase two of a deal (or the square-up after a cut) is a timer callback,
    // and a timer callback arrives here as a render. Run it after the field is
    // declared, so the cards animate from where the first phase left them.
    var fanAt = env.cache('presentLabDealFan');
    if (fanAt) {
      var wait = fanAt - Date.now();
      if (wait > 4) env.timeout(wait);
      else { env.cache('presentLabDealFan', null); this._dealFan(env); }
    }
    // discard() normally makes room before a page transition render. Keep a
    // one-frame refill as a compatibility fallback for older/host layer APIs
    // and direct renders that begin with unrelated retained nodes at capacity.
    var refill = env.cache('presentLabStormRefill') || 0;
    if (declared < count && refill < 3) {
      if (!refill) env.timeout(16);
      env.cache('presentLabStormRefill', refill + 1);
    } else {
      if (refill) env.cache('presentLabStormRefill', null);
      // No opening gust: this page deals a table now, and a table that drifts
      // and spins on arrival is the old "storm" verb contradicting the new one.
      // (_gustStorm is kept -- it is the only exerciser for the matrix fields.)
      env.log('present_lab: storm ready movers=' + declared);
    }
  },

  // The portal's layers are layout()'s ('shader:root'). What is left here is
  // pixels: the fallback panel, and the GL command stream for the shader.
  _drawPortal(ctx, env) {
    var f = this._frame(env);
    if (!this._portalLive(env)) {
      ctx.setColor('#111111'); ctx.fillRect(f.x, f.y, f.w, f.h);
      ctx.setColor('#FFFFFF'); ctx.setFont(FONT.section);
      centerText(ctx, "Shader layers aren't available", f.y + f.h / 2 - FONT.section, env.w);
      ctx.setFont(FONT.small);
      centerText(ctx, 'on this device', f.y + f.h / 2 + GAP, env.w);
      return;
    }
    var r = this._shaderResources(env);
    if (!r) return;
    // The handles live in module scope, so they die with the engine rather
    // than outliving it. Keep the bind as a belt-and-braces probe: the tree
    // bound r.texture without looking at the result, and a dead bind means the
    // whole set is dead. (Not sufficient on its own -- a stale id that has
    // been handed to some other texture binds perfectly happily.)
    if (!env.layers.useTexture(PORTAL_KEY, r.texture)) {
      _shaderRes = null;
      r = this._shaderResources(env);
      if (!r || !env.layers.useTexture(PORTAL_KEY, r.texture)) return;
    }
    this._paintShader(env, false);
  },

  destroy(env) {
    env.layers.clear();
  }
};
