// Klondike Solitaire for Berrry OS.
// Play by tap-to-select / tap-to-place, or drag a card (or a face-up run) onto
// a pile.
//
// Retained tree: layout(env) returns an env.ui tree in which every one of the
// 52 cards is its own keyed canvas, 'card:<suit><rank>' (a data id, never a
// pile index). Moving a card between piles is only a new x/y on the same key:
// the reconciler hands the move to C, which animates it on VSYNC and lands it
// in one frame on INK. A card's texture is repainted only when its .deps change
// (face up/down, selected, lifted, size), so a flip repaints that one card and
// a move repaints nothing. The felt and the pile outlines are one canvas whose
// deps are pure geometry. render() keeps only the header and the hit zones of
// empty piles (the base the layers sit on). See "Drag" for the one imperative
// piece.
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

// --- Theme -----------------------------------------------------------------
// E-ink (env.screen.eink, the panel the host reports) keeps the black-on-white
// table with hatched red suits. A host that says its panel is not e-ink gets a
// felt table, white cards and real red suits. Set once per layout(); it is in
// every canvas's deps, so a host that changes its answer repaints them all.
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
// Computed by layout() and kept for onInput.

// Bottom of the stdlib header (drawHeader's return value), known before
// render() draws it: layout() runs first and needs it to place the felt.
function headerBottom(env) {
  if (isEmbedded(env)) return PAD;
  return uiHeaderTopInset(env) + PAD - 4 + FONT.back + 14 + GAP + uiPx(env, 2) + RULE + GAP * 2;
}

function layoutFor(env, s, hdrY) {
  sizeCards(env);
  var W = env.w, H = env.h;
  var footerH = uiTouchSize(env, 56, { min: 56, max: 84 }) + GAP * 2;
  var blockH = CARD_H_FULL + GAP + tallestPile(s.tableau);
  // Only panels far taller than they are wide (2.2:1, not the phone's 1.33:1)
  // bias the block toward the centre; on the phone it already fills the screen.
  // When a column grows the block re-centres: every card and the pile
  // outlines get a new y, which the reconciler animates -- nothing repaints.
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

// --- Card identity -----------------------------------------------------------
// A card's key is what it IS, never where it is: 'card:HQ', 'card:S10'. The
// reconciler matches keys across layout() runs, so the same layer (and the same
// texture) travels from pile to pile.
var ROOT_KEY = 'sol';
function cardId(c) { return SUITS[c.s] + RANKS[c.r]; }
function cardKey(c) { return 'card:' + cardId(c); }
// The layer key the reconciler declares a direct child of the root under (its
// tree path). Only the drag needs it: it moves those layers itself.
function layerKey(c) { return 'root/' + ROOT_KEY + '/' + cardKey(c); }

// --- Drag ------------------------------------------------------------------
// _drag is transient (never saved):
//   src      where the run came from (pre-move)
//   cards    the run, top card first
//   grabX/Y  finger offset from the run's top-left
//   fx/fy    the finger, last seen
//   lift     true on a VSYNC host with layers: the run is lifted (repainted
//            with a heavier outline, raised in z) and follows the finger
// The run's cards are already retained layers. On lift, layout() re-declares
// them at the finger, on top; after that each finger move is one imperative
// env.layers.to(..., duration 0) per card from onInput -- no layout, no JS
// render. On release the state changes and layout() simply declares the cards
// where the rules put them (or back home); the reconciler animates from where
// the finger left them. On INK nothing happens while the finger is down and
// the drop lands in the one frame after release.
var _drag = null;
var _L = null;
var _springBack = false;   // the next layout's moved cards spring (a refused drop)
var _declared = {};        // key -> {d: deps json, z} as last declared
var _zLag = false;         // a z changed under unchanged deps (see layout)

var CARD_MOVE = { duration: 240, ease: 'ease', enterScale: 1 };
var CARD_SPRING = { duration: 320, ease: 'spring', enterScale: 1 };
var CARD_DRAG = { duration: 0, ease: 'ease', enterScale: 1 };

function solLayered(env) {
  var Ly = env.layers;
  return !!(Ly && typeof Ly.to === 'function' && typeof Ly.paint === 'function' &&
            env.ui && layersAnimate(env));
}

function followFinger(env, x, y) {
  var d = _drag, w = _L.cardW;
  for (var i = 0; i < d.cards.length; i++) {
    env.layers.to(layerKey(d.cards[i]), {
      cx: x - d.grabX + w / 2, cy: y - d.grabY + i * STACK_UP + CARD_H_FULL / 2, duration: 0
    });
  }
}

// The finger let go at (x, y): drop the run where its top card is (or, if
// that is not a legal home, where the finger is), else it goes back.
function dropRun(env, x, y) {
  var s = env.state, d = _drag, L = _L;
  var topX = x - d.grabX, topY = y - d.grabY;
  var aim = targetAt(L, topX + L.cardW / 2, topY + CARD_H_FULL / 2);
  var landed = moveRun(s, d.src, aim) || moveRun(s, d.src, targetAt(L, x, y));
  _drag = null;
  _springBack = !landed;
  // Put back on its own pile is not a mistake worth a message, and a lifted
  // run that springs home has already said it.
  var home = aim && d.src.type === 'tableau' && aim.type === 'tableau' && aim.col === d.src.col;
  if (!landed && aim && !home && !d.lift) s.message = 'Invalid move';
  // A lifted run must be re-declared even when nothing moved: it drops its
  // lift and the cards go home. Unlifted (INK), only a landed move repaints.
  return d.lift || !!landed || !!s.message;
}

function handleDrag(env, ev) {
  var s = env.state, dr = env.input.drag || {}, L = _L;
  var kind = ev.kind;
  if (kind === 'cancel') {
    if (!_drag) return false;
    return dropRun(env, -9999, -9999);   // nowhere: goes home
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
    _drag = { src: src, cards: srcCards(s, src).slice(),
              grabX: sx - o.x, grabY: sy - o.y, fx: x, fy: y,
              lift: !ended && solLayered(env) };
    s.selSrc = null;
    s.message = '';
    if (ended) return dropRun(env, x, y);
    // One layout: the run repaints lifted, on top, at the finger.
    return _drag.lift;
  }
  _drag.fx = x; _drag.fy = y;
  if (ended) return dropRun(env, x, y);
  if (_drag.lift) followFinger(env, x, y);
  return false;
}

function isLifted(c) {
  if (!_drag || !_drag.lift) return -1;
  var id = cardId(c);
  for (var i = 0; i < _drag.cards.length; i++) if (cardId(_drag.cards[i]) === id) return i;
  return -1;
}

// --- Tree --------------------------------------------------------------------

// One card's canvas. Its texture is the card face (or back), plus the
// selection ring or the lift outline: exactly what deps names.
function cardNode(env, card, x, y, z, sel, liftIdx, tr) {
  var w = _L.cardW, h = CARD_H_FULL, up = !!card.up, lifted = liftIdx >= 0;
  var face = { s: card.s, r: card.r, up: up }, color = _color;
  var node = env.ui.canvas({
    key: cardKey(card), x: x, y: y, w: w, h: h, z: lifted ? 300 + liftIdx : z,
    radius: cardRadius(w),
    fill: color ? C_FELT : '#FFFFFF', border: color ? C_FELT : '#FFFFFF',
    draw: function(c) {
      _color = color;
      drawCard(c, null, face, 0, 0, w, h, null);
      if (sel || lifted) {
        c.setColor(sel && color ? C_SEL : '#000000');
        c.setLineWidth(sel ? 4 : 3);
        c.strokeRect(1, 1, w - 2, h - 2);
        c.setLineWidth(1);
        c.setColor('#000000');
      }
    }
  }).deps([up, sel, lifted, w, h, color])
    .transition(tr)
    .enter({ opacity: 1, scale: 1 });
  return node;
}

// The table: a background that depends only on the panel, and one canvas
// holding every pile outline. The outlines are drawn relative to their own
// rect, so when a tall panel re-centres the block they move like the cards do
// (a new y, no repaint); their deps are sizes only.
function feltNodes(env, L) {
  var W = env.w, H = env.h, color = _color, top = L.hdrY;
  var felt = env.ui.canvas({
    key: 'felt', x: 0, y: top, w: W, h: H - top, z: 1,
    draw: function(c) { c.clear(color ? C_FELT : '#FFFFFF'); }
  }).deps([W, H, top, color]).transition(env.ui.FADE).enter({ opacity: 1, scale: 1 });
  var x0 = PAD, y0 = L.topY;
  var slots = [{ x: L.stockX, y: 0, w: CW, label: 'O' },
               { x: L.wasteX, y: 0, w: CW, label: '' }];
  for (var f = 0; f < 4; f++) slots.push({ x: L.fStartX + f * L.fStep, y: 0, w: CW, label: 'A' });
  for (var col = 0; col < 7; col++) slots.push({ x: colX(L, col), y: L.tabY - L.topY, w: L.cardW, label: 'K' });
  var sw = W - PAD * 2, sh = L.tabY - L.topY + CARD_H_FULL;
  var outlines = env.ui.canvas({
    key: 'slots', x: x0, y: y0, w: sw, h: sh, z: 2,
    draw: function(c) {
      _color = color;
      c.clear(color ? C_FELT : '#FFFFFF');
      // Every pile's outline, always: a card covers its slot, an empty pile
      // shows it. So this never repaints during play.
      for (var i = 0; i < slots.length; i++) {
        var sl = slots[i];
        drawEmptySlot(c, sl.x - x0, sl.y, sl.w, CARD_H_FULL, sl.label);
      }
    }
  }).deps([sw, sh, color, CW, L.cardW, CARD_H_FULL, L.colW, L.fStartX, L.tabY - L.topY])
    .transition(CARD_MOVE).enter({ opacity: 1, scale: 1 });
  return [felt, outlines];
}

function footerNodes(env, s) {
  var W = env.w, H = env.h, color = _color;
  var bottomY = H - PAD - 48;
  var btnH = Math.max(48, FONT.body + PAD, uiTouchSize(env, 48, { min: 44, max: 72 }));
  var btnW = Math.max(uiTouchSize(env, 120, { min: 110, max: 260 }),
                      Math.round(FONT.body * 0.5 * 8) + PAD * 2);   // ~'New game'
  var top = bottomY - 44, moves = s.moves, won = !!s.won, msg = s.message || '';
  var status = env.ui.canvas({
    key: 'status', x: 0, y: top, w: W, h: H - top, z: 3,
    draw: function(c) {
      c.clear(color ? C_FELT : '#FFFFFF');
      c.setColor(color ? '#FFFFFF' : '#000000');
      var b = bottomY - top;
      if (won) {
        c.setFont(FONT.heading, 'bold');
        centerText(c, 'You win!', b - 40, W);
        c.setFont(FONT.body);
        centerText(c, 'Moves: ' + moves, b - 10, W);
      } else {
        c.setFont(FONT.small);
        c.fillText('Moves: ' + moves, PAD, b + 14);
      }
      if (msg) {
        c.setFont(FONT.small);
        var mm = c.measureText(msg);
        c.fillText(msg, Math.floor((W - mm.width) / 2), b - 12);
      }
    }
  }).deps([moves, won, msg, W, H, color]).transition(env.ui.FADE).enter({ opacity: 1, scale: 1 });
  var button = env.ui.canvas({
    key: 'newgame', x: W - PAD - btnW, y: bottomY + 4, w: btnW, h: btnH, z: 4,
    draw: function(c) {
      c.clear('#FFFFFF');
      c.setColor('#000000');
      c.setLineWidth(uiLine(env, 2));
      c.strokeRect(0, 0, btnW, btnH);
      c.setLineWidth(1);
      c.setFont(FONT.body);
      var m = c.measureText('New game');
      c.fillText('New game', Math.floor((btnW - m.width) / 2), Math.floor((btnH - m.height) / 2));
    }
  }).deps([btnW, btnH]).on({ tap: 'newgame' }).transition(env.ui.FADE).enter({ opacity: 1, scale: 1 });
  return [status, button];
}

function stockCountNode(env, L, n) {
  var color = _color, h = FONT.small + 4, w = Math.ceil(String(n).length * FONT.small * 0.62) + 4;
  var inset = Math.max(4, Math.round(CW * 0.054));
  return env.ui.canvas({
    key: 'stockcount', x: L.stockX + inset - 2, y: L.topY + CARD_H_FULL - FONT.small - Math.round(GAP / 2) - 2,
    w: w, h: h, z: 90,
    draw: function(c) {
      c.clear(color ? C_BACK : '#000000');
      c.setColor('#FFFFFF');
      c.setFont(FONT.small);
      c.fillText('' + n, 2, 2);
    }
  }).deps([n, color, w]).transition(CARD_MOVE).enter({ opacity: 1, scale: 1 });
}

function solTree(env) {
  var s = env.state;
  _color = colorHost(env);
  var L = layoutFor(env, s, headerBottom(env));
  _L = L;
  var sel = s.selSrc, kids = feltNodes(env, L), i;
  var moveTr = _springBack ? CARD_SPRING : CARD_MOVE;
  function add(card, x, y, z, isSel) {
    var li = isLifted(card);
    var at = li >= 0 ? { x: _drag.fx - _drag.grabX, y: _drag.fy - _drag.grabY + li * STACK_UP }
                     : { x: x, y: y };
    kids.push(cardNode(env, card, at.x, at.y, z, isSel, li, li >= 0 ? CARD_DRAG : moveTr));
  }
  // z bands: stock < tableau < waste < foundations < a lifted run. Within a
  // pile, deeper cards sit lower.
  for (i = 0; i < s.stock.length; i++) add(s.stock[i], L.stockX, L.topY, 10 + i, false);
  for (var col = 0; col < 7; col++) {
    var pile = s.tableau[col];
    for (i = 0; i < pile.length; i++)
      add(pile[i], colX(L, col), cardY(L, pile, i), 40 + i,
          !!(sel && sel.type === 'tableau' && sel.col === col && i >= sel.idx));
  }
  for (i = 0; i < s.waste.length; i++)
    add(s.waste[i], L.wasteX, L.topY, 100 + i, !!(sel && sel.type === 'waste' && i === s.waste.length - 1));
  for (var f = 0; f < 4; f++) {
    var fp = s.foundations[f];
    for (i = 0; i < fp.length; i++) add(fp[i], L.fStartX + f * L.fStep, L.topY, 140 + i, false);
  }
  if (s.stock.length) kids.push(stockCountNode(env, L, s.stock.length));
  var foot = footerNodes(env, s);
  for (i = 0; i < foot.length; i++) kids.push(foot[i]);
  _springBack = false;

  // The reconciler reuses a canvas's previous declaration (z and hit included)
  // while its deps are unchanged -- see the gap noted in the port report. Every
  // move in this game also changes the moved cards' deps (selection or lift
  // clears, or a flip), so this should never fire; if it does, one more
  // layout puts the stale z right.
  var next = {};
  for (i = 0; i < kids.length; i++) {
    var o = kids[i].opts, d = JSON.stringify(o.deps), was = _declared[o.key];
    if (was && was.d === d && was.z !== (o.z || 0)) _zLag = true;
    next[o.key] = { d: d, z: o.z || 0 };
  }
  _declared = next;
  return env.ui.zstack({ key: ROOT_KEY, x: 0, y: 0, w: env.w, h: env.h }, kids);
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
    _declared = {};
  },

  // Input lives here; layout() and render() never read it. Taps resolve
  // against the settled table: the cards' layers carry no hit id (a hit-less
  // layer is transparent to input), and render() registers the classic pile
  // zones from the same layout the cards were declared at. A layer hit-tests
  // where it is drawn NOW, so a card still flying to the waste would catch a
  // quick second tap on the stock; the settled zones never do.
  onInput: function(events, env) {
    var self = this;
    return eachInputEvent(env, events, function(env, ev) {
      if (handleBack(env)) return true;
      var kind = ev && ev.kind;
      if (kind === 'drag' || kind === 'dragend' || kind === 'swipe' || kind === 'cancel') {
        return handleDrag(env, ev);
      }
      if (!env.input.hit || _drag) return false;
      self._handleInput(env, env.input);
      return true;
    });
  },

  layout: function(env) {
    if (!env.ui) return null;
    return solTree(env);
  },

  // The base under the layers: the header, and the pile hit zones (the same
  // ids and rects as before the port). Paints nothing else -- the felt canvas
  // covers the rest.
  render: function(ctx, env) {
    var s = env.state;
    ctx.clear('#FFFFFF');
    ctx.setColor('#000000');
    drawHeader(ctx, env, 'Solitaire');
    if (_zLag) { _zLag = false; env.timeout(1); }
    var L = _L;
    if (!L) return;
    env.hitZone(L.stockX, L.topY, CW, CARD_H_FULL, 'stock');
    if (s.waste.length) env.hitZone(L.wasteX, L.topY, CW, CARD_H_FULL, 'waste');
    for (var f = 0; f < 4; f++) env.hitZone(L.fStartX + f * L.fStep, L.topY, CW, CARD_H_FULL, 'f' + f);
    for (var col = 0; col < 7; col++) {
      var pile = s.tableau[col], x = colX(L, col);
      if (!pile.length) { env.hitZone(x, L.tabY, L.cardW, CARD_H_FULL, 't' + col + '_empty'); continue; }
      for (var i = 0; i < pile.length; i++) {
        if (!pile[i].up) continue;
        var vis = i === pile.length - 1 ? CARD_H_FULL : STACK_UP;
        env.hitZone(x, cardY(L, pile, i), L.cardW, vis, 't' + col + '_' + i);
      }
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
    _declared = {};
  }
};
