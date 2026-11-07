// Klondike Solitaire for Berrry OS.
// Play by tap-to-select / tap-to-place, or drag a card (or a face-up run) onto
// a pile. On a VSYNC host with env.layers the dragged run is its own retained
// layer that follows the finger and eases into place (or springs back); on
// e-ink the drop lands in the one frame after release. See "Drag" below.
// Cards: {suit:0-3, rank:1-13, up:bool}
// suit: 0=spades(black), 1=hearts(red), 2=diamonds(red), 3=clubs(black)

var SUITS = ['S','H','D','C'];
var SUIT_SYMBOLS = ['\u2660','\u2665','\u2666','\u2663'];
var RANKS = ['','A','2','3','4','5','6','7','8','9','10','J','Q','K'];

function isRed(suit) { return suit === 1 || suit === 2; }

function makeCard(suit, rank, up) { return {s: suit, r: rank, up: up}; }

function makeDeck() {
  var d = [];
  for (var s = 0; s < 4; s++)
    for (var r = 1; r <= 13; r++)
      d.push(makeCard(s, r, false));
  return d;
}

function shuffle(arr) {
  for (var i = arr.length - 1; i > 0; i--) {
    var j = Math.floor(Math.random() * (i + 1));
    var t = arr[i]; arr[i] = arr[j]; arr[j] = t;
  }
  return arr;
}

function dealGame() {
  var deck = shuffle(makeDeck());
  var tableau = [[], [], [], [], [], [], []];
  var idx = 0;
  for (var col = 0; col < 7; col++) {
    for (var row = 0; row <= col; row++) {
      var c = deck[idx++];
      c.up = (row === col);
      tableau[col].push(c);
    }
  }
  var stock = [];
  while (idx < 52) stock.push(deck[idx++]);
  return {
    tableau: tableau,
    foundations: [[], [], [], []], // one per suit
    stock: stock,
    waste: [],
  };
}

function canPlaceOnTableau(card, col, tableau) {
  if (col.length === 0) return card.r === 13; // only kings on empty
  var top = col[col.length - 1];
  if (!top.up) return false;
  return top.r === card.r + 1 && isRed(top.s) !== isRed(card.s);
}

function canPlaceOnFoundation(card, pile) {
  if (pile.length === 0) return card.r === 1; // only aces on empty
  var top = pile[pile.length - 1];
  return top.s === card.s && card.r === top.r + 1;
}

// Auto-foundation: check if card can safely go to foundation
function tryAutoFoundation(s, card, srcPile, srcIdx) {
  for (var f = 0; f < 4; f++) {
    if (canPlaceOnFoundation(card, s.foundations[f])) {
      s.foundations[f].push(card);
      srcPile.splice(srcIdx, 1);
      // Flip new top card
      if (srcPile.length > 0 && !srcPile[srcPile.length - 1].up) {
        srcPile[srcPile.length - 1].up = true;
      }
      return true;
    }
  }
  return false;
}

function checkWin(s) {
  for (var f = 0; f < 4; f++) {
    if (s.foundations[f].length !== 13) return false;
  }
  return true;
}

// Layout constants — portrait cards (~1.4 ratio)
// Card metrics. These were fixed pixels tuned for the 600px phone, which left
// the Kindle drawing postage-stamp cards across the top fifth of a 1236x1648
// panel. sizeCards() now derives them from the width of one of the seven
// tableau columns; at 600 wide it reproduces the original numbers exactly
// (CW 74, height 104, offsets 10/28), so the phone layout is unchanged.
var CW = 74;             // card width
var CARD_H_FULL = 104;   // full card height when drawn (portrait)
var STACK_DOWN = 10;     // vertical offset for face-down cards
var STACK_UP = 28;       // vertical offset for face-up cards (reveals rank+suit corner)
var COL_GAP = 4;

function sizeCards(env) {
  COL_GAP = Math.max(4, Math.round(env.w * 0.0067));
  var colW = Math.floor((env.w - PAD * 2) / 7);
  CW = Math.max(40, colW - COL_GAP);
  CARD_H_FULL = Math.round(CW * 1.405);
  STACK_DOWN = Math.max(6, Math.round(CW * 0.135));
  // The face-up fan has to clear the corner block (rank stacked over suit) or
  // the two glyphs overprint -- which is exactly what happened once the fonts
  // were dpi-scaled but the width-derived 0.378 offset was not.
  STACK_UP = Math.max(16, Math.round(CW * 0.378), FONT.small * 2 + Math.round(GAP / 2));
  // On a tall panel (1084x2412) the width-derived fan squashes the whole game
  // into the top quarter. Grow the fan -- never shrink it -- to spend the
  // spare height, capped so a fanned card still shows its corner and no more.
  var room = env.h - CARD_H_FULL * 2 - FONT.title * 3 - PAD * 2 - 6 * STACK_DOWN;
  if (room > 0) {
    var grown = Math.floor(room / 12);
    if (grown > STACK_UP) {
      var factor = Math.min(grown, Math.round(CARD_H_FULL * 0.62)) / STACK_UP;
      STACK_UP = Math.round(STACK_UP * factor);
      STACK_DOWN = Math.min(Math.round(CARD_H_FULL * 0.28), Math.round(STACK_DOWN * factor));
    }
  }
}

// Height of the tallest tableau column as it will actually be drawn -- used to
// centre the whole game block on a panel too tall for a width-bound layout.
function tallestPile(tableau) {
  var tallest = CARD_H_FULL;
  for (var col = 0; col < tableau.length; col++) {
    var pile = tableau[col], hgt = 0;
    for (var ci = 0; ci < pile.length - 1; ci++) hgt += pile[ci].up ? STACK_UP : STACK_DOWN;
    tallest = Math.max(tallest, hgt + CARD_H_FULL);
  }
  return tallest;
}
var TOP_AREA_Y = 0;
var TOP_AREA_H = 0;

// --- Theme -----------------------------------------------------------------
// E-ink (env.screen.eink, the panel the host reports) keeps the black-on-white
// table with hatched red suits. A host that says its panel is not e-ink gets a
// felt table, white cards and real red suits. Set once per render; the
// drag texture is painted from the same render, so it always matches.
var _color = false;
var C_FELT = '#1f6b3d', C_SLOT = '#a7d3b4', C_RED = '#c8102e',
    C_BACK = '#1d4e89', C_BACK_LINE = '#4f7fbf', C_SEL = '#ffd23f';

function colorHost(env) {
  return !!(env && env.screen && env.screen.eink === false);
}

function cardRadius(w) { return _color ? Math.max(3, Math.round(w * 0.07)) : 0; }

function roundRectPath(ctx, x, y, w, h, r, fill) {
  if (r <= 0) {
    if (fill) ctx.fillRect(x, y, w, h); else ctx.strokeRect(x, y, w, h);
    return;
  }
  if (fill) { ctx.fillRoundRect(x, y, w, h, r); return; }
  ctx.beginPath();
  ctx.roundRect(x, y, w, h, r);
  ctx.stroke();
}

// Draw a suit glyph. Black suits: solid black. Red suits on e-ink: a black
// glyph whose interior is a diagonal white hatch, which reads as a crisp
// "gray" on the monochrome panel where a solid mid-gray would dither to mud.
// On a color host the red suits are simply red.
function drawSuitGlyph(ctx, ch, x, y, red) {
  if (!red) {
    ctx.setColor('#000000');
    ctx.fillText(ch, x, y);
    return;
  }
  if (_color) {
    ctx.setColor(C_RED);
    ctx.fillText(ch, x, y);
    ctx.setColor('#000000');
    return;
  }
  var tm = ctx.measureText(ch);
  ctx.setColor('#000000');
  ctx.fillText(ch, x, y);
  ctx.clip(x, y, tm.width, tm.height);
  ctx.setColor('#FFFFFF');
  for (var d = -tm.height; d < tm.width; d += 3) {
    ctx.drawLine(x + d, y, x + d + tm.height, y + tm.height);
  }
  ctx.unclip();
  ctx.setColor('#000000');
}

// One card. The frame is always drawn full height: a card fanned under the
// next one is covered by it anyway, and a full frame keeps rounded corners
// (color) honest. `vis` is the visible height -- what the hit zone covers and
// whether the big center suit fits.
function drawCard(ctx, env, card, x, y, w, vis, id) {
  var h = CARD_H_FULL, rad = cardRadius(w);
  if (!card.up) {
    if (_color) {
      ctx.setColor(C_BACK);
      roundRectPath(ctx, x, y, w, h, rad, true);
      ctx.clip(x + 4, y + 4, w - 8, h - 8);
      ctx.setColor(C_BACK_LINE);
      ctx.setLineWidth(2);
      for (var dd = -h; dd < w; dd += 8) {
        ctx.drawLine(x + dd, y, x + dd + h, y + h);
        ctx.drawLine(x + dd + h, y, x + dd, y + h);
      }
      ctx.unclip();
      ctx.setColor('#FFFFFF');
      ctx.setLineWidth(2);
      roundRectPath(ctx, x + 3, y + 3, w - 6, h - 6, Math.max(2, rad - 2), false);
      ctx.setLineWidth(1);
      ctx.setColor('#000000');
      roundRectPath(ctx, x, y, w, h, rad, false);
    } else {
      ctx.setColor('#000000');
      ctx.fillRect(x, y, w, h);
      ctx.setColor('#FFFFFF');
      ctx.strokeRect(x + 3, y + 3, w - 6, h - 6);
      for (var i = 6; i < w - 6; i += 6) {
        ctx.drawLine(x + i, y + 3, x + i, y + h - 3);
      }
      ctx.setColor('#000000');
    }
  } else {
    ctx.setColor('#FFFFFF');
    roundRectPath(ctx, x, y, w, h, rad, true);
    ctx.setColor(_color ? '#4a4a4a' : '#000000');
    roundRectPath(ctx, x, y, w, h, rad, false);
    ctx.setColor('#000000');

    var label = RANKS[card.r];
    var suitChar = SUIT_SYMBOLS[card.s];
    var red = isRed(card.s);

    // Top-left corner: rank + suit stacked tightly. Offsets scale with the
    // card so the corner stays in proportion instead of hugging one edge.
    var inset = Math.max(3, Math.round(w * 0.054));
    var cornerFont = clamp(Math.round(w * 0.24), FONT.small, FONT.heading);
    var cornerY = Math.max(1, Math.round(h * 0.02));
    cornerFont = Math.max(8, Math.min(cornerFont, Math.floor((h - cornerY) / 2)));
    ctx.setFont(cornerFont);
    ctx.setColor(red && _color ? C_RED : '#000000');
    ctx.fillText(label, x + inset, y + cornerY);
    drawSuitGlyph(ctx, suitChar, x + inset, y + cornerY + cornerFont, red);

    // Large center suit: only on a card that shows its face.
    if (vis >= CARD_H_FULL * 0.46) {
      ctx.setFont(clamp(Math.round(w * 0.46), FONT.heading, FONT.jumbo));
      var tm = ctx.measureText(suitChar);
      drawSuitGlyph(ctx, suitChar, x + Math.floor((w - tm.width) / 2), y + Math.floor((h - tm.height) / 2), red);
    }
  }
  if (id) env.hitZone(x, y, w, vis, id);
}

function drawEmptySlot(ctx, x, y, w, h, label) {
  ctx.setColor(_color ? C_SLOT : '#000000');
  ctx.setLineWidth(_color ? 2 : 1);
  roundRectPath(ctx, x, y, w, h, cardRadius(w), false);
  ctx.setLineWidth(1);
  if (label) {
    ctx.setFont(FONT.small);
    var tm = ctx.measureText(label);
    ctx.fillText(label, x + Math.floor((w - tm.width) / 2), y + Math.floor((h - tm.height) / 2));
  }
  ctx.setColor('#000000');
}

// --- Layout ----------------------------------------------------------------
// Everything a drag needs to map a finger to a pile, and a pile to pixels.
// Computed by render (the frame the user sees) and kept for onInput.
function layoutFor(env, s, hdrY) {
  sizeCards(env);
  var W = env.w, H = env.h;
  var footerH = uiTouchSize(env, 56, { min: 56, max: 84 }) + GAP * 2;
  var blockH = CARD_H_FULL + GAP + tallestPile(s.tableau);
  // Only panels far taller than they are wide (2.2:1, not the phone's 1.33:1)
  // bias the block toward the centre; on the phone it already fills the screen.
  var tallPanel = H / W > 1.6;
  var topY = hdrY + 2 + (tallPanel ? Math.max(0, Math.floor((H - hdrY - footerH - blockH) * 0.35)) : 0);
  var colW = Math.floor((W - PAD * 2) / 7);
  return {
    hdrY: hdrY, topY: topY, tabY: topY + CARD_H_FULL + GAP,
    stockX: PAD, wasteX: PAD + CW + COL_GAP,
    fStartX: W - PAD - 4 * (CW + COL_GAP) + COL_GAP, fStep: CW + COL_GAP,
    colW: colW, cardW: Math.min(CW, colW - 4)
  };
}

function colX(L, col) { return PAD + col * L.colW; }

function cardY(L, pile, idx) {
  var y = L.tabY;
  for (var i = 0; i < idx && i < pile.length; i++) y += pile[i].up ? STACK_UP : STACK_DOWN;
  return y;
}

// Which draggable card (and the run under it) is at (x, y)?
function sourceAt(L, s, x, y) {
  if (y >= L.topY && y < L.topY + CARD_H_FULL && x >= L.wasteX && x < L.wasteX + CW) {
    return s.waste.length ? { type: 'waste' } : null;
  }
  if (y < L.tabY) return null;
  var col = Math.floor((x - PAD) / L.colW);
  if (col < 0 || col > 6 || x > colX(L, col) + L.cardW) return null;
  var pile = s.tableau[col];
  for (var i = pile.length - 1; i >= 0; i--) {
    var cy = cardY(L, pile, i);
    var vis = i === pile.length - 1 ? CARD_H_FULL : (pile[i].up ? STACK_UP : STACK_DOWN);
    if (y >= cy && y < cy + vis) return pile[i].up ? { type: 'tableau', col: col, idx: i } : null;
  }
  return null;
}

// Where would a run dropped with its top card at (x, y) go?
function targetAt(L, x, y) {
  if (y < L.tabY - GAP) {
    if (x < L.fStartX - COL_GAP) return null;
    return { type: 'foundation', f: clamp(Math.floor((x - L.fStartX) / L.fStep), 0, 3) };
  }
  return { type: 'tableau', col: clamp(Math.floor((x - PAD) / L.colW), 0, 6) };
}

function srcCards(s, src) {
  if (src.type === 'waste') return s.waste.length ? [s.waste[s.waste.length - 1]] : [];
  return s.tableau[src.col].slice(src.idx);
}

function srcOrigin(L, s, src) {
  if (src.type === 'waste') return { x: L.wasteX, y: L.topY };
  return { x: colX(L, src.col), y: cardY(L, s.tableau[src.col], src.idx) };
}

function sameSrc(a, b) {
  return a && b && a.type === b.type && (a.type === 'waste' || (a.col === b.col && a.idx === b.idx));
}

// Move the run at `src` onto `dst` if the rules allow it. The mutations are
// the ones the tap path always made, so saved games stay compatible.
// Returns where the run's top card now sits ({type, col, idx} / {type, f}).
function moveRun(s, src, dst) {
  var cards = srcCards(s, src);
  if (!cards.length || !dst) return null;
  var from = src.type === 'waste' ? s.waste : s.tableau[src.col];
  var start = src.type === 'waste' ? s.waste.length - 1 : src.idx;
  var landed = null;
  if (dst.type === 'foundation') {
    if (cards.length !== 1 || !canPlaceOnFoundation(cards[0], s.foundations[dst.f])) return null;
    s.foundations[dst.f].push(from.pop());
    landed = { type: 'foundation', f: dst.f };
  } else {
    if (src.type === 'tableau' && src.col === dst.col) return null;
    var dest = s.tableau[dst.col];
    if (!canPlaceOnTableau(cards[0], dest, s.tableau)) return null;
    landed = { type: 'tableau', col: dst.col, idx: dest.length };
    var moving = from.splice(start);
    for (var i = 0; i < moving.length; i++) dest.push(moving[i]);
  }
  if (src.type === 'tableau' && from.length > 0 && !from[from.length - 1].up) from[from.length - 1].up = true;
  s.moves++;
  s.selSrc = null;
  s.message = '';
  if (checkWin(s)) s.won = true;
  return landed;
}

// --- Drag ------------------------------------------------------------------
// _drag is transient (never saved):
//   src      where the run came from (pre-move)
//   cards    copies of the run, for the texture
//   grabX/Y  finger offset from the run's top-left
//   fx/fy    the finger, last seen
//   phase    'drag' (following the finger) | 'settle' (to() in flight)
//   hide     the pile slice the base must leave out while the layer shows it
//   until    wall clock when the settle has landed
// On a VSYNC host with env.layers the run is a retained card that follows the
// finger with no JS render; the table under it is the compositor's base,
// untouched until the drop. On INK (or without layers) nothing is drawn while
// the finger is down and the drop is applied in the one frame after release.
var _drag = null;
var _L = null;
var _tex = 0;
var DRAG_KEY = 'sol_drag';
var SETTLE_MS = 180, SPRING_MS = 260;

function solLayered(env) {
  var Ly = env.layers;
  return !!(Ly && typeof Ly.card === 'function' && typeof Ly.to === 'function' &&
            typeof Ly.paint === 'function' && typeof Ly.useTexture === 'function' &&
            layersAnimate(env));
}

function runSize(n) {
  var sh = _color ? 6 : 0;   // a drop shadow on color hosts; none on e-ink
  return { w: CW + sh, h: (n - 1) * STACK_UP + CARD_H_FULL + sh, sh: sh };
}

function paintRun(c, cards, cardW, sz) {
  if (sz.sh) {
    c.setAlpha(0.28);
    c.setColor('#000000');
    c.fillRoundRect(sz.sh, sz.sh, cardW, sz.h - sz.sh, cardRadius(cardW));
    c.setAlpha(1);
  }
  for (var i = 0; i < cards.length; i++) {
    var last = i === cards.length - 1;
    drawCard(c, null, cards[i], 0, i * STACK_UP, cardW, last ? CARD_H_FULL : STACK_UP, null);
  }
  // A lifted run reads as lifted on any panel: a heavier outline.
  if (!sz.sh) {
    c.setColor('#000000');
    c.setLineWidth(3);
    c.strokeRect(0, 0, cardW, sz.h);
    c.setLineWidth(1);
  }
}

function moveDragCard(env, x, y, duration, ease) {
  var sz = runSize(_drag.cards.length);
  var o = { cx: x + sz.w / 2, cy: y + sz.h / 2, duration: duration || 0 };
  if (ease) o.ease = ease;
  env.layers.to(DRAG_KEY, o);
}

// The finger let go at (x, y): drop the run where its top card is (or, if
// that is not a legal home, where the finger is), else send it back.
function dropRun(env, x, y, layered) {
  var s = env.state, d = _drag, L = _L;
  var topX = x - d.grabX, topY = y - d.grabY;
  var aim = targetAt(L, topX + L.cardW / 2, topY + CARD_H_FULL / 2);
  var landed = moveRun(s, d.src, aim) || moveRun(s, d.src, targetAt(L, x, y));
  if (!layered || !d.painted) {   // INK, or lifted and dropped in one batch
    _drag = null;
    // Put back on its own pile is not a mistake worth a message.
    var home = aim && d.src.type === 'tableau' && aim.type === 'tableau' && aim.col === d.src.col;
    if (!landed && aim && !home) s.message = 'Invalid move';
    return true;
  }
  var dest;
  if (landed) {
    // The layout after the move (a tall panel re-centres on the new piles).
    var NL = layoutFor(env, s, L.hdrY);
    dest = landed.type === 'foundation'
      ? { x: NL.fStartX + landed.f * NL.fStep, y: NL.topY }
      : { x: colX(NL, landed.col), y: cardY(NL, s.tableau[landed.col], landed.idx) };
    d.hide = landed;
  } else {
    dest = d.home;
    d.hide = d.src;
  }
  d.phase = 'settle';
  d.until = Date.now() + (landed ? SETTLE_MS : SPRING_MS);
  moveDragCard(env, dest.x, dest.y, landed ? SETTLE_MS : SPRING_MS, landed ? null : 'spring');
  env.timeout((landed ? SETTLE_MS : SPRING_MS) + 40);
  return true;
}

function handleDrag(env, ev) {
  var s = env.state, dr = env.input.drag || {}, L = _L;
  var layered = solLayered(env);
  var kind = ev.kind;
  if (kind === 'cancel') {
    if (!_drag || _drag.phase !== 'drag') return false;
    if (!layered) { _drag = null; return false; }
    return dropRun(env, -9999, -9999, true);   // nowhere: springs back
  }
  // Hosts differ on the release: a 'dragend' event, or a 'drag' with ended.
  var ended = kind === 'dragend' || kind === 'swipe' || (kind === 'drag' && !!dr.ended);
  var x, y, sx, sy;
  if (kind === 'swipe') {
    var sw = env.input.swipe || {}, t = env.input.touch || {};
    sx = sw.startX != null ? sw.startX : t.downX; sy = sw.startY != null ? sw.startY : t.downY;
    x = sw.x != null ? sw.x : t.x; y = sw.y != null ? sw.y : t.y;
  } else {
    sx = dr.startX; sy = dr.startY; x = dr.x; y = dr.y;
  }
  if (x == null || y == null) return false;
  if (!_drag) {
    if (!L || s.won || sx == null) return false;
    var src = sourceAt(L, s, sx, sy);
    if (!src) return false;
    var o = srcOrigin(L, s, src);
    _drag = { src: src, cards: JSON.parse(JSON.stringify(srcCards(s, src))),
              grabX: sx - o.x, grabY: sy - o.y, home: o, fx: x, fy: y,
              phase: 'drag', hide: src, until: 0, painted: false };
    s.selSrc = null;
    s.message = '';
    if (ended) return dropRun(env, x, y, layered);
    // One render: the base without the run, and the run as its own layer.
    return layered;
  }
  if (_drag.phase !== 'drag') return false;
  _drag.fx = x; _drag.fy = y;
  if (ended) return dropRun(env, x, y, layered);
  if (layered && _drag.painted) moveDragCard(env, x - _drag.grabX, y - _drag.grabY, 0);
  return false;
}

// Should pile slot `i` of this pile be left out of the base (it is in flight)?
function hiddenFrom(kind, col) {
  var h = _drag && _drag.hide;
  if (!h) return -1;
  if (kind === 'waste' && h.type === 'waste') return 0;
  if (kind === 'tableau' && h.type === 'tableau' && h.col === col) return h.idx;
  if (kind === 'foundation' && h.type === 'foundation' && h.f === col) return 0;
  return -1;
}

module.exports = {
  name: 'app.solitaire',
  params: {},

  init: function(env) {
    var g = dealGame();
    initState(env, {
      tableau: g.tableau,
      foundations: g.foundations,
      stock: g.stock,
      waste: g.waste,
      selSrc: null,  // {type:'tableau'|'waste', col:N, idx:N}
      won: false,
      moves: 0,
      message: ''
    });
    _drag = null;
  },

  // Input lives here; render() is draw-only. Taps are keyed off hitZone ids;
  // drags are mapped through the layout the last frame drew (_L).
  onInput: function(events, env) {
    var self = this;
    return eachInputEvent(env, events, function(env, ev) {
      if (handleBack(env)) return true;
      var kind = ev && ev.kind;
      if (kind === 'drag' || kind === 'dragend' || kind === 'swipe' || kind === 'cancel') {
        return handleDrag(env, ev);
      }
      if (!env.input.hit) return false;
      // A tap lands on the settled table: finish any landing first.
      if (_drag && _drag.phase === 'settle') _drag = null;
      if (_drag) return false;
      self._handleInput(env, env.input);
      return true;
    });
  },

  render: function(ctx, env) {
    var s = env.state;
    var W = env.w, H = env.h;
    _color = colorHost(env);
    var layered = solLayered(env);
    if (_drag && (!layered && _drag.phase === 'drag' || _drag.phase === 'settle' && Date.now() >= _drag.until)) {
      _drag = null;   // landed (or a host switched cadence mid-drag)
    }
    ctx.clear('#FFFFFF');
    ctx.setColor('#000000');

    var y = drawHeader(ctx, env, 'Solitaire');
    var L = layoutFor(env, s, y);
    _L = L;
    if (_color) {
      ctx.setColor(C_FELT);
      ctx.fillRect(0, y + 1, W, H - y - 1);
      ctx.setColor('#000000');
    }
    var fg = _color ? '#FFFFFF' : '#000000';
    var topY = L.topY, slotW = CW, slotH = CARD_H_FULL;
    TOP_AREA_Y = topY;

    // Stock pile
    if (s.stock.length > 0) {
      drawCard(ctx, env, {s: 0, r: 0, up: false}, L.stockX, topY, slotW, slotH, 'stock');
      ctx.setFont(FONT.small);
      ctx.setColor('#FFFFFF');
      ctx.fillText('' + s.stock.length, L.stockX + Math.max(4, Math.round(CW * 0.054)),
                  topY + slotH - FONT.small - Math.round(GAP / 2));
      ctx.setColor('#000000');
    } else {
      drawEmptySlot(ctx, L.stockX, topY, slotW, slotH, 'O');
      env.hitZone(L.stockX, topY, slotW, slotH, 'stock');
    }

    // Waste pile (its top card may be in flight)
    var wasteShown = s.waste.length - (hiddenFrom('waste') === 0 ? 1 : 0);
    if (wasteShown > 0) {
      drawCard(ctx, env, s.waste[wasteShown - 1], L.wasteX, topY, slotW, slotH, 'waste');
    } else {
      drawEmptySlot(ctx, L.wasteX, topY, slotW, slotH, '');
      if (s.waste.length) env.hitZone(L.wasteX, topY, slotW, slotH, 'waste');
    }

    // Foundations
    for (var f = 0; f < 4; f++) {
      var fx = L.fStartX + f * L.fStep;
      var fp = s.foundations[f];
      var fShown = fp.length - (hiddenFrom('foundation', f) === 0 ? 1 : 0);
      if (fShown > 0) {
        drawCard(ctx, env, fp[fShown - 1], fx, topY, slotW, slotH, 'f' + f);
      } else {
        // Empty foundation accepts any ace: "A", not a suit.
        drawEmptySlot(ctx, fx, topY, slotW, slotH, 'A');
        env.hitZone(fx, topY, slotW, slotH, 'f' + f);
      }
    }
    TOP_AREA_H = slotH + GAP;

    // Tableau
    var selSrc = s.selSrc, cardW = L.cardW;
    var selColor = _color ? C_SEL : '#000000';
    for (var col = 0; col < 7; col++) {
      var pile = s.tableau[col];
      var cx = colX(L, col);
      var hid = hiddenFrom('tableau', col);
      var shown = hid >= 0 ? Math.min(hid, pile.length) : pile.length;
      if (shown === 0) {
        drawEmptySlot(ctx, cx, L.tabY, cardW, CARD_H_FULL, 'K');
        env.hitZone(cx, L.tabY, cardW, CARD_H_FULL, 't' + col + '_empty');
        continue;
      }
      var cy = L.tabY;
      for (var ci = 0; ci < shown; ci++) {
        var card = pile[ci];
        var isLast = ci === shown - 1;
        var vis = isLast ? CARD_H_FULL : (card.up ? STACK_UP : STACK_DOWN);
        drawCard(ctx, env, card, cx, cy, cardW, vis, card.up ? 't' + col + '_' + ci : null);
        // Selection: thick outline + a bar on the left edge, unmistakable
        // even when stacked.
        if (selSrc && selSrc.type === 'tableau' && selSrc.col === col && ci >= selSrc.idx) {
          ctx.setColor(selColor);
          ctx.setLineWidth(3);
          ctx.strokeRect(cx - 2, cy - 2, cardW + 4, vis + 4);
          ctx.setLineWidth(1);
          ctx.fillRect(cx - 5, cy, 4, vis);
          ctx.setColor('#000000');
        }
        cy += card.up ? STACK_UP : STACK_DOWN;
      }
    }

    if (selSrc && selSrc.type === 'waste') {
      ctx.setColor(selColor);
      ctx.setLineWidth(3);
      ctx.strokeRect(L.wasteX - 2, topY - 2, slotW + 4, slotH + 4);
      ctx.setLineWidth(1);
      ctx.fillRect(L.wasteX - 5, topY, 4, slotH);
      ctx.setColor('#000000');
    }

    // Bottom bar: moves + status + new game
    var bottomY = H - PAD - 48;
    ctx.setColor(fg);
    ctx.setFont(FONT.small);
    if (s.won) {
      ctx.setFont(FONT.heading, 'bold');
      centerText(ctx, 'You win!', bottomY - 40, W);
      ctx.setFont(FONT.body);
      centerText(ctx, 'Moves: ' + s.moves, bottomY - 10, W);
    } else {
      ctx.fillText('Moves: ' + s.moves, PAD, bottomY + 14);
    }
    if (s.message) {
      ctx.setFont(FONT.small);
      var mm = ctx.measureText(s.message);
      ctx.fillText(s.message, Math.floor((W - mm.width) / 2), bottomY - 12);
    }

    ctx.setFont(FONT.body);
    var btnH = uiTouchSize(env, 48, { min: 44, max: 72 });
    var btnW = Math.max(uiTouchSize(env, 120, { min: 110, max: 260 }),
                        ctx.measureText('New game').width + PAD * 2);
    if (_color) {
      ctx.setColor('#FFFFFF');
      ctx.fillRect(W - PAD - btnW, bottomY + 4, btnW, Math.max(48, btnH));
    }
    ctx.setColor('#000000');
    drawButton(ctx, env, 'New game', W - PAD - btnW, bottomY + 4, btnW, btnH, 'newgame', {});

    this._renderDragLayer(env, layered);
  },

  // The run in the finger: one retained card with a painted texture. Declared
  // every frame it exists (an undeclared layer is released at frame end).
  _renderDragLayer: function(env, layered) {
    if (!_drag || !layered) return;
    var d = _drag, sz = runSize(d.cards.length), cardW = _L.cardW;
    if (!d.painted) {
      var paint = function(c) { paintRun(c, d.cards, cardW, sz); };
      var id = env.layers.paint(sz.w, sz.h, paint, _tex || 0);
      if (!id && _tex) id = env.layers.paint(sz.w, sz.h, paint, 0);   // new engine
      if (!id) { _drag = null; return; }
      _tex = id;
    }
    env.layers.card(DRAG_KEY, { w: sz.w, h: sz.h, radius: 0, z: 10,
                                cx: d.home.x + sz.w / 2, cy: d.home.y + sz.h / 2,
                                fill: '#ffffff', border: '#ffffff' });
    env.layers.useTexture(DRAG_KEY, _tex);
    if (!d.painted) {
      d.painted = true;
      if (d.phase === 'drag') moveDragCard(env, d.fx - d.grabX, d.fy - d.grabY, 0);
    }
  },

  // `inp` is the event onInput is dispatching; every input read stays inside
  // the onInput call chain.
  _handleInput: function(env, inp) {
    var s = env.state;
    var hit = inp.hit;
    if (!hit) return;

    s.message = '';

    if (hit === 'newgame') {
      var g = dealGame();
      s.tableau = g.tableau;
      s.foundations = g.foundations;
      s.stock = g.stock;
      s.waste = g.waste;
      s.selSrc = null;
      s.won = false;
      s.moves = 0;
      s.message = '';
      _drag = null;
      return;
    }

    if (s.won) return;

    // Stock tap: draw card or recycle
    if (hit === 'stock') {
      s.selSrc = null;
      if (s.stock.length > 0) {
        var card = s.stock.pop();
        card.up = true;
        s.waste.push(card);
        s.moves++;
      } else if (s.waste.length > 0) {
        while (s.waste.length > 0) {
          var c = s.waste.pop();
          c.up = false;
          s.stock.push(c);
        }
      }
      return;
    }

    // Waste tap: select, or a second tap tries the foundations
    if (hit === 'waste') {
      if (s.waste.length === 0) return;
      if (s.selSrc && s.selSrc.type === 'waste') {
        var wc = s.waste[s.waste.length - 1];
        if (tryAutoFoundation(s, wc, s.waste, s.waste.length - 1)) {
          s.moves++;
          s.selSrc = null;
          if (checkWin(s)) s.won = true;
          return;
        }
        s.selSrc = null;
      } else {
        s.selSrc = {type: 'waste', col: -1, idx: s.waste.length - 1};
      }
      return;
    }

    // Foundation tap: place the selected card
    if (hit.charAt(0) === 'f') {
      var fi = parseInt(hit.charAt(1));
      if (s.selSrc) {
        if (!moveRun(s, s.selSrc, { type: 'foundation', f: fi })) {
          s.message = 'Cannot place there';
          s.selSrc = null;
        }
      }
      return;
    }

    // Tableau tap
    if (hit.charAt(0) === 't') {
      var parts = hit.substring(1).split('_');
      var tCol = parseInt(parts[0]);
      if (parts[1] === 'empty') {
        if (s.selSrc) this._moveToTableau(s, tCol);
        return;
      }
      var tIdx = parseInt(parts[1]);
      var tPile = s.tableau[tCol];
      if (s.selSrc) {
        // Tapping the selection again: try the foundations (double-tap)
        if (sameSrc(s.selSrc, {type: 'tableau', col: tCol, idx: tIdx})) {
          if (tIdx === tPile.length - 1 && tryAutoFoundation(s, tPile[tIdx], tPile, tIdx)) {
            s.moves++;
            s.selSrc = null;
            if (checkWin(s)) s.won = true;
            return;
          }
          s.selSrc = null;
          return;
        }
        this._moveToTableau(s, tCol);
      } else if (tPile[tIdx] && tPile[tIdx].up) {
        s.selSrc = {type: 'tableau', col: tCol, idx: tIdx};
      }
      return;
    }
  },

  _moveToTableau: function(s, destCol) {
    var sel = s.selSrc;
    // Old saves may hold a waste selection whose idx went stale; the waste
    // source is always its top card.
    var src = sel.type === 'waste' ? { type: 'waste' } : sel;
    if (!moveRun(s, src, { type: 'tableau', col: destCol })) {
      s.message = 'Invalid move';
      s.selSrc = null;
    }
  },

  destroy: function(env) {
    _drag = null;
    _L = null;
    _tex = 0;
  }
};
