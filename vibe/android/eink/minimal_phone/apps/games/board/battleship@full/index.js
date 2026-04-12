// Battleship for Vibe OS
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
var TOTAL_SHIP_CELLS = 5 + 4 + 3 + 3 + 2; // 17

// ── Grid geometry ────────────────────────────────────────────────────────────
var COLS      = 10;
var ROWS      = 10;
var COL_LABEL = 22;   // width of row-number label column
var ROW_LABEL = 16;   // height of column-letter label row

// Compute cell size so both grids fit in 600 wide with padding
// Available width = W - 2*PAD - COL_LABEL
// CELL_W = floor(available / 10)
var CELL_W  = 0;  // set in render once we know W
var CELL_H  = 0;

// ── Seeded PRNG ───────────────────────────────────────────────────────────────
function rng() {
  _rngSeed = (_rngSeed * 1664525 + 1013904223) & 0x7fffffff;
  return _rngSeed / 0x7fffffff;
}

function rngInt(n) {
  return Math.floor(rng() * n);
}

function seedRng(s) {
  _rngSeed = (s & 0x7fffffff) || 1;
}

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
// ships layout: array of { col, row, size, horiz, idx }
function canPlace(grid, col, row, size, horiz) {
  for (var i = 0; i < size; i++) {
    var c = horiz ? col + i : col;
    var r = horiz ? row : row + i;
    if (c < 0 || c >= COLS || r < 0 || r >= ROWS) return false;
    if (gridGet(grid, c, r) !== 0) return false;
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
      // Fallback: place linearly
      var fc = 0; var fr = si * 2;
      placeShip(grid, fc, fr, sz, true);
      ships.push({ col: fc, row: fr, size: sz, horiz: true, idx: si });
    }
  }
  return { grid: grid, ships: ships };
}

// ── Sunk detection ────────────────────────────────────────────────────────────
// shipCells: for ship i, the list of [col,row] cells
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

// Check how many hits are on each ship in fleet
// Returns array of booleans, one per ship
function sunkFlags(ships, hitGrid) {
  var flags = [];
  for (var i = 0; i < ships.length; i++) {
    flags.push(isShipSunk(ships[i], hitGrid));
  }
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
function initAi() {
  _aiHits    = [];
  _aiTargets = [];
}

function aiPickCell(enemyView) {
  // Flush stale targets (already shot)
  while (_aiTargets.length > 0) {
    var t = _aiTargets[0];
    var v = gridGet(enemyView, t[0], t[1]);
    if (v !== 0) {
      _aiTargets.shift();
    } else {
      return t;
    }
  }
  // Random hunt — prefer cells in checkerboard pattern for efficiency
  var candidates = [];
  for (var r = 0; r < ROWS; r++) {
    for (var c = 0; c < COLS; c++) {
      if (gridGet(enemyView, c, r) === 0 && (c + r) % 2 === 0) {
        candidates.push([c, r]);
      }
    }
  }
  if (candidates.length === 0) {
    // Fall back to all unknowns
    for (var r2 = 0; r2 < ROWS; r2++) {
      for (var c2 = 0; c2 < COLS; c2++) {
        if (gridGet(enemyView, c2, r2) === 0) candidates.push([c2, r2]);
      }
    }
  }
  if (candidates.length === 0) return null;
  return candidates[rngInt(candidates.length)];
}

function aiAfterShot(col, row, hit, justSunk) {
  if (justSunk) {
    // Remove sunk ship's cells from hit list / target queue
    // Simple: just clear everything — hunt mode will resume
    _aiHits    = [];
    _aiTargets = [];
    return;
  }
  if (hit) {
    _aiHits.push([col, row]);
    // Add adjacent unknowns to target queue (don't check grid here, done in aiPickCell)
    var adj = [[col-1,row],[col+1,row],[col,row-1],[col,row+1]];
    for (var i = 0; i < adj.length; i++) {
      var ac = adj[i][0]; var ar = adj[i][1];
      if (ac >= 0 && ac < COLS && ar >= 0 && ar < ROWS) {
        // Avoid duplicates
        var dup = false;
        for (var j = 0; j < _aiTargets.length; j++) {
          if (_aiTargets[j][0] === ac && _aiTargets[j][1] === ar) { dup = true; break; }
        }
        if (!dup) _aiTargets.push([ac, ar]);
      }
    }
    // If we have 2+ hits, prefer collinear cells
    if (_aiHits.length >= 2) {
      var h0 = _aiHits[0]; var h1 = _aiHits[_aiHits.length - 1];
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

// ── State serialization helpers ───────────────────────────────────────────────
function serializeShips(ships) {
  // Store as flat array: [col,row,size,horiz01,idx, ...]
  var out = [];
  for (var i = 0; i < ships.length; i++) {
    out.push(ships[i].col, ships[i].row, ships[i].size,
             ships[i].horiz ? 1 : 0, ships[i].idx);
  }
  return out;
}

function deserializeShips(arr) {
  var ships = [];
  for (var i = 0; i < arr.length; i += 5) {
    ships.push({ col: arr[i], row: arr[i+1], size: arr[i+2],
                 horiz: arr[i+3] === 1, idx: arr[i+4] });
  }
  return ships;
}

// ── New game reset ────────────────────────────────────────────────────────────
function startNewGame(s) {
  // Enemy (AI) ships
  var enemy = autoPlace(Math.floor(rng() * 0x7fffffff));
  s.enemyGrid     = enemy.grid;          // actual positions
  s.enemyView     = makeGrid();          // what player sees (0/2/3)
  s.enemyShipsSer = serializeShips(enemy.ships);

  // Player placement
  s.playerGrid    = makeGrid();
  s.playerHits    = makeGrid();          // enemy shots on player grid
  s.playerShipsSer= [];

  s.phase         = 'place';             // 'place' | 'battle' | 'over'
  s.placeIdx      = 0;                   // next ship to place
  s.placeHoriz    = true;
  s.placePreviewC = -1;
  s.placePreviewR = -1;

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
  // Accepts "B7", "b7", "B10", etc.
  str = str.toUpperCase();
  if (str.length < 2 || str.length > 3) return null;
  var colChar = str.charAt(0);
  var colIdx  = COL_LETTERS.indexOf(colChar);
  if (colIdx < 0) return null;
  var rowNum = parseInt(str.slice(1), 10);
  if (isNaN(rowNum) || rowNum < 1 || rowNum > 10) return null;
  return [colIdx, rowNum - 1];
}

// ── Drawing helpers ───────────────────────────────────────────────────────────
function computeCellSize(W, H) {
  var availW = W - 2 * PAD - COL_LABEL;
  // Two grids + header(50) + status(32) + input(30) + ship status(26) + gaps
  var vertOverhead = 50 + 32 + 30 + 26 + 8 + GAP * 4;
  var availH = H - vertOverhead - 2 * ROW_LABEL; // two grids' label rows
  var maxCellH = Math.floor(availH / (ROWS * 2));
  var maxCellW = Math.floor(availW / COLS);
  CELL_W = Math.min(maxCellW, maxCellH);
  CELL_H = CELL_W; // square cells
}

function gridOriginX(W) {
  return PAD + COL_LABEL;
}

function cellToScreen(gox, goy, c, r) {
  return [gox + c * CELL_W, goy + ROW_LABEL + r * CELL_H];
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

function drawGrid(ctx, env, gox, goy, viewGrid, shipGrid, ships, showShips, label, phase) {
  ctx.setFont(FONT.small);

  // Column letters
  for (var c = 0; c < COLS; c++) {
    var lx = gox + c * CELL_W + Math.floor((CELL_W - ctx.measureText(COL_LETTERS[c]).width) / 2);
    ctx.fillText(COL_LETTERS[c], lx, goy);
  }
  // Row numbers
  for (var r = 0; r < ROWS; r++) {
    var numStr = '' + (r + 1);
    var nm = ctx.measureText(numStr);
    ctx.fillText(numStr, gox - nm.width - 3, goy + ROW_LABEL + r * CELL_H + Math.floor((CELL_H - nm.height) / 2));
  }

  // Cells
  for (var row = 0; row < ROWS; row++) {
    for (var col = 0; col < COLS; col++) {
      var sx = gox + col * CELL_W;
      var sy = goy + ROW_LABEL + row * CELL_H;
      var view = gridGet(viewGrid, col, row);
      var ship = shipGrid ? gridGet(shipGrid, col, row) : 0;

      // Background
      ctx.strokeRect(sx, sy, CELL_W, CELL_H);

      if (showShips && ship === 1) {
        // Draw ship cell — diagonal hatch
        for (var hh = -CELL_H; hh < CELL_W; hh += 4) {
          var x1 = sx + Math.max(0, hh);
          var y1 = sy + Math.max(0, -hh);
          var x2 = sx + Math.min(CELL_W, hh + CELL_H);
          var y2 = sy + Math.min(CELL_H, CELL_H - (hh + CELL_H - CELL_W));
          ctx.drawLine(x1, y1, x2, y2);
        }
        ctx.strokeRect(sx, sy, CELL_W, CELL_H);
      }

      if (view === 3) {
        // Hit — filled black with X
        ctx.setColor('#000000');
        ctx.fillRect(sx + 1, sy + 1, CELL_W - 2, CELL_H - 2);
        ctx.setColor('#FFFFFF');
        var cx2 = sx + Math.floor(CELL_W / 2);
        var cy2 = sy + Math.floor(CELL_H / 2);
        var r2  = Math.floor(CELL_W / 2) - 3;
        ctx.drawLine(cx2 - r2, cy2 - r2, cx2 + r2, cy2 + r2);
        ctx.drawLine(cx2 + r2, cy2 - r2, cx2 - r2, cy2 + r2);
        ctx.setColor('#000000');
      } else if (view === 2) {
        // Miss — small dot
        var dotR = Math.max(2, Math.floor(CELL_W / 6));
        var dcx  = sx + Math.floor(CELL_W / 2);
        var dcy  = sy + Math.floor(CELL_H / 2);
        ctx.fillCircle(dcx, dcy, dotR);
      }
    }
  }

  // Highlight sunk ships with a border on the player-visible hit grid (enemy view)
  if (ships) {
    var flags = sunkFlags(ships, viewGrid);
    for (var si = 0; si < ships.length; si++) {
      if (!flags[si]) continue;
      var sh = ships[si];
      var sx0 = gox + sh.col * CELL_W - 2;
      var sy0 = goy + ROW_LABEL + sh.row * CELL_H - 2;
      var sw  = sh.horiz ? sh.size * CELL_W + 4 : CELL_W + 4;
      var sh2 = sh.horiz ? CELL_H + 4 : sh.size * CELL_H + 4;
      ctx.strokeRect(sx0, sy0, sw, sh2);
      ctx.strokeRect(sx0 - 1, sy0 - 1, sw + 2, sh2 + 2);
    }
  }

  // Grid label
  if (label) {
    ctx.setFont(FONT.small);
    var lm = ctx.measureText(label);
    ctx.fillText(label, gox + Math.floor((COLS * CELL_W - lm.width) / 2), goy - 14);
  }
}

function drawPlacementPreview(ctx, gox, goy, col, row, size, horiz, valid) {
  if (col < 0 || row < 0) return;
  ctx.setColor('#000000');
  for (var i = 0; i < size; i++) {
    var c = horiz ? col + i : col;
    var r = horiz ? row     : row + i;
    if (c >= 0 && c < COLS && r >= 0 && r < ROWS) {
      var sx = gox + c * CELL_W;
      var sy = goy + ROW_LABEL + r * CELL_H;
      if (valid) {
        // Dotted border
        for (var dx = sx + 1; dx < sx + CELL_W; dx += 4) ctx.fillRect(dx, sy, 2, 1);
        for (var dx = sx + 1; dx < sx + CELL_W; dx += 4) ctx.fillRect(dx, sy + CELL_H - 1, 2, 1);
        for (var dy = sy + 1; dy < sy + CELL_H; dy += 4) ctx.fillRect(sx, dy, 1, 2);
        for (var dy = sy + 1; dy < sy + CELL_H; dy += 4) ctx.fillRect(sx + CELL_W - 1, dy, 1, 2);
      } else {
        // X through cell
        ctx.drawLine(sx + 2, sy + 2, sx + CELL_W - 2, sy + CELL_H - 2);
        ctx.drawLine(sx + CELL_W - 2, sy + 2, sx + 2, sy + CELL_H - 2);
      }
    }
  }
}

function drawShipStatus(ctx, ships, hitGrid, x, y, w) {
  ctx.setFont(FONT.small);
  var lh = ctx.measureText('M').height + 3;
  var flags = sunkFlags(ships, hitGrid);
  for (var i = 0; i < SHIPS.length; i++) {
    var label = SHIPS[i].name[0] + '(' + SHIPS[i].size + ')';
    if (flags[i]) {
      // Strikethrough via line
      ctx.fillText(label, x + (i % 3) * Math.floor(w / 3), y + Math.floor(i / 3) * lh);
      var lm = ctx.measureText(label);
      var lx = x + (i % 3) * Math.floor(w / 3);
      var ly = y + Math.floor(i / 3) * lh + Math.floor(lh / 2);
      ctx.drawLine(lx, ly, lx + lm.width, ly);
    } else {
      ctx.fillText(label, x + (i % 3) * Math.floor(w / 3), y + Math.floor(i / 3) * lh);
    }
  }
}

// ── Main export ───────────────────────────────────────────────────────────────
module.exports = {
  name: 'app.battleship',
  params: {},

  init(env) {
    initState(env, {
      // Grid state (flat arrays serialized)
      playerGrid:     makeGrid(),
      playerHits:     makeGrid(),
      enemyGrid:      makeGrid(),
      enemyView:      makeGrid(),
      playerShipsSer: [],
      enemyShipsSer:  [],

      phase:          'place',  // 'place' | 'battle' | 'over'
      placeIdx:       0,
      placeHoriz:     true,
      placePreviewC:  -1,
      placePreviewR:  -1,

      coordInput:     '',
      coordMsg:       '',
      shots:          0,
      hits:           0,
      winner:         '',

      // RNG seed for variety each app start
      rngSeed:        42
    });

    // Seed RNG from stored seed
    seedRng(env.state.rngSeed || 42);
    initAi();

    // If fresh game with no ships placed, generate enemy fleet
    if (env.state.enemyShipsSer.length === 0) {
      var enemy = autoPlace(rngInt(0x7fffffff) || 1);
      env.state.enemyGrid      = enemy.grid;
      env.state.enemyView      = makeGrid();
      env.state.enemyShipsSer  = serializeShips(enemy.ships);
    }
  },

  render(ctx, env) {
    if (handleBack(env)) return;

    var s  = env.state;
    var W  = env.w;
    var H  = env.h;

    computeCellSize(W, H);

    // Ensure AI transient state is initialised (transient, lost between reloads)
    if (!_aiHits)    _aiHits    = [];
    if (!_aiTargets) _aiTargets = [];

    var gox = gridOriginX(W);

    // ── Two-grid layout ──────────────────────────────────────────────────────
    // Available vertical space after header: H - headerH
    // Enemy grid top, player grid bottom, status in between
    var headerH    = 50;  // rough; we use drawHeader's return value
    var statusH    = 32;
    var inputH     = 30;
    var bottomPad  = 8;
    var gridH      = ROW_LABEL + ROWS * CELL_H;
    var shipStatusH= 26;

    // ── Input & game logic ───────────────────────────────────────────────────
    var hit = env.input.hit;
    var key = env.input.key;
    var txt = env.input.text ? env.input.text.toUpperCase() : '';
    var touch = env.input.touch; // {x, y} or null

    // New game button
    if (hit === 'new_game') {
      seedRng(Math.floor(Date.now()) & 0x7fffffff || 1);
      s.rngSeed = _rngSeed;
      startNewGame(s);
    }

    // ── Placement phase ──────────────────────────────────────────────────────
    if (s.phase === 'place') {
      var playerShips = deserializeShips(s.playerShipsSer);

      // Rotate key
      if (key === 'r' || key === 'R') {
        s.placeHoriz = !s.placeHoriz;
      }

      // Auto-place
      if (hit === 'auto_place') {
        seedRng(Math.floor(Date.now()) & 0x7fffffff || 99);
        var placed = autoPlace(rngInt(0x7fffffff) || 7);
        s.playerGrid     = placed.grid;
        s.playerShipsSer = serializeShips(placed.ships);
        s.placeIdx       = SHIPS.length; // all placed
        s.phase          = 'battle';
        s.playerHits     = makeGrid();
        initAi();
      }

      // Touch on player grid to place ship
      // Player grid is at bottom; we calculate its goy after knowing headerH
      // We'll handle touch position below after layout is computed
    }

    // ── Battle phase: coord input ────────────────────────────────────────────
    if (s.phase === 'battle') {
      var fired = false;
      var fireCol = -1; var fireRow = -1;

      // Keyboard coordinate entry
      if (txt && COL_LETTERS.indexOf(txt) >= 0 && s.coordInput.length === 0) {
        s.coordInput = txt;
        s.coordMsg   = '';
      } else if (s.coordInput.length === 1) {
        // Expect digit(s)
        if (txt >= '0' && txt <= '9') {
          s.coordInput += txt;
        } else if (key === 'Backspace') {
          s.coordInput = '';
        }
      }
      if (key === 'Enter' && s.coordInput.length >= 2) {
        var parsed = parseCoord(s.coordInput);
        if (parsed) {
          fireCol = parsed[0]; fireRow = parsed[1];
          fired   = true;
        } else {
          s.coordMsg   = 'Bad coord';
          s.coordInput = '';
        }
      }
      if (key === 'Backspace' && s.coordInput.length <= 1) s.coordInput = '';
      if (key === 'Escape' && s.coordInput.length > 0) s.coordInput = '';

      // Touch on enemy grid — we'll handle position after layout
      // (see below after goy_enemy is computed)

      if (fired && fireCol >= 0) {
        var ev = gridGet(s.enemyView, fireCol, fireRow);
        if (ev !== 0) {
          s.coordMsg   = 'Already shot!';
          s.coordInput = '';
        } else {
          s.coordInput = '';
          s.shots++;
          var eg = gridGet(s.enemyGrid, fireCol, fireRow);
          if (eg === 1) {
            gridSet(s.enemyView, fireCol, fireRow, 3);
            s.hits++;
            s.coordMsg = 'HIT!';
            env.vibrate(80);

            // Check sunk
            var eShips   = deserializeShips(s.enemyShipsSer);
            var eFlags   = sunkFlags(eShips, s.enemyView);
            var justSunk = '';
            for (var si = 0; si < eShips.length; si++) {
              if (eFlags[si] && isShipSunk(eShips[si], s.enemyView)) {
                // Verify it was sunk this shot by checking it's newly sunk
                // Simple: re-check prior state
                var allHit = true;
                var cells2 = getShipCells(eShips[si]);
                for (var ci = 0; ci < cells2.length; ci++) {
                  if (cells2[ci][0] === fireCol && cells2[ci][1] === fireRow) continue;
                  if (gridGet(s.enemyView, cells2[ci][0], cells2[ci][1]) !== 3) { allHit = false; break; }
                }
                if (allHit) { justSunk = SHIPS[eShips[si].idx].name; break; }
              }
            }
            if (justSunk) s.coordMsg = 'SUNK ' + justSunk + '!';
            if (allSunk(eFlags)) {
              s.phase  = 'over';
              s.winner = 'player';
            }
          } else {
            gridSet(s.enemyView, fireCol, fireRow, 2);
            s.coordMsg = 'Miss';
          }

          // AI turn
          if (s.phase === 'battle') {
            var pShips = deserializeShips(s.playerShipsSer);
            var aiCell = aiPickCell(s.playerHits);
            if (aiCell) {
              var ac = aiCell[0]; var ar = aiCell[1];
              var pg = gridGet(s.playerGrid, ac, ar);
              if (pg === 1) {
                gridSet(s.playerHits, ac, ar, 3);
                // Check sunk
                var pFlags2  = sunkFlags(pShips, s.playerHits);
                var sunkNow  = false;
                for (var pi = 0; pi < pShips.length; pi++) {
                  if (pFlags2[pi]) {
                    var pcells = getShipCells(pShips[pi]);
                    var pAllHit = true;
                    for (var pci = 0; pci < pcells.length; pci++) {
                      if (pcells[pci][0] === ac && pcells[pci][1] === ar) continue;
                      if (gridGet(s.playerHits, pcells[pci][0], pcells[pci][1]) !== 3) { pAllHit = false; break; }
                    }
                    if (pAllHit) { sunkNow = true; break; }
                  }
                }
                aiAfterShot(ac, ar, true, sunkNow);
                if (allSunk(pFlags2)) {
                  s.phase  = 'over';
                  s.winner = 'ai';
                }
              } else {
                gridSet(s.playerHits, ac, ar, 2);
                aiAfterShot(ac, ar, false, false);
              }
            }
          }
        }
      }
    }

    // ─────────────────────────────────────────────────────────────────────────
    // DRAW
    // ─────────────────────────────────────────────────────────────────────────
    ctx.clear('#FFFFFF');
    ctx.setColor('#000000');

    var y = drawHeader(ctx, env, 'BATTLESHIP');
    headerH = y;

    // Layout calculation
    // Enemy grid starts at y + small gap
    var goy_enemy  = y + 12;
    // Player grid below enemy + status strip
    var goy_player = goy_enemy + gridH + statusH + 4;

    // ── Handle touch on enemy grid (battle) ──────────────────────────────────
    if (s.phase === 'battle' && touch) {
      var tc = screenToCell(gox, goy_enemy, touch.x, touch.y);
      if (tc) {
        var tev = gridGet(s.enemyView, tc[0], tc[1]);
        if (tev === 0) {
          // Fire at this cell — synthesise a fire event
          s.coordInput = COL_LETTERS[tc[0]] + (tc[1] + 1);
          // Re-use the coord-fire logic by setting key via fake Enter
          // We can directly fire here:
          var parsed2 = parseCoord(s.coordInput);
          if (parsed2) {
            var fc2 = parsed2[0]; var fr2 = parsed2[1];
            s.coordInput = '';
            s.shots++;
            var eg2 = gridGet(s.enemyGrid, fc2, fr2);
            if (eg2 === 1) {
              gridSet(s.enemyView, fc2, fr2, 3);
              s.hits++;
              s.coordMsg = 'HIT!';
              env.vibrate(80);
              var eShips2  = deserializeShips(s.enemyShipsSer);
              var eFlags2  = sunkFlags(eShips2, s.enemyView);
              var sunk2    = '';
              for (var si2 = 0; si2 < eShips2.length; si2++) {
                if (eFlags2[si2]) {
                  var ec2 = getShipCells(eShips2[si2]);
                  var eAllH = true;
                  for (var eci = 0; eci < ec2.length; eci++) {
                    if (ec2[eci][0] === fc2 && ec2[eci][1] === fr2) continue;
                    if (gridGet(s.enemyView, ec2[eci][0], ec2[eci][1]) !== 3) { eAllH = false; break; }
                  }
                  if (eAllH) { sunk2 = SHIPS[eShips2[si2].idx].name; break; }
                }
              }
              if (sunk2) s.coordMsg = 'SUNK ' + sunk2 + '!';
              if (allSunk(eFlags2)) { s.phase = 'over'; s.winner = 'player'; }
            } else {
              gridSet(s.enemyView, fc2, fr2, 2);
              s.coordMsg = 'Miss';
            }
            // AI turn
            if (s.phase === 'battle') {
              var pShips2 = deserializeShips(s.playerShipsSer);
              var aiCell2 = aiPickCell(s.playerHits);
              if (aiCell2) {
                var ac2 = aiCell2[0]; var ar2 = aiCell2[1];
                var pg2 = gridGet(s.playerGrid, ac2, ar2);
                if (pg2 === 1) {
                  gridSet(s.playerHits, ac2, ar2, 3);
                  var pFlags3  = sunkFlags(pShips2, s.playerHits);
                  var sunkNow2 = false;
                  for (var pi2 = 0; pi2 < pShips2.length; pi2++) {
                    if (pFlags3[pi2]) {
                      var pc2 = getShipCells(pShips2[pi2]);
                      var paH = true;
                      for (var pci2 = 0; pci2 < pc2.length; pci2++) {
                        if (pc2[pci2][0] === ac2 && pc2[pci2][1] === ar2) continue;
                        if (gridGet(s.playerHits, pc2[pci2][0], pc2[pci2][1]) !== 3) { paH = false; break; }
                      }
                      if (paH) { sunkNow2 = true; break; }
                    }
                  }
                  aiAfterShot(ac2, ar2, true, sunkNow2);
                  if (allSunk(pFlags3)) { s.phase = 'over'; s.winner = 'ai'; }
                } else {
                  gridSet(s.playerHits, ac2, ar2, 2);
                  aiAfterShot(ac2, ar2, false, false);
                }
              }
            }
          }
        }
      }
    }

    // ── Handle touch on player grid (placement) ───────────────────────────────
    if (s.phase === 'place' && touch) {
      var pc = screenToCell(gox, goy_player, touch.x, touch.y);
      if (pc) {
        var pShipsCur = deserializeShips(s.playerShipsSer);
        var nextIdx   = s.placeIdx;
        if (nextIdx < SHIPS.length) {
          var sz2 = SHIPS[nextIdx].size;
          var hh  = s.placeHoriz;
          if (canPlace(s.playerGrid, pc[0], pc[1], sz2, hh)) {
            placeShip(s.playerGrid, pc[0], pc[1], sz2, hh);
            pShipsCur.push({ col: pc[0], row: pc[1], size: sz2, horiz: hh, idx: nextIdx });
            s.playerShipsSer = serializeShips(pShipsCur);
            s.placeIdx++;
            if (s.placeIdx >= SHIPS.length) {
              s.phase     = 'battle';
              s.playerHits = makeGrid();
              initAi();
            }
          }
        }
      }
      // Update preview position
      var ppc = screenToCell(gox, goy_player, touch.x, touch.y);
      if (ppc) { s.placePreviewC = ppc[0]; s.placePreviewR = ppc[1]; }
    }

    // ── Draw enemy grid (top) ────────────────────────────────────────────────
    var eShipsDraw = deserializeShips(s.enemyShipsSer);
    var isOver     = s.phase === 'over';
    var eLabel     = s.phase === 'place' ? 'Enemy Ocean' :
                     (s.phase === 'over' ? 'Enemy Fleet (revealed)' : 'Enemy Ocean');

    // Show enemy ships only after game over
    drawGrid(ctx, env, gox, goy_enemy,
             s.enemyView,
             isOver ? s.enemyGrid : null,
             (s.phase === 'battle' || isOver) ? eShipsDraw : null,
             isOver,
             null, s.phase);

    // Enemy grid label
    ctx.setFont(FONT.small);
    ctx.fillText(eLabel, gox, goy_enemy - 13);

    // Enemy ship status (player view — which ships they've sunk)
    if (s.phase === 'battle' || isOver) {
      var eViewFlags = sunkFlags(eShipsDraw, s.enemyView);
      var eStatusY   = goy_enemy + gridH + 2;
      ctx.setFont(FONT.small);
      var sunkCount  = countSunk(eViewFlags);
      ctx.fillText('Enemy sunk: ' + sunkCount + '/5', gox, eStatusY);
      // Draw tiny ship name indicators
      var esx = gox + 120;
      for (var ei = 0; ei < SHIPS.length; ei++) {
        var enm = SHIPS[ei].name.slice(0, 3);
        if (eViewFlags[ei]) {
          ctx.fillText(enm, esx + ei * 48, eStatusY);
          var enm2 = ctx.measureText(enm);
          ctx.drawLine(esx + ei * 48, eStatusY + Math.floor(enm2.height * 0.6),
                       esx + ei * 48 + enm2.width, eStatusY + Math.floor(enm2.height * 0.6));
        } else {
          ctx.fillText(enm, esx + ei * 48, eStatusY);
        }
      }
    }

    // ── Draw player grid (bottom) ────────────────────────────────────────────
    var pShipsDraw = deserializeShips(s.playerShipsSer);

    // Player grid label
    ctx.setFont(FONT.small);
    ctx.setColor('#000000');
    var pgLabel = s.phase === 'place' ? 'Your Fleet — place ships' : 'Your Fleet';
    ctx.fillText(pgLabel, gox, goy_player - 13);

    drawGrid(ctx, env, gox, goy_player,
             s.playerHits,
             s.playerGrid,
             pShipsDraw,
             true,
             null, s.phase);

    // Placement preview
    if (s.phase === 'place' && s.placeIdx < SHIPS.length) {
      var nextSz  = SHIPS[s.placeIdx].size;
      var prevC   = s.placePreviewC;
      var prevR   = s.placePreviewR;
      var prevValid = canPlace(s.playerGrid, prevC, prevR, nextSz, s.placeHoriz);
      drawPlacementPreview(ctx, gox, goy_player, prevC, prevR, nextSz, s.placeHoriz, prevValid);
    }

    // Player ship status
    if (s.phase === 'battle' || isOver) {
      var pViewFlags2 = sunkFlags(pShipsDraw, s.playerHits);
      var pStatusY    = goy_player + gridH + 2;
      ctx.setFont(FONT.small);
      var psunk       = countSunk(pViewFlags2);
      ctx.fillText('Your sunk: ' + psunk + '/5', gox, pStatusY);
      var psx = gox + 100;
      for (var pi3 = 0; pi3 < SHIPS.length; pi3++) {
        var pnm = SHIPS[pi3].name.slice(0, 3);
        if (pViewFlags2[pi3]) {
          ctx.fillText(pnm, psx + pi3 * 48, pStatusY);
          var pnm2 = ctx.measureText(pnm);
          ctx.drawLine(psx + pi3 * 48, pStatusY + Math.floor(pnm2.height * 0.6),
                       psx + pi3 * 48 + pnm2.width, pStatusY + Math.floor(pnm2.height * 0.6));
        } else {
          ctx.fillText(pnm, psx + pi3 * 48, pStatusY);
        }
      }
    }

    // ── Phase-specific UI ────────────────────────────────────────────────────
    var uiY = goy_player + gridH + shipStatusH + GAP;

    if (s.phase === 'place') {
      ctx.setFont(FONT.body);
      ctx.setColor('#000000');
      if (s.placeIdx < SHIPS.length) {
        var placingShip = SHIPS[s.placeIdx];
        ctx.fillText('Place: ' + placingShip.name + ' (' + placingShip.size + ')  [R]=rotate', PAD, uiY);
        uiY += ctx.measureText('M').height + GAP;
        ctx.setFont(FONT.small);
        ctx.fillText(s.placeHoriz ? 'Horizontal' : 'Vertical', PAD, uiY);
        uiY += ctx.measureText('M').height + GAP;
      }
      var btnW = 130; var btnH = 34;
      drawButton(ctx, env, 'Auto-Place', PAD, uiY, btnW, btnH, 'auto_place', {});
    }

    if (s.phase === 'battle') {
      ctx.setFont(FONT.body);
      ctx.setColor('#000000');
      // Coord input display
      var inputBoxX = PAD; var inputBoxW = 120; var inputBoxH = 30;
      ctx.strokeRect(inputBoxX, uiY, inputBoxW, inputBoxH);
      var dispStr = s.coordInput.length > 0 ? s.coordInput + '_' : 'A1..';
      ctx.setFont(FONT.body);
      var dm = ctx.measureText(dispStr);
      ctx.fillText(dispStr, inputBoxX + Math.floor((inputBoxW - dm.width) / 2),
                            uiY + Math.floor((inputBoxH - dm.height) / 2));

      // Message
      if (s.coordMsg) {
        ctx.setFont(FONT.body);
        ctx.fillText(s.coordMsg, inputBoxX + inputBoxW + GAP, uiY + Math.floor((inputBoxH - dm.height) / 2));
      }

      uiY += inputBoxH + GAP;
      ctx.setFont(FONT.small);
      ctx.fillText('Shots: ' + s.shots + '  Hits: ' + s.hits +
                   (s.shots > 0 ? '  Acc: ' + Math.round(s.hits * 100 / s.shots) + '%' : ''),
                   PAD, uiY);

      // Touch enemy grid hint
      uiY += ctx.measureText('M').height + 3;
      ctx.fillText('Touch enemy grid or type coord + Enter', PAD, uiY);
    }

    if (s.phase === 'over') {
      ctx.setFont(FONT.heading);
      ctx.setColor('#000000');
      var winMsg = s.winner === 'player' ? 'YOU WIN!' : 'YOU LOSE';
      centerText(ctx, winMsg, uiY, W);
      uiY += ctx.measureText(winMsg).height + GAP;
      ctx.setFont(FONT.body);
      var statMsg = 'Shots: ' + s.shots + '  Hits: ' + s.hits +
                    (s.shots > 0 ? '  Accuracy: ' + Math.round(s.hits * 100 / s.shots) + '%' : '');
      centerText(ctx, statMsg, uiY, W);
      uiY += ctx.measureText(statMsg).height + GAP * 2;
    }

    // New Game button (always visible at bottom right)
    var ngW = 110; var ngH = 30;
    drawButton(ctx, env, 'New Game', W - PAD - ngW, uiY, ngW, ngH, 'new_game', {});

    // Register touch zones for both grids
    env.hitZone(gox, goy_enemy, COLS * CELL_W, ROW_LABEL + ROWS * CELL_H, 'enemy_grid_touch');
    env.hitZone(gox, goy_player, COLS * CELL_W, ROW_LABEL + ROWS * CELL_H, 'player_grid_touch');
  },

  destroy(env) {}
};
