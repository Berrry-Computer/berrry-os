// SimCity for Vibe OS — e-ink 600x800
// Tile-based city builder. Place roads + zones, advance turns to grow.

var COLS = 12, ROWS = 12, TILE = 48;
var MAP_W = COLS * TILE, MAP_H = ROWS * TILE;
var MAP_X = Math.floor((600 - MAP_W) / 2);  // 12
var MAP_Y = 80;

var T_EMPTY = 0;
var T_ROAD  = 1;
var T_RES   = 2;
var T_COM   = 3;
var T_IND   = 4;
var T_PARK  = 5;

var TOOL_BULLDOZE = 0;
var TOOL_ROAD     = 1;
var TOOL_RES      = 2;
var TOOL_COM      = 3;
var TOOL_IND      = 4;
var TOOL_PARK     = 5;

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

function computeStats(s) {
  var t = s.tiles;
  var stats = { pop: 0, income: 0, expense: 0, jobs: 0, parks: 0,
                roads: 0, res: 0, com: 0, ind: 0, polluted: 0,
                activeRes: 0, activeCom: 0, activeInd: 0 };
  for (var r = 0; r < ROWS; r++) {
    for (var c = 0; c < COLS; c++) {
      var v = t[idx(r, c)];
      if (v === T_ROAD) { stats.roads++; stats.expense += 1; }
      else if (v === T_RES) {
        stats.res++;
        if (adjRoad(t, r, c)) {
          stats.activeRes++;
          var hasJobs = nearType(t, r, c, T_COM, 3) || nearType(t, r, c, T_IND, 3);
          var bonus = nearPark(t, r, c) ? 30 : 0;
          stats.pop += hasJobs ? (60 + bonus) : 15;
        }
      }
      else if (v === T_COM) {
        stats.com++;
        if (adjRoad(t, r, c) && nearType(t, r, c, T_RES, 3)) {
          stats.activeCom++;
          stats.income += 8; stats.jobs += 20;
        }
      }
      else if (v === T_IND) {
        stats.ind++;
        if (adjRoad(t, r, c)) {
          stats.activeInd++;
          stats.income += 5; stats.jobs += 30; stats.polluted++;
        }
      }
      else if (v === T_PARK) { stats.parks++; stats.expense += 1; }
    }
  }
  // Tax revenue scales with population
  stats.income += Math.floor(stats.pop / 20);
  var hap = 50 + stats.parks * 4 - stats.polluted * 3;
  if (stats.activeRes > 0) hap += Math.floor((stats.jobs - stats.pop) / 20);
  if (hap > 100) hap = 100;
  if (hap < 0) hap = 0;
  stats.happiness = hap;
  return stats;
}

function isActive(t, type, r, c) {
  if (type === T_RES) return adjRoad(t, r, c);
  if (type === T_COM) return adjRoad(t, r, c) && nearType(t, r, c, T_RES, 3);
  if (type === T_IND) return adjRoad(t, r, c);
  return true;
}

function drawRoadTile(ctx, t, r, c, x, y, sz) {
  ctx.setColor('#000000');
  ctx.fillRect(x, y, sz, sz);
  // Connect: white dashed lines toward each neighboring road
  ctx.setColor('#FFFFFF');
  var cx = x + Math.floor(sz / 2), cy = y + Math.floor(sz / 2);
  var w = 4;
  // Always draw center crossroad block
  ctx.fillRect(cx - 1, cy - 1, 3, 3);
  // Up
  if (r > 0      && t[idx(r-1, c)] === T_ROAD) ctx.fillRect(cx - 1, y, 2, cy - y);
  else                                         ctx.fillRect(cx - 1, cy - 6, 2, 4);
  // Down
  if (r < ROWS-1 && t[idx(r+1, c)] === T_ROAD) ctx.fillRect(cx - 1, cy, 2, sz - (cy - y));
  else                                         ctx.fillRect(cx - 1, cy + 2, 2, 4);
  // Left
  if (c > 0      && t[idx(r, c-1)] === T_ROAD) ctx.fillRect(x, cy - 1, cx - x, 2);
  else                                         ctx.fillRect(cx - 6, cy - 1, 4, 2);
  // Right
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
  // Roof triangle (filled)
  ctx.fillPolygon([
    bx - 2, bodyY,
    bx + Math.floor(bw / 2), by,
    bx + bw + 2, bodyY
  ]);
  // Body
  if (active) {
    ctx.fillRect(bx, bodyY, bw, bh - roofH);
    // Door (white)
    ctx.setColor('#FFFFFF');
    var dw = 6, dh = 10;
    ctx.fillRect(bx + Math.floor(bw / 2) - Math.floor(dw / 2), by + bh - dh, dw, dh);
    // Window (white)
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
    // Window grid (white)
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
    // Empty tower silhouette: vertical lines
    ctx.drawLine(bx + Math.floor(bw / 3), by, bx + Math.floor(bw / 3), by + bh);
    ctx.drawLine(bx + Math.floor(2 * bw / 3), by, bx + Math.floor(2 * bw / 3), by + bh);
  }
}

function drawIndustrial(ctx, x, y, sz, active) {
  var pad = 5;
  var bx = x + pad, by = y + pad;
  var bw = sz - pad * 2, bh = sz - pad * 2;
  var roofY = by + Math.floor(bh * 0.45);
  // Lower body
  if (active) ctx.fillRect(bx, roofY, bw, bh - (roofY - by));
  else        ctx.strokeRect(bx, roofY, bw, bh - (roofY - by));
  // Smokestack (always outlined)
  var st = 8;
  var stX = bx + bw - st - 4;
  ctx.fillRect(stX, by + 4, st, roofY - by - 4);
  // Smoke puff (only when active)
  if (active) {
    ctx.fillCircle(stX + Math.floor(st / 2) + 2, by + 4, 4);
    ctx.fillCircle(stX - 2, by + 2, 3);
  }
  // Sawtooth roof outline on the body when inactive
  if (!active) {
    ctx.fillRect(bx, roofY - 2, bw, 2);
  }
}

function drawPark(ctx, x, y, sz) {
  var cx = x + Math.floor(sz / 2);
  var cy = y + Math.floor(sz / 2);
  // Tree foliage — three overlapping circles
  ctx.fillCircle(cx, cy - 6, 10);
  ctx.fillCircle(cx - 9, cy - 2, 7);
  ctx.fillCircle(cx + 9, cy - 2, 7);
  // Trunk
  ctx.fillRect(cx - 2, cy + 4, 4, 12);
  // Grass dots
  ctx.fillRect(x + 6, y + sz - 6, 2, 2);
  ctx.fillRect(x + sz - 8, y + sz - 6, 2, 2);
}

function drawTile(ctx, t, r, c, x, y, sz) {
  ctx.setColor('#FFFFFF');
  ctx.fillRect(x, y, sz, sz);
  ctx.setColor('#000000');
  var v = t[idx(r, c)];
  if (v === T_EMPTY) {
    // tiny center dot (graph paper feel)
    ctx.fillRect(x + Math.floor(sz / 2), y + Math.floor(sz / 2), 1, 1);
  }
  else if (v === T_ROAD) drawRoadTile(ctx, t, r, c, x, y, sz);
  else if (v === T_RES)  drawHouse(ctx, x, y, sz, isActive(t, T_RES, r, c));
  else if (v === T_COM)  drawCommercial(ctx, x, y, sz, isActive(t, T_COM, r, c));
  else if (v === T_IND)  drawIndustrial(ctx, x, y, sz, isActive(t, T_IND, r, c));
  else if (v === T_PARK) drawPark(ctx, x, y, sz);
}

function drawToolGlyph(ctx, tool, x, y, sz, inv) {
  var fg = inv ? '#FFFFFF' : '#000000';
  ctx.setColor(fg);
  if (tool === TOOL_BULLDOZE) {
    // X mark
    ctx.setLineWidth(3);
    ctx.drawLine(x + 6, y + 6, x + sz - 6, y + sz - 6);
    ctx.drawLine(x + sz - 6, y + 6, x + 6, y + sz - 6);
    ctx.setLineWidth(1);
  } else if (tool === TOOL_ROAD) {
    // Horizontal road strip
    ctx.fillRect(x + 2, y + Math.floor(sz / 2) - 5, sz - 4, 10);
    ctx.setColor(inv ? '#000000' : '#FFFFFF');
    var dy = y + Math.floor(sz / 2) - 1;
    for (var dx = x + 4; dx < x + sz - 4; dx += 6) {
      ctx.fillRect(dx, dy, 3, 2);
    }
    ctx.setColor(fg);
  } else if (tool === TOOL_RES) {
    drawHouse(ctx, x, y, sz, true);
    if (inv) {
      // Re-render in inverted color: complicated, skip — house used black fill, stays visible on black bg
    }
  } else if (tool === TOOL_COM) {
    drawCommercial(ctx, x, y, sz, true);
  } else if (tool === TOOL_IND) {
    drawIndustrial(ctx, x, y, sz, true);
  } else if (tool === TOOL_PARK) {
    drawPark(ctx, x, y, sz);
  }
}

module.exports = {
  name: 'app.simcity',
  params: {},

  init: function(env) {
    initState(env, {
      tiles: null,
      money: 1000,
      year: 1900,
      pop: 0,
      happiness: 50,
      tool: TOOL_ROAD,
      message: 'Place roads first, then zones.',
      gameOver: false,
      won: false
    });
    if (!env.state.tiles || env.state.tiles.length !== ROWS * COLS) {
      env.state.tiles = [];
      for (var i = 0; i < ROWS * COLS; i++) env.state.tiles[i] = T_EMPTY;
    }
  },

  render: function(ctx, env) {
    if (handleBack(env)) return;
    var s = env.state;
    var W = env.w, H = env.h;
    ctx.clear('#FFFFFF');
    ctx.setColor('#000000');

    // Header
    drawHeader(ctx, env, 'SIMCITY');

    // Stats row
    var stats = computeStats(s);
    s.pop = stats.pop;
    s.happiness = stats.happiness;

    ctx.setFont(FONT.small);
    var statY = 56;
    var quarter = Math.floor(W / 4);
    function statCell(label, val, col) {
      var s1 = label;
      var s2 = '' + val;
      var lm = ctx.measureText(s1);
      var vm = ctx.measureText(s2);
      var cx = col * quarter + Math.floor(quarter / 2);
      // label small, value bigger? For density just put "label val" inline
      var combined = label + ' ' + val;
      var cm = ctx.measureText(combined);
      ctx.fillText(combined, cx - Math.floor(cm.width / 2), statY);
    }
    statCell('Yr',  s.year,           0);
    statCell('$',   s.money,          1);
    statCell('Pop', stats.pop,        2);
    statCell('Hap', stats.happiness + '%', 3);

    // Map
    var mapX = MAP_X, mapY = MAP_Y;
    for (var r = 0; r < ROWS; r++) {
      for (var c = 0; c < COLS; c++) {
        drawTile(ctx, s.tiles, r, c, mapX + c * TILE, mapY + r * TILE, TILE);
      }
    }
    // Faint grid lines
    ctx.setColor('#000000');
    ctx.setLineWidth(1);
    for (var c = 0; c <= COLS; c++) {
      ctx.drawLine(mapX + c * TILE, mapY, mapX + c * TILE, mapY + MAP_H);
    }
    for (var r = 0; r <= ROWS; r++) {
      ctx.drawLine(mapX, mapY + r * TILE, mapX + MAP_W, mapY + r * TILE);
    }
    // Map border (thicker)
    ctx.setLineWidth(2);
    ctx.strokeRect(mapX - 1, mapY - 1, MAP_W + 2, MAP_H + 2);
    ctx.setLineWidth(1);

    if (!s.gameOver) env.hitZone(mapX, mapY, MAP_W, MAP_H, 'map');

    // Tool palette — 6 buttons
    var palY = mapY + MAP_H + 12;
    var palH = 64;
    var nT = TOOL_LABEL.length;
    var toolW = 92, toolGap = 6;
    var totalW = nT * toolW + (nT - 1) * toolGap;
    var palX = Math.floor((W - totalW) / 2);
    for (var i = 0; i < nT; i++) {
      var bx = palX + i * (toolW + toolGap);
      var selected = (s.tool === i);
      var pressed  = env.input.pressed === ('tool_' + i);
      var inv = selected !== pressed; // selected XOR pressed -> filled
      if (inv) {
        ctx.setColor('#000000'); ctx.fillRect(bx, palY, toolW, palH);
      } else {
        ctx.setColor('#FFFFFF'); ctx.fillRect(bx, palY, toolW, palH);
        ctx.setColor('#000000'); ctx.strokeRect(bx, palY, toolW, palH);
      }
      // Glyph (left side ~32px)
      drawToolGlyph(ctx, i, bx + 4, palY + 4, 36, inv);
      // Right column: label + cost
      ctx.setColor(inv ? '#FFFFFF' : '#000000');
      ctx.setFont(FONT.small);
      var lbl = TOOL_LABEL[i];
      ctx.fillText(lbl, bx + 44, palY + 12);
      var cost = '$' + TOOL_COST[i];
      ctx.fillText(cost, bx + 44, palY + 36);
      env.hitZone(bx, palY, toolW, palH, 'tool_' + i);
      ctx.setColor('#000000');
    }

    // Bottom bar — message left, NEXT YEAR right
    var botY = palY + palH + 10;
    var botH = H - botY - 6;
    var btnW = 150;
    ctx.setFont(FONT.small);
    var net = stats.income - stats.expense;
    var netStr = (net >= 0 ? '+$' : '-$') + Math.abs(net) + '/yr';
    var infoX = PAD;
    ctx.fillText('Net: ' + netStr + '   Jobs: ' + stats.jobs, infoX, botY + 4);
    var msg = s.message || '';
    var msgT = truncateText(ctx, msg, W - PAD * 2 - btnW - GAP);
    ctx.fillText(msgT, infoX, botY + 24);
    drawButton(ctx, env, s.gameOver ? 'RESTART' : 'NEXT YEAR',
      W - PAD - btnW, botY, btnW, botH - 4, 'nextyear', { filled: !s.gameOver });

    // Input
    var hit = env.input.hit;
    if (hit) {
      if (hit === 'nextyear') {
        if (s.gameOver) this._restart(env);
        else this._nextTurn(env, stats);
      } else if (hit.indexOf('tool_') === 0) {
        s.tool = parseInt(hit.slice(5));
        s.message = TOOL_LABEL[s.tool] + ' selected ($' + TOOL_COST[s.tool] + ')';
      } else if (hit === 'map') {
        var c = Math.floor((env.input.touch.x - mapX) / TILE);
        var r = Math.floor((env.input.touch.y - mapY) / TILE);
        if (r >= 0 && r < ROWS && c >= 0 && c < COLS) this._placeTile(env, r, c);
      }
    }

    // Keyboard shortcuts
    var k = env.input.key;
    if      (k === '1') { s.tool = 0; s.message = 'BULL selected'; }
    else if (k === '2') { s.tool = 1; s.message = 'ROAD selected'; }
    else if (k === '3') { s.tool = 2; s.message = 'RES selected'; }
    else if (k === '4') { s.tool = 3; s.message = 'COM selected'; }
    else if (k === '5') { s.tool = 4; s.message = 'IND selected'; }
    else if (k === '6') { s.tool = 5; s.message = 'PARK selected'; }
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
      if (s.money < cost)      { s.message = 'Need $' + cost + ' to bulldoze.'; return; }
      s.tiles[idx(r, c)] = T_EMPTY;
      s.money -= cost;
      s.message = 'Bulldozed (-$' + cost + ').';
      return;
    }
    var newTile = TOOL_TILE[tool];
    if (current === newTile)   { s.message = 'Already that type.'; return; }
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
      s.message = 'BANKRUPT in ' + s.year + '! Tap RESTART.';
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
    s.money = 1000;
    s.year = 1900;
    s.pop = 0;
    s.happiness = 50;
    s.tool = TOOL_ROAD;
    s.message = 'New city. Build roads first.';
    s.gameOver = false;
    s.won = false;
  },

  destroy: function(env) {}
};
