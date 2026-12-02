// Battleship for Berrry OS — small-screen layout
// Only the ACTIVE board (the one you act on) is large; the other is a minimap.
// Grid encoding: 0=empty, 1=ship, 2=miss, 3=hit
// Enemy view:    0=unknown, 2=miss, 3=hit

// ── Transient AI state (not persisted) ──────────────────────────────────────
var _aiHits       = null;   // array of [col,row] confirmed hits not yet sunk
var _aiTargets    = null;   // queue of adjacent cells to try
var _rngSeed      = 12345;

// ── Ship definitions ─────────────────────────────────────────────────────────
var SHIPS = [
  { name: 'Carrier',    size: 5 },
  { name: 'Battleship', size: 4 },
  { name: 'Cruiser',    size: 3 },
  { name: 'Submarine',  size: 3 },
  { name: 'Destroyer',  size: 2 }
];

// ── Grid geometry ────────────────────────────────────────────────────────────
var COLS      = 10;
var ROWS      = 10;
var COL_LABEL = 22;   // width of row-number label column
var ROW_LABEL = 16;   // height of column-letter label row

// Big-board cell size — set in render once we know W/H
var CELL_W  = 0;
var CELL_H  = 0;

// ── Seeded PRNG ───────────────────────────────────────────────────────────────
function rng() {
  _rngSeed = (_rngSeed * 1664525 + 1013904223) & 0x7fffffff;
  return _rngSeed / 0x7fffffff;
}
function rngInt(n) { return Math.floor(rng() * n); }
function seedRng(s) { _rngSeed = (s & 0x7fffffff) || 1; }

// ── Grid helpers ─────────────────────────────────────────────────────────────
function makeGrid() {
  var g = [];
  for (var i = 0; i < COLS * ROWS; i++) g.push(0);
  return g;
}
function gridGet(g, c, r) {
  if (c < 0 || c >= COLS || r < 0 || r >= ROWS) return -1;
  return g[r * COLS + c];
}
function gridSet(g, c, r, v) {
  if (c < 0 || c >= COLS || r < 0 || r >= ROWS) return;
  g[r * COLS + c] = v;
}

// ── Ship placement helpers ────────────────────────────────────────────────────
function canPlace(grid, col, row, size, horiz) {
  for (var i = 0; i < size; i++) {
    var c = horiz ? col + i : col;
    var r = horiz ? row : row + i;
    if (c < 0 || c >= COLS || r < 0 || r >= ROWS) return false;
    // the cell and all 8 neighbors must be clear -> ships never touch
    // (including diagonally). gridGet returns -1 off-board, so edges are fine.
    for (var dr = -1; dr <= 1; dr++)
      for (var dc = -1; dc <= 1; dc++)
        if (gridGet(grid, c + dc, r + dr) === 1) return false;
  }
  return true;
}
function placeShip(grid, col, row, size, horiz) {
  for (var i = 0; i < size; i++) {
    var c = horiz ? col + i : col;
    var r = horiz ? row : row + i;
    gridSet(grid, c, r, 1);
  }
}
function autoPlace(seed) {
  seedRng(seed);
  var grid = makeGrid();
  var ships = [];
  for (var si = 0; si < SHIPS.length; si++) {
    var sz = SHIPS[si].size;
    var placed = false;
    for (var attempt = 0; attempt < 500 && !placed; attempt++) {
      var horiz = rng() > 0.5;
      var maxC = horiz ? COLS - sz : COLS - 1;
      var maxR = horiz ? ROWS - 1   : ROWS - sz;
      var col = rngInt(maxC + 1);
      var row = rngInt(maxR + 1);
      if (canPlace(grid, col, row, sz, horiz)) {
        placeShip(grid, col, row, sz, horiz);
        ships.push({ col: col, row: row, size: sz, horiz: horiz, idx: si });
        placed = true;
      }
    }
    if (!placed) {
      var fc = 0; var fr = si * 2;
      placeShip(grid, fc, fr, sz, true);
      ships.push({ col: fc, row: fr, size: sz, horiz: true, idx: si });
    }
  }
  return { grid: grid, ships: ships };
}

// ── Sunk detection ────────────────────────────────────────────────────────────
function getShipCells(ship) {
  var cells = [];
  for (var i = 0; i < ship.size; i++) {
    cells.push([ship.horiz ? ship.col + i : ship.col,
                ship.horiz ? ship.row     : ship.row + i]);
  }
  return cells;
}
function isShipSunk(ship, hitGrid) {
  var cells = getShipCells(ship);
  for (var i = 0; i < cells.length; i++) {
    if (gridGet(hitGrid, cells[i][0], cells[i][1]) !== 3) return false;
  }
  return true;
}
function sunkFlags(ships, hitGrid) {
  var flags = [];
  for (var i = 0; i < ships.length; i++) flags.push(isShipSunk(ships[i], hitGrid));
  return flags;
}
function countSunk(flags) {
  var n = 0;
  for (var i = 0; i < flags.length; i++) if (flags[i]) n++;
  return n;
}
function allSunk(flags) {
  for (var i = 0; i < flags.length; i++) if (!flags[i]) return false;
  return true;
}

// ── AI logic ──────────────────────────────────────────────────────────────────
function initAi() { _aiHits = []; _aiTargets = []; }

function aiPickCell(enemyView) {
  while (_aiTargets.length > 0) {
    var t = _aiTargets[0];
    if (gridGet(enemyView, t[0], t[1]) !== 0) _aiTargets.shift();
    else return t;
  }
  var candidates = [];
  for (var r = 0; r < ROWS; r++)
    for (var c = 0; c < COLS; c++)
      if (gridGet(enemyView, c, r) === 0 && (c + r) % 2 === 0) candidates.push([c, r]);
  if (candidates.length === 0)
    for (var r2 = 0; r2 < ROWS; r2++)
      for (var c2 = 0; c2 < COLS; c2++)
        if (gridGet(enemyView, c2, r2) === 0) candidates.push([c2, r2]);
  if (candidates.length === 0) return null;
  return candidates[rngInt(candidates.length)];
}

function aiAfterShot(col, row, hit, justSunk) {
  if (justSunk) { _aiHits = []; _aiTargets = []; return; }
  if (hit) {
    _aiHits.push([col, row]);
    var adj = [[col-1,row],[col+1,row],[col,row-1],[col,row+1]];
    for (var i = 0; i < adj.length; i++) {
      var ac = adj[i][0], ar = adj[i][1];
      if (ac >= 0 && ac < COLS && ar >= 0 && ar < ROWS) {
        var dup = false;
        for (var j = 0; j < _aiTargets.length; j++)
          if (_aiTargets[j][0] === ac && _aiTargets[j][1] === ar) { dup = true; break; }
        if (!dup) _aiTargets.push([ac, ar]);
      }
    }
    if (_aiHits.length >= 2) {
      var h0 = _aiHits[0], h1 = _aiHits[_aiHits.length - 1];
      var horiz2 = h0[1] === h1[1];
      var newTargets = [];
      for (var k = 0; k < _aiTargets.length; k++) {
        var tt = _aiTargets[k];
        var collinear = horiz2 ? (tt[1] === h0[1]) : (tt[0] === h0[0]);
        if (collinear) newTargets.unshift(tt); else newTargets.push(tt);
      }
      _aiTargets = newTargets;
    }
  }
}

// ── State serialization ─────────────────────────────────────────────────────
function serializeShips(ships) {
  var out = [];
  for (var i = 0; i < ships.length; i++)
    out.push(ships[i].col, ships[i].row, ships[i].size, ships[i].horiz ? 1 : 0, ships[i].idx);
  return out;
}
function deserializeShips(arr) {
  var ships = [];
  for (var i = 0; i < arr.length; i += 5)
    ships.push({ col: arr[i], row: arr[i+1], size: arr[i+2], horiz: arr[i+3] === 1, idx: arr[i+4] });
  return ships;
}

// ── New game reset ────────────────────────────────────────────────────────────
function startNewGame(s) {
  var enemy = autoPlace(Math.floor(rng() * 0x7fffffff));
  s.enemyGrid     = enemy.grid;
  s.enemyView     = makeGrid();
  s.enemyShipsSer = serializeShips(enemy.ships);

  s.playerGrid    = makeGrid();
  s.playerHits    = makeGrid();
  s.playerShipsSer= [];

  s.phase         = 'place';
  s.placeIdx      = 0;
  s.placeHoriz    = true;
  s.placePreviewC = -1;
  s.placePreviewR = -1;
  s.bigView       = 'target';

  s.coordInput    = '';
  s.coordMsg      = '';
  s.shots         = 0;
  s.hits          = 0;
  s.winner        = '';

  initAi();
}

// ── Coordinate parsing ────────────────────────────────────────────────────────
var COL_LETTERS = 'ABCDEFGHIJ';
function parseCoord(str) {
  str = str.toUpperCase();
  if (str.length < 2 || str.length > 3) return null;
  var colIdx = COL_LETTERS.indexOf(str.charAt(0));
  if (colIdx < 0) return null;
  var rowNum = parseInt(str.slice(1), 10);
  if (isNaN(rowNum) || rowNum < 1 || rowNum > 10) return null;
  return [colIdx, rowNum - 1];
}

// ── Shared fire/turn logic ────────────────────────────────────────────────────
// Determine the name of the ship sunk by the shot at (col,row), or '' if none.
function sunkByShot(ships, hitGrid, col, row) {
  for (var si = 0; si < ships.length; si++) {
    var cells = getShipCells(ships[si]);
    var onShip = false, allHit = true;
    for (var ci = 0; ci < cells.length; ci++) {
      if (cells[ci][0] === col && cells[ci][1] === row) { onShip = true; continue; }
      if (gridGet(hitGrid, cells[ci][0], cells[ci][1]) !== 3) allHit = false;
    }
    if (onShip && allHit) return SHIPS[ships[si].idx].name;
  }
  return '';
}

function aiTurn(env, s) {
  var pShips = deserializeShips(s.playerShipsSer);
  var cell = aiPickCell(s.playerHits);
  if (!cell) return;
  var ac = cell[0], ar = cell[1];
  if (gridGet(s.playerGrid, ac, ar) === 1) {
    gridSet(s.playerHits, ac, ar, 3);
    var name = sunkByShot(pShips, s.playerHits, ac, ar);
    aiAfterShot(ac, ar, true, !!name);
    if (allSunk(sunkFlags(pShips, s.playerHits))) { s.phase = 'over'; s.winner = 'ai'; }
  } else {
    gridSet(s.playerHits, ac, ar, 2);
    aiAfterShot(ac, ar, false, false);
  }
}

// Player fires at enemy cell (col,row); runs AI reply if game continues.
function fireAt(env, s, col, row) {
  if (gridGet(s.enemyView, col, row) !== 0) { s.coordMsg = 'Already shot!'; s.coordInput = ''; return; }
  s.coordInput = '';
  s.shots++;
  if (gridGet(s.enemyGrid, col, row) === 1) {
    gridSet(s.enemyView, col, row, 3);
    s.hits++;
    if (env.vibrate) env.vibrate(80);
    var eShips = deserializeShips(s.enemyShipsSer);
    var name = sunkByShot(eShips, s.enemyView, col, row);
    s.coordMsg = name ? ('Sunk ' + name + '!') : 'Hit!';
    if (allSunk(sunkFlags(eShips, s.enemyView))) { s.phase = 'over'; s.winner = 'player'; }
  } else {
    gridSet(s.enemyView, col, row, 2);
    s.coordMsg = 'Miss';
  }
  if (s.phase === 'battle') aiTurn(env, s);
}

// ── Big-board geometry ─────────────────────────────────────────────────────────
var TOP_GAP = 34;   // header bottom -> board top (room for the title line)
function computeBigCell(W, H, headerY, footerH) {
  // Label bands scale with the font. They were fixed at 16/22/34px for the
  // phone's 14px small text; at the Kindle's ~26px the column letters
  // overlapped both the title line above and the grid border below. Set here
  // because render and onInput both call this, so they cannot disagree about
  // where a cell is.
  ROW_LABEL = Math.max(16, FONT.small + 6);
  COL_LABEL = Math.max(22, FONT.small + 8);
  TOP_GAP   = Math.max(34, FONT.small + 22);
  var availW = W - 2 * PAD - COL_LABEL;
  var availH = H - headerY - TOP_GAP - ROW_LABEL - 8 - footerH;
  var byW = Math.floor(availW / COLS);
  var byH = Math.floor(availH / ROWS);
  CELL_W = Math.min(byW, byH);
  CELL_H = CELL_W;
  // Center the board + footer block in whatever the limiting axis left over:
  // a tall phone/iPad portrait is width-bound (spare height), iPad landscape is
  // height-bound (spare width). Both render and onInput read these, so taps
  // still resolve to the cell drawn under them.
  var blockW = COL_LABEL + COLS * CELL_W;
  BOARD_X0 = Math.max(PAD, Math.floor((W - blockW) / 2));
  BOARD_X1 = BOARD_X0 + blockW;
  BOARD_YOFF = Math.max(0, Math.floor((availH - ROWS * CELL_H) / 2));
}
var BOARD_X0 = 0, BOARD_X1 = 0, BOARD_YOFF = 0;
function gridOriginX() { return BOARD_X0 + COL_LABEL; }
function gridOriginY(headerY) { return headerY + TOP_GAP + BOARD_YOFF; }

// Footer reserve, and the minimap that has to live inside it. Both were fixed
// pixels; scaling the minimap alone pushed it off the bottom of the Kindle
// panel, because the 215px reserve it was cut to fit never grew. Shared by
// render and onInput so the board geometry above it stays identical.
function footerHeight(env, s) {
  return s.phase === 'place' ? uiTouchSize(env, 100, { min: 100, max: 190 })
                             : uiTouchSize(env, 215, { min: 215, max: 410 });
}
function miniCell(env, footerH) {
  return clamp(Math.floor((footerH - FONT.small - GAP * 3) / ROWS), 12, 40);
}

// ── Layout helpers (measure, don't hardcode) ────────────────────────────────
// drawButton() enforces a 48px minimum, but draws taller on a scaled display.
// Keeping BTN_H at a flat 48 made the footer advance by less than the button
// actually occupied, so the stats line landed on top of the view tabs.
var BTN_H = 48;
function sizeButtons(env) { BTN_H = uiTouchSize(env, 48, { min: 48, max: 84 }); }
// Button sized to its label via stdlib buttonWidth(); set the font first.
// align 'right' anchors the right edge at x. Returns {x,w,h}.
function fitButton(ctx, env, label, x, y, id, opts, align) {
  var w = buttonWidth(ctx, label) + GAP;
  if (align === 'right') x -= w;
  drawButton(ctx, env, label, x, y, w, BTN_H, id, opts || {});
  return { x: x, w: w, h: BTN_H };
}
// A text line at the cursor; returns the y for the next line.
function textLine(ctx, text, x, y, fontSize, bold) {
  ctx.setFont(fontSize || FONT.small, bold ? 'bold' : undefined);
  ctx.fillText(text, x, y);
  return y + Math.round(ctx.measureText('M').height) + GAP;
}

function screenToCell(gox, goy, sx, sy) {
  var cx = sx - gox;
  var cy = sy - goy - ROW_LABEL;
  if (cx < 0 || cy < 0) return null;
  var c = Math.floor(cx / CELL_W);
  var r = Math.floor(cy / CELL_H);
  if (c < 0 || c >= COLS || r < 0 || r >= ROWS) return null;
  return [c, r];
}

// ── Paper-feel mark helpers ─────────────────────────────────────────────────
// Deterministic per-cell hash → stable jitter (marks must not jiggle on e-ink).
function hash2(c, r, k) {
  var h = Math.imul(c + 1, 73856093) ^ Math.imul(r + 1, 19349663) ^ Math.imul(k + 1, 83492791);
  h = Math.imul(h ^ (h >>> 13), 1274126177);
  h ^= h >>> 16;
  return (h >>> 0) / 4294967295;
}
function jit(c, r, k, amp) { return (hash2(c, r, k) - 0.5) * 2 * amp; }

// Diagonal pencil-hatch fill, continuous across adjacent cells (global pattern).
function hatch(ctx, x, y, w, h, spacing, color) {
  ctx.clip(x, y, w, h);
  ctx.setColor(color);
  ctx.setLineWidth(1);
  var bMin = Math.floor((y - (x + w)) / spacing) * spacing;
  var bMax = (y + h) - x;
  for (var b = bMin; b <= bMax; b += spacing)
    ctx.drawLine(x, x + b, x + w, x + w + b);
  ctx.unclip();
  ctx.setColor('#000000');
}

// Hand-drawn double X for a hit: jittered endpoints, slight overshoot.
function drawHitMark(ctx, sx, sy, w, h, c, r) {
  ctx.setColor('#000000');
  ctx.setLineWidth(Math.max(2, Math.round(w / 11)));
  var pad  = Math.max(3, Math.round(w * 0.18));
  var over = Math.max(1, Math.round(w * 0.06));
  var amp  = Math.max(1, Math.round(w * 0.06));
  var x0 = sx + pad, y0 = sy + pad, x1 = sx + w - pad, y1 = sy + h - pad;
  for (var p = 0; p < 2; p++) {
    var o = p * 8;   // second pass uses different hash slots -> sketchy double stroke
    ctx.drawLine(x0 - over + jit(c,r,1+o,amp), y0 - over + jit(c,r,2+o,amp),
                 x1 + over + jit(c,r,3+o,amp), y1 + over + jit(c,r,4+o,amp));
    ctx.drawLine(x1 + over + jit(c,r,5+o,amp), y0 - over + jit(c,r,6+o,amp),
                 x0 - over + jit(c,r,7+o,amp), y1 + over + jit(c,r,8+o,amp));
  }
  ctx.setLineWidth(1);
}

// Hand-drawn hollow ring for a miss.
function drawMissMark(ctx, sx, sy, w, h, c, r) {
  ctx.setColor('#000000');
  ctx.setLineWidth(2);
  var rad = Math.max(3, Math.round(w * 0.22));
  var amp = Math.max(1, Math.round(w * 0.05));
  // Floored: the frame truncated these fractional centers, a layer texture
  // (drawn under a transform) would round them.
  ctx.drawCircle(Math.floor(sx + Math.round(w / 2) + jit(c,r,17,amp)),
                 Math.floor(sy + Math.round(h / 2) + jit(c,r,18,amp)), rad);
  ctx.setLineWidth(1);
}

// Round-4 board label: 'Your fleet — tap to place' draws the part before
// the dash as a caps section label and the rest as a plain caption.
function boardLabel(ctx, env, label, x, y) {
  var parts = String(label).split(' — ');
  ctx.setColor('#000000');
  var ex = drawCaps(ctx, env, parts[0], x, y);
  if (parts[1]) {
    ctx.setFont(FONT.small);
    ctx.fillText(parts[1], ex + GAP * 2, y);
  }
}

// ── Big-board drawing ──────────────────────────────────────────────────────────
function drawGrid(ctx, gox, goy, viewGrid, shipGrid, ships, showShips, label, env) {
  ctx.setColor('#000000');
  if (label) boardLabel(ctx, env, label, gox, goy - Math.round(FONT.small * 1.35));
  ctx.setFont(FONT.small);

  for (var c = 0; c < COLS; c++) {
    var lx = gox + c * CELL_W + Math.floor((CELL_W - ctx.measureText(COL_LETTERS[c]).width) / 2);
    ctx.fillText(COL_LETTERS[c], lx, goy);
  }
  for (var r = 0; r < ROWS; r++) {
    var numStr = '' + (r + 1);
    var nm = ctx.measureText(numStr);
    ctx.fillText(numStr, gox - nm.width - 3, goy + ROW_LABEL + r * CELL_H + Math.floor((CELL_H - nm.height) / 2));
  }

  var gy0 = goy + ROW_LABEL;
  for (var row = 0; row < ROWS; row++) {
    for (var col = 0; col < COLS; col++) {
      var sx = gox + col * CELL_W;
      var sy = gy0 + row * CELL_H;
      var view = gridGet(viewGrid, col, row);
      var ship = shipGrid ? gridGet(shipGrid, col, row) : 0;

      ctx.setColor('#000000');
      if (showShips && ship === 1 && view !== 3)
        hatch(ctx, sx + 1, sy + 1, CELL_W - 1, CELL_H - 1, 4, '#000000');

      if (view === 3)      drawHitMark(ctx, sx, sy, CELL_W, CELL_H, col, row);
      else if (view === 2) drawMissMark(ctx, sx, sy, CELL_W, CELL_H, col, row);
    }
  }

  // Cell grid: structure, so 2px black. A 1px #C8C8C8 hairline vanished on
  // the e-ink panel and left the board as an empty box.
  var glw = Math.max(2, Math.round(RULE * 2 / 3));
  ctx.setColor('#000000');
  for (var gc = 1; gc < COLS; gc++)
    ctx.fillRect(gox + gc * CELL_W - (glw >> 1), gy0, glw, ROWS * CELL_H);
  for (var gr = 1; gr < ROWS; gr++)
    ctx.fillRect(gox, gy0 + gr * CELL_H - (glw >> 1), COLS * CELL_W, glw);

  // bold frame around the play area
  ctx.setColor('#000000'); ctx.setLineWidth(RULE);
  ctx.strokeRect(gox, gy0, COLS * CELL_W, ROWS * CELL_H);
  ctx.setLineWidth(1);

  if (ships) {
    var flags = sunkFlags(ships, viewGrid);
    ctx.setLineWidth(RULE);
    for (var si = 0; si < ships.length; si++) {
      if (!flags[si]) continue;
      var sh = ships[si];
      var sx0 = gox + sh.col * CELL_W - 1;
      var sy0 = gy0 + sh.row * CELL_H - 1;
      var sw = (sh.horiz ? sh.size : 1) * CELL_W + 2;
      var sh2 = (sh.horiz ? 1 : sh.size) * CELL_H + 2;
      ctx.strokeRect(sx0, sy0, sw, sh2);
    }
    ctx.setLineWidth(1);
  }
}

function drawPlacementPreview(ctx, gox, goy, col, row, size, horiz, valid) {
  if (col < 0 || row < 0) return;
  ctx.setColor('#000000');
  for (var i = 0; i < size; i++) {
    var c = horiz ? col + i : col;
    var r = horiz ? row     : row + i;
    if (c < 0 || c >= COLS || r < 0 || r >= ROWS) continue;
    var sx = gox + c * CELL_W;
    var sy = goy + ROW_LABEL + r * CELL_H;
    if (valid) {
      for (var dx = sx + 1; dx < sx + CELL_W; dx += 4) { ctx.fillRect(dx, sy, 2, 2); ctx.fillRect(dx, sy + CELL_H - 2, 2, 2); }
      for (var dy = sy + 1; dy < sy + CELL_H; dy += 4) { ctx.fillRect(sx, dy, 2, 2); ctx.fillRect(sx + CELL_W - 2, dy, 2, 2); }
    } else {
      ctx.drawLine(sx + 2, sy + 2, sx + CELL_W - 2, sy + CELL_H - 2);
      ctx.drawLine(sx + CELL_W - 2, sy + 2, sx + 2, sy + CELL_H - 2);
    }
  }
}

// ── Minimap drawing (compact, no labels) ────────────────────────────────────────
// kind 'fleet'  : show own ships (gray), incoming hits (black X), misses (dot)
// kind 'ocean'  : enemy ocean as the player sees it (hits/misses only)
function drawMiniGrid(ctx, x, y, cell, viewGrid, shipGrid, kind) {
  ctx.setColor('#000000');
  for (var row = 0; row < ROWS; row++) {
    for (var col = 0; col < COLS; col++) {
      var sx = x + col * cell, sy = y + row * cell;
      var view = gridGet(viewGrid, col, row);
      var ship = shipGrid ? gridGet(shipGrid, col, row) : 0;
      ctx.setColor('#000000'); ctx.strokeRect(sx, sy, cell, cell);
      // Own ship: black stipple (reads as mid-tone, distinct from a solid hit)
      if (kind === 'fleet' && ship === 1 && view !== 3)
        fillStipple(ctx, sx + 1, sy + 1, cell - 1, cell - 1);
      if (view === 3) {
        ctx.fillRect(sx + 1, sy + 1, cell - 1, cell - 1);
      } else if (view === 2) {
        ctx.fillCircle(sx + Math.floor(cell / 2), sy + Math.floor(cell / 2), Math.max(1, Math.floor(cell / 6)));
      }
    }
  }
}

// ── Retained tree ─────────────────────────────────────────────────────────────
// Press feedback dep: drawButton inverts from where the finger landed, so a
// card with buttons repaints when a press lands inside it.
function downIn(env, x, y, w, h) {
  var t = env.input && env.input.touch;  // lint-render-input: allow
  return t && t.down && t.downX >= x && t.downX < x + w && t.downY >= y && t.downY < y + h
    ? [t.downX, t.downY] : null;
}

function seaCard(key, x, y, w, h, deps, draw) {
  return ui.canvas({
    key: key, x: x, y: y, w: w, h: h, origin: 'widget', zones: true,
    deps: deps, transition: _UI_CUT,
    // Opaque paper under the old draw code, so glyph edges blend as they did
    // in the frame.
    draw: function(ctx) { ctx.setColor('#FFFFFF'); ctx.fillRect(x, y, w, h); ctx.setColor('#000000'); draw(ctx); }
  }).enter({ opacity: 1, scale: 1 });
}

function seaTree(env) {
  var s = env.state;
  var W = env.w, H = env.h;

  var hdr = ui.header(env, 'Sea Battle');
  var headerY = uiHeaderHeight(env);
  // Published for onInput: the only render-derived number tap resolution needs.
  s._headerY = headerY;

  // Footer height reserved below the big board (depends on phase)
  var footerH = footerHeight(env, s);
  sizeButtons(env);
  computeBigCell(W, H, headerY, footerH);

  var gox = gridOriginX();
  var goy = gridOriginY(headerY);
  var bigGridH = ROW_LABEL + ROWS * CELL_H;
  var footerY = goy + bigGridH + 8;

  var isOver = s.phase === 'over';
  var bigIsTarget = s.phase === 'place' ? false : (s.bigView !== 'fleet');
  var geom = [W, H, headerY, footerH, CELL_W, BOARD_X0, BOARD_X1, BOARD_YOFF, ROW_LABEL, COL_LABEL, TOP_GAP, BTN_H];

  // ── Big board ────────────────────────────────────────────────────────────────
  var boardDeps = geom.concat([s.phase, bigIsTarget,
    bigIsTarget ? s.enemyView.join('') : s.playerHits.join(''),
    bigIsTarget ? (isOver ? s.enemyGrid.join('') : '') : s.playerGrid.join(''),
    bigIsTarget ? s.enemyShipsSer.join(',') : s.playerShipsSer.join(','),
    s.phase === 'place' ? [s.placeIdx, s.placeHoriz, s.placePreviewC, s.placePreviewR] : null]);
  var board = seaCard('board', 0, headerY, W, footerY - headerY, boardDeps, function(ctx) {
    if (bigIsTarget) {
      var eShips = deserializeShips(s.enemyShipsSer);
      drawGrid(ctx, gox, goy, s.enemyView,
               isOver ? s.enemyGrid : null,
               (s.phase === 'battle' || isOver) ? eShips : null,
               isOver, isOver ? 'Enemy fleet — revealed' : 'Enemy ocean — tap to fire', env);
    } else {
      var pShips = deserializeShips(s.playerShipsSer);
      var plabel = s.phase === 'place' ? 'Your fleet — tap to place' : 'Your fleet';
      drawGrid(ctx, gox, goy, s.playerHits, s.playerGrid, pShips, true, plabel, env);
      if (s.phase === 'place' && s.placeIdx < SHIPS.length) {
        var nextSz = SHIPS[s.placeIdx].size;
        var valid = canPlace(s.playerGrid, s.placePreviewC, s.placePreviewR, nextSz, s.placeHoriz);
        drawPlacementPreview(ctx, gox, goy, s.placePreviewC, s.placePreviewR, nextSz, s.placeHoriz, valid);
      }
    }
  });

  // ── Footer ───────────────────────────────────────────────────────────────────
  var footDeps = geom.concat([s.phase, bigIsTarget, s.placeIdx, s.placeHoriz,
    s.playerHits.join(''), s.playerGrid.join(''), s.enemyView.join(''), isOver ? s.enemyGrid.join('') : '',
    s.enemyShipsSer.join(','), s.playerShipsSer.join(','),
    s.coordInput, s.coordMsg, s.shots, s.hits, s.winner, downIn(env, 0, footerY, W, H - footerY)]);
  var foot = seaCard('foot', 0, footerY, W, H - footerY, footDeps, function(ctx) {
    seaFooter(ctx, env, s, footerH, footerY, bigIsTarget, isOver);
  });

  return ui.zstack({ key: 'sea' }, [hdr, board, foot]);
}

function seaFooter(ctx, env, s, footerH, footerY, bigIsTarget, isOver) {
  // ── Footer ──────────────────────────────────────────────────────────────────
  ctx.setColor('#000000');

  if (s.phase === 'place') {
    var py = footerY;
    // No keyboard (touch-only phone): a Rotate button instead of the [R] hint.
    // Android/iOS say so in env.system, the Kindle host in env.capabilities.
    var touchOnly = !!((env.system && env.system.hardwareKeyboard === false) ||
                       (env.capabilities && env.capabilities.hardwareKeyboard === false));
    if (s.placeIdx < SHIPS.length) {
      var ps = SHIPS[s.placeIdx];
      // Ellipsize: at 2.6x the full hint ran off the right edge.
      ctx.setFont(FONT.body);
      var hint = 'Place ' + ps.name + ' (' + ps.size + ')  ·  ' +
                 (s.placeHoriz ? 'Horizontal' : 'Vertical') + (touchOnly ? '' : '  [R] rotate');
      py = textLine(ctx, truncateText(ctx, hint, BOARD_X1 - BOARD_X0), BOARD_X0, py + 14, FONT.body);
    }
    ctx.setFont(FONT.body);
    var ab = fitButton(ctx, env, 'Auto-place', BOARD_X0, py, 'auto_place');
    if (touchOnly && s.placeIdx < SHIPS.length)
      fitButton(ctx, env, 'Rotate', ab.x + ab.w + GAP, py, 'rotate');
    fitButton(ctx, env, 'New game', BOARD_X1, py, 'new_game', {}, 'right');
    return;
  }

  // battle / over footer: minimap on left, controls on right
  var MINI = miniCell(env, footerH);
  var miniW = COLS * MINI;
  var miniLabel = bigIsTarget ? 'Your fleet' : 'Enemy ocean';
  boardLabel(ctx, env, miniLabel, BOARD_X0, footerY);
  var miniY = footerY + FONT.label + GAP;
  if (bigIsTarget) {
    drawMiniGrid(ctx, BOARD_X0, miniY, MINI, s.playerHits, s.playerGrid, 'fleet');
  } else {
    drawMiniGrid(ctx, BOARD_X0, miniY, MINI, s.enemyView, isOver ? s.enemyGrid : null, isOver ? 'fleet' : 'ocean');
  }

  var rx = BOARD_X0 + miniW + GAP * 2;     // right column x
  var ry = footerY;
  var colW = Math.max(BTN_H, BOARD_X1 - rx);

  // Controls are laid out from measured label widths: the [Target]/[Fleet]
  // view tabs on the left of the column, [New Game] right-anchored beside
  // them when it fits and wrapped to a second row when it does not. It used
  // to be drawn at W-PAD on the tab row unconditionally, so on a scaled
  // display it landed on top of [Fleet].
  ctx.setFont(FONT.body);
  var wT = buttonWidth(ctx, 'Target') + GAP;
  var wF = buttonWidth(ctx, 'Fleet') + GAP;
  var wN = Math.min(buttonWidth(ctx, 'New game') + GAP, colW);
  drawButton(ctx, env, 'Target', rx, ry, wT, BTN_H, 'view_target', { filled: bigIsTarget });
  drawButton(ctx, env, 'Fleet', rx + wT + GAP, ry, wF, BTN_H, 'view_fleet', { filled: !bigIsTarget });
  var tabsRight = rx + wT + GAP + wF;
  var newX = rx + colW - wN;
  ry += BTN_H + GAP;
  if (newX >= tabsRight + GAP * 2) {
    drawButton(ctx, env, 'New game', newX, footerY, wN, BTN_H, 'new_game', {});
  } else {
    drawButton(ctx, env, 'New game', rx, ry, wN, BTN_H, 'new_game', {});
    ry += BTN_H + GAP;
  }

  if (isOver) {
    ry = textLine(ctx, s.winner === 'player' ? 'You win!' : 'You lose', rx, ry, FONT.title, true);
    var acc = s.shots > 0 ? '  ' + Math.round(s.hits * 100 / s.shots) + '%' : '';
    textLine(ctx, 'Shots ' + s.shots + '  Hits ' + s.hits + acc, rx, ry, FONT.small);
    return;
  }

  // battle controls
  var eFlags = sunkFlags(deserializeShips(s.enemyShipsSer), s.enemyView);
  var pFlags = sunkFlags(deserializeShips(s.playerShipsSer), s.playerHits);
  ry = textLine(ctx, 'Enemy sunk ' + countSunk(eFlags) + '/5    You ' + countSunk(pFlags) + '/5',
                rx, ry, FONT.small);

  if (bigIsTarget) {
    // coord input box (height tied to body font) + message
    ctx.setFont(FONT.body);
    var ibH = Math.round(ctx.measureText('M').height) + GAP;
    var ibW = buttonWidth(ctx, 'A10_') + GAP;
    ctx.setLineWidth(uiLine(env, 2));
    ctx.strokeRect(rx, ry, ibW, ibH);
    ctx.setLineWidth(1);
    var disp = s.coordInput.length > 0 ? s.coordInput + '_' : 'A1';
    var dm = ctx.measureText(disp);
    ctx.fillText(disp, rx + Math.floor((ibW - dm.width) / 2), ry + Math.floor((ibH - dm.height) / 2));
    if (s.coordMsg) ctx.fillText(s.coordMsg, rx + ibW + GAP, ry + Math.floor((ibH - dm.height) / 2));
    textLine(ctx, 'Tap board or type coord + Enter', rx, ry + ibH + GAP, FONT.small);
  } else {
    if (s.coordMsg) ry = textLine(ctx, s.coordMsg, rx, ry, FONT.body);
    ry = textLine(ctx, 'Incoming enemy shots shown here.', rx, ry, FONT.small);
    textLine(ctx, 'Tap [Target] to fire back.', rx, ry, FONT.small);
  }
}

// ── Main export ───────────────────────────────────────────────────────────────
module.exports = {
  name: 'app.battleship',
  params: {},

  init(env) {
    initState(env, {
      playerGrid:     makeGrid(),
      playerHits:     makeGrid(),
      enemyGrid:      makeGrid(),
      enemyView:      makeGrid(),
      playerShipsSer: [],
      enemyShipsSer:  [],

      phase:          'place',
      placeIdx:       0,
      placeHoriz:     true,
      placePreviewC:  -1,
      placePreviewR:  -1,
      bigView:        'target',   // battle: 'target' (fire) | 'fleet' (your ocean)

      coordInput:     '',
      coordMsg:       '',
      shots:          0,
      hits:           0,
      winner:         '',

      rngSeed:        42
    });

    seedRng(env.state.rngSeed || 42);
    initAi();

    if (env.state.enemyShipsSer.length === 0) {
      var enemy = autoPlace(rngInt(0x7fffffff) || 1);
      env.state.enemyGrid     = enemy.grid;
      env.state.enemyView     = makeGrid();
      env.state.enemyShipsSer = serializeShips(enemy.ships);
    }
  },

  // Input lives here; render() is draw-only.
  //
  // Board taps resolve through screenToCell(), which needs the cell size
  // computeBigCell() derives from the header height. render publishes that one
  // number (s._headerY) and this recomputes the rest -- cheaper and less
  // error-prone than stashing four separate globals.
  onInput(events, env) {
    var self = this;
    return eachInputEvent(env, events, function (env) {
      // A half-typed coordinate is a sub-view: Escape clears it and claims, so
      // the same press does not pop the game. handleBack() only REPORTS, so
      // returning true here (as this did) left the event unclaimed and the
      // coordinate never even saw it.
      if (handleBack(env)) {
        if (env.state.coordInput) return self._handleInput(env);
        return true;
      }
      return self._handleInput(env);
    });
  },

  _handleInput(env) {
    var s = env.state;
    var W = env.w, H = env.h;
    if (!_aiHits)    _aiHits = [];
    if (!_aiTargets) _aiTargets = [];

    var hit = env.input.hit;
    var key = env.input.key;
    var txt = env.input.text ? env.input.text.toUpperCase() : '';
    var touch = env.input.touch;
    if (!hit && !key && !txt && !(touch && touch.active)) return false;

    var headerY = s._headerY || 0;
    var footerH = footerHeight(env, s);
    computeBigCell(W, H, headerY, footerH);
    var gox = gridOriginX();
    var goy = gridOriginY(headerY);

    // ── New game ──────────────────────────────────────────────────────────────
    if (hit === 'new_game') {
      seedRng(Math.floor(Date.now()) & 0x7fffffff || 1);
      s.rngSeed = _rngSeed;
      startNewGame(s);
    }

    // ── View toggle (battle/over) ──────────────────────────────────────────────
    if (hit === 'view_target') s.bigView = 'target';
    if (hit === 'view_fleet')  s.bigView = 'fleet';
    // Letter shortcuts read txt, not key: the on-screen keyboard (the only
    // keyboard on Kindle) sets input.text and leaves input.key unset, so
    // matching on key made [V] and [R] dead there.
    if (txt === 'V' && (s.phase === 'battle' || s.phase === 'over'))
      s.bigView = s.bigView === 'target' ? 'fleet' : 'target';

    // ── Placement keys ─────────────────────────────────────────────────────────
    if (s.phase === 'place') {
      if (txt === 'R' || hit === 'rotate') s.placeHoriz = !s.placeHoriz;
      if (hit === 'auto_place') {
        seedRng(Math.floor(Date.now()) & 0x7fffffff || 99);
        var placed = autoPlace(rngInt(0x7fffffff) || 7);
        s.playerGrid     = placed.grid;
        s.playerShipsSer = serializeShips(placed.ships);
        s.placeIdx       = SHIPS.length;
        s.phase          = 'battle';
        s.bigView        = 'target';
        s.playerHits     = makeGrid();
        initAi();
      }
    }

    // ── Battle: keyboard coord entry ───────────────────────────────────────────
    if (s.phase === 'battle' && s.bigView === 'target') {
      if (txt && COL_LETTERS.indexOf(txt) >= 0 && s.coordInput.length === 0) {
        s.coordInput = txt; s.coordMsg = '';
      } else if (s.coordInput.length === 1 && txt >= '0' && txt <= '9') {
        s.coordInput += txt;
      }
      if (key === 'Enter' && s.coordInput.length >= 2) {
        var parsed = parseCoord(s.coordInput);
        if (parsed) fireAt(env, s, parsed[0], parsed[1]);
        else { s.coordMsg = 'Bad coord'; s.coordInput = ''; }
      }
      if (key === 'Backspace') s.coordInput = s.coordInput.slice(0, -1);
      // Escape clears a half-typed coordinate and CLAIMS, so the same press
      // does not also pop the nav stack out of the game. With nothing typed it
      // falls through unclaimed and Back means what it usually means.
      if (key === 'Escape' && s.coordInput) { s.coordInput = ''; return claimed(); }
    }

    // ── Determine which board is big ────────────────────────────────────────────
    var isOver = s.phase === 'over';
    var bigIsTarget = s.phase === 'place' ? false
                    : (s.bigView !== 'fleet');

    // ── Touch on big board ──────────────────────────────────────────────────────
    if (touch) {
      var tc = screenToCell(gox, goy, touch.x, touch.y);
      if (tc) {
        if (s.phase === 'battle' && bigIsTarget) {
          if (gridGet(s.enemyView, tc[0], tc[1]) === 0) fireAt(env, s, tc[0], tc[1]);
        } else if (s.phase === 'place') {
          var pShipsCur = deserializeShips(s.playerShipsSer);
          if (s.placeIdx < SHIPS.length) {
            var sz2 = SHIPS[s.placeIdx].size;
            if (canPlace(s.playerGrid, tc[0], tc[1], sz2, s.placeHoriz)) {
              placeShip(s.playerGrid, tc[0], tc[1], sz2, s.placeHoriz);
              pShipsCur.push({ col: tc[0], row: tc[1], size: sz2, horiz: s.placeHoriz, idx: s.placeIdx });
              s.playerShipsSer = serializeShips(pShipsCur);
              s.placeIdx++;
              if (s.placeIdx >= SHIPS.length) {
                s.phase = 'battle'; s.bigView = 'target';
                s.playerHits = makeGrid(); initAi();
              }
            }
          }
          s.placePreviewC = tc[0]; s.placePreviewR = tc[1];
        }
      }
    }

    return true;
  },

  // Retained tree (uiTreeMode): header card, the big board card and the
  // footer card (minimap, controls, coordinate entry). Without a layer engine
  // render() paints the same tree.
  layout(env) { return uiTreeMode(env) ? seaTree(env) : null; },

  render(ctx, env) {
    ctx.clear('#FFFFFF');
    if (!uiTreeMode(env)) uiPaintTree(ctx, env, seaTree(env));
  },

  destroy(env) {}
};
