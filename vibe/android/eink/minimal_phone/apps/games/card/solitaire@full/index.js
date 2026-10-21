// Klondike Solitaire for Berrry OS — e-ink 600x800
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

// Draw a suit glyph. Black suits: solid black. Red suits: a black-outlined
// glyph whose interior is a horizontal-hatch pattern (white stripes punched out
// of black), which reads as a crisp "gray" on the monochrome e-ink panel where
// a solid mid-gray would just dither to mud.
function drawSuitGlyph(ctx, ch, x, y, red) {
  if (!red) {
    ctx.setColor('#000000');
    ctx.fillText(ch, x, y);
    return;
  }
  var tm = ctx.measureText(ch);
  // Solid black body (also serves as the outline once the interior is hatched).
  ctx.setColor('#000000');
  ctx.fillText(ch, x, y);
  // Hatch: diagonal white lines every 3px, clipped to the glyph cell so they
  // only touch the black glyph and stay invisible over the white card.
  ctx.clip(x, y, tm.width, tm.height);
  ctx.setColor('#FFFFFF');
  for (var d = -tm.height; d < tm.width; d += 3) {
    ctx.drawLine(x + d, y, x + d + tm.height, y + tm.height);
  }
  ctx.unclip();
  ctx.setColor('#000000');
}

function drawCard(ctx, env, card, x, y, w, h, id) {
  if (!card.up) {
    // Face-down card: filled rect with pattern
    ctx.setColor('#000000');
    ctx.fillRect(x, y, w, h);
    ctx.setColor('#FFFFFF');
    ctx.strokeRect(x + 3, y + 3, w - 6, h - 6);
    for (var i = 6; i < w - 6; i += 6) {
      ctx.drawLine(x + i, y + 3, x + i, y + h - 3);
    }
    ctx.setColor('#000000');
  } else {
    ctx.setColor('#FFFFFF');
    ctx.fillRect(x, y, w, h);
    ctx.setColor('#000000');
    ctx.strokeRect(x, y, w, h);

    var label = RANKS[card.r];
    var suitChar = SUIT_SYMBOLS[card.s];
    var red = isRed(card.s);

    // Top-left corner: rank + suit stacked tightly. Offsets scale with the card
    // so the corner stays in proportion instead of hugging one edge on Kindle.
    var inset = Math.max(3, Math.round(w * 0.054));
    var cornerFont = clamp(Math.round(w * 0.24), FONT.small, FONT.heading);
    var cornerY = Math.max(1, Math.round(h * 0.02));
    // Rank sits directly above the suit; shrink the pair rather than let them
    // overprint when only a sliver of the card is visible.
    cornerFont = Math.max(8, Math.min(cornerFont, Math.floor((h - cornerY) / 2)));
    ctx.setFont(cornerFont);
    ctx.fillText(label, x + inset, y + cornerY);
    drawSuitGlyph(ctx, suitChar, x + inset, y + cornerY + cornerFont, red);

    // Large center suit — only when card has room (last card in pile or top-row slot)
    if (h >= CARD_H_FULL * 0.46) {
      ctx.setFont(clamp(Math.round(w * 0.46), FONT.heading, FONT.jumbo));
      var tm = ctx.measureText(suitChar);
      drawSuitGlyph(ctx, suitChar, x + Math.floor((w - tm.width) / 2), y + Math.floor((h - tm.height) / 2), red);
    }
  }
  // Hit zone covers the visible portion (h) plus a small bottom padding for the next
  // card's overlap so finger taps are forgiving.
  if (id) env.hitZone(x, y, w, h, id);
}

function drawEmptySlot(ctx, x, y, w, h, label) {
  ctx.strokeRect(x, y, w, h);
  if (label) {
    ctx.setFont(FONT.small);
    var tm = ctx.measureText(label);
    ctx.fillText(label, x + Math.floor((w - tm.width) / 2), y + Math.floor((h - tm.height) / 2));
  }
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
  },

  // Input lives here; render() is draw-only. Every action is keyed off a
  // hitZone id, so nothing has to be handed over from render.
  onInput: function(events, env) {
    var self = this;
    return eachInputEvent(env, events, function(env) {
      if (handleBack(env)) return true;
      if (!env.input.hit) return false;
      self._handleInput(env, env.input);
      return true;
    });
  },

  render: function(ctx, env) {
    var s = env.state;
    var W = env.w, H = env.h;
    sizeCards(env);
    ctx.clear('#FFFFFF');
    ctx.setColor('#000000');

    // Header
    var y = drawHeader(ctx, env, 'Solitaire');

    // Top row: Stock, Waste, gap, 4 Foundations.
    // The block is width-bound, so on a tall panel it would sit in the top
    // quarter with two thirds of the screen blank; bias it toward the centre.
    var footerH = uiTouchSize(env, 56, { min: 56, max: 84 }) + GAP * 2;
    var blockH = CARD_H_FULL + GAP + tallestPile(s.tableau);
    // Only panels far taller than they are wide (2.2:1 Pacman, not 1.33:1
    // Minimal Phone) get the bias; on the phone the block already fills the
    // screen and shifting it just opens a gap under the header.
    var tallPanel = H / W > 1.6;
    var topY = y + 2 + (tallPanel ? Math.max(0, Math.floor((H - y - footerH - blockH) * 0.35)) : 0);
    TOP_AREA_Y = topY;
    var slotW = CW;
    var slotH = CARD_H_FULL;
    var startX = PAD;

    // Stock pile
    if (s.stock.length > 0) {
      drawCard(ctx, env, {s: 0, r: 0, up: false}, startX, topY, slotW, slotH, 'stock');
      // Card count
      ctx.setFont(FONT.small);
      ctx.setColor('#FFFFFF');
      ctx.fillText('' + s.stock.length, startX + Math.max(4, Math.round(CW * 0.054)),
                  topY + slotH - FONT.small - Math.round(GAP / 2));
      ctx.setColor('#000000');
    } else {
      // Empty stock — tap to recycle
      drawEmptySlot(ctx, startX, topY, slotW, slotH, 'O');
      env.hitZone(startX, topY, slotW, slotH, 'stock');
    }

    // Waste pile
    var wasteX = startX + slotW + COL_GAP;
    if (s.waste.length > 0) {
      var topWaste = s.waste[s.waste.length - 1];
      drawCard(ctx, env, topWaste, wasteX, topY, slotW, slotH, 'waste');
    } else {
      drawEmptySlot(ctx, wasteX, topY, slotW, slotH, '');
    }

    // Foundation piles (right side)
    var fStartX = W - PAD - 4 * (slotW + COL_GAP) + COL_GAP;
    for (var f = 0; f < 4; f++) {
      var fx = fStartX + f * (slotW + COL_GAP);
      if (s.foundations[f].length > 0) {
        var topF = s.foundations[f][s.foundations[f].length - 1];
        drawCard(ctx, env, topF, fx, topY, slotW, slotH, 'f' + f);
      } else {
        // Empty foundation accepts any ace; show "A" rather than a suit so the
        // placeholder matches actual behavior.
        drawEmptySlot(ctx, fx, topY, slotW, slotH, 'A');
        env.hitZone(fx, topY, slotW, slotH, 'f' + f);
      }
    }

    TOP_AREA_H = slotH + GAP;
    var tabY = topY + slotH + GAP;

    // Tableau columns
    var tabW = W - PAD * 2;
    var colW = Math.floor(tabW / 7);
    var cardW = Math.min(CW, colW - 4);

    // Highlight selected
    var selSrc = s.selSrc;

    for (var col = 0; col < 7; col++) {
      var pile = s.tableau[col];
      var cx = PAD + col * colW;
      if (pile.length === 0) {
        drawEmptySlot(ctx, cx, tabY, cardW, CARD_H_FULL, 'K');
        env.hitZone(cx, tabY, cardW, CARD_H_FULL, 't' + col + '_empty');
      } else {
        var cy = tabY;
        for (var ci = 0; ci < pile.length; ci++) {
          var card = pile[ci];
          var isLast = (ci === pile.length - 1);
          var cardH = isLast ? CARD_H_FULL : (card.up ? STACK_UP : STACK_DOWN);
          var cid = 't' + col + '_' + ci;

          // Only face-up cards are tappable
          if (card.up) {
            drawCard(ctx, env, card, cx, cy, cardW, isLast ? CARD_H_FULL : STACK_UP, cid);
          } else {
            drawCard(ctx, env, card, cx, cy, cardW, STACK_DOWN, null);
          }

          // Selection highlight — thick double outline + filled bar on the left
          // edge so the selection is unmistakable even when stacked.
          if (selSrc && selSrc.type === 'tableau' && selSrc.col === col && ci >= selSrc.idx) {
            var hiH = (isLast ? CARD_H_FULL : cardH);
            ctx.setColor('#000000');
            ctx.setLineWidth(3);
            ctx.strokeRect(cx - 2, cy - 2, cardW + 4, hiH + 4);
            ctx.setLineWidth(1);
            // Solid bar on the left side
            ctx.fillRect(cx - 5, cy, 4, hiH);
          }

          cy += card.up ? STACK_UP : STACK_DOWN;
        }
      }
    }

    // Waste selection highlight
    if (selSrc && selSrc.type === 'waste') {
      ctx.setColor('#000000');
      ctx.setLineWidth(3);
      ctx.strokeRect(wasteX - 2, topY - 2, slotW + 4, slotH + 4);
      ctx.setLineWidth(1);
      ctx.fillRect(wasteX - 5, topY, 4, slotH);
    }

    // Bottom bar: moves + status + new game
    var bottomY = H - PAD - 48;
    ctx.setColor('#000000');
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

    // Was a fixed 120px, which clipped 'New game' to 'Ne...' at Kindle font size.
    ctx.setFont(FONT.body);
    var btnH = uiTouchSize(env, 48, { min: 44, max: 72 });
    var btnW = Math.max(uiTouchSize(env, 120, { min: 110, max: 260 }),
                        ctx.measureText('New game').width + PAD * 2);
    drawButton(ctx, env, 'New game', W - PAD - btnW, bottomY + 4, btnW, btnH, 'newgame', {});

    // Handle input
  },

  // `inp` is the event onInput is dispatching; every input read stays inside
  // the onInput call chain.
  _handleInput: function(env, inp) {
    var s = env.state;
    var hit = inp.hit;
    if (!hit) return;

    s.message = '';

    // New game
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
        // Recycle waste to stock
        while (s.waste.length > 0) {
          var c = s.waste.pop();
          c.up = false;
          s.stock.push(c);
        }
      }
      return;
    }

    // Waste tap: select or try foundation
    if (hit === 'waste') {
      if (s.waste.length === 0) return;
      if (s.selSrc && s.selSrc.type === 'waste') {
        // Double-tap: try auto-foundation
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

    // Foundation tap: try to place selected card
    if (hit.charAt(0) === 'f') {
      var fi = parseInt(hit.charAt(1));
      if (s.selSrc) {
        var card2, srcPile;
        if (s.selSrc.type === 'waste') {
          srcPile = s.waste;
          card2 = srcPile[srcPile.length - 1];
          // Only single card from waste
          if (canPlaceOnFoundation(card2, s.foundations[fi])) {
            s.foundations[fi].push(srcPile.pop());
            s.moves++;
            s.selSrc = null;
            if (checkWin(s)) s.won = true;
            return;
          }
        } else if (s.selSrc.type === 'tableau') {
          srcPile = s.tableau[s.selSrc.col];
          // Only the top card can go to foundation
          if (s.selSrc.idx === srcPile.length - 1) {
            card2 = srcPile[s.selSrc.idx];
            if (canPlaceOnFoundation(card2, s.foundations[fi])) {
              s.foundations[fi].push(srcPile.pop());
              if (srcPile.length > 0 && !srcPile[srcPile.length - 1].up) {
                srcPile[srcPile.length - 1].up = true;
              }
              s.moves++;
              s.selSrc = null;
              if (checkWin(s)) s.won = true;
              return;
            }
          }
        }
        s.message = 'Cannot place there';
        s.selSrc = null;
      }
      return;
    }

    // Tableau tap
    if (hit.charAt(0) === 't') {
      var parts = hit.substring(1).split('_');
      var tCol = parseInt(parts[0]);

      // Empty column tap
      if (parts[1] === 'empty') {
        if (s.selSrc) {
          // Move selected to empty column (must be King)
          this._moveToTableau(s, tCol);
        }
        return;
      }

      var tIdx = parseInt(parts[1]);
      var tPile = s.tableau[tCol];

      if (s.selSrc) {
        // If tapping same selection, try auto-foundation (double-tap)
        if (s.selSrc.type === 'tableau' && s.selSrc.col === tCol && s.selSrc.idx === tIdx) {
          var tc = tPile[tPile.length - 1];
          if (tIdx === tPile.length - 1) {
            if (tryAutoFoundation(s, tc, tPile, tPile.length - 1)) {
              s.moves++;
              s.selSrc = null;
              if (checkWin(s)) s.won = true;
              return;
            }
          }
          s.selSrc = null;
          return;
        }
        // Try to move to this column
        this._moveToTableau(s, tCol);
      } else {
        // Select this card (and all below it)
        if (tPile[tIdx] && tPile[tIdx].up) {
          s.selSrc = {type: 'tableau', col: tCol, idx: tIdx};
        }
      }
      return;
    }
  },

  _moveToTableau: function(s, destCol) {
    var dest = s.tableau[destCol];
    var sel = s.selSrc;

    if (sel.type === 'waste') {
      var card = s.waste[s.waste.length - 1];
      if (canPlaceOnTableau(card, dest, s.tableau)) {
        dest.push(s.waste.pop());
        s.moves++;
        s.selSrc = null;
      } else {
        s.message = 'Invalid move';
        s.selSrc = null;
      }
    } else if (sel.type === 'tableau') {
      var srcPile = s.tableau[sel.col];
      var card2 = srcPile[sel.idx];
      if (canPlaceOnTableau(card2, dest, s.tableau)) {
        // Move stack of cards
        var moving = srcPile.splice(sel.idx);
        for (var i = 0; i < moving.length; i++) dest.push(moving[i]);
        // Flip new top
        if (srcPile.length > 0 && !srcPile[srcPile.length - 1].up) {
          srcPile[srcPile.length - 1].up = true;
        }
        s.moves++;
        s.selSrc = null;
      } else {
        s.message = 'Invalid move';
        s.selSrc = null;
      }
    }
  },

  destroy: function(env) {}
};
