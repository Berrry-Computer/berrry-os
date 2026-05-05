// SimCity for Vibe OS — e-ink 600x800
// 24x24 tile map with 12x12 viewport. Pan with arrows or mini-map.

var COLS = 24, ROWS = 24;          // full map
var VC = 12, VR = 12;              // viewport tiles
var TILE = 48;                     // viewport tile size
var MAP_VW = VC * TILE, MAP_VH = VR * TILE;  // 576x576
var MAP_X = Math.floor((600 - MAP_VW) / 2);  // 12
var MAP_Y = 100;

var T_EMPTY = 0, T_ROAD = 1, T_RES = 2, T_COM = 3, T_IND = 4, T_PARK = 5;

var TOOL_BULLDOZE = 0, TOOL_ROAD = 1, TOOL_RES = 2,
    TOOL_COM = 3, TOOL_IND = 4, TOOL_PARK = 5;

var TOOL_TILE  = [-1, T_ROAD, T_RES, T_COM, T_IND, T_PARK];
var TOOL_LABEL = ['BULL', 'ROAD', 'RES', 'COM', 'IND', 'PARK'];
var TOOL_COST  = [5, 10, 50, 100, 80, 30];

function idx(r, c) { return r * COLS + c; }

function adjRoad(t, r, c) {
  if (r > 0      && t[idx(r-1, c)] === T_ROAD) return true;
  if (r < ROWS-1 && t[idx(r+1, c)] === T_ROAD) return true;
  if (c > 0      && t[idx(r, c-1)] === T_ROAD) return true;
  if (c < COLS-1 && t[idx(r, c+1)] === T_ROAD) return true;
  return false;
}

function nearType(t, r, c, type, radius) {
  for (var dr = -radius; dr <= radius; dr++) {
    for (var dc = -radius; dc <= radius; dc++) {
      if (dr === 0 && dc === 0) continue;
      var nr = r + dr, nc = c + dc;
      if (nr >= 0 && nr < ROWS && nc >= 0 && nc < COLS && t[idx(nr, nc)] === type) return true;
    }
  }
  return false;
}

function nearPark(t, r, c) {
  for (var dr = -2; dr <= 2; dr++) {
    for (var dc = -2; dc <= 2; dc++) {
      var nr = r + dr, nc = c + dc;
      if (nr >= 0 && nr < ROWS && nc >= 0 && nc < COLS && t[idx(nr, nc)] === T_PARK) return true;
    }
  }
  return false;
}

function clamp(v, lo, hi) { return v < lo ? lo : (v > hi ? hi : v); }

function computeStats(s) {
  var t = s.tiles;
  var st = { pop: 0, income: 0, expense: 0, jobs: 0, parks: 0,
             roads: 0, res: 0, com: 0, ind: 0, polluted: 0,
             activeRes: 0, activeCom: 0, activeInd: 0 };
  for (var r = 0; r < ROWS; r++) {
    for (var c = 0; c < COLS; c++) {
      var v = t[idx(r, c)];
      if (v === T_ROAD)      { st.roads++; st.expense += 1; }
      else if (v === T_RES) {
        st.res++;
        if (adjRoad(t, r, c)) {
          st.activeRes++;
          var hasJobs = nearType(t, r, c, T_COM, 3) || nearType(t, r, c, T_IND, 3);
          var bonus = nearPark(t, r, c) ? 30 : 0;
          st.pop += hasJobs ? (60 + bonus) : 15;
        }
      }
      else if (v === T_COM) {
        st.com++;
        if (adjRoad(t, r, c) && nearType(t, r, c, T_RES, 3)) {
          st.activeCom++; st.income += 8; st.jobs += 20;
        }
      }
      else if (v === T_IND) {
        st.ind++;
        if (adjRoad(t, r, c)) {
          st.activeInd++; st.income += 5; st.jobs += 30; st.polluted++;
        }
      }
      else if (v === T_PARK) { st.parks++; st.expense += 1; }
    }
  }
  st.income += Math.floor(st.pop / 20);
  var hap = 50 + st.parks * 4 - st.polluted * 3;
  if (st.activeRes > 0) hap += Math.floor((st.jobs - st.pop) / 20);
  st.happiness = clamp(hap, 0, 100);

  // Demand model
  if (st.activeRes === 0 && st.activeCom === 0 && st.activeInd === 0) {
    st.dR = 1; st.dC = 0.3; st.dI = 0.5;
  } else {
    var targetR = st.jobs * 1.2;
    st.dR = clamp((targetR - st.pop) / Math.max(40, st.pop + 40), -1, 1);
    var targetC = st.pop / 25;
    st.dC = clamp((targetC - st.activeCom) / Math.max(2, st.activeCom + 2), -1, 1);
    var targetI = Math.max(2, st.pop / 35);
    st.dI = clamp((targetI - st.activeInd) / Math.max(2, st.activeInd + 2), -1, 1);
  }
  return st;
}

function isActive(t, type, r, c) {
  if (type === T_RES) return adjRoad(t, r, c);
  if (type === T_COM) return adjRoad(t, r, c) && nearType(t, r, c, T_RES, 3);
  if (type === T_IND) return adjRoad(t, r, c);
  return true;
}

// ── Tile drawing ──
function drawRoadTile(ctx, t, r, c, x, y, sz) {
  ctx.setColor('#000000');
  ctx.fillRect(x, y, sz, sz);
  ctx.setColor('#FFFFFF');
  var cx = x + Math.floor(sz / 2), cy = y + Math.floor(sz / 2);
  ctx.fillRect(cx - 1, cy - 1, 3, 3);
  if (r > 0      && t[idx(r-1, c)] === T_ROAD) ctx.fillRect(cx - 1, y, 2, cy - y);
  else                                         ctx.fillRect(cx - 1, cy - 6, 2, 4);
  if (r < ROWS-1 && t[idx(r+1, c)] === T_ROAD) ctx.fillRect(cx - 1, cy, 2, sz - (cy - y));
  else                                         ctx.fillRect(cx - 1, cy + 2, 2, 4);
  if (c > 0      && t[idx(r, c-1)] === T_ROAD) ctx.fillRect(x, cy - 1, cx - x, 2);
  else                                         ctx.fillRect(cx - 6, cy - 1, 4, 2);
  if (c < COLS-1 && t[idx(r, c+1)] === T_ROAD) ctx.fillRect(cx, cy - 1, sz - (cx - x), 2);
  else                                         ctx.fillRect(cx + 2, cy - 1, 4, 2);
  ctx.setColor('#000000');
}

function drawHouse(ctx, x, y, sz, active) {
  var pad = 6;
  var bx = x + pad, by = y + pad + 4;
  var bw = sz - pad * 2, bh = sz - pad * 2 - 4;
  var roofH = Math.floor(bh * 0.4);
  var bodyY = by + roofH;
  ctx.fillPolygon([bx - 2, bodyY, bx + Math.floor(bw / 2), by, bx + bw + 2, bodyY]);
  if (active) {
    ctx.fillRect(bx, bodyY, bw, bh - roofH);
    ctx.setColor('#FFFFFF');
    var dw = 6, dh = 10;
    ctx.fillRect(bx + Math.floor(bw / 2) - Math.floor(dw / 2), by + bh - dh, dw, dh);
    ctx.fillRect(bx + 3, bodyY + 4, 5, 5);
    ctx.fillRect(bx + bw - 8, bodyY + 4, 5, 5);
    ctx.setColor('#000000');
  } else {
    ctx.strokeRect(bx, bodyY, bw, bh - roofH);
  }
}

function drawCommercial(ctx, x, y, sz, active) {
  var pad = 5;
  var bx = x + pad, by = y + pad;
  var bw = sz - pad * 2, bh = sz - pad * 2;
  if (active) {
    ctx.fillRect(bx, by, bw, bh);
    ctx.setColor('#FFFFFF');
    var ws = 4, gap = 3;
    for (var wy = by + 4; wy + ws <= by + bh - 4; wy += ws + gap) {
      for (var wx = bx + 4; wx + ws <= bx + bw - 4; wx += ws + gap) {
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

function drawIndustrial(ctx, x, y, sz, active) {
  var pad = 5;
  var bx = x + pad, by = y + pad;
  var bw = sz - pad * 2, bh = sz - pad * 2;
  var roofY = by + Math.floor(bh * 0.45);
  if (active) ctx.fillRect(bx, roofY, bw, bh - (roofY - by));
  else        ctx.strokeRect(bx, roofY, bw, bh - (roofY - by));
  var st = 8;
  var stX = bx + bw - st - 4;
  ctx.fillRect(stX, by + 4, st, roofY - by - 4);
  if (active) {
    ctx.fillCircle(stX + Math.floor(st / 2) + 2, by + 4, 4);
    ctx.fillCircle(stX - 2, by + 2, 3);
  }
  if (!active) ctx.fillRect(bx, roofY - 2, bw, 2);
}

function drawPark(ctx, x, y, sz) {
  var cx = x + Math.floor(sz / 2);
  var cy = y + Math.floor(sz / 2);
  ctx.fillCircle(cx, cy - 6, 10);
  ctx.fillCircle(cx - 9, cy - 2, 7);
  ctx.fillCircle(cx + 9, cy - 2, 7);
  ctx.fillRect(cx - 2, cy + 4, 4, 12);
  ctx.fillRect(x + 6, y + sz - 6, 2, 2);
  ctx.fillRect(x + sz - 8, y + sz - 6, 2, 2);
}

function drawTile(ctx, t, r, c, x, y, sz) {
  ctx.setColor('#FFFFFF');
  ctx.fillRect(x, y, sz, sz);
  ctx.setColor('#000000');
  var v = t[idx(r, c)];
  if (v === T_EMPTY)      ctx.fillRect(x + Math.floor(sz / 2), y + Math.floor(sz / 2), 1, 1);
  else if (v === T_ROAD)  drawRoadTile(ctx, t, r, c, x, y, sz);
  else if (v === T_RES)   drawHouse(ctx, x, y, sz, isActive(t, T_RES, r, c));
  else if (v === T_COM)   drawCommercial(ctx, x, y, sz, isActive(t, T_COM, r, c));
  else if (v === T_IND)   drawIndustrial(ctx, x, y, sz, isActive(t, T_IND, r, c));
  else if (v === T_PARK)  drawPark(ctx, x, y, sz);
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
  } else if (tool === TOOL_RES)  drawHouse(ctx, x, y, sz, true);
  else if (tool === TOOL_COM)    drawCommercial(ctx, x, y, sz, true);
  else if (tool === TOOL_IND)    drawIndustrial(ctx, x, y, sz, true);
  else if (tool === TOOL_PARK)   drawPark(ctx, x, y, sz);
}

// ── Demand bar ──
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

// ── Mini-map ──
function drawMiniMap(ctx, env, s, x, y, sz) {
  var px = Math.floor(sz / COLS);
  if (px < 1) px = 1;
  var actualSz = px * COLS;
  ctx.setColor('#FFFFFF');
  ctx.fillRect(x, y, actualSz, actualSz);
  ctx.setColor('#000000');
  for (var r = 0; r < ROWS; r++) {
    for (var c = 0; c < COLS; c++) {
      var v = s.tiles[idx(r, c)];
      if (v === T_EMPTY) continue;
      ctx.fillRect(x + c * px, y + r * px, px, px);
    }
  }
  ctx.setLineWidth(1);
  ctx.strokeRect(x, y, actualSz, actualSz);
  var vx = x + s.viewX * px;
  var vy = y + s.viewY * px;
  var vw = VC * px, vh = VR * px;
  ctx.setLineWidth(2);
  ctx.strokeRect(vx, vy, vw, vh);
  ctx.setLineWidth(1);
  env.hitZone(x, y, actualSz, actualSz, 'minimap');
  return actualSz;
}

module.exports = {
  name: 'app.simcity',
  params: {},

  init: function(env) {
    initState(env, {
      tiles: null,
      money: 1500,
      year: 1900,
      pop: 0,
      happiness: 50,
      tool: TOOL_ROAD,
      message: 'Roads first, then zones. Arrows pan map.',
      gameOver: false,
      won: false,
      viewX: 6,
      viewY: 6
    });
    if (!env.state.tiles || env.state.tiles.length !== ROWS * COLS) {
      env.state.tiles = [];
      for (var i = 0; i < ROWS * COLS; i++) env.state.tiles[i] = T_EMPTY;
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
    for (var vr = 0; vr < VR; vr++) {
      for (var vc = 0; vc < VC; vc++) {
        var mr = s.viewY + vr;
        var mc = s.viewX + vc;
        drawTile(ctx, s.tiles, mr, mc,
                 MAP_X + vc * TILE, MAP_Y + vr * TILE, TILE);
      }
    }
    ctx.setColor('#000000');
    ctx.setLineWidth(1);
    for (var c2 = 0; c2 <= VC; c2++) {
      ctx.drawLine(MAP_X + c2 * TILE, MAP_Y, MAP_X + c2 * TILE, MAP_Y + MAP_VH);
    }
    for (var r2 = 0; r2 <= VR; r2++) {
      ctx.drawLine(MAP_X, MAP_Y + r2 * TILE, MAP_X + MAP_VW, MAP_Y + r2 * TILE);
    }
    ctx.setLineWidth(2);
    ctx.strokeRect(MAP_X - 1, MAP_Y - 1, MAP_VW + 2, MAP_VH + 2);
    ctx.setLineWidth(1);

    if (!s.gameOver) env.hitZone(MAP_X, MAP_Y, MAP_VW, MAP_VH, 'map');

    // Tool palette
    var palY = 680, palH = 60;
    var nT = TOOL_LABEL.length;
    var toolW = 92, toolGap = 6;
    var totalW = nT * toolW + (nT - 1) * toolGap;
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
      drawToolGlyph(ctx, i, bx + 4, palY + 4, 36, inv);
      ctx.setColor(inv ? '#FFFFFF' : '#000000');
      ctx.setFont(FONT.small);
      ctx.fillText(TOOL_LABEL[i], bx + 44, palY + 12);
      ctx.fillText('$' + TOOL_COST[i], bx + 44, palY + 36);
      env.hitZone(bx, palY, toolW, palH, 'tool_' + i);
      ctx.setColor('#000000');
    }

    // Bottom strip: mini-map | message | NEXT YEAR
    var botY = 744;
    var botH = H - botY - 4;
    var miniSz = 48;
    var miniX = PAD;
    var miniY = botY + Math.floor((botH - miniSz) / 2);
    drawMiniMap(ctx, env, s, miniX, miniY, miniSz);

    ctx.setFont(FONT.small);
    var net = stats.income - stats.expense;
    var netStr = (net >= 0 ? '+$' : '-$') + Math.abs(net) + '/yr';
    var infoX = miniX + 48 + GAP + 4;
    var btnW = 130;
    var maxMsgW = W - PAD - infoX - btnW - GAP;
    ctx.fillText('Net ' + netStr + '  Jobs ' + stats.jobs, infoX, botY + 4);
    var msg = s.message || '';
    var msgT = truncateText(ctx, msg, maxMsgW);
    ctx.fillText(msgT, infoX, botY + 24);

    drawButton(ctx, env, s.gameOver ? 'RESTART' : 'NEXT YEAR',
      W - PAD - btnW, botY, btnW, botH - 4, 'nextyear', { filled: !s.gameOver });

    // ── Input ──
    var hit = env.input.hit;
    if (hit) {
      if (hit === 'nextyear') {
        if (s.gameOver) this._restart(env);
        else this._nextTurn(env, stats);
      } else if (hit.indexOf('tool_') === 0) {
        s.tool = parseInt(hit.slice(5));
        s.message = TOOL_LABEL[s.tool] + ' ($' + TOOL_COST[s.tool] + ')';
      } else if (hit === 'minimap') {
        var px = Math.floor(48 / COLS); if (px < 1) px = 1;
        var tx = env.input.touch.x - miniX;
        var ty = env.input.touch.y - miniY;
        var tc = Math.floor(tx / px) - Math.floor(VC / 2);
        var tr = Math.floor(ty / px) - Math.floor(VR / 2);
        s.viewX = clamp(tc, 0, COLS - VC);
        s.viewY = clamp(tr, 0, ROWS - VR);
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
    else if (k === 'ArrowUp')    s.viewY = clamp(s.viewY - 1, 0, ROWS - VR);
    else if (k === 'ArrowDown')  s.viewY = clamp(s.viewY + 1, 0, ROWS - VR);
    else if (k === 'ArrowLeft')  s.viewX = clamp(s.viewX - 1, 0, COLS - VC);
    else if (k === 'ArrowRight') s.viewX = clamp(s.viewX + 1, 0, COLS - VC);
    else if (k === 'Enter' || k === ' ') {
      if (s.gameOver) this._restart(env);
      else this._nextTurn(env, stats);
    }
  },

  _placeTile: function(env, r, c) {
    var s = env.state;
    if (s.gameOver) return;
    var current = s.tiles[idx(r, c)];
    var tool = s.tool;
    var cost = TOOL_COST[tool];

    if (tool === TOOL_BULLDOZE) {
      if (current === T_EMPTY) { s.message = 'Nothing to bulldoze.'; return; }
      if (s.money < cost)      { s.message = 'Need $' + cost + '.'; return; }
      s.tiles[idx(r, c)] = T_EMPTY;
      s.money -= cost;
      s.message = 'Bulldozed.';
      return;
    }
    var newTile = TOOL_TILE[tool];
    if (current === newTile)   { s.message = 'Already that.'; return; }
    if (current !== T_EMPTY)   { s.message = 'Bulldoze first.'; return; }
    if (s.money < cost)        { s.message = 'Need $' + cost + '.'; return; }
    s.tiles[idx(r, c)] = newTile;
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
    if (stats.pop >= 1000 && !s.won) {
      s.won = true;
      bits.push('METROPOLIS!');
    }
    s.message = s.year + ': ' + bits.join(', ');
  },

  _restart: function(env) {
    var s = env.state;
    s.tiles = [];
    for (var i = 0; i < ROWS * COLS; i++) s.tiles[i] = T_EMPTY;
    s.money = 1500;
    s.year = 1900;
    s.pop = 0;
    s.happiness = 50;
    s.tool = TOOL_ROAD;
    s.message = 'New city. Roads first.';
    s.gameOver = false;
    s.won = false;
    s.viewX = 6;
    s.viewY = 6;
  },

  destroy: function(env) {}
};
