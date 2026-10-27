// SimCity for Berrry OS — e-ink 600x800
// 24x24 cell world, 12x12 viewport at TILE=50.
// Drag-to-build: drag a rect to place a 2x2/3x3/4x4 zone; drag a line to lay road.
// 3-button bar: BUILD (tool picker) / GAME (auto + new) / NEXT YR (one-tap).

var COLS = 24, ROWS = 24;
var VC = 12, VR = 12;
var TILE = 50;
var MAP_VW = VC * TILE, MAP_VH = VR * TILE;       // 600 x 600
var MAP_X = 0;
var MAP_Y = 80;

var HEADER_H = 80;
var GRID_LW = 2;
var TOOLBAR_Y = 680, TOOLBAR_H = 80;              // single 80h primary bar
var STATUS_Y = 760;

// Whole-screen layout. All of the above were fixed pixels for the 600x800
// phone, so on the 1236x1648 Kindle the map sat as a 600x600 block in the
// top-left corner with the bottom 55% of the panel blank. Recomputed per frame
// from the actual screen; onInput calls this too, because cellAtScreen() and
// the drag hit-tests resolve against exactly these values.
function layoutScreen(env) {
  // Standard drawHeader plus two status lines (drawCompactHeader); the map
  // starts below both. Computed here, not measured, because onInput resolves
  // map hits against this layout without a ctx.
  var headerH = headerRuleBottom(env) + statusLineH() * 2 + GAP;
  HEADER_H = headerH;
  GRID_LW = uiLine(env, 2);
  TOOLBAR_H = uiTouchSize(env, 80, { min: 80, max: 132 });
  var statusH = FONT.small * 2 + GAP * 3;
  var availH = env.h - headerH - TOOLBAR_H - statusH - GAP * 2;
  // Tiles are sized to the width; on a tall screen that leaves vertical room,
  // which becomes extra visible rows (up to the whole 24-row world) instead
  // of blank panel. When the screen is wider than tall, height wins and the
  // viewport stays the 12x12 square of the 600x800 phone.
  var tileW = Math.floor((env.w - PAD * 2) / VC);
  var tileH = Math.floor(availH / VC);
  TILE = Math.max(20, Math.min(tileW, tileH));
  VR = Math.max(VC, Math.min(ROWS, Math.floor(availH / TILE)));
  MAP_VW = VC * TILE;
  MAP_VH = VR * TILE;
  MAP_X = Math.floor((env.w - MAP_VW) / 2);
  // Pin the toolbar + status to the bottom and centre the map in what remains.
  STATUS_Y = env.h - statusH + GAP;
  TOOLBAR_Y = STATUS_Y - GAP - TOOLBAR_H;
  MAP_Y = headerH + Math.max(0, Math.floor((TOOLBAR_Y - GAP - headerH - MAP_VH) / 2));
}

var ZONE_SIZE_MIN = 2;
var ZONE_SIZE_MAX = 4;

// Terrain
var G_GRASS = 0, G_WATER = 1, G_MOUNTAIN = 2;

// Building tile codes
var T_EMPTY = 0;
var T_ROAD  = 1;
var T_RES   = 2;
var T_COM   = 3;
var T_IND   = 4;
var T_PARK  = 5;
var T_BLOCK = 9;

var TOOL_BULLDOZE = 0, TOOL_ROAD = 1, TOOL_RES = 2,
    TOOL_COM = 3, TOOL_IND = 4, TOOL_PARK = 5, TOOL_INSPECT = 6;
var N_TOOLS = 7;

var TOOL_TILE  = [-1, T_ROAD, T_RES, T_COM, T_IND, T_PARK, -1];
var TOOL_LABEL = ['Bulldoze', 'Road', 'Res', 'Com', 'Ind', 'Park', 'Info'];
var TOOL_COST_BASE = [10, 10, 200, 400, 320, 120, 0];

function idx(r, c) { return r * COLS + c; }
function clamp(v, lo, hi) { return v < lo ? lo : (v > hi ? hi : v); }
function isZoneTool(t) { return t === TOOL_RES || t === TOOL_COM || t === TOOL_IND || t === TOOL_PARK; }
function zoneScale(sz) { return (sz * sz) / 4; }  // 2->1, 3->2.25, 4->4
function placeCost(tool, sz) {
  if (!isZoneTool(tool)) return TOOL_COST_BASE[tool];
  return Math.round(TOOL_COST_BASE[tool] * zoneScale(sz));
}

// ── Map generation ──
function lcg(seed) {
  return function() {
    seed = (seed * 1103515245 + 12345) & 0x7fffffff;
    return seed;
  };
}

function generateTerrain(seed) {
  var rng = lcg(seed);
  var g = [];
  for (var i = 0; i < ROWS * COLS; i++) g[i] = G_GRASS;

  var startSide = rng() % 4;
  var r, c, dr, dc;
  if (startSide === 0)      { r = 0;        c = rng() % COLS; dr = 1; dc = 0; }
  else if (startSide === 1) { r = ROWS - 1; c = rng() % COLS; dr = -1; dc = 0; }
  else if (startSide === 2) { r = rng() % ROWS; c = 0;        dr = 0; dc = 1; }
  else                      { r = rng() % ROWS; c = COLS - 1; dr = 0; dc = -1; }
  var width = 1;
  while (r >= 0 && r < ROWS && c >= 0 && c < COLS) {
    for (var w = -width; w <= width; w++) {
      var rr = r + (dc !== 0 ? w : 0);
      var cc = c + (dr !== 0 ? w : 0);
      if (rr >= 0 && rr < ROWS && cc >= 0 && cc < COLS) g[idx(rr, cc)] = G_WATER;
    }
    var roll = rng() % 100;
    if (roll < 15 && dr === 0)      { r += (rng() & 1) ? 1 : -1; }
    else if (roll < 15 && dc === 0) { c += (rng() & 1) ? 1 : -1; }
    else { r += dr; c += dc; }
    if ((rng() % 30) === 0 && width < 2) width++;
  }

  for (var m = 0; m < 2; m++) {
    var mr = 3 + (rng() % (ROWS - 6));
    var mc = 3 + (rng() % (COLS - 6));
    var mSize = 6 + (rng() % 5);
    var wr = mr, wc = mc;
    for (var s = 0; s < mSize; s++) {
      if (wr >= 0 && wr < ROWS && wc >= 0 && wc < COLS && g[idx(wr, wc)] === G_GRASS) {
        g[idx(wr, wc)] = G_MOUNTAIN;
      }
      var d = rng() % 4;
      if (d === 0) wr--; else if (d === 1) wr++;
      else if (d === 2) wc--; else wc++;
    }
  }
  return g;
}

// ── Zone helpers ──
function zoneSizeAt(s, r, c) {
  var v = s.tiles[idx(r, c)];
  if (v < T_RES || v > T_PARK) return 0;
  return s.sizes[idx(r, c)] || 2;
}

function zoneOrigin(s, r, c) {
  var v = s.tiles[idx(r, c)];
  if (v >= T_RES && v <= T_PARK) return { r: r, c: c };
  if (v !== T_BLOCK) return { r: r, c: c };
  for (var dr = 0; dr <= ZONE_SIZE_MAX - 1; dr++) {
    for (var dc = 0; dc <= ZONE_SIZE_MAX - 1; dc++) {
      var rr = r - dr, cc = c - dc;
      if (rr < 0 || cc < 0) continue;
      var ov = s.tiles[idx(rr, cc)];
      if (ov >= T_RES && ov <= T_PARK) {
        var sz = s.sizes[idx(rr, cc)] || 2;
        if (dr < sz && dc < sz) return { r: rr, c: cc };
      }
    }
  }
  return { r: r, c: c };
}

function adjRoadBlock(s, r0, c0, sz) {
  for (var dr = 0; dr < sz; dr++) {
    for (var dc = 0; dc < sz; dc++) {
      var r = r0 + dr, c = c0 + dc;
      if (r > 0      && s.tiles[idx(r-1, c)] === T_ROAD) return true;
      if (r < ROWS-1 && s.tiles[idx(r+1, c)] === T_ROAD) return true;
      if (c > 0      && s.tiles[idx(r, c-1)] === T_ROAD) return true;
      if (c < COLS-1 && s.tiles[idx(r, c+1)] === T_ROAD) return true;
    }
  }
  return false;
}

function nearTypeBlock(s, r0, c0, sz, type, radius) {
  for (var r = r0 - radius; r < r0 + sz + radius; r++) {
    for (var c = c0 - radius; c < c0 + sz + radius; c++) {
      if (r >= r0 && r < r0 + sz && c >= c0 && c < c0 + sz) continue;
      if (r < 0 || r >= ROWS || c < 0 || c >= COLS) continue;
      if (s.tiles[idx(r, c)] === type) return true;
    }
  }
  return false;
}

function nearWaterBlock(s, r0, c0, sz) {
  for (var r = r0 - 1; r < r0 + sz + 1; r++) {
    for (var c = c0 - 1; c < c0 + sz + 1; c++) {
      if (r < 0 || r >= ROWS || c < 0 || c >= COLS) continue;
      if (s.terrain[idx(r, c)] === G_WATER) return true;
    }
  }
  return false;
}

function blockClear(s, r0, c0, sz, allowWaterForRoad) {
  if (r0 < 0 || c0 < 0 || r0 + sz > ROWS || c0 + sz > COLS) return false;
  for (var dr = 0; dr < sz; dr++) {
    for (var dc = 0; dc < sz; dc++) {
      var r = r0 + dr, c = c0 + dc;
      if (s.tiles[idx(r, c)] !== T_EMPTY) return false;
      var g = s.terrain[idx(r, c)];
      if (g === G_MOUNTAIN) return false;
      if (g === G_WATER && !allowWaterForRoad) return false;
    }
  }
  return true;
}

function computeStats(s) {
  var st = { pop: 0, income: 0, expense: 0, jobs: 0, parks: 0,
             roads: 0, res: 0, com: 0, ind: 0, polluted: 0,
             activeRes: 0, activeCom: 0, activeInd: 0, bridges: 0 };
  for (var r = 0; r < ROWS; r++) {
    for (var c = 0; c < COLS; c++) {
      var v = s.tiles[idx(r, c)];
      if (v === T_ROAD) {
        st.roads++;
        st.expense += 1;
        if (s.terrain[idx(r, c)] === G_WATER) { st.bridges++; st.expense += 1; }
      } else if (v >= T_RES && v <= T_PARK) {
        var sz = s.sizes[idx(r, c)] || 2;
        var mult = zoneScale(sz);
        if (v === T_RES) {
          st.res++;
          if (adjRoadBlock(s, r, c, sz)) {
            st.activeRes++;
            var hasJobs = nearTypeBlock(s, r, c, sz, T_COM, 3) || nearTypeBlock(s, r, c, sz, T_IND, 3);
            var bonus = nearTypeBlock(s, r, c, sz, T_PARK, 2) ? 30 : 0;
            if (nearWaterBlock(s, r, c, sz)) bonus += 20;
            st.pop += Math.round((hasJobs ? (240 + bonus) : 60) * mult);
          }
        } else if (v === T_COM) {
          st.com++;
          if (adjRoadBlock(s, r, c, sz) && nearTypeBlock(s, r, c, sz, T_RES, 3)) {
            st.activeCom++;
            st.income += Math.round(32 * mult);
            st.jobs += Math.round(80 * mult);
          }
        } else if (v === T_IND) {
          st.ind++;
          if (adjRoadBlock(s, r, c, sz)) {
            st.activeInd++;
            st.income += Math.round(20 * mult);
            st.jobs += Math.round(120 * mult);
            st.polluted += Math.max(1, Math.round(mult));
          }
        } else if (v === T_PARK) {
          st.parks++;
          st.expense += Math.max(1, Math.round(mult));
        }
      }
    }
  }
  st.income += Math.floor(st.pop / 25);
  var hap = 50 + st.parks * 4 - st.polluted * 3;
  if (st.activeRes > 0) hap += Math.floor((st.jobs - st.pop) / 60);
  st.happiness = clamp(hap, 0, 100);

  if (st.activeRes === 0 && st.activeCom === 0 && st.activeInd === 0) {
    st.dR = 1; st.dC = 0.3; st.dI = 0.5;
  } else {
    var targetR = st.jobs * 1.2;
    st.dR = clamp((targetR - st.pop) / Math.max(120, st.pop + 80), -1, 1);
    var targetC = st.pop / 80;
    st.dC = clamp((targetC - st.activeCom) / Math.max(2, st.activeCom + 2), -1, 1);
    var targetI = Math.max(2, st.pop / 100);
    st.dI = clamp((targetI - st.activeInd) / Math.max(2, st.activeInd + 2), -1, 1);
  }
  return st;
}

// ── Terrain rendering ──
function drawTerrain(ctx, s, r, c, x, y, sz) {
  var g = s.terrain[idx(r, c)];
  ctx.setColor('#FFFFFF');
  ctx.fillRect(x, y, sz, sz);
  ctx.setColor('#000000');
  if (g === G_WATER) {
    // Wavy dash lines
    for (var dy = 6; dy < sz; dy += 10) {
      var phase = (((r + c) & 1) ? 4 : 0);
      for (var dx = 2 + phase; dx < sz - 2; dx += 10) {
        ctx.fillRect(x + dx, y + dy, 6, 1);
      }
    }
  } else if (g === G_MOUNTAIN) {
    // Two-peak cluster
    var p1x = x + 4,                   p1y = y + sz - 5;
    var p2x = x + Math.floor(sz / 2) - 4, p2y = y + 8;
    var p3x = x + Math.floor(sz / 2) + 2, p3y = y + sz - 5;
    ctx.fillPolygon([p1x, p1y, p2x, p2y, p3x, p3y]);
    var q1x = p3x - 2,                  q1y = y + sz - 5;
    var q2x = x + sz - Math.floor(sz / 3), q2y = y + 14;
    var q3x = x + sz - 4,               q3y = y + sz - 5;
    ctx.fillPolygon([q1x, q1y, q2x, q2y, q3x, q3y]);
    // Snow cap on tallest peak
    ctx.setColor('#FFFFFF');
    ctx.fillPolygon([p2x - 4, p2y + 8, p2x, p2y + 2, p2x + 4, p2y + 8]);
    ctx.setColor('#000000');
  } else {
    // Sparse grass dots
    ctx.fillRect(x + Math.floor(sz / 2), y + Math.floor(sz / 2), 1, 1);
    if (((r * 7 + c * 13) & 3) === 0) {
      ctx.fillRect(x + Math.floor(sz / 3), y + Math.floor(sz / 4), 1, 1);
      ctx.fillRect(x + Math.floor(2 * sz / 3), y + Math.floor(3 * sz / 4), 1, 1);
    }
  }
}

function drawRoadTile(ctx, s, r, c, x, y, sz) {
  var onWater = s.terrain[idx(r, c)] === G_WATER;
  if (onWater) {
    drawTerrain(ctx, s, r, c, x, y, sz);
    ctx.setColor('#000000');
    var bh = Math.floor(sz * 0.5);
    ctx.fillRect(x, y + Math.floor((sz - bh) / 2), sz, bh);
    // Pylons on edges
    ctx.fillRect(x, y + Math.floor((sz - bh) / 2) - 2, 4, bh + 4);
    ctx.fillRect(x + sz - 4, y + Math.floor((sz - bh) / 2) - 2, 4, bh + 4);
    ctx.setColor('#FFFFFF');
    ctx.fillRect(x + 4, y + Math.floor(sz / 2) - 1, sz - 8, 2);
    ctx.setColor('#000000');
    return;
  }
  ctx.setColor('#000000');
  ctx.fillRect(x, y, sz, sz);
  ctx.setColor('#FFFFFF');
  var cx = x + Math.floor(sz / 2), cy = y + Math.floor(sz / 2);
  ctx.fillRect(cx - 1, cy - 1, 3, 3);
  function neighborRoad(dr, dc) {
    var rr = r + dr, cc = c + dc;
    return rr >= 0 && rr < ROWS && cc >= 0 && cc < COLS && s.tiles[idx(rr, cc)] === T_ROAD;
  }
  if (neighborRoad(-1, 0))  ctx.fillRect(cx - 1, y, 2, cy - y);              else ctx.fillRect(cx - 1, cy - 6, 2, 4);
  if (neighborRoad( 1, 0))  ctx.fillRect(cx - 1, cy, 2, sz - (cy - y));      else ctx.fillRect(cx - 1, cy + 2, 2, 4);
  if (neighborRoad( 0,-1))  ctx.fillRect(x, cy - 1, cx - x, 2);              else ctx.fillRect(cx - 6, cy - 1, 4, 2);
  if (neighborRoad( 0, 1))  ctx.fillRect(cx, cy - 1, sz - (cx - x), 2);      else ctx.fillRect(cx + 2, cy - 1, 4, 2);
  ctx.setColor('#000000');
}

// ── Building drawers ──
function drawHouseSm(ctx, x, y, bsz, active) {
  var pad = Math.floor(bsz * 0.12);
  var bx = x + pad, by = y + pad + 6;
  var bw = bsz - pad * 2, bh = bsz - pad * 2 - 6;
  var roofH = Math.floor(bh * 0.42);
  var bodyY = by + roofH;
  ctx.fillPolygon([bx - 4, bodyY, bx + Math.floor(bw / 2), by, bx + bw + 4, bodyY]);
  if (active) {
    ctx.fillRect(bx, bodyY, bw, bh - roofH);
    ctx.setColor('#FFFFFF');
    var dw = Math.floor(bsz * 0.18), dh = Math.floor(bsz * 0.26);
    ctx.fillRect(bx + Math.floor(bw / 2) - Math.floor(dw / 2), by + bh - dh, dw, dh);
    var ws = Math.floor(bsz * 0.13);
    ctx.fillRect(bx + 8, bodyY + 8, ws, ws);
    ctx.fillRect(bx + bw - 8 - ws, bodyY + 8, ws, ws);
    ctx.setColor('#000000');
  } else {
    ctx.strokeRect(bx, bodyY, bw, bh - roofH);
  }
}

function drawApartment(ctx, x, y, bsz, szT, active, r0, c0) {
  var pad = Math.floor(bsz * 0.08);
  var bx = x + pad, by = y + pad + 14;
  var bw = bsz - pad * 2, bh = bsz - pad * 2 - 14;
  // Flat roof slab
  ctx.fillRect(bx - 4, by - 6, bw + 8, 6);
  if (active) {
    ctx.fillRect(bx, by, bw, bh);
    ctx.setColor('#FFFFFF');
    var rows = szT === 3 ? 4 : 5;
    var cols = szT === 3 ? 3 : 4;
    var marginX = 8, marginY = 8;
    var ww = Math.floor((bw - marginX * (cols + 1)) / cols);
    var wh = Math.floor((bh - marginY * (rows + 1)) / rows);
    if (ww < 4) ww = 4;
    if (wh < 4) wh = 4;
    for (var ri = 0; ri < rows; ri++) {
      for (var ci = 0; ci < cols; ci++) {
        var seed = ri * 7 + ci * 11 + r0 * 13 + c0 * 17;
        if (seed % 6 === 1) continue;  // dark window
        ctx.fillRect(bx + marginX + ci * (ww + marginX),
                     by + marginY + ri * (wh + marginY),
                     ww, wh);
      }
    }
    // Door at base
    var dw = Math.floor(bsz * 0.10), dh = Math.floor(bsz * 0.14);
    ctx.setColor('#000000');
    ctx.fillRect(bx + Math.floor((bw - dw) / 2), by + bh - dh, dw, dh);
    ctx.setColor('#FFFFFF');
    ctx.fillRect(bx + Math.floor((bw - dw) / 2) + 2,
                 by + bh - dh + 2, dw - 4, dh - 2);
    ctx.setColor('#000000');
  } else {
    ctx.strokeRect(bx, by, bw, bh);
    var rowsO = szT === 3 ? 3 : 4;
    for (var ro = 1; ro <= rowsO; ro++) {
      var yy = by + Math.floor(bh * ro / (rowsO + 1));
      ctx.drawLine(bx, yy, bx + bw, yy);
    }
  }
}

function drawComSm(ctx, x, y, bsz, active) {
  var pad = Math.floor(bsz * 0.10);
  var bx = x + pad, by = y + pad;
  var bw = bsz - pad * 2, bh = bsz - pad * 2;
  if (active) {
    ctx.fillRect(bx, by, bw, bh);
    ctx.setColor('#FFFFFF');
    var ws = Math.floor(bsz * 0.10);
    var gap = Math.floor(bsz * 0.06);
    if (ws < 4) ws = 4;
    if (gap < 3) gap = 3;
    for (var wy = by + 6; wy + ws <= by + bh - 6; wy += ws + gap) {
      for (var wx = bx + 6; wx + ws <= bx + bw - 6; wx += ws + gap) {
        ctx.fillRect(wx, wy, ws, ws);
      }
    }
    ctx.setColor('#000000');
  } else {
    ctx.strokeRect(bx, by, bw, bh);
    ctx.drawLine(bx + Math.floor(bw / 3), by, bx + Math.floor(bw / 3), by + bh);
    ctx.drawLine(bx + Math.floor(2 * bw / 3), by, bx + Math.floor(2 * bw / 3), by + bh);
  }
}

function drawOfficeTower(ctx, x, y, bsz, szT, active, r0, c0) {
  var pad = Math.floor(bsz * 0.08);
  var bx = x + pad, by = y + pad + 8;
  var bw = bsz - pad * 2, bh = bsz - pad * 2 - 8;
  // Antenna mast above
  ctx.fillRect(bx + Math.floor(bw / 2) - 1, by - 10, 2, 10);
  ctx.fillCircle(bx + Math.floor(bw / 2), by - 12, 3);
  if (active) {
    ctx.fillRect(bx, by, bw, bh);
    ctx.setColor('#FFFFFF');
    var rows = szT === 3 ? 5 : 7;
    var cols = szT === 3 ? 3 : 4;
    var marginX = 8, marginY = 6;
    var ww = Math.floor((bw - marginX * (cols + 1)) / cols);
    var wh = Math.floor((bh - marginY * (rows + 1)) / rows);
    if (ww < 4) ww = 4;
    if (wh < 4) wh = 4;
    for (var ri = 0; ri < rows; ri++) {
      for (var ci = 0; ci < cols; ci++) {
        var seed = ri * 5 + ci * 9 + r0 * 11 + c0 * 13;
        if (seed % 7 === 2) continue;  // off light
        ctx.fillRect(bx + marginX + ci * (ww + marginX),
                     by + marginY + ri * (wh + marginY),
                     ww, wh);
      }
    }
    ctx.setColor('#000000');
  } else {
    ctx.strokeRect(bx, by, bw, bh);
    var divs = szT === 3 ? 2 : 3;
    for (var di = 1; di <= divs; di++) {
      var dx = bx + Math.floor(bw * di / (divs + 1));
      ctx.drawLine(dx, by, dx, by + bh);
    }
    ctx.drawLine(bx, by + Math.floor(bh / 2), bx + bw, by + Math.floor(bh / 2));
  }
}

function drawIndSm(ctx, x, y, bsz, active) {
  var pad = Math.floor(bsz * 0.10);
  var bx = x + pad, by = y + pad;
  var bw = bsz - pad * 2, bh = bsz - pad * 2;
  var roofY = by + Math.floor(bh * 0.45);
  if (active) ctx.fillRect(bx, roofY, bw, bh - (roofY - by));
  else        ctx.strokeRect(bx, roofY, bw, bh - (roofY - by));
  var st = Math.max(12, Math.floor(bsz * 0.16));
  var stX = bx + bw - st - 8;
  ctx.fillRect(stX, by + 6, st, roofY - by - 6);
  if (active) {
    ctx.fillCircle(stX + Math.floor(st / 2) + 4, by + 6, Math.floor(bsz * 0.07));
    ctx.fillCircle(stX - 4, by + 4, Math.floor(bsz * 0.06));
  } else {
    ctx.fillRect(bx, roofY - 2, bw, 2);
  }
}

function drawFactoryBig(ctx, x, y, bsz, szT, active) {
  var pad = Math.floor(bsz * 0.08);
  var bx = x + pad, by = y + pad;
  var bw = bsz - pad * 2, bh = bsz - pad * 2;
  var teeth = szT === 3 ? 3 : 4;
  var toothW = Math.floor(bw / teeth);
  var roofH = Math.floor(bh * 0.30);
  var bodyY = by + roofH;
  var bodyH = bh - roofH;
  if (active) ctx.fillRect(bx, bodyY, bw, bodyH);
  else        ctx.strokeRect(bx, bodyY, bw, bodyH);
  // Sawtooth roof
  for (var ti = 0; ti < teeth; ti++) {
    var tx = bx + ti * toothW;
    ctx.fillPolygon([tx, bodyY, tx + Math.floor(toothW / 2), by + 4, tx + toothW, bodyY]);
  }
  // Smokestacks
  var stacks = szT === 3 ? 2 : 3;
  var stW = Math.max(8, Math.floor(bsz * 0.09));
  for (var si = 0; si < stacks; si++) {
    var sx = bx + Math.floor(bw * (si + 1) / (stacks + 1)) - Math.floor(stW / 2);
    var stackTop = by - 14;
    ctx.fillRect(sx, stackTop, stW, 14 + roofH);
    if (active) {
      // Smoke puffs
      ctx.fillCircle(sx + Math.floor(stW / 2), stackTop - 4, 4);
      ctx.fillCircle(sx + Math.floor(stW / 2) + 7, stackTop - 9, 3);
      ctx.fillCircle(sx + Math.floor(stW / 2) - 5, stackTop - 11, 2);
    }
  }
  // Loading-bay rectangle on the body
  if (active) {
    ctx.setColor('#FFFFFF');
    var dw = Math.floor(bsz * 0.16), dh = Math.floor(bsz * 0.14);
    ctx.fillRect(bx + 8, bodyY + bodyH - dh - 4, dw, dh);
    // Bar lines on door
    ctx.setColor('#000000');
    for (var li = 1; li < 4; li++) {
      ctx.fillRect(bx + 8, bodyY + bodyH - dh - 4 + Math.floor(dh * li / 4), dw, 1);
    }
  }
}

function drawParkSm(ctx, x, y, bsz) {
  var cx = x + Math.floor(bsz / 2);
  var cy = y + Math.floor(bsz / 2);
  var spread = Math.floor(bsz * 0.24);
  var trunkH = Math.floor(bsz * 0.12);
  for (var i = 0; i < 3; i++) {
    var ox = cx + (i - 1) * spread;
    var oy = cy + (i === 1 ? -6 : 6);
    var rad = Math.floor(bsz * 0.10);
    ctx.fillCircle(ox, oy - 6, rad);
    ctx.fillCircle(ox - 7, oy - 2, Math.floor(rad * 0.7));
    ctx.fillCircle(ox + 7, oy - 2, Math.floor(rad * 0.7));
    ctx.fillRect(ox - 2, oy + 4, 4, trunkH);
  }
}

function drawParkBig(ctx, x, y, bsz, szT, r0, c0) {
  var cx = x + Math.floor(bsz / 2);
  var cy = y + Math.floor(bsz / 2);
  // Central pond (outlined, water lines inside)
  var pondR = Math.floor(bsz * 0.20);
  ctx.setLineWidth(2);
  ctx.drawCircle(cx, cy, pondR);
  ctx.setLineWidth(1);
  for (var dy = -pondR + 2; dy < pondR - 1; dy += 5) {
    var halfW = Math.floor(Math.sqrt(Math.max(0, pondR * pondR - dy * dy))) - 3;
    if (halfW > 2) {
      ctx.fillRect(cx - halfW, cy + dy, Math.min(6, halfW), 1);
      ctx.fillRect(cx + halfW - 6, cy + dy, Math.min(6, halfW), 1);
    }
  }
  // Trees on a ring
  var trees = szT === 3 ? 6 : 8;
  var ringR = Math.floor(bsz * 0.36);
  for (var ti = 0; ti < trees; ti++) {
    var rot = ((r0 + c0) & 1) ? Math.PI / trees : 0;
    var ang = (Math.PI * 2 * ti) / trees + rot;
    var tx = cx + Math.floor(Math.cos(ang) * ringR);
    var ty = cy + Math.floor(Math.sin(ang) * ringR);
    var rad = Math.max(4, Math.floor(bsz * 0.055));
    ctx.fillCircle(tx, ty - 4, rad);
    ctx.fillRect(tx - 1, ty + rad - 5, 2, 6);
  }
  // Path strokes connecting some trees toward pond (light cross)
  ctx.setLineWidth(1);
  ctx.drawLine(cx - ringR, cy, cx - pondR, cy);
  ctx.drawLine(cx + pondR, cy, cx + ringR, cy);
  ctx.drawLine(cx, cy - ringR, cx, cy - pondR);
  ctx.drawLine(cx, cy + pondR, cx, cy + ringR);
}

function drawZoneActive(s, r0, c0, type, sz) {
  if (type === T_RES) return adjRoadBlock(s, r0, c0, sz);
  if (type === T_COM) return adjRoadBlock(s, r0, c0, sz) && nearTypeBlock(s, r0, c0, sz, T_RES, 3);
  if (type === T_IND) return adjRoadBlock(s, r0, c0, sz);
  return true;
}

function drawZone(ctx, s, type, r0, c0, x, y, bsz, szT) {
  var active = drawZoneActive(s, r0, c0, type, szT);
  ctx.setColor('#FFFFFF');
  ctx.fillRect(x, y, bsz, bsz);
  ctx.setColor('#000000');

  if (szT === 2) {
    if (type === T_RES)       drawHouseSm(ctx, x, y, bsz, active);
    else if (type === T_COM)  drawComSm(ctx, x, y, bsz, active);
    else if (type === T_IND)  drawIndSm(ctx, x, y, bsz, active);
    else if (type === T_PARK) drawParkSm(ctx, x, y, bsz);
  } else {
    if (type === T_RES)       drawApartment(ctx, x, y, bsz, szT, active, r0, c0);
    else if (type === T_COM)  drawOfficeTower(ctx, x, y, bsz, szT, active, r0, c0);
    else if (type === T_IND)  drawFactoryBig(ctx, x, y, bsz, szT, active);
    else if (type === T_PARK) drawParkBig(ctx, x, y, bsz, szT, r0, c0);
  }

  // Badge: letter + size
  var letter = (type === T_RES) ? 'R' : (type === T_COM) ? 'C' : (type === T_IND) ? 'I' : 'P';
  var label = letter + szT;
  var bw = szT === 2 ? 22 : 28;
  var bh = 18;
  ctx.setColor('#000000');
  ctx.fillRect(x + 2, y + 2, bw, bh);
  ctx.setColor('#FFFFFF');
  ctx.setFont(FONT.small);
  var lm = ctx.measureText(label);
  ctx.fillText(label, x + 2 + Math.floor((bw - lm.width) / 2),
                       y + 2 + Math.floor((bh - lm.height) / 2));
  ctx.setColor('#000000');

  // Inactive indicator: small "!" badge in opposite corner
  if (!active && type !== T_PARK) {
    var bx2 = x + bsz - 18 - 2, by2 = y + 2;
    ctx.fillRect(bx2, by2, 18, 18);
    ctx.setColor('#FFFFFF');
    ctx.fillRect(bx2 + 8, by2 + 3, 2, 8);
    ctx.fillRect(bx2 + 8, by2 + 13, 2, 2);
    ctx.setColor('#000000');
  }
}

// ── Drag helpers ──
function cellAtScreen(x, y) {
  return { c: Math.floor((x - MAP_X) / TILE), r: Math.floor((y - MAP_Y) / TILE) };
}

function cellAtWorld(s, x, y) {
  var sc = cellAtScreen(x, y);
  return { r: s.viewY + sc.r, c: s.viewX + sc.c };
}

function dragInMap(d) {
  return d && (d.active || d.ended) &&
    d.startX >= MAP_X && d.startX < MAP_X + MAP_VW &&
    d.startY >= MAP_Y && d.startY < MAP_Y + MAP_VH;
}

function dragBbox(s, d) {
  var a = cellAtWorld(s, d.startX, d.startY);
  var b = cellAtWorld(s, d.x, d.y);
  a.r = clamp(a.r, 0, ROWS - 1); a.c = clamp(a.c, 0, COLS - 1);
  b.r = clamp(b.r, 0, ROWS - 1); b.c = clamp(b.c, 0, COLS - 1);
  var minR = Math.min(a.r, b.r), maxR = Math.max(a.r, b.r);
  var minC = Math.min(a.c, b.c), maxC = Math.max(a.c, b.c);
  return { minR: minR, minC: minC, maxR: maxR, maxC: maxC,
           w: maxC - minC + 1, h: maxR - minR + 1,
           startR: a.r, startC: a.c, endR: b.r, endC: b.c };
}

function dragZoneSize(s, d) {
  var bb = dragBbox(s, d);
  return Math.max(ZONE_SIZE_MIN, Math.min(ZONE_SIZE_MAX, Math.max(bb.w, bb.h)));
}

function dragZoneOrigin(s, d) {
  var bb = dragBbox(s, d);
  var sz = dragZoneSize(s, d);
  var r0 = clamp(bb.minR, 0, ROWS - sz);
  var c0 = clamp(bb.minC, 0, COLS - sz);
  return { r: r0, c: c0, sz: sz };
}

// Bresenham line in cell coords, clamped to world
function dragLineCells(s, d) {
  var a = cellAtWorld(s, d.startX, d.startY);
  var b = cellAtWorld(s, d.x, d.y);
  a.r = clamp(a.r, 0, ROWS - 1); a.c = clamp(a.c, 0, COLS - 1);
  b.r = clamp(b.r, 0, ROWS - 1); b.c = clamp(b.c, 0, COLS - 1);
  var cells = [];
  var dr = Math.abs(b.r - a.r), dc = Math.abs(b.c - a.c);
  var sr = a.r < b.r ? 1 : -1;
  var sc = a.c < b.c ? 1 : -1;
  var err = dc - dr;
  var r = a.r, c = a.c;
  var guard = (dr + dc) * 2 + 8;
  while (guard-- > 0) {
    cells.push({ r: r, c: c });
    if (r === b.r && c === b.c) break;
    var e2 = 2 * err;
    if (e2 > -dr) { err -= dr; c += sc; }
    if (e2 <  dc) { err += dc; r += sr; }
  }
  return cells;
}

function drawDragPreview(ctx, env, s) {
  var d = env.input.drag;
  if (!d || !d.active) return;
  if (!dragInMap(d)) return;
  if (s.tool === TOOL_INSPECT) return;  // INSPECT drag is panning

  ctx.clip(MAP_X, MAP_Y, MAP_VW, MAP_VH);

  if (isZoneTool(s.tool)) {
    var o = dragZoneOrigin(s, d);
    var sx = MAP_X + (o.c - s.viewX) * TILE;
    var sy = MAP_Y + (o.r - s.viewY) * TILE;
    var sw = o.sz * TILE;
    // Hatched fill (very light) + thick outline
    ctx.setColor('#000000');
    ctx.setLineWidth(3);
    ctx.strokeRect(sx, sy, sw, sw);
    ctx.setLineWidth(1);
    // Corner dashes inside to emphasise selection
    for (var dy = sy + 6; dy < sy + sw - 4; dy += 8) {
      ctx.fillRect(sx + 6, dy, 4, 2);
      ctx.fillRect(sx + sw - 10, dy, 4, 2);
    }
    // Size + cost label (filled black pill)
    var cost = placeCost(s.tool, o.sz);
    var lbl = o.sz + 'x' + o.sz + ' $' + cost;
    ctx.setFont(FONT.body);
    var lm = ctx.measureText(lbl);
    var tx = sx + Math.floor((sw - lm.width) / 2);
    var ty = sy + Math.floor((sw - lm.height) / 2);
    ctx.setColor('#000000');
    ctx.fillRect(tx - 8, ty - 4, lm.width + 16, lm.height + 8);
    ctx.setColor('#FFFFFF');
    ctx.fillText(lbl, tx, ty);
    ctx.setColor('#000000');
  } else if (s.tool === TOOL_ROAD || s.tool === TOOL_BULLDOZE) {
    var cells = dragLineCells(s, d);
    ctx.setColor('#000000');
    for (var i = 0; i < cells.length; i++) {
      var cc = cells[i];
      var sx2 = MAP_X + (cc.c - s.viewX) * TILE;
      var sy2 = MAP_Y + (cc.r - s.viewY) * TILE;
      ctx.setLineWidth(3);
      ctx.strokeRect(sx2 + 4, sy2 + 4, TILE - 8, TILE - 8);
    }
    ctx.setLineWidth(1);
    // Count label at end of line
    var last = cells[cells.length - 1];
    var fx = MAP_X + (last.c - s.viewX) * TILE;
    var fy = MAP_Y + (last.r - s.viewY) * TILE;
    var ln = cells.length + ' tiles';
    ctx.setFont(FONT.small);
    var lnm = ctx.measureText(ln);
    ctx.fillRect(fx, fy - 22, lnm.width + 10, lnm.height + 6);
    ctx.setColor('#FFFFFF');
    ctx.fillText(ln, fx + 5, fy - 19);
    ctx.setColor('#000000');
  }

  ctx.unclip();
}

function drawViewport(ctx, s) {
  // Terrain pass
  for (var vr = 0; vr < VR; vr++) {
    for (var vc = 0; vc < VC; vc++) {
      var mr = s.viewY + vr, mc = s.viewX + vc;
      drawTerrain(ctx, s, mr, mc, MAP_X + vc * TILE, MAP_Y + vr * TILE, TILE);
    }
  }
  // Road pass
  for (var vr2 = 0; vr2 < VR; vr2++) {
    for (var vc2 = 0; vc2 < VC; vc2++) {
      var mr2 = s.viewY + vr2, mc2 = s.viewX + vc2;
      if (s.tiles[idx(mr2, mc2)] === T_ROAD) {
        drawRoadTile(ctx, s, mr2, mc2, MAP_X + vc2 * TILE, MAP_Y + vr2 * TILE, TILE);
      }
    }
  }
  // Zone pass — scan wider for origins extending into view, clipped to map
  ctx.clip(MAP_X, MAP_Y, MAP_VW, MAP_VH);
  var rStart = Math.max(0, s.viewY - (ZONE_SIZE_MAX - 1));
  var cStart = Math.max(0, s.viewX - (ZONE_SIZE_MAX - 1));
  var rEnd = Math.min(ROWS, s.viewY + VR);
  var cEnd = Math.min(COLS, s.viewX + VC);
  for (var rr = rStart; rr < rEnd; rr++) {
    for (var cc = cStart; cc < cEnd; cc++) {
      var v = s.tiles[idx(rr, cc)];
      if (v < T_RES || v > T_PARK) continue;
      var sz = s.sizes[idx(rr, cc)] || 2;
      // Skip if zone is fully off-viewport (origin too far above/left)
      if (rr + sz <= s.viewY || cc + sz <= s.viewX) continue;
      if (rr >= s.viewY + VR || cc >= s.viewX + VC) continue;
      var zx = MAP_X + (cc - s.viewX) * TILE;
      var zy = MAP_Y + (rr - s.viewY) * TILE;
      drawZone(ctx, s, v, rr, cc, zx, zy, sz * TILE, sz);
    }
  }
  ctx.unclip();

  // Grid: structure, so 2px black (1px lines vanish on e-ink)
  ctx.setColor('#000000');
  ctx.setLineWidth(GRID_LW);
  for (var gc = 0; gc <= VC; gc++) {
    ctx.drawLine(MAP_X + gc * TILE, MAP_Y, MAP_X + gc * TILE, MAP_Y + MAP_VH);
  }
  for (var gr = 0; gr <= VR; gr++) {
    ctx.drawLine(MAP_X, MAP_Y + gr * TILE, MAP_X + MAP_VW, MAP_Y + gr * TILE);
  }
  ctx.setLineWidth(GRID_LW + 1);
  ctx.strokeRect(MAP_X, MAP_Y, MAP_VW, MAP_VH);
  ctx.setLineWidth(1);
}

function drawToolGlyph(ctx, tool, x, y, sz, inv) {
  ctx.setColor(inv ? '#FFFFFF' : '#000000');
  if (tool === TOOL_BULLDOZE) {
    ctx.setLineWidth(3);
    ctx.drawLine(x + 6, y + 6, x + sz - 6, y + sz - 6);
    ctx.drawLine(x + sz - 6, y + 6, x + 6, y + sz - 6);
    ctx.setLineWidth(1);
  } else if (tool === TOOL_ROAD) {
    ctx.fillRect(x + 2, y + Math.floor(sz / 2) - 5, sz - 4, 10);
    ctx.setColor(inv ? '#000000' : '#FFFFFF');
    var dy = y + Math.floor(sz / 2) - 1;
    for (var dx = x + 4; dx < x + sz - 4; dx += 6) ctx.fillRect(dx, dy, 3, 2);
    ctx.setColor(inv ? '#FFFFFF' : '#000000');
  } else if (tool === TOOL_RES) {
    var pad = 4;
    var bx = x + pad, by = y + pad + 4;
    var bw = sz - pad * 2, bh = sz - pad * 2 - 4;
    var roofH = Math.floor(bh * 0.4);
    ctx.fillPolygon([bx - 2, by + roofH, bx + Math.floor(bw / 2), by, bx + bw + 2, by + roofH]);
    ctx.fillRect(bx, by + roofH, bw, bh - roofH);
  } else if (tool === TOOL_COM) {
    ctx.fillRect(x + 6, y + 6, sz - 12, sz - 12);
    ctx.setColor(inv ? '#000000' : '#FFFFFF');
    for (var wy2 = y + 9; wy2 + 4 <= y + sz - 9; wy2 += 6) {
      for (var wx2 = x + 9; wx2 + 4 <= x + sz - 9; wx2 += 6) {
        ctx.fillRect(wx2, wy2, 3, 3);
      }
    }
    ctx.setColor(inv ? '#FFFFFF' : '#000000');
  } else if (tool === TOOL_IND) {
    ctx.fillRect(x + 5, y + Math.floor(sz / 2), sz - 10, Math.floor(sz / 2) - 4);
    ctx.fillRect(x + sz - 16, y + 6, 8, sz - Math.floor(sz / 2) - 4);
  } else if (tool === TOOL_PARK) {
    var cx2 = x + Math.floor(sz / 2);
    var cy2 = y + Math.floor(sz / 2);
    ctx.fillCircle(cx2, cy2 - 4, 8);
    ctx.fillRect(cx2 - 2, cy2 + 2, 4, 8);
  } else if (tool === TOOL_INSPECT) {
    var cx3 = x + Math.floor(sz * 0.40);
    var cy3 = y + Math.floor(sz * 0.40);
    var r3 = Math.floor(sz * 0.22);
    ctx.setLineWidth(3);
    ctx.drawCircle(cx3, cy3, r3);
    ctx.drawLine(cx3 + Math.floor(r3 * 0.7), cy3 + Math.floor(r3 * 0.7),
                 x + sz - 6, y + sz - 6);
    ctx.setLineWidth(1);
  }
}

function signSym(v) {
  if (v > 0.2) return '+';
  if (v < -0.2) return '-';
  return '=';
}

// Bottom of drawHeader() (Back + title + rule), computed without a ctx so
// layoutScreen() -- which onInput also calls -- agrees with what render draws.
function headerRuleBottom(env) {
  return uiHeaderTopInset(env) + PAD - 4 + FONT.back + 14 + GAP + uiPx(env, 2) + RULE + GAP * 2;
}

function statusLineH() { return Math.ceil(FONT.small * 1.3); }

// Standard header (Back + "SimCity", matching the launcher tile) with the two
// city status lines underneath it, instead of a bare chevron with the stats
// crammed beside it.
function drawCompactHeader(ctx, env, stats) {
  var s = env.state;
  var y = drawHeader(ctx, env, 'SimCity');
  ctx.setColor('#000000');
  ctx.setFont(FONT.small);
  var lineH = statusLineH();
  var infoX = PAD;

  // Line 1: year / money / pop / happiness, RCI trend right-aligned
  var line1 = 'Y' + s.year + '   $' + s.money +
              '   Pop ' + stats.pop + '   Hap ' + stats.happiness + '%';
  var rciTxt = 'R' + signSym(stats.dR) + ' C' + signSym(stats.dC) + ' I' + signSym(stats.dI);
  if (s.autoTick) rciTxt = 'Auto ' + rciTxt;
  var rm = ctx.measureText(rciTxt);
  ctx.fillText(truncateText(ctx, line1, env.w - PAD * 2 - rm.width - GAP * 2), infoX, y);
  ctx.fillText(rciTxt, env.w - PAD - rm.width, y);

  // Line 2: tool name + drag hint
  var toolTxt = TOOL_LABEL[s.tool];
  if (isZoneTool(s.tool))           toolTxt += ' — drag to size 2-4';
  else if (s.tool === TOOL_ROAD)    toolTxt += ' — drag to lay path';
  else if (s.tool === TOOL_BULLDOZE) toolTxt += ' — drag/tap to clear';
  else if (s.tool === TOOL_INSPECT) toolTxt += ' — tap tile, drag to pan';
  ctx.fillText(truncateText(ctx, toolTxt, env.w - PAD * 2), infoX, y + lineH);
}

function drawToolbar(ctx, env, s) {
  // Inside the page margins like the map and status line (it used to run
  // edge to edge). Adjacent buttons share an edge: a 4-up bar with gaps
  // between would cost the labels width they do not have at 600px.
  var btnCount = 4;
  var x0 = PAD, barW = env.w - PAD * 2;
  var btnW = Math.floor(barW / btnCount);
  // BUILD — opens tool popup, shows current build tool
  drawBuildButton(ctx, env, s, x0, TOOLBAR_Y, btnW, TOOLBAR_H, s.menu === 'build');
  // INFO — direct-select INSPECT tool (no popup); also the pan/inspect mode
  drawBigButton(ctx, env, 'Info',
    x0 + btnW, TOOLBAR_Y, btnW, TOOLBAR_H, 'info',
    { emphasized: s.tool === TOOL_INSPECT });
  // GAME — opens AUTO/NEW popup
  drawBigButton(ctx, env,
    s.autoTick ? 'Game \u2022 auto' : 'Game',
    x0 + 2 * btnW, TOOLBAR_Y, btnW, TOOLBAR_H, 'game',
    { emphasized: s.menu === 'game' });
  // TURN — one-tap NEXT YR / RESTART
  drawBigButton(ctx, env,
    s.gameOver ? 'Restart' : 'Next year ▶',
    x0 + 3 * btnW, TOOLBAR_Y, barW - 3 * btnW, TOOLBAR_H, 'nextyear',
    { emphasized: !s.gameOver });
}

function drawBuildButton(ctx, env, s, x, y, w, h, open) {
  var pressed = pressing(env, x, y, w, h);
  var inv = open !== pressed;
  if (inv) {
    ctx.setColor('#000000'); ctx.fillRect(x, y, w, h);
  } else {
    ctx.setColor('#FFFFFF'); ctx.fillRect(x, y, w, h);
    ctx.setColor('#000000'); ctx.setLineWidth(uiLine(env, 2)); ctx.strokeRect(x, y, w, h); ctx.setLineWidth(1);
  }
  // Show the active build tool (or last-used when INFO is current)
  var btool = (s.tool !== TOOL_INSPECT) ? s.tool : (s.buildTool || TOOL_ROAD);
  // Glyph and label were 38px at fixed offsets (y+4, y+h-18) sized for an 80px
  // bar; once the toolbar scaled, the label fell out of the button.
  ctx.setFont(FONT.small);
  var lblH = FONT.small + GAP;
  var glyphSz = clamp(h - lblH - GAP, 24, 64);
  drawToolGlyph(ctx, btool,
    x + Math.floor((w - glyphSz) / 2),
    y + Math.floor((h - lblH - glyphSz) / 2),
    glyphSz, inv);
  ctx.setColor(inv ? '#FFFFFF' : '#000000');
  var lbl = TOOL_LABEL[btool];
  var lm = ctx.measureText(lbl);
  ctx.fillText(lbl, x + Math.floor((w - lm.width) / 2), y + h - lblH);
  ctx.setColor('#000000');
  env.hitZone(x, y, w, h, 'build');
}

// 4x2 popup grid of all 7 tools + CLOSE. Overlays the bottom of the map.
function drawBuildPopup(ctx, env, s) {
  var pX = PAD;
  var pW = env.w - PAD * 2;
  // Rows match the toolbar (a fixed 80px with a 38px glyph and the label at
  // rowH-18 overflowed every cell once FONT.small scaled up).
  var rowH = TOOLBAR_H;
  var rows = 2;
  var pH = rowH * rows;
  var pY = TOOLBAR_Y - pH - 4;

  // Frame
  ctx.setColor('#FFFFFF');
  ctx.fillRect(pX - 4, pY - 4, pW + 8, pH + 8);
  ctx.setColor('#000000');
  ctx.setLineWidth(3);
  ctx.strokeRect(pX - 4, pY - 4, pW + 8, pH + 8);
  ctx.setLineWidth(1);

  var cols = 4;
  var gap = 4;
  var btnW = Math.floor((pW - (cols - 1) * gap) / cols);

  // 6 build tools + CLOSE (INFO/INSPECT has its own top-level button)
  for (var i = 0; i < 7; i++) {
    var col = i % cols;
    var row = Math.floor(i / cols);
    var bx = pX + col * (btnW + gap);
    var by = pY + row * rowH;

    if (i === 6) {
      drawBigButton(ctx, env, 'Close', bx, by, btnW, rowH, 'popup_close');
      continue;
    }

    var selected = (s.tool === i);
    var pressed = pressing(env, bx, by, btnW, rowH);
    var inv = selected !== pressed;
    if (inv) {
      ctx.setColor('#000000'); ctx.fillRect(bx, by, btnW, rowH);
    } else {
      ctx.setColor('#FFFFFF'); ctx.fillRect(bx, by, btnW, rowH);
      ctx.setColor('#000000'); ctx.setLineWidth(uiLine(env, 2)); ctx.strokeRect(bx, by, btnW, rowH); ctx.setLineWidth(1);
    }
    ctx.setFont(FONT.small);
    var lblH = FONT.small + GAP;
    var glyphSz = clamp(rowH - lblH - GAP, 24, 64);
    drawToolGlyph(ctx, i, bx + Math.floor((btnW - glyphSz) / 2),
                  by + Math.floor((rowH - lblH - glyphSz) / 2), glyphSz, inv);
    ctx.setColor(inv ? '#FFFFFF' : '#000000');
    var lbl = TOOL_LABEL[i];
    var lm = ctx.measureText(lbl);
    ctx.fillText(lbl, bx + Math.floor((btnW - lm.width) / 2), by + rowH - lblH);
    ctx.setColor('#000000');
    env.hitZone(bx, by, btnW, rowH, 'popup_tool_' + i);
  }
}

// Single-row game popup: AUTO toggle, NEW (two-tap confirm), CLOSE.
function drawGamePopup(ctx, env, s) {
  var pX = PAD;
  var pW = env.w - PAD * 2;
  var rowH = TOOLBAR_H;
  var pY = TOOLBAR_Y - rowH - 4;

  ctx.setColor('#FFFFFF');
  ctx.fillRect(pX - 4, pY - 4, pW + 8, rowH + 8);
  ctx.setColor('#000000');
  ctx.setLineWidth(3);
  ctx.strokeRect(pX - 4, pY - 4, pW + 8, rowH + 8);
  ctx.setLineWidth(1);

  var cols = 3;
  var gap = 4;
  var btnW = Math.floor((pW - (cols - 1) * gap) / cols);

  drawBigButton(ctx, env,
    'Auto ' + (s.autoTick ? 'on' : 'off'),
    pX, pY, btnW, rowH, 'popup_auto',
    { emphasized: !!s.autoTick });

  var armed = s.confirmNew && (env.system.time - s.confirmNew < 3000);
  drawBigButton(ctx, env,
    armed ? 'Confirm new' : 'New city',
    pX + (btnW + gap), pY, btnW, rowH, 'popup_new',
    { emphasized: !!armed });

  drawBigButton(ctx, env, 'Close',
    pX + 2 * (btnW + gap), pY, btnW, rowH, 'popup_close');
}

function drawBigButton(ctx, env, label, x, y, w, h, id, opts) {
  opts = opts || {};
  var pressed = pressing(env, x, y, w, h);
  var emphasized = !!opts.emphasized;
  var inv = emphasized !== pressed;
  if (inv) {
    ctx.setColor('#000000'); ctx.fillRect(x, y, w, h);
    ctx.setColor('#FFFFFF');
  } else {
    ctx.setColor('#FFFFFF'); ctx.fillRect(x, y, w, h);
    ctx.setColor('#000000'); ctx.setLineWidth(uiLine(env, 2)); ctx.strokeRect(x, y, w, h); ctx.setLineWidth(1);
  }
  ctx.setFont(FONT.body, emphasized ? 'bold' : undefined);
  var lm = ctx.measureText(label);
  ctx.fillText(label,
    x + Math.floor((w - lm.width) / 2),
    y + Math.floor((h - lm.height) / 2));
  ctx.setColor('#000000');
  env.hitZone(x, y, w, h, id);
}

function drawStatusStrip(ctx, env, stats) {
  var s = env.state;
  ctx.setFont(FONT.small);
  ctx.setColor('#000000');
  var netN = stats.income - stats.expense;
  var netStr = (netN >= 0 ? '+$' : '-$') + Math.abs(netN) + '/yr';
  ctx.fillText('Net ' + netStr + '   Jobs ' + stats.jobs + '   Roads ' + stats.roads,
    PAD, STATUS_Y);
  var msg = s.message || '';
  var msgT = truncateText(ctx, msg, env.w - PAD * 2);
  // Was a flat 22px apart, which overlapped once FONT.small grew.
  ctx.fillText(msgT, PAD, STATUS_Y + FONT.small + Math.floor(GAP / 2));
}

function inspectInfo(s, r, c) {
  var v = s.tiles[idx(r, c)];
  if (v === T_EMPTY) {
    var g = s.terrain[idx(r, c)];
    var ttype = g === G_WATER ? 'Water' : g === G_MOUNTAIN ? 'Mountain' : 'Grass';
    var hints = g === G_WATER ? ['Roads here cost 5x (bridge).', 'Zones not buildable.']
              : g === G_MOUNTAIN ? ['Nothing buildable here.']
              : ['Empty grass. Build anything.'];
    return { title: ttype + ' (' + r + ',' + c + ')', lines: hints };
  }
  if (v === T_ROAD) {
    var onWater = s.terrain[idx(r, c)] === G_WATER;
    return { title: 'Road (' + r + ',' + c + ')',
             lines: [onWater ? 'Bridge over water.' : 'Road tile.',
                     'Upkeep: $' + (onWater ? 2 : 1) + '/yr'] };
  }
  var o = zoneOrigin(s, r, c);
  var ov = s.tiles[idx(o.r, o.c)];
  var sz = s.sizes[idx(o.r, o.c)] || 2;
  var mult = zoneScale(sz);
  var hdr = sz + 'x' + sz + ' (' + o.r + ',' + o.c + ')';
  if (ov === T_RES) {
    var hasRoad = adjRoadBlock(s, o.r, o.c, sz);
    var hasJobs = nearTypeBlock(s, o.r, o.c, sz, T_COM, 3) || nearTypeBlock(s, o.r, o.c, sz, T_IND, 3);
    var hasPark = nearTypeBlock(s, o.r, o.c, sz, T_PARK, 2);
    var hasWater = nearWaterBlock(s, o.r, o.c, sz);
    var lines = ['Active: ' + (hasRoad ? 'yes' : 'no')];
    if (!hasRoad) lines.push('Needs adjacent road.');
    else {
      var pop = Math.round((hasJobs ? (240 + (hasPark ? 30 : 0) + (hasWater ? 20 : 0)) : 60) * mult);
      lines.push('Population: ' + pop);
      if (!hasJobs) lines.push('No jobs within 3 (huge boost).');
      if (hasPark) lines.push('+park bonus.');
      if (hasWater) lines.push('+riverside bonus.');
    }
    return { title: 'Residential ' + hdr, lines: lines };
  }
  if (ov === T_COM) {
    var hasRoad2 = adjRoadBlock(s, o.r, o.c, sz);
    var hasRes = nearTypeBlock(s, o.r, o.c, sz, T_RES, 3);
    var active2 = hasRoad2 && hasRes;
    var lines2 = ['Active: ' + (active2 ? 'yes' : 'no')];
    if (!hasRoad2) lines2.push('Needs adjacent road.');
    if (!hasRes)   lines2.push('Needs RES within 3.');
    if (active2) {
      lines2.push('Income: $' + Math.round(32 * mult) + '/yr');
      lines2.push('Jobs: ' + Math.round(80 * mult));
    }
    return { title: 'Commercial ' + hdr, lines: lines2 };
  }
  if (ov === T_IND) {
    var hasRoad3 = adjRoadBlock(s, o.r, o.c, sz);
    var lines3 = ['Active: ' + (hasRoad3 ? 'yes' : 'no')];
    if (!hasRoad3) lines3.push('Needs adjacent road.');
    if (hasRoad3) {
      lines3.push('Income: $' + Math.round(20 * mult) + '/yr');
      lines3.push('Jobs: ' + Math.round(120 * mult));
      lines3.push('Pollution: -' + Math.max(1, Math.round(mult) * 3) + ' hap');
    }
    return { title: 'Industrial ' + hdr, lines: lines3 };
  }
  if (ov === T_PARK) {
    return { title: 'Park ' + hdr,
             lines: ['+4 happiness', 'Upkeep: $' + Math.max(1, Math.round(mult)) + '/yr',
                     'Boosts adjacent RES.'] };
  }
  return { title: 'Tile', lines: ['Unknown.'] };
}

function drawInspectorPopover(ctx, env, s) {
  var ins = s.inspect;
  if (!ins) return;
  var info = inspectInfo(s, ins.r, ins.c);
  if (!info) return;

  var pw = 420, ph = 320;
  var px = Math.floor((env.w - pw) / 2);
  var py = MAP_Y + Math.floor((MAP_VH - ph) / 2);

  ctx.setColor('#FFFFFF');
  ctx.fillRect(px, py, pw, ph);
  ctx.setColor('#000000');
  ctx.setLineWidth(3);
  ctx.strokeRect(px, py, pw, ph);
  ctx.setLineWidth(1);

  // Close button — 72×72 in top-right corner
  var xz = 72;
  ctx.setColor('#000000');
  ctx.fillRect(px + pw - xz, py, xz, xz);
  ctx.setColor('#FFFFFF');
  drawIcon(ctx, 'close', px + pw - xz + 16, py + 16, 40, 40);
  ctx.setColor('#000000');
  env.hitZone(px + pw - xz, py, xz, xz, 'inspect_close');

  ctx.setFont(FONT.title, 'bold');
  ctx.fillText(info.title, px + 16, py + 16);

  ctx.setFont(FONT.body);
  var ly = py + 80;
  for (var i = 0; i < info.lines.length; i++) {
    var lt = truncateText(ctx, info.lines[i], pw - xz - 24);
    ctx.fillText(lt, px + 16, ly);
    ly += 28;
  }

  ctx.setFont(FONT.small);
  ctx.fillText('Tap a tile or X to close.', px + 16, py + ph - 24);
}

function handlePan(env, s) {
  // Swipe and drag-pan are reserved for INSPECT mode so that build tools can
  // use drag for placement without the map scrolling out from under the finger.
  if (s.tool !== TOOL_INSPECT) return;

  var SWIPE_STEP = 4;
  var sw = env.input.swipe;
  if (sw && sw.active) {
    if      (sw.dir === 'up')    s.viewY = clamp(s.viewY + SWIPE_STEP, 0, ROWS - VR);
    else if (sw.dir === 'down')  s.viewY = clamp(s.viewY - SWIPE_STEP, 0, ROWS - VR);
    else if (sw.dir === 'left')  s.viewX = clamp(s.viewX + SWIPE_STEP, 0, COLS - VC);
    else if (sw.dir === 'right') s.viewX = clamp(s.viewX - SWIPE_STEP, 0, COLS - VC);
  }

  var d = env.input.drag;
  if (!d) return;
  if (d.active &&
      d.startX >= MAP_X && d.startX < MAP_X + MAP_VW &&
      d.startY >= MAP_Y && d.startY < MAP_Y + MAP_VH) {
    var anchor = env.scratch('panAnchor');
    if (!anchor) {
      anchor = { viewX: s.viewX, viewY: s.viewY };
      env.scratch('panAnchor', anchor);
    }
    var dx = d.x - d.startX;
    var dy = d.y - d.startY;
    s.viewX = clamp(anchor.viewX - Math.round(dx / TILE), 0, COLS - VC);
    s.viewY = clamp(anchor.viewY - Math.round(dy / TILE), 0, ROWS - VR);
  }
  if (d.ended) {
    env.scratch('panAnchor', null);
  }
}

module.exports = {
  name: 'app.simcity',
  params: {},

  init: function(env) {
    initState(env, {
      tiles: null,
      terrain: null,
      sizes: null,
      seed: 0,
      money: 2500,
      year: 1900,
      pop: 0,
      happiness: 50,
      tool: TOOL_ROAD,
      buildTool: TOOL_ROAD,
      placeSize: 2,
      message: 'Drag to build. Roads first, then zones.',
      gameOver: false,
      won: false,
      viewX: 6,
      viewY: 6,
      autoTick: false,
      lastAutoTick: 0,
      inspect: null,
      confirmNew: 0,
      menu: null
    });
    if (!env.state.tiles || env.state.tiles.length !== ROWS * COLS) {
      env.state.tiles = [];
      for (var i = 0; i < ROWS * COLS; i++) env.state.tiles[i] = T_EMPTY;
    }
    if (!env.state.terrain || env.state.terrain.length !== ROWS * COLS) {
      env.state.seed = (env.state.seed || 0) + Math.floor(Date.now() & 0x7fffffff);
      env.state.terrain = generateTerrain(env.state.seed);
    }
    if (!env.state.sizes || env.state.sizes.length !== ROWS * COLS) {
      env.state.sizes = [];
      for (var j = 0; j < ROWS * COLS; j++) {
        var vv = env.state.tiles[j];
        env.state.sizes[j] = (vv >= T_RES && vv <= T_PARK) ? 2 : 0;
      }
    }
    if (env.state.viewX == null) env.state.viewX = 6;
    if (env.state.viewY == null) env.state.viewY = 6;
    if (env.state.placeSize == null) env.state.placeSize = 2;
  },

  // Input lives here; render() is draw-only. layoutScreen() runs first because
  // tap/drag resolution depends on the same map geometry the drawing uses.
  onInput: function(events, env) {
    var self = this;
    return eachInputEvent(env, events, function (env) {
      layoutScreen(env);
      return self._handleInput(env);
    });
  },

  _handleInput: function(env) {
    var s = env.state;
    var stats = computeStats(s);

    // Closing the menu/inspector CLAIMS the Back (keep the screen); with
    // nothing open we leave the event alone and the runtime pops for us.
    if (env.input.key === 'Escape' || env.input.hit === 'back_btn') {
      if (s.menu)         { s.menu = null; return claimed(); }
      else if (s.inspect) { s.inspect = null; return claimed(); }
      else                { return true; }
    }

    handlePan(env, s);
    var hit = env.input.hit;
    if (hit) {
      if (hit === 'popup_close') {
        s.menu = null;
      } else if (hit === 'popup_auto') {
        s.autoTick = !s.autoTick;
        s.lastAutoTick = env.system.time;
        s.message = 'Auto-tick ' + (s.autoTick ? 'ON (2s/turn)' : 'OFF') + '.';
        s.menu = null;
      } else if (hit === 'popup_new') {
        var armed = s.confirmNew && (env.system.time - s.confirmNew < 3000);
        if (armed) {
          this._restart(env);
          s.message = 'New city — fresh terrain, $2500.';
          s.menu = null;
        } else {
          s.confirmNew = env.system.time;
          s.message = 'Tap NEW again within 3s to confirm.';
        }
      } else if (hit.indexOf('popup_tool_') === 0) {
        var newTool = parseInt(hit.slice(11));
        s.tool = newTool;
        if (newTool !== TOOL_INSPECT) s.buildTool = newTool;
        if (s.tool !== TOOL_INSPECT) s.inspect = null;
        s.menu = null;
        s.message = TOOL_LABEL[s.tool] +
          (isZoneTool(newTool)         ? ' — drag a rect to size 2-4.' :
           newTool === TOOL_ROAD        ? ' — drag to lay a path.' :
           newTool === TOOL_BULLDOZE    ? ' — drag/tap to clear.' :
           newTool === TOOL_INSPECT     ? ' — tap tile, drag to pan.' : '');
      } else if (hit === 'build') {
        s.menu = s.menu === 'build' ? null : 'build';
      } else if (hit === 'info') {
        s.tool = TOOL_INSPECT;
        s.menu = null;
        s.message = 'Info — tap tile, drag to pan.';
      } else if (hit === 'game') {
        s.menu = s.menu === 'game' ? null : 'game';
      } else if (hit === 'nextyear') {
        if (s.gameOver) this._restart(env);
        else            this._nextTurn(env, stats);
      } else if (hit === 'inspect_close') {
        s.inspect = null;
      } else if (hit === 'map') {
        // Tap on map: INSPECT mode handles tile inspection here.
        // All other tools handled via drag.ended below.
        if (s.tool === TOOL_INSPECT && !s.menu) {
          var sc = cellAtScreen(env.input.touch.x, env.input.touch.y);
          if (sc.r >= 0 && sc.r < VR && sc.c >= 0 && sc.c < VC) {
            s.inspect = { r: s.viewY + sc.r, c: s.viewX + sc.c };
          }
        }
      }
    }

    // Drag-based placement on release
    var d = env.input.drag;
    if (d && d.ended && dragInMap(d) && !s.menu && !s.gameOver) {
      if (isZoneTool(s.tool)) {
        var o = dragZoneOrigin(s, d);
        this._placeZone(env, o.r, o.c, o.sz);
      } else if (s.tool === TOOL_ROAD) {
        this._placeRoadCells(env, dragLineCells(s, d));
      } else if (s.tool === TOOL_BULLDOZE) {
        this._bulldozeCells(env, dragLineCells(s, d));
      }
    }

    // Keyboard. Digits and letters come through input.text -- the on-screen
    // keyboard leaves input.key unset for them -- so matching on key made every
    // tool hotkey, the auto-tick toggle and space-to-advance dead on Kindle.
    // Arrows and Enter set key and were the only ones that worked.
    var k = env.input.key;
    var txt = env.input.text || '';
    if      (txt === '1') { s.tool = TOOL_BULLDOZE; s.buildTool = TOOL_BULLDOZE; s.message = 'Bulldoze — drag to clear.'; }
    else if (txt === '2') { s.tool = TOOL_ROAD;     s.buildTool = TOOL_ROAD;     s.message = 'Road — drag to lay path.'; }
    else if (txt === '3') { s.tool = TOOL_RES;      s.buildTool = TOOL_RES;      s.message = 'Res — drag to size 2-4.'; }
    else if (txt === '4') { s.tool = TOOL_COM;      s.buildTool = TOOL_COM;      s.message = 'Com — drag to size 2-4.'; }
    else if (txt === '5') { s.tool = TOOL_IND;      s.buildTool = TOOL_IND;      s.message = 'Ind — drag to size 2-4.'; }
    else if (txt === '6') { s.tool = TOOL_PARK;     s.buildTool = TOOL_PARK;     s.message = 'Park — drag to size 2-4.'; }
    else if (txt === '7') { s.tool = TOOL_INSPECT;  s.message = 'Info — tap tile, drag to pan.'; }
    else if (k === 'ArrowUp')    s.viewY = clamp(s.viewY - 2, 0, ROWS - VR);
    else if (k === 'ArrowDown')  s.viewY = clamp(s.viewY + 2, 0, ROWS - VR);
    else if (k === 'ArrowLeft')  s.viewX = clamp(s.viewX - 2, 0, COLS - VC);
    else if (k === 'ArrowRight') s.viewX = clamp(s.viewX + 2, 0, COLS - VC);
    else if (txt === 'a' || txt === 'A') {
      s.autoTick = !s.autoTick;
      s.lastAutoTick = env.system.time;
      s.message = 'Auto-tick ' + (s.autoTick ? 'ON' : 'OFF') + '.';
    }
    else if (k === 'Enter' || txt === ' ') {
      if (s.gameOver) this._restart(env);
      else this._nextTurn(env, stats);
    }
    return true;
  },

  render: function(ctx, env) {
    var s = env.state;
    layoutScreen(env);

    ctx.clear('#FFFFFF');
    ctx.setColor('#000000');

    var stats = computeStats(s);
    s.pop = stats.pop;
    s.happiness = stats.happiness;

    s.viewX = clamp(s.viewX, 0, COLS - VC);
    s.viewY = clamp(s.viewY, 0, ROWS - VR);

    drawCompactHeader(ctx, env, stats);
    drawViewport(ctx, s);
    drawDragPreview(ctx, env, s);
    if (!s.gameOver) env.hitZone(MAP_X, MAP_Y, MAP_VW, MAP_VH, 'map');
    drawToolbar(ctx, env, s);
    drawStatusStrip(ctx, env, stats);

    // Popups overlay above toolbar; inspector only when no menu is open
    if      (s.menu === 'build') drawBuildPopup(ctx, env, s);
    else if (s.menu === 'game')  drawGamePopup(ctx, env, s);
    if (!s.menu && s.inspect)    drawInspectorPopover(ctx, env, s);

    if (s.autoTick && !s.gameOver) {
      env.timer(500);
      var now = env.system.time;
      if (!s.lastAutoTick || now - s.lastAutoTick >= 2000) {
        s.lastAutoTick = now;
        this._nextTurn(env, stats);
      }
    } else {
      env.cancelTimers();
    }
  },

  _placeZone: function(env, r0, c0, sz) {
    var s = env.state;
    if (s.gameOver) return;
    var tool = s.tool;
    if (!isZoneTool(tool)) return;
    if (r0 + sz > ROWS) r0 = ROWS - sz;
    if (c0 + sz > COLS) c0 = COLS - sz;
    if (r0 < 0 || c0 < 0) return;
    if (!blockClear(s, r0, c0, sz, false)) {
      s.message = 'Need ' + sz + 'x' + sz + ' clear grass.';
      return;
    }
    var cost = placeCost(tool, sz);
    if (s.money < cost) { s.message = 'Need $' + cost + ' for ' + sz + 'x' + sz + '.'; return; }
    var newTile = TOOL_TILE[tool];
    s.tiles[idx(r0, c0)] = newTile;
    s.sizes[idx(r0, c0)] = sz;
    for (var dr = 0; dr < sz; dr++) {
      for (var dc = 0; dc < sz; dc++) {
        if (dr === 0 && dc === 0) continue;
        s.tiles[idx(r0 + dr, c0 + dc)] = T_BLOCK;
        s.sizes[idx(r0 + dr, c0 + dc)] = 0;
      }
    }
    s.money -= cost;
    s.message = 'Built ' + TOOL_LABEL[tool] + ' ' + sz + 'x' + sz + ' (-$' + cost + ').';
  },

  _placeRoadCells: function(env, cells) {
    var s = env.state;
    if (s.gameOver) return;
    var placed = 0, totalCost = 0, bridges = 0, blocked = 0;
    for (var i = 0; i < cells.length; i++) {
      var r = cells[i].r, c = cells[i].c;
      if (r < 0 || r >= ROWS || c < 0 || c >= COLS) continue;
      var cur = s.tiles[idx(r, c)];
      if (cur === T_ROAD) continue;
      if (cur !== T_EMPTY) { blocked++; continue; }
      var g = s.terrain[idx(r, c)];
      if (g === G_MOUNTAIN) { blocked++; continue; }
      var cellCost = (g === G_WATER) ? TOOL_COST_BASE[TOOL_ROAD] * 5 : TOOL_COST_BASE[TOOL_ROAD];
      if (s.money < cellCost) break;
      s.tiles[idx(r, c)] = T_ROAD;
      s.money -= cellCost;
      totalCost += cellCost;
      placed++;
      if (g === G_WATER) bridges++;
    }
    if (placed > 0) {
      s.message = 'Built ' + placed + ' road' + (placed === 1 ? '' : 's') +
        (bridges > 0 ? ' (' + bridges + ' bridge' + (bridges === 1 ? '' : 's') + ')' : '') +
        ' (-$' + totalCost + ').';
    } else if (blocked > 0) {
      s.message = 'Blocked (occupied or mountains).';
    } else {
      s.message = 'Already road.';
    }
  },

  _bulldozeCells: function(env, cells) {
    var s = env.state;
    if (s.gameOver) return;
    var cleared = 0, totalCost = 0;
    var seen = {};
    var bcost = TOOL_COST_BASE[TOOL_BULLDOZE];
    for (var i = 0; i < cells.length; i++) {
      var r = cells[i].r, c = cells[i].c;
      if (r < 0 || r >= ROWS || c < 0 || c >= COLS) continue;
      var v = s.tiles[idx(r, c)];
      if (v === T_EMPTY) continue;
      if (s.money < bcost) break;
      if (v === T_BLOCK || (v >= T_RES && v <= T_PARK)) {
        var o = zoneOrigin(s, r, c);
        var key = o.r + ',' + o.c;
        if (seen[key]) continue;
        seen[key] = true;
        var osz = s.sizes[idx(o.r, o.c)] || 2;
        for (var dr = 0; dr < osz; dr++) {
          for (var dc = 0; dc < osz; dc++) {
            if (o.r + dr < ROWS && o.c + dc < COLS) {
              s.tiles[idx(o.r + dr, o.c + dc)] = T_EMPTY;
            }
          }
        }
        s.sizes[idx(o.r, o.c)] = 0;
      } else {
        s.tiles[idx(r, c)] = T_EMPTY;
      }
      s.money -= bcost;
      totalCost += bcost;
      cleared++;
    }
    if (cleared > 0) {
      s.message = 'Cleared ' + cleared + ' tile' + (cleared === 1 ? '' : 's') + ' (-$' + totalCost + ').';
    } else if (cells.length > 0) {
      s.message = 'Nothing to clear.';
    }
  },

  _nextTurn: function(env, stats) {
    var s = env.state;
    s.year += 1;
    var net = stats.income - stats.expense;
    s.money += net;
    var bits = [(net >= 0 ? '+$' : '-$') + Math.abs(net), 'Pop ' + stats.pop];
    if (s.money < 0) {
      s.gameOver = true;
      s.autoTick = false;
      s.message = 'Bankrupt in ' + s.year + '! Tap Restart or New city.';
      env.vibrate && env.vibrate(200);
      return;
    }
    if (stats.pop >= 5000 && !s.won) {
      s.won = true;
      bits.push('METROPOLIS!');
    }
    s.message = s.year + ': ' + bits.join(', ');
  },

  _restart: function(env) {
    var s = env.state;
    s.tiles = [];
    s.sizes = [];
    for (var i = 0; i < ROWS * COLS; i++) {
      s.tiles[i] = T_EMPTY;
      s.sizes[i] = 0;
    }
    s.seed = Math.floor(Date.now() & 0x7fffffff);
    s.terrain = generateTerrain(s.seed);
    s.money = 2500;
    s.year = 1900;
    s.pop = 0;
    s.happiness = 50;
    s.tool = TOOL_ROAD;
    s.buildTool = TOOL_ROAD;
    s.placeSize = 2;
    s.message = 'New city. Drag to build roads, then drag rects for zones.';
    s.gameOver = false;
    s.won = false;
    s.viewX = 6;
    s.viewY = 6;
    s.autoTick = false;
    s.inspect = null;
    s.confirmNew = 0;
    s.menu = null;
  },

  destroy: function(env) {}
};
