// SimCity for Vibe OS — e-ink 600x800 — map-first layout (Option C)
// 24x24 cell world, 12x12 visible viewport at TILE=50 (600x600 map area).
// Single-line header + icon toolbar + tap-to-inspect popover. Drag map to pan.

var COLS = 24, ROWS = 24;
var VC = 12, VR = 12;
var TILE = 50;
var MAP_VW = VC * TILE, MAP_VH = VR * TILE;       // 600 x 600
var MAP_X = 0;                                     // full-width
var MAP_Y = 40;                                    // below thin header

var HEADER_H = 40;
var TOOLBAR_Y = 660, TOOLBAR_H = 80;
var STATUS_Y = 748;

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
var TOOL_LABEL = ['BULL', 'ROAD', 'RES', 'COM', 'IND', 'PARK', 'INFO'];
var TOOL_COST  = [10, 10, 200, 400, 320, 120, 0];
var TOOL_SIZE  = [1, 1, 2, 2, 2, 2, 0];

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

  // River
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

  // Mountains: 2 clusters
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
function zoneOrigin(s, r, c) {
  var v = s.tiles[idx(r, c)];
  if (v !== T_BLOCK) return { r: r, c: c };
  if (r > 0 && c > 0 && s.tiles[idx(r-1, c-1)] !== T_BLOCK && s.tiles[idx(r-1, c-1)] !== T_EMPTY) {
    var o = s.tiles[idx(r-1, c-1)];
    if (o === T_RES || o === T_COM || o === T_IND || o === T_PARK) return { r: r-1, c: c-1 };
  }
  if (r > 0 && s.tiles[idx(r-1, c)] >= T_RES && s.tiles[idx(r-1, c)] <= T_PARK) return { r: r-1, c: c };
  if (c > 0 && s.tiles[idx(r, c-1)] >= T_RES && s.tiles[idx(r, c-1)] <= T_PARK) return { r: r, c: c-1 };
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
      } else if (v === T_RES) {
        st.res++;
        if (adjRoadBlock(s, r, c, 2)) {
          st.activeRes++;
          var hasJobs = nearTypeBlock(s, r, c, 2, T_COM, 3) || nearTypeBlock(s, r, c, 2, T_IND, 3);
          var bonus = nearTypeBlock(s, r, c, 2, T_PARK, 2) ? 30 : 0;
          if (nearWaterBlock(s, r, c, 2)) bonus += 20;
          st.pop += hasJobs ? (240 + bonus) : 60;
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
    for (var dy = 0; dy < sz; dy += 4) {
      for (var dx = (dy % 8 === 0 ? 0 : 4); dx < sz; dx += 8) {
        ctx.fillRect(x + dx, y + dy, 2, 2);
      }
    }
  } else if (g === G_MOUNTAIN) {
    var p1x = x + 4,         p1y = y + sz - 4;
    var p2x = x + Math.floor(sz / 2), p2y = y + 6;
    var p3x = x + sz - 4,    p3y = y + sz - 4;
    ctx.fillPolygon([p1x, p1y, p2x, p2y, p3x, p3y]);
    ctx.setColor('#FFFFFF');
    var sx = p2x;
    ctx.fillPolygon([sx - 4, p2y + 8, sx, p2y + 2, sx + 4, p2y + 8]);
    ctx.setColor('#000000');
  } else {
    ctx.fillRect(x + Math.floor(sz / 2), y + Math.floor(sz / 2), 1, 1);
  }
}

function drawRoadTile(ctx, s, r, c, x, y, sz) {
  var onWater = s.terrain[idx(r, c)] === G_WATER;
  if (onWater) {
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

function drawHouse2(ctx, x, y, bsz, active) {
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

function drawCommercial2(ctx, x, y, bsz, active) {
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

function drawIndustrial2(ctx, x, y, bsz, active) {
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

function drawPark2(ctx, x, y, bsz) {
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

function drawViewport(ctx, s) {
  for (var vr = 0; vr < VR; vr++) {
    for (var vc = 0; vc < VC; vc++) {
      var mr = s.viewY + vr, mc = s.viewX + vc;
      var x = MAP_X + vc * TILE, y = MAP_Y + vr * TILE;
      drawTerrain(ctx, s, mr, mc, x, y, TILE);
    }
  }
  for (var vr2 = 0; vr2 < VR; vr2++) {
    for (var vc2 = 0; vc2 < VC; vc2++) {
      var mr2 = s.viewY + vr2, mc2 = s.viewX + vc2;
      var v = s.tiles[idx(mr2, mc2)];
      var x2 = MAP_X + vc2 * TILE, y2 = MAP_Y + vr2 * TILE;
      if (v === T_ROAD) drawRoadTile(ctx, s, mr2, mc2, x2, y2, TILE);
      else if (v === T_RES || v === T_COM || v === T_IND || v === T_PARK) {
        drawZone2(ctx, s, v, mr2, mc2, x2, y2, 2 * TILE);
      }
    }
  }
  ctx.setColor('#000000');
  ctx.setLineWidth(1);
  for (var gc = 0; gc <= VC; gc++) {
    ctx.drawLine(MAP_X + gc * TILE, MAP_Y, MAP_X + gc * TILE, MAP_Y + MAP_VH);
  }
  for (var gr = 0; gr <= VR; gr++) {
    ctx.drawLine(MAP_X, MAP_Y + gr * TILE, MAP_X + MAP_VW, MAP_Y + gr * TILE);
  }
  ctx.setLineWidth(2);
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

// ── New helpers for Option C layout ──

function signSym(v) {
  if (v > 0.2) return '+';
  if (v < -0.2) return '-';
  return '=';
}

function drawCompactHeader(ctx, env, stats) {
  var s = env.state;
  ctx.setColor('#000000');

  // Back chevron
  ctx.setFont(FONT.back);
  drawIcon(ctx, 'back', PAD, 8, 16, 22);
  env.hitZone(0, 0, 56, HEADER_H, 'back_btn');

  ctx.setFont(FONT.small);
  var ty = 10;

  var statsTxt = 'Y' + s.year + '  $' + s.money + '  Pop ' + stats.pop + '  Hap ' + stats.happiness + '%';
  var rciTxt = 'R' + signSym(stats.dR) + ' C' + signSym(stats.dC) + ' I' + signSym(stats.dI);
  var toolTxt = 'TOOL: ' + TOOL_LABEL[s.tool];
  if (TOOL_COST[s.tool] > 0) toolTxt += ' $' + TOOL_COST[s.tool];
  if (s.autoTick) toolTxt = 'AUTO  ' + toolTxt;

  var sm = ctx.measureText(statsTxt);
  var rm = ctx.measureText(rciTxt);
  var tm = ctx.measureText(toolTxt);

  var statsX = 44;
  ctx.fillText(statsTxt, statsX, ty);
  var toolX = env.w - PAD - tm.width;
  ctx.fillText(toolTxt, toolX, ty);
  var rciLeft = statsX + sm.width + 12;
  var rciRight = toolX - 12;
  var rciX = Math.max(rciLeft, rciLeft + Math.floor((rciRight - rciLeft - rm.width) / 2));
  ctx.fillText(rciTxt, rciX, ty);

  // Rule separator
  ctx.fillRect(0, HEADER_H - 2, env.w, 2);
}

function drawToolbar(ctx, env, s) {
  var palY = TOOLBAR_Y, palH = TOOLBAR_H;
  var nextYearW = 140;
  var nextYearX = env.w - PAD - nextYearW;
  var toolGap = 4;
  var toolsRegionW = nextYearX - PAD - GAP;
  var toolW = Math.floor((toolsRegionW - (N_TOOLS - 1) * toolGap) / N_TOOLS);
  var palX = PAD;

  for (var i = 0; i < N_TOOLS; i++) {
    var bx = palX + i * (toolW + toolGap);
    var selected = (s.tool === i);
    var isPressed = pressing(env, bx, palY, toolW, palH);
    var inv = selected !== isPressed;
    if (inv) {
      ctx.setColor('#000000'); ctx.fillRect(bx, palY, toolW, palH);
    } else {
      ctx.setColor('#FFFFFF'); ctx.fillRect(bx, palY, toolW, palH);
      ctx.setColor('#000000'); ctx.strokeRect(bx, palY, toolW, palH);
    }
    var glyphSz = Math.min(toolW - 12, palH - 12);
    drawToolGlyph(ctx, i,
      bx + Math.floor((toolW - glyphSz) / 2),
      palY + Math.floor((palH - glyphSz) / 2),
      glyphSz, inv);
    env.hitZone(bx, palY, toolW, palH, 'tool_' + i);
  }

  // NEXT YEAR: split top advance + bottom auto toggle
  ctx.setColor('#000000');
  var advanceH = Math.floor(palH * 0.66);
  var autoH = palH - advanceH;

  drawButton(ctx, env, s.gameOver ? 'RESTART' : 'NEXT YR',
    nextYearX, palY, nextYearW, advanceH, 'nextyear', { filled: !s.gameOver });

  var autoY = palY + advanceH;
  var autoPressed = pressing(env, nextYearX, autoY, nextYearW, autoH);
  var autoInv = s.autoTick !== autoPressed;
  if (autoInv) {
    ctx.setColor('#000000'); ctx.fillRect(nextYearX, autoY, nextYearW, autoH);
    ctx.setColor('#FFFFFF');
  } else {
    ctx.setColor('#FFFFFF'); ctx.fillRect(nextYearX, autoY, nextYearW, autoH);
    ctx.setColor('#000000'); ctx.strokeRect(nextYearX, autoY, nextYearW, autoH);
  }
  ctx.setFont(FONT.small);
  var autoLabel = 'AUTO ' + (s.autoTick ? 'ON' : 'OFF');
  var am = ctx.measureText(autoLabel);
  ctx.fillText(autoLabel,
    nextYearX + Math.floor((nextYearW - am.width) / 2),
    autoY + Math.floor((autoH - am.height) / 2));
  ctx.setColor('#000000');
  env.hitZone(nextYearX, autoY, nextYearW, autoH, 'auto_toggle');
}

function drawStatusStrip(ctx, env, stats) {
  var s = env.state;
  ctx.setFont(FONT.small);
  ctx.setColor('#000000');
  var netN = stats.income - stats.expense;
  var netStr = (netN >= 0 ? '+$' : '-$') + Math.abs(netN) + '/yr';
  ctx.fillText('Net ' + netStr + '   Jobs ' + stats.jobs, PAD, STATUS_Y + 4);
  var msg = s.message || '';
  var msgT = truncateText(ctx, msg, env.w - PAD * 2);
  ctx.fillText(msgT, PAD, STATUS_Y + 26);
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
  var hdr = '(' + o.r + ',' + o.c + ')';
  if (ov === T_RES) {
    var hasRoad = adjRoadBlock(s, o.r, o.c, 2);
    var hasJobs = nearTypeBlock(s, o.r, o.c, 2, T_COM, 3) || nearTypeBlock(s, o.r, o.c, 2, T_IND, 3);
    var hasPark = nearTypeBlock(s, o.r, o.c, 2, T_PARK, 2);
    var hasWater = nearWaterBlock(s, o.r, o.c, 2);
    var lines = ['Active: ' + (hasRoad ? 'YES' : 'NO')];
    if (!hasRoad) lines.push('Needs adjacent road.');
    else {
      var pop = hasJobs ? (240 + (hasPark ? 30 : 0) + (hasWater ? 20 : 0)) : 60;
      lines.push('Population: ' + pop);
      if (!hasJobs) lines.push('No jobs within 3 (+180 if any).');
      if (hasPark) lines.push('+30 park bonus.');
      if (hasWater) lines.push('+20 riverside.');
    }
    return { title: 'Residential ' + hdr, lines: lines };
  }
  if (ov === T_COM) {
    var hasRoad2 = adjRoadBlock(s, o.r, o.c, 2);
    var hasRes = nearTypeBlock(s, o.r, o.c, 2, T_RES, 3);
    var active2 = hasRoad2 && hasRes;
    var lines2 = ['Active: ' + (active2 ? 'YES' : 'NO')];
    if (!hasRoad2) lines2.push('Needs adjacent road.');
    if (!hasRes)   lines2.push('Needs RES within 3.');
    if (active2) { lines2.push('Income: $32/yr'); lines2.push('Jobs: 80'); }
    return { title: 'Commercial ' + hdr, lines: lines2 };
  }
  if (ov === T_IND) {
    var hasRoad3 = adjRoadBlock(s, o.r, o.c, 2);
    var lines3 = ['Active: ' + (hasRoad3 ? 'YES' : 'NO')];
    if (!hasRoad3) lines3.push('Needs adjacent road.');
    if (hasRoad3) { lines3.push('Income: $20/yr'); lines3.push('Jobs: 120');
                    lines3.push('Pollution: -3 hap'); }
    return { title: 'Industrial ' + hdr, lines: lines3 };
  }
  if (ov === T_PARK) {
    return { title: 'Park ' + hdr,
             lines: ['+4 happiness each', 'Upkeep: $1/yr', 'Boosts adjacent RES.'] };
  }
  return { title: 'Tile', lines: ['Unknown.'] };
}

function drawInspectorPopover(ctx, env, s) {
  var ins = s.inspect;
  if (!ins) return;
  var info = inspectInfo(s, ins.r, ins.c);
  if (!info) return;

  var pw = 320, ph = 180;
  var px = Math.floor((env.w - pw) / 2);
  var py = MAP_Y + Math.floor((MAP_VH - ph) / 2);

  ctx.setColor('#FFFFFF');
  ctx.fillRect(px, py, pw, ph);
  ctx.setColor('#000000');
  ctx.setLineWidth(3);
  ctx.strokeRect(px, py, pw, ph);
  ctx.setLineWidth(1);

  // Close X
  var xz = 36;
  drawIcon(ctx, 'close', px + pw - xz, py + 4, xz - 4, xz - 4);
  env.hitZone(px + pw - xz, py, xz, xz, 'inspect_close');

  // Title
  ctx.setFont(FONT.body);
  ctx.fillText(info.title, px + 14, py + 12);

  // Lines
  ctx.setFont(FONT.body);
  var ly = py + 46;
  for (var i = 0; i < info.lines.length; i++) {
    var lt = truncateText(ctx, info.lines[i], pw - 28);
    ctx.fillText(lt, px + 14, ly);
    ly += 22;
  }

  // Footer hint
  ctx.setFont(FONT.small);
  var hint = 'Tap a tile or X to close.';
  ctx.fillText(hint, px + 14, py + ph - 22);
}

// Drag-to-pan. Maintains pan anchor in scratch (resets when drag ends).
function handlePan(env, s) {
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
      seed: 0,
      money: 2500,
      year: 1900,
      pop: 0,
      happiness: 50,
      tool: TOOL_ROAD,
      message: 'Roads + bridges first, then 2x2 zones. Drag map to pan.',
      gameOver: false,
      won: false,
      viewX: 6,
      viewY: 6,
      autoTick: false,
      lastAutoTick: 0,
      inspect: null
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
    var s = env.state;

    // Inspector takes Escape; otherwise default back behavior
    if (env.input.key === 'Escape') {
      if (s.inspect) {
        s.inspect = null;
      } else {
        env.back();
        return;
      }
    }
    if (env.input.hit === 'back_btn') { env.back(); return; }

    ctx.clear('#FFFFFF');
    ctx.setColor('#000000');

    var stats = computeStats(s);
    s.pop = stats.pop;
    s.happiness = stats.happiness;

    s.viewX = clamp(s.viewX, 0, COLS - VC);
    s.viewY = clamp(s.viewY, 0, ROWS - VR);

    drawCompactHeader(ctx, env, stats);
    drawViewport(ctx, s);
    if (!s.gameOver) env.hitZone(MAP_X, MAP_Y, MAP_VW, MAP_VH, 'map');
    drawToolbar(ctx, env, s);
    drawStatusStrip(ctx, env, stats);

    if (s.inspect) drawInspectorPopover(ctx, env, s);

    // ── Input ──
    handlePan(env, s);

    var hit = env.input.hit;
    if (hit) {
      if (hit === 'inspect_close') {
        s.inspect = null;
      } else if (hit === 'nextyear') {
        if (s.gameOver) this._restart(env);
        else this._nextTurn(env, stats);
      } else if (hit === 'auto_toggle') {
        s.autoTick = !s.autoTick;
        s.lastAutoTick = env.system.time;
        s.message = 'Auto-tick ' + (s.autoTick ? 'ON (2s/turn)' : 'OFF') + '.';
      } else if (hit.indexOf('tool_') === 0) {
        s.tool = parseInt(hit.slice(5));
        if (s.tool !== TOOL_INSPECT) s.inspect = null;
        s.message = TOOL_LABEL[s.tool] +
          (TOOL_COST[s.tool] > 0 ? ' ($' + TOOL_COST[s.tool] + ')' :
           s.tool === TOOL_INSPECT ? ' — tap a tile to inspect.' : '');
      } else if (hit === 'map') {
        var c3 = Math.floor((env.input.touch.x - MAP_X) / TILE);
        var r3 = Math.floor((env.input.touch.y - MAP_Y) / TILE);
        if (r3 >= 0 && r3 < VR && c3 >= 0 && c3 < VC) {
          var rr = s.viewY + r3, cc = s.viewX + c3;
          if (s.tool === TOOL_INSPECT) {
            s.inspect = { r: rr, c: cc };
          } else {
            this._placeTile(env, rr, cc);
          }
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
    else if (k === '7') { s.tool = 6; s.message = 'INFO — tap a tile.'; }
    else if (k === 'ArrowUp')    s.viewY = clamp(s.viewY - 2, 0, ROWS - VR);
    else if (k === 'ArrowDown')  s.viewY = clamp(s.viewY + 2, 0, ROWS - VR);
    else if (k === 'ArrowLeft')  s.viewX = clamp(s.viewX - 2, 0, COLS - VC);
    else if (k === 'ArrowRight') s.viewX = clamp(s.viewX + 2, 0, COLS - VC);
    else if (k === 'a' || k === 'A') {
      s.autoTick = !s.autoTick;
      s.lastAutoTick = env.system.time;
      s.message = 'Auto-tick ' + (s.autoTick ? 'ON' : 'OFF') + '.';
    }
    else if (k === 'Enter' || k === ' ') {
      if (s.gameOver) this._restart(env);
      else this._nextTurn(env, stats);
    }

    // ── Auto-tick ──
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

  _placeTile: function(env, r, c) {
    var s = env.state;
    if (s.gameOver) return;
    var tool = s.tool;
    var cost = TOOL_COST[tool];

    if (tool === TOOL_BULLDOZE) {
      var v = s.tiles[idx(r, c)];
      if (v === T_EMPTY) { s.message = 'Nothing to bulldoze.'; return; }
      if (s.money < cost){ s.message = 'Need $' + cost + '.'; return; }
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
      s.autoTick = false;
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
    s.autoTick = false;
    s.inspect = null;
  },

  destroy: function(env) {}
};
