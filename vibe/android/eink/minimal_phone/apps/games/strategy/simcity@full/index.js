// SimCity for Vibe OS — e-ink 600x800
// 24x24 cell map with terrain (water/mountain), 2x2 zones, edge-pan scroll.

var COLS = 24, ROWS = 24;
var VC = 12, VR = 12;
var TILE = 40;
var MAP_VW = VC * TILE, MAP_VH = VR * TILE;       // 480 x 480
var MAP_X = Math.floor((600 - MAP_VW) / 2);       // 60
var MAP_Y = 100;

// Terrain
var G_GRASS = 0, G_WATER = 1, G_MOUNTAIN = 2;

// Building tile codes
var T_EMPTY = 0;
var T_ROAD  = 1;
var T_RES   = 2;
var T_COM   = 3;
var T_IND   = 4;
var T_PARK  = 5;
var T_BLOCK = 9;  // sub-cell of a 2x2 zone (origin elsewhere)

var TOOL_BULLDOZE = 0, TOOL_ROAD = 1, TOOL_RES = 2,
    TOOL_COM = 3, TOOL_IND = 4, TOOL_PARK = 5;

var TOOL_TILE  = [-1, T_ROAD, T_RES, T_COM, T_IND, T_PARK];
var TOOL_LABEL = ['BULL', 'ROAD', 'RES', 'COM', 'IND', 'PARK'];
// Zones cost more now since they cover 4 cells
var TOOL_COST  = [10, 10, 200, 400, 320, 120];
// 1 = single cell, 2 = 2x2
var TOOL_SIZE  = [1, 1, 2, 2, 2, 2];

function idx(r, c) { return r * COLS + c; }
function clamp(v, lo, hi) { return v < lo ? lo : (v > hi ? hi : v); }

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

  // River: random walk diagonal-ish from one edge to the other
  var startSide = rng() % 4;
  var r, c, dr, dc;
  if (startSide === 0)      { r = 0;        c = rng() % COLS; dr = 1; dc = 0; }
  else if (startSide === 1) { r = ROWS - 1; c = rng() % COLS; dr = -1; dc = 0; }
  else if (startSide === 2) { r = rng() % ROWS; c = 0;        dr = 0; dc = 1; }
  else                      { r = rng() % ROWS; c = COLS - 1; dr = 0; dc = -1; }
  var width = 1;
  while (r >= 0 && r < ROWS && c >= 0 && c < COLS) {
    for (var w = -width; w <= width; w++) {
      // Carve cells perpendicular to direction
      var rr = r + (dc !== 0 ? w : 0);
      var cc = c + (dr !== 0 ? w : 0);
      if (rr >= 0 && rr < ROWS && cc >= 0 && cc < COLS) g[idx(rr, cc)] = G_WATER;
    }
    // Wander
    var roll = rng() % 100;
    if (roll < 15 && dr === 0)      { r += (rng() & 1) ? 1 : -1; }
    else if (roll < 15 && dc === 0) { c += (rng() & 1) ? 1 : -1; }
    else { r += dr; c += dc; }
    if ((rng() % 30) === 0 && width < 2) width++;
  }

  // Mountains: 2 clusters of size 6-10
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

// ── Building helpers ──
// For 2x2 zones, the origin holds the type and three neighbors hold T_BLOCK.
// Returns the origin (r0, c0) for any cell that's part of a zone.
function zoneOrigin(s, r, c) {
  var v = s.tiles[idx(r, c)];
  if (v !== T_BLOCK) return { r: r, c: c };
  // Find origin by checking the three possible NE positions
  if (r > 0 && c > 0 && s.tiles[idx(r-1, c-1)] !== T_BLOCK && s.tiles[idx(r-1, c-1)] !== T_EMPTY) {
    var o = s.tiles[idx(r-1, c-1)];
    if (o === T_RES || o === T_COM || o === T_IND || o === T_PARK) return { r: r-1, c: c-1 };
  }
  if (r > 0 && s.tiles[idx(r-1, c)] >= T_RES && s.tiles[idx(r-1, c)] <= T_PARK) return { r: r-1, c: c };
  if (c > 0 && s.tiles[idx(r, c-1)] >= T_RES && s.tiles[idx(r, c-1)] <= T_PARK) return { r: r, c: c-1 };
  return { r: r, c: c };
}

function adjRoadBlock(s, r0, c0, sz) {
  // any cell of the block adjacent to a road counts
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
  // All cells must be in bounds, empty, and on grass (or water if road bridge)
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

// Iterate origins of all built blocks
function eachZone(s, fn) {
  for (var r = 0; r < ROWS; r++) {
    for (var c = 0; c < COLS; c++) {
      var v = s.tiles[idx(r, c)];
      if (v === T_RES || v === T_COM || v === T_IND || v === T_PARK) {
        fn(v, r, c, 2);
      } else if (v === T_ROAD) {
        fn(v, r, c, 1);
      }
    }
  }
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
      } else if (v === T_RES) {
        st.res++;
        if (adjRoadBlock(s, r, c, 2)) {
          st.activeRes++;
          var hasJobs = nearTypeBlock(s, r, c, 2, T_COM, 3) || nearTypeBlock(s, r, c, 2, T_IND, 3);
          var bonus = nearTypeBlock(s, r, c, 2, T_PARK, 2) ? 30 : 0;
          if (nearWaterBlock(s, r, c, 2)) bonus += 20;  // riverside premium
          st.pop += hasJobs ? (240 + bonus) : 60;  // 4x cells -> 4x pop
        }
      } else if (v === T_COM) {
        st.com++;
        if (adjRoadBlock(s, r, c, 2) && nearTypeBlock(s, r, c, 2, T_RES, 3)) {
          st.activeCom++; st.income += 32; st.jobs += 80;
        }
      } else if (v === T_IND) {
        st.ind++;
        if (adjRoadBlock(s, r, c, 2)) {
          st.activeInd++; st.income += 20; st.jobs += 120; st.polluted++;
        }
      } else if (v === T_PARK) {
        st.parks++; st.expense += 1;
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
    // Wavy stipple to indicate water
    for (var dy = 0; dy < sz; dy += 4) {
      for (var dx = (dy % 8 === 0 ? 0 : 4); dx < sz; dx += 8) {
        ctx.fillRect(x + dx, y + dy, 2, 2);
      }
    }
  } else if (g === G_MOUNTAIN) {
    // Mountain triangle silhouette
    var p1x = x + 4,         p1y = y + sz - 4;
    var p2x = x + Math.floor(sz / 2), p2y = y + 6;
    var p3x = x + sz - 4,    p3y = y + sz - 4;
    ctx.fillPolygon([p1x, p1y, p2x, p2y, p3x, p3y]);
    // Snow cap (white triangle on top)
    ctx.setColor('#FFFFFF');
    var sx = p2x;
    ctx.fillPolygon([sx - 4, p2y + 8, sx, p2y + 2, sx + 4, p2y + 8]);
    ctx.setColor('#000000');
  } else {
    // Faint dot for grass
    ctx.fillRect(x + Math.floor(sz / 2), y + Math.floor(sz / 2), 1, 1);
  }
}

// ── Building drawing ──
function drawRoadTile(ctx, s, r, c, x, y, sz) {
  var onWater = s.terrain[idx(r, c)] === G_WATER;
  if (onWater) {
    // Bridge: keep water visible underneath, draw road as a beam
    drawTerrain(ctx, s, r, c, x, y, sz);
    ctx.setColor('#000000');
    var bh = Math.floor(sz * 0.5);
    ctx.fillRect(x, y + Math.floor((sz - bh) / 2), sz, bh);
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

// 2x2 zone draws inside a 2*TILE box at (x, y)
function drawHouse2(ctx, x, y, bsz, active) {
  var pad = 10;
  var bx = x + pad, by = y + pad + 6;
  var bw = bsz - pad * 2, bh = bsz - pad * 2 - 6;
  var roofH = Math.floor(bh * 0.42);
  var bodyY = by + roofH;
  ctx.fillPolygon([bx - 4, bodyY, bx + Math.floor(bw / 2), by, bx + bw + 4, bodyY]);
  if (active) {
    ctx.fillRect(bx, bodyY, bw, bh - roofH);
    ctx.setColor('#FFFFFF');
    var dw = 14, dh = 22;
    ctx.fillRect(bx + Math.floor(bw / 2) - Math.floor(dw / 2), by + bh - dh, dw, dh);
    var ws = 10;
    ctx.fillRect(bx + 8, bodyY + 8, ws, ws);
    ctx.fillRect(bx + bw - 8 - ws, bodyY + 8, ws, ws);
    ctx.setColor('#000000');
  } else {
    ctx.strokeRect(bx, bodyY, bw, bh - roofH);
  }
}

function drawCommercial2(ctx, x, y, bsz, active) {
  var pad = 8;
  var bx = x + pad, by = y + pad;
  var bw = bsz - pad * 2, bh = bsz - pad * 2;
  if (active) {
    ctx.fillRect(bx, by, bw, bh);
    ctx.setColor('#FFFFFF');
    var ws = 8, gap = 5;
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

function drawIndustrial2(ctx, x, y, bsz, active) {
  var pad = 8;
  var bx = x + pad, by = y + pad;
  var bw = bsz - pad * 2, bh = bsz - pad * 2;
  var roofY = by + Math.floor(bh * 0.45);
  if (active) ctx.fillRect(bx, roofY, bw, bh - (roofY - by));
  else        ctx.strokeRect(bx, roofY, bw, bh - (roofY - by));
  var st = 14;
  var stX = bx + bw - st - 8;
  ctx.fillRect(stX, by + 6, st, roofY - by - 6);
  if (active) {
    ctx.fillCircle(stX + Math.floor(st / 2) + 4, by + 6, 6);
    ctx.fillCircle(stX - 4, by + 4, 5);
  } else {
    ctx.fillRect(bx, roofY - 2, bw, 2);
  }
}

function drawPark2(ctx, x, y, bsz) {
  var cx = x + Math.floor(bsz / 2);
  var cy = y + Math.floor(bsz / 2);
  // Three trees
  for (var i = 0; i < 3; i++) {
    var ox = cx + (i - 1) * 22;
    var oy = cy + (i === 1 ? -6 : 6);
    ctx.fillCircle(ox, oy - 6, 9);
    ctx.fillCircle(ox - 7, oy - 2, 6);
    ctx.fillCircle(ox + 7, oy - 2, 6);
    ctx.fillRect(ox - 2, oy + 4, 4, 10);
  }
}

function drawZoneActive(s, r0, c0, type) {
  if (type === T_RES) return adjRoadBlock(s, r0, c0, 2);
  if (type === T_COM) return adjRoadBlock(s, r0, c0, 2) && nearTypeBlock(s, r0, c0, 2, T_RES, 3);
  if (type === T_IND) return adjRoadBlock(s, r0, c0, 2);
  return true;
}

function drawZone2(ctx, s, type, r0, c0, x, y, bsz) {
  var active = drawZoneActive(s, r0, c0, type);
  ctx.setColor('#FFFFFF');
  ctx.fillRect(x, y, bsz, bsz);
  ctx.setColor('#000000');
  if (type === T_RES)  drawHouse2(ctx, x, y, bsz, active);
  else if (type === T_COM) drawCommercial2(ctx, x, y, bsz, active);
  else if (type === T_IND) drawIndustrial2(ctx, x, y, bsz, active);
  else if (type === T_PARK) drawPark2(ctx, x, y, bsz);
  // Type badge: white-on-black 18x18 square at top-left
  var letter = (type === T_RES) ? 'R' : (type === T_COM) ? 'C' : (type === T_IND) ? 'I' : 'P';
  var bs = 18;
  ctx.setColor('#000000');
  ctx.fillRect(x + 2, y + 2, bs, bs);
  ctx.setColor('#FFFFFF');
  ctx.setFont(FONT.small);
  var lm = ctx.measureText(letter);
  ctx.fillText(letter, x + 2 + Math.floor((bs - lm.width) / 2), y + 2 + Math.floor((bs - lm.height) / 2));
  ctx.setColor('#000000');
}

// Render the full viewport: terrain layer first, then buildings (whole zones)
function drawViewport(ctx, s) {
  // Terrain pass
  for (var vr = 0; vr < VR; vr++) {
    for (var vc = 0; vc < VC; vc++) {
      var mr = s.viewY + vr, mc = s.viewX + vc;
      var x = MAP_X + vc * TILE, y = MAP_Y + vr * TILE;
      drawTerrain(ctx, s, mr, mc, x, y, TILE);
    }
  }
  // Building pass
  for (var vr2 = 0; vr2 < VR; vr2++) {
    for (var vc2 = 0; vc2 < VC; vc2++) {
      var mr2 = s.viewY + vr2, mc2 = s.viewX + vc2;
      var v = s.tiles[idx(mr2, mc2)];
      var x2 = MAP_X + vc2 * TILE, y2 = MAP_Y + vr2 * TILE;
      if (v === T_ROAD) drawRoadTile(ctx, s, mr2, mc2, x2, y2, TILE);
      else if (v === T_RES || v === T_COM || v === T_IND || v === T_PARK) {
        // Only draw at zone origin (top-left)
        drawZone2(ctx, s, v, mr2, mc2, x2, y2, 2 * TILE);
      }
    }
  }
  // Cell-grid (matches road grid — zones snap here too)
  ctx.setColor('#000000');
  ctx.setLineWidth(1);
  for (var gc = 0; gc <= VC; gc++) {
    ctx.drawLine(MAP_X + gc * TILE, MAP_Y, MAP_X + gc * TILE, MAP_Y + MAP_VH);
  }
  for (var gr = 0; gr <= VR; gr++) {
    ctx.drawLine(MAP_X, MAP_Y + gr * TILE, MAP_X + MAP_VW, MAP_Y + gr * TILE);
  }
  ctx.setLineWidth(2);
  ctx.strokeRect(MAP_X - 1, MAP_Y - 1, MAP_VW + 2, MAP_VH + 2);
  ctx.setLineWidth(1);
}

// ── Pan buttons (large, in dedicated row below map) ──
function drawPanButton(ctx, env, x, y, sz, id, glyph, enabled) {
  var pressed = env.input.pressed === id;
  if (pressed && enabled) {
    ctx.setColor('#000000'); ctx.fillRect(x, y, sz, sz);
    ctx.setColor('#FFFFFF');
  } else {
    ctx.setColor('#FFFFFF'); ctx.fillRect(x, y, sz, sz);
    ctx.setColor('#000000');
    if (enabled) ctx.strokeRect(x, y, sz, sz);
    else { ctx.setLineWidth(1); ctx.strokeRect(x, y, sz, sz); }
  }
  // Glyph
  var cx = x + Math.floor(sz / 2), cy = y + Math.floor(sz / 2);
  var armW = 18, armH = 14;
  if (!enabled) ctx.setColor('#888888');
  if (glyph === 'up')         ctx.fillPolygon([cx - armW, cy + armH/2, cx + armW, cy + armH/2, cx, cy - armH]);
  else if (glyph === 'down')  ctx.fillPolygon([cx - armW, cy - armH/2, cx + armW, cy - armH/2, cx, cy + armH]);
  else if (glyph === 'left')  ctx.fillPolygon([cx + armH/2, cy - armW, cx + armH/2, cy + armW, cx - armH, cy]);
  else                        ctx.fillPolygon([cx - armH/2, cy - armW, cx - armH/2, cy + armW, cx + armH, cy]);
  ctx.setColor('#000000');
  if (enabled) env.hitZone(x, y, sz, sz, id);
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
  }
}

function drawDemandBar(ctx, x, y, w, h, label, value) {
  ctx.setColor('#000000');
  ctx.setFont(FONT.small);
  var lm = ctx.measureText(label);
  ctx.fillText(label, x, y + Math.floor((h - lm.height) / 2));
  var bx = x + 16, bw = w - 18;
  ctx.strokeRect(bx, y + 2, bw, h - 4);
  var cx = bx + Math.floor(bw / 2);
  ctx.fillRect(cx, y, 1, h);
  var halfW = Math.floor(bw / 2) - 2;
  if (value >= 0) {
    var fw = Math.floor(halfW * value);
    if (fw > 0) ctx.fillRect(cx + 1, y + 4, fw, h - 8);
  } else {
    var fw2 = Math.floor(halfW * (-value));
    if (fw2 > 0) ctx.fillRect(cx - fw2, y + 4, fw2, h - 8);
  }
}

module.exports = {
  name: 'app.simcity',
  params: {},

  init: function(env) {
    initState(env, {
      tiles: null,
      terrain: null,
      seed: 0,
      money: 2500,
      year: 1900,
      pop: 0,
      happiness: 50,
      tool: TOOL_ROAD,
      message: 'Roads (incl. bridges over water) first, then 2x2 zones.',
      gameOver: false,
      won: false,
      viewX: 6,
      viewY: 6
    });
    if (!env.state.tiles || env.state.tiles.length !== ROWS * COLS) {
      env.state.tiles = [];
      for (var i = 0; i < ROWS * COLS; i++) env.state.tiles[i] = T_EMPTY;
    }
    if (!env.state.terrain || env.state.terrain.length !== ROWS * COLS) {
      env.state.seed = (env.state.seed || 0) + Math.floor(Date.now() & 0x7fffffff);
      env.state.terrain = generateTerrain(env.state.seed);
    }
    if (env.state.viewX == null) env.state.viewX = 6;
    if (env.state.viewY == null) env.state.viewY = 6;
  },

  render: function(ctx, env) {
    if (handleBack(env)) return;
    var s = env.state;
    var W = env.w, H = env.h;
    ctx.clear('#FFFFFF');
    ctx.setColor('#000000');

    drawHeader(ctx, env, 'SIMCITY');

    var stats = computeStats(s);
    s.pop = stats.pop;
    s.happiness = stats.happiness;

    // Stats row
    ctx.setFont(FONT.small);
    var statY = 56;
    var quarter = Math.floor(W / 4);
    function statCell(combined, col) {
      var cx = col * quarter + Math.floor(quarter / 2);
      var cm = ctx.measureText(combined);
      ctx.fillText(combined, cx - Math.floor(cm.width / 2), statY);
    }
    statCell('Yr ' + s.year,                 0);
    statCell('$' + s.money,                  1);
    statCell('Pop ' + stats.pop,             2);
    statCell('Hap ' + stats.happiness + '%', 3);

    // Demand bars
    var dY = 76, dH = 20;
    var dW = 168, dGap = 12;
    var dTotal = dW * 3 + dGap * 2;
    var dStart = Math.floor((W - dTotal) / 2);
    drawDemandBar(ctx, dStart + 0 * (dW + dGap), dY, dW, dH, 'R', stats.dR);
    drawDemandBar(ctx, dStart + 1 * (dW + dGap), dY, dW, dH, 'C', stats.dC);
    drawDemandBar(ctx, dStart + 2 * (dW + dGap), dY, dW, dH, 'I', stats.dI);

    // Clamp viewport
    s.viewX = clamp(s.viewX, 0, COLS - VC);
    s.viewY = clamp(s.viewY, 0, ROWS - VR);

    // Viewport
    drawViewport(ctx, s);

    if (!s.gameOver) env.hitZone(MAP_X, MAP_Y, MAP_VW, MAP_VH, 'map');

    // Pan + Action row
    var panY = 588, panSz = 72;
    var panGap = 8;
    var panRowW = 4 * panSz + 3 * panGap; // 312
    var panX = PAD;                        // 20
    drawPanButton(ctx, env, panX + 0 * (panSz + panGap), panY, panSz, 'pan_left',  'left',  s.viewX > 0);
    drawPanButton(ctx, env, panX + 1 * (panSz + panGap), panY, panSz, 'pan_up',    'up',    s.viewY > 0);
    drawPanButton(ctx, env, panX + 2 * (panSz + panGap), panY, panSz, 'pan_down',  'down',  s.viewY < ROWS - VR);
    drawPanButton(ctx, env, panX + 3 * (panSz + panGap), panY, panSz, 'pan_right', 'right', s.viewX < COLS - VC);

    // NEXT YEAR button (right of pan row)
    var actionW = W - PAD - (panX + panRowW + GAP * 2);  // ~200
    var actionX = panX + panRowW + GAP * 2;
    drawButton(ctx, env, s.gameOver ? 'RESTART' : 'NEXT YEAR',
      actionX, panY, actionW, panSz, 'nextyear', { filled: !s.gameOver });

    // Tool palette
    var palY = 668, palH = 72;
    var nT = TOOL_LABEL.length;
    var toolW = 84, toolGap = 8;
    var totalW = nT * toolW + (nT - 1) * toolGap;  // 504 + 40 = 544
    var palX = Math.floor((W - totalW) / 2);
    for (var i = 0; i < nT; i++) {
      var bx = palX + i * (toolW + toolGap);
      var selected = (s.tool === i);
      var pressed  = env.input.pressed === ('tool_' + i);
      var inv = selected !== pressed;
      if (inv) {
        ctx.setColor('#000000'); ctx.fillRect(bx, palY, toolW, palH);
      } else {
        ctx.setColor('#FFFFFF'); ctx.fillRect(bx, palY, toolW, palH);
        ctx.setColor('#000000'); ctx.strokeRect(bx, palY, toolW, palH);
      }
      drawToolGlyph(ctx, i, bx + 4, palY + 4, 40, inv);
      ctx.setColor(inv ? '#FFFFFF' : '#000000');
      ctx.setFont(FONT.small);
      var lbl = TOOL_LABEL[i];
      var lm = ctx.measureText(lbl);
      ctx.fillText(lbl, bx + toolW - lm.width - 6, palY + 12);
      var costStr = '$' + TOOL_COST[i];
      var cm = ctx.measureText(costStr);
      ctx.fillText(costStr, bx + toolW - cm.width - 6, palY + palH - 22);
      env.hitZone(bx, palY, toolW, palH, 'tool_' + i);
      ctx.setColor('#000000');
    }

    // Status strip (bottom)
    var statusY = 748;
    ctx.setFont(FONT.small);
    var netN = stats.income - stats.expense;
    var netStr = (netN >= 0 ? '+$' : '-$') + Math.abs(netN) + '/yr';
    ctx.setColor('#000000');
    ctx.fillText('Net ' + netStr + '   Jobs ' + stats.jobs, PAD, statusY + 4);
    var msg = s.message || '';
    var msgT = truncateText(ctx, msg, W - PAD * 2);
    ctx.fillText(msgT, PAD, statusY + 26);

    // ── Input ──
    var hit = env.input.hit;
    if (hit) {
      if (hit === 'nextyear') {
        if (s.gameOver) this._restart(env);
        else this._nextTurn(env, stats);
      } else if (hit === 'pan_up')    s.viewY = clamp(s.viewY - 2, 0, ROWS - VR);
      else if (hit === 'pan_down')    s.viewY = clamp(s.viewY + 2, 0, ROWS - VR);
      else if (hit === 'pan_left')    s.viewX = clamp(s.viewX - 2, 0, COLS - VC);
      else if (hit === 'pan_right')   s.viewX = clamp(s.viewX + 2, 0, COLS - VC);
      else if (hit.indexOf('tool_') === 0) {
        s.tool = parseInt(hit.slice(5));
        s.message = TOOL_LABEL[s.tool] + ' ($' + TOOL_COST[s.tool] + ')';
      } else if (hit === 'map') {
        var c3 = Math.floor((env.input.touch.x - MAP_X) / TILE);
        var r3 = Math.floor((env.input.touch.y - MAP_Y) / TILE);
        if (r3 >= 0 && r3 < VR && c3 >= 0 && c3 < VC) {
          this._placeTile(env, s.viewY + r3, s.viewX + c3);
        }
      }
    }

    // Keyboard
    var k = env.input.key;
    if      (k === '1') { s.tool = 0; s.message = 'BULL'; }
    else if (k === '2') { s.tool = 1; s.message = 'ROAD'; }
    else if (k === '3') { s.tool = 2; s.message = 'RES'; }
    else if (k === '4') { s.tool = 3; s.message = 'COM'; }
    else if (k === '5') { s.tool = 4; s.message = 'IND'; }
    else if (k === '6') { s.tool = 5; s.message = 'PARK'; }
    else if (k === 'ArrowUp')    s.viewY = clamp(s.viewY - 2, 0, ROWS - VR);
    else if (k === 'ArrowDown')  s.viewY = clamp(s.viewY + 2, 0, ROWS - VR);
    else if (k === 'ArrowLeft')  s.viewX = clamp(s.viewX - 2, 0, COLS - VC);
    else if (k === 'ArrowRight') s.viewX = clamp(s.viewX + 2, 0, COLS - VC);
    else if (k === 'Enter' || k === ' ') {
      if (s.gameOver) this._restart(env);
      else this._nextTurn(env, stats);
    }
  },

  _placeTile: function(env, r, c) {
    var s = env.state;
    if (s.gameOver) return;
    var tool = s.tool;
    var cost = TOOL_COST[tool];
    var sz = TOOL_SIZE[tool];

    if (tool === TOOL_BULLDOZE) {
      var v = s.tiles[idx(r, c)];
      if (v === T_EMPTY) { s.message = 'Nothing to bulldoze.'; return; }
      if (s.money < cost){ s.message = 'Need $' + cost + '.'; return; }
      // Bulldoze whole zone if it's part of one
      if (v === T_BLOCK || v === T_RES || v === T_COM || v === T_IND || v === T_PARK) {
        var o = zoneOrigin(s, r, c);
        for (var dr = 0; dr < 2; dr++)
          for (var dc = 0; dc < 2; dc++)
            if (o.r + dr < ROWS && o.c + dc < COLS) s.tiles[idx(o.r + dr, o.c + dc)] = T_EMPTY;
      } else {
        s.tiles[idx(r, c)] = T_EMPTY;
      }
      s.money -= cost;
      s.message = 'Bulldozed.';
      return;
    }

    if (tool === TOOL_ROAD) {
      var current = s.tiles[idx(r, c)];
      if (current === T_ROAD)    { s.message = 'Road already.'; return; }
      if (current !== T_EMPTY)   { s.message = 'Bulldoze first.'; return; }
      var g = s.terrain[idx(r, c)];
      if (g === G_MOUNTAIN)      { s.message = 'Mountain blocks.'; return; }
      var actualCost = (g === G_WATER) ? cost * 5 : cost;
      if (s.money < actualCost)  { s.message = 'Need $' + actualCost + (g === G_WATER ? ' (bridge)' : '') + '.'; return; }
      s.tiles[idx(r, c)] = T_ROAD;
      s.money -= actualCost;
      s.message = (g === G_WATER ? 'Bridge built (-$' : 'Road (-$') + actualCost + ').';
      return;
    }

    // Zone (2x2): origin = tapped cell. Snap inward only at map edges.
    var r0 = r, c0 = c;
    if (r0 + 2 > ROWS) r0 = ROWS - 2;
    if (c0 + 2 > COLS) c0 = COLS - 2;
    if (!blockClear(s, r0, c0, 2, false)) {
      s.message = 'Need 2x2 clear grass.';
      return;
    }
    var newTile = TOOL_TILE[tool];
    if (s.money < cost) { s.message = 'Need $' + cost + '.'; return; }
    s.tiles[idx(r0, c0)] = newTile;
    s.tiles[idx(r0, c0 + 1)] = T_BLOCK;
    s.tiles[idx(r0 + 1, c0)] = T_BLOCK;
    s.tiles[idx(r0 + 1, c0 + 1)] = T_BLOCK;
    s.money -= cost;
    s.message = 'Built ' + TOOL_LABEL[tool] + ' (-$' + cost + ').';
  },

  _nextTurn: function(env, stats) {
    var s = env.state;
    s.year += 1;
    var net = stats.income - stats.expense;
    s.money += net;
    var bits = [(net >= 0 ? '+$' : '-$') + Math.abs(net), 'Pop ' + stats.pop];
    if (s.money < 0) {
      s.gameOver = true;
      s.message = 'BANKRUPT in ' + s.year + '!';
      env.vibrate && env.vibrate(200);
      return;
    }
    if (stats.pop >= 2000 && !s.won) {
      s.won = true;
      bits.push('METROPOLIS!');
    }
    s.message = s.year + ': ' + bits.join(', ');
  },

  _restart: function(env) {
    var s = env.state;
    s.tiles = [];
    for (var i = 0; i < ROWS * COLS; i++) s.tiles[i] = T_EMPTY;
    s.seed = Math.floor(Date.now() & 0x7fffffff);
    s.terrain = generateTerrain(s.seed);
    s.money = 2500;
    s.year = 1900;
    s.pop = 0;
    s.happiness = 50;
    s.tool = TOOL_ROAD;
    s.message = 'New city. Roads + bridges first.';
    s.gameOver = false;
    s.won = false;
    s.viewX = 6;
    s.viewY = 6;
  },

  destroy: function(env) {}
};
