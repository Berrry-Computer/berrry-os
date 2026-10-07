// Inkas -- a solo Catan-style island game for Berrry OS, built from a photo of
// the "Catan: Rise of the Inkas" box. You vs one bot on the classic 19-hex
// board. Rolls produce Wood / Clay / Llama / Quinoa / Stone; spend them on
// roads, towns and cities. 4:1 bank trades, robber on 7, Longest Road (+2).
// First to GOAL_VP wins. No dev cards or ports -- kept small for e-ink.
//
// Portable: only ctx, env.state and env.hitZone. Layout scales from env.w/h.

var GOAL_VP = 8;
var RES = ['Wood', 'Clay', 'Llama', 'Quinoa', 'Stone'];
var RES_HEX = ['WOOD', 'CLAY', 'LLAMA', 'QUINOA', 'STONE', 'DESERT'];
var RES_FILL = ['#b4b4b4', '#d2d2d2', '#f4f4f4', '#e2e2e2', '#9c9c9c', '#ffffff'];
var COST = {
  road: [1, 1, 0, 0, 0],
  town: [1, 1, 1, 1, 0],
  city: [0, 0, 0, 2, 3]
};
var LIMIT = { road: 15, town: 5, city: 4 };
var YOU = 0, BOT = 1;
var WHO = ['You', 'Bot'];

// ── Board topology (unit hex radius, pointy-top), computed once ─────────────
var SQ3 = Math.sqrt(3);
var HEXES = [];      // {q, r, x, y}
var VERTS = [];      // {x, y, hexes:[], nbrs:[], edges:[]}
var EDGES = [];      // {a, b}
var HEX_V = [];      // hex -> 6 vertex ids
var HEX_NB = [];     // hex -> neighbour hex ids
(function buildTopology() {
  var vkey = {}, ekey = {};
  for (var r = -2; r <= 2; r++)
    for (var q = -2; q <= 2; q++) {
      if (Math.abs(q + r) > 2) continue;
      HEXES.push({ q: q, r: r, x: SQ3 * (q + r / 2), y: 1.5 * r });
    }
  for (var h = 0; h < HEXES.length; h++) {
    var hx = HEXES[h], ids = [];
    for (var i = 0; i < 6; i++) {
      var ang = Math.PI / 180 * (60 * i - 90);
      var x = hx.x + Math.cos(ang), y = hx.y + Math.sin(ang);
      var k = Math.round(x * 100) + ',' + Math.round(y * 100);
      if (vkey[k] == null) {
        vkey[k] = VERTS.length;
        VERTS.push({ x: x, y: y, hexes: [], nbrs: [], edges: [] });
      }
      ids.push(vkey[k]);
      VERTS[vkey[k]].hexes.push(h);
    }
    HEX_V.push(ids);
    for (var j = 0; j < 6; j++) {
      var a = ids[j], b = ids[(j + 1) % 6];
      var ek = Math.min(a, b) + '-' + Math.max(a, b);
      if (ekey[ek] != null) continue;
      ekey[ek] = EDGES.length;
      VERTS[a].nbrs.push(b); VERTS[b].nbrs.push(a);
      VERTS[a].edges.push(EDGES.length); VERTS[b].edges.push(EDGES.length);
      EDGES.push({ a: a, b: b });
    }
  }
  for (var h2 = 0; h2 < HEXES.length; h2++) {
    var nb = [];
    for (var h3 = 0; h3 < HEXES.length; h3++) {
      if (h3 === h2) continue;
      var dx = HEXES[h2].x - HEXES[h3].x, dy = HEXES[h2].y - HEXES[h3].y;
      if (dx * dx + dy * dy < 3.2) nb.push(h3);
    }
    HEX_NB.push(nb);
  }
})();

// ── Helpers ─────────────────────────────────────────────────────────────────
function rint(n) { return Math.floor(Math.random() * n); }
function shuffle(a) {
  for (var i = a.length - 1; i > 0; i--) { var j = rint(i + 1), t = a[i]; a[i] = a[j]; a[j] = t; }
  return a;
}
function pips(n) { return n ? 6 - Math.abs(7 - n) : 0; }
function sum(a) { var t = 0; for (var i = 0; i < a.length; i++) t += a[i]; return t; }
function canPay(hand, cost) { for (var i = 0; i < 5; i++) if (hand[i] < cost[i]) return false; return true; }
function pay(hand, cost) { for (var i = 0; i < 5; i++) hand[i] -= cost[i]; }
function missing(hand, cost) {
  var out = [];
  for (var i = 0; i < 5; i++) if (hand[i] < cost[i]) out.push((cost[i] - hand[i]) + ' ' + RES[i]);
  return out.join(', ');
}
function costText(cost) {
  var out = [];
  for (var i = 0; i < 5; i++) if (cost[i]) out.push((cost[i] > 1 ? cost[i] + ' ' : '') + RES[i]);
  return out.join('+');
}
function gainText(g) {
  var out = [];
  for (var i = 0; i < 5; i++) if (g[i]) out.push('+' + g[i] + ' ' + RES[i]);
  return out.length ? out.join(' ') : 'nothing';
}

function newBoard() {
  var types = [0,0,0,0, 1,1,1, 2,2,2,2, 3,3,3,3, 4,4,4, 5];
  var nums = [2,3,3,4,4,5,5,6,6,8,8,9,9,10,10,11,11,12];
  for (var tries = 0; tries < 300; tries++) {
    shuffle(types); shuffle(nums);
    var hexes = [], ni = 0;
    for (var h = 0; h < 19; h++) hexes.push({ t: types[h], n: types[h] === 5 ? 0 : nums[ni++] });
    // 6s and 8s never touch
    var ok = true;
    for (var a = 0; a < 19 && ok; a++) {
      if (hexes[a].n !== 6 && hexes[a].n !== 8) continue;
      for (var k = 0; k < HEX_NB[a].length; k++) {
        var nn = hexes[HEX_NB[a][k]].n;
        if (nn === 6 || nn === 8) { ok = false; break; }
      }
    }
    if (ok) return hexes;
  }
  return hexes;
}

function freshGame(s) {
  s.hexes = newBoard();
  s.robber = 0;
  for (var h = 0; h < 19; h++) if (s.hexes[h].t === 5) s.robber = h;
  s.vo = []; s.vl = []; s.eo = [];
  for (var v = 0; v < VERTS.length; v++) { s.vo.push(-1); s.vl.push(0); }
  for (var e = 0; e < EDGES.length; e++) s.eo.push(-1);
  s.hand = [[0,0,0,0,0], [0,0,0,0,0]];
  s.lrHolder = -1;
  s.phase = 'setup';
  s.setupIdx = 0;          // order YOU, BOT, BOT, YOU
  s.setupSub = 'town';
  s.setupV = -1;
  s.mode = '';
  s.tradeGive = -1;
  s.dice = [0, 0];
  s.lastRoll = 0;
  s.winner = -1;
  s.log = ['Place your first town on a corner.', 'Inka Isle: first to ' + GOAL_VP + ' points wins.'];
}
var SETUP_ORDER = [YOU, BOT, BOT, YOU];

function addLog(s, msg) {
  s.log.unshift(msg);
  if (s.log.length > 4) s.log.length = 4;
}

// ── Rules ───────────────────────────────────────────────────────────────────
function count(s, p, lvl) {
  var n = 0;
  for (var v = 0; v < s.vo.length; v++) if (s.vo[v] === p && s.vl[v] === lvl) n++;
  return n;
}
function roadCount(s, p) { var n = 0; for (var e = 0; e < s.eo.length; e++) if (s.eo[e] === p) n++; return n; }

function canTown(s, p, v, setup) {
  if (s.vo[v] !== -1) return false;
  var nb = VERTS[v].nbrs;
  for (var i = 0; i < nb.length; i++) if (s.vo[nb[i]] !== -1) return false;
  if (setup) return true;
  var es = VERTS[v].edges;
  for (var j = 0; j < es.length; j++) if (s.eo[es[j]] === p) return true;
  return false;
}
function canRoad(s, p, e, setupV) {
  if (s.eo[e] !== -1) return false;
  var ends = [EDGES[e].a, EDGES[e].b];
  if (setupV >= 0) return ends[0] === setupV || ends[1] === setupV;
  for (var i = 0; i < 2; i++) {
    var u = ends[i];
    if (s.vo[u] === p) return true;
    if (s.vo[u] !== -1) continue;          // opponent building blocks
    var es = VERTS[u].edges;
    for (var j = 0; j < es.length; j++) if (es[j] !== e && s.eo[es[j]] === p) return true;
  }
  return false;
}
function canCity(s, p, v) { return s.vo[v] === p && s.vl[v] === 1; }

function legalSpots(s, p, kind) {
  var out = [], i;
  if (kind === 'town') {
    var setup = s.phase === 'setup';
    for (i = 0; i < VERTS.length; i++) if (canTown(s, p, i, setup)) out.push(i);
  } else if (kind === 'road') {
    var sv = s.phase === 'setup' ? s.setupV : -1;
    for (i = 0; i < EDGES.length; i++) if (canRoad(s, p, i, sv)) out.push(i);
  } else if (kind === 'city') {
    for (i = 0; i < VERTS.length; i++) if (canCity(s, p, i)) out.push(i);
  } else if (kind === 'robber') {
    for (i = 0; i < 19; i++) if (i !== s.robber) out.push(i);
  }
  return out;
}

function longestRoad(s, p) {
  var best = 0;
  function dfs(v, used, len) {
    if (len > best) best = len;
    if (len > 0 && s.vo[v] !== -1 && s.vo[v] !== p) return;   // broken by rival
    var es = VERTS[v].edges;
    for (var i = 0; i < es.length; i++) {
      var e = es[i];
      if (s.eo[e] !== p || used[e]) continue;
      used[e] = 1;
      dfs(EDGES[e].a === v ? EDGES[e].b : EDGES[e].a, used, len + 1);
      used[e] = 0;
    }
  }
  for (var v = 0; v < VERTS.length; v++) dfs(v, {}, 0);
  return best;
}
function updateLongest(s) {
  var a = longestRoad(s, YOU), b = longestRoad(s, BOT);
  var cur = s.lrHolder;
  var curLen = cur === YOU ? a : cur === BOT ? b : 4;
  if (a > curLen && a > b && a >= 5 && cur !== YOU) { s.lrHolder = YOU; addLog(s, 'You take Longest Road (+2).'); }
  else if (b > curLen && b > a && b >= 5 && cur !== BOT) { s.lrHolder = BOT; addLog(s, 'Bot takes Longest Road (+2).'); }
  else if (cur >= 0 && (cur === YOU ? a : b) < 5) s.lrHolder = -1;
}
function vp(s, p) {
  return count(s, p, 1) + 2 * count(s, p, 2) + (s.lrHolder === p ? 2 : 0);
}
function checkWin(s) {
  for (var p = 0; p < 2; p++) if (vp(s, p) >= GOAL_VP) {
    s.winner = p; s.phase = 'over'; s.mode = '';
    addLog(s, p === YOU ? 'You win! ' + vp(s, p) + ' points.' : 'Bot wins with ' + vp(s, p) + ' points.');
    return true;
  }
  return false;
}

function placeTown(s, p, v) { s.vo[v] = p; s.vl[v] = 1; updateLongest(s); }
function placeRoad(s, p, e) { s.eo[e] = p; updateLongest(s); }

function produce(s, roll) {
  var gains = [[0,0,0,0,0], [0,0,0,0,0]];
  for (var h = 0; h < 19; h++) {
    var hx = s.hexes[h];
    if (hx.n !== roll || h === s.robber) continue;
    var vs = HEX_V[h];
    for (var i = 0; i < 6; i++) {
      var o = s.vo[vs[i]];
      if (o >= 0) gains[o][hx.t] += s.vl[vs[i]];
    }
  }
  for (var p = 0; p < 2; p++) for (var r = 0; r < 5; r++) s.hand[p][r] += gains[p][r];
  return gains;
}

function discardHalf(s, p) {
  var n = sum(s.hand[p]);
  if (n <= 7) return '';
  var drop = Math.floor(n / 2), d = [0,0,0,0,0];
  for (var k = 0; k < drop; k++) {
    var m = 0;
    for (var r = 1; r < 5; r++) if (s.hand[p][r] > s.hand[p][m]) m = r;
    s.hand[p][m]--; d[m]++;
  }
  return WHO[p] + ' discard ' + drop + '.';
}

function moveRobber(s, p, h) {
  s.robber = h;
  var victim = 1 - p, touches = false, vs = HEX_V[h];
  for (var i = 0; i < 6; i++) if (s.vo[vs[i]] === victim) touches = true;
  var msg = WHO[p] + ' moved the robber';
  if (touches && sum(s.hand[victim]) > 0) {
    var pool = [];
    for (var r = 0; r < 5; r++) for (var c = 0; c < s.hand[victim][r]; c++) pool.push(r);
    var got = pool[rint(pool.length)];
    s.hand[victim][got]--; s.hand[p][got]++;
    msg += p === YOU ? ', stole 1 ' + RES[got] : ', stole your ' + RES[got];
  }
  return msg + '.';
}

function rollDice(s) {
  s.dice = [1 + rint(6), 1 + rint(6)];
  s.lastRoll = s.dice[0] + s.dice[1];
  return s.lastRoll;
}

// ── Bot ─────────────────────────────────────────────────────────────────────
function vertScore(s, v, p) {
  var sc = 0, seen = {};
  var hs = VERTS[v].hexes;
  for (var i = 0; i < hs.length; i++) {
    var hx = s.hexes[hs[i]];
    if (hx.t === 5) continue;
    var w = pips(hx.n);
    if (hs[i] === s.robber) w *= 0.3;
    // value what the bot lacks
    var have = 0, vv;
    for (vv = 0; vv < VERTS.length; vv++)
      if (s.vo[vv] === p && VERTS[vv].hexes.indexOf(hs[i]) >= 0) have++;
    sc += w;
    if (!seen[hx.t]) { sc += 1.2; seen[hx.t] = 1; }
  }
  return sc;
}
function bestOf(list, fn) {
  var best = -1, bs = -1e9;
  for (var i = 0; i < list.length; i++) { var sc = fn(list[i]) + Math.random() * 0.3; if (sc > bs) { bs = sc; best = list[i]; } }
  return best;
}
function roadScore(s, e) {
  var best = 0, ends = [EDGES[e].a, EDGES[e].b];
  for (var i = 0; i < 2; i++) {
    var u = ends[i];
    if (s.vo[u] === BOT) continue;
    if (canTown(s, BOT, u, true)) best = Math.max(best, vertScore(s, u, BOT) + 2);
    var nb = VERTS[u].nbrs;
    for (var j = 0; j < nb.length; j++)
      if (canTown(s, BOT, nb[j], true)) best = Math.max(best, vertScore(s, nb[j], BOT) * 0.6);
  }
  return best;
}

function botSetup(s) {
  var v = bestOf(legalSpots(s, BOT, 'town'), function (x) { return vertScore(s, x, BOT); });
  placeTown(s, BOT, v);
  var gained = '';
  if (s.setupIdx === 2) {
    var g = [0,0,0,0,0];
    VERTS[v].hexes.forEach(function (h) { var t = s.hexes[h].t; if (t < 5) { s.hand[BOT][t]++; g[t]++; } });
    gained = ' (' + gainText(g) + ')';
  }
  s.setupV = v;
  var e = bestOf(legalSpots(s, BOT, 'road'), function (x) { return roadScore(s, x); });
  placeRoad(s, BOT, e);
  s.setupV = -1;
  addLog(s, 'Bot settled' + gained + '.');
}

function botTrade(s, cost) {
  var hand = s.hand[BOT];
  for (var need = 0; need < 5; need++) {
    if (hand[need] >= cost[need]) continue;
    for (var give = 0; give < 5; give++) {
      if (give === need) continue;
      if (hand[give] - cost[give] >= 4) { hand[give] -= 4; hand[need]++; return RES[give] + '>' + RES[need]; }
    }
  }
  return '';
}

function botTurn(s) {
  var roll = rollDice(s), notes = ['Bot rolled ' + roll];
  if (roll === 7) {
    var d1 = discardHalf(s, YOU), d2 = discardHalf(s, BOT);
    if (d1) notes.push(d1); if (d2) notes.push(d2);
    // hurt you most, never itself
    var h = bestOf(legalSpots(s, BOT, 'robber'), function (x) {
      var sc = 0, vs = HEX_V[x];
      for (var i = 0; i < 6; i++) {
        if (s.vo[vs[i]] === YOU) sc += pips(s.hexes[x].n) * s.vl[vs[i]];
        if (s.vo[vs[i]] === BOT) sc -= 20;
      }
      return sc;
    });
    notes.push(moveRobber(s, BOT, h).replace('Bot ', '').replace('.', ''));
  } else {
    var g = produce(s, roll);
    if (sum(g[YOU])) addLog(s, 'You ' + gainText(g[YOU]) + '.');
  }
  for (var step = 0; step < 12 && s.phase !== 'over'; step++) {
    var hand = s.hand[BOT], did = '';
    var towns = legalSpots(s, BOT, 'town');
    var cities = legalSpots(s, BOT, 'city');
    if (cities.length && count(s, BOT, 2) < LIMIT.city && canPay(hand, COST.city)) {
      var cv = bestOf(cities, function (x) { return vertScore(s, x, BOT); });
      pay(hand, COST.city); s.vl[cv] = 2; did = 'city';
    } else if (towns.length && count(s, BOT, 1) < LIMIT.town && canPay(hand, COST.town)) {
      var tv = bestOf(towns, function (x) { return vertScore(s, x, BOT); });
      pay(hand, COST.town); placeTown(s, BOT, tv); did = 'town';
    } else if (!towns.length && roadCount(s, BOT) < LIMIT.road && canPay(hand, COST.road)) {
      var roads = legalSpots(s, BOT, 'road');
      if (roads.length) {
        var e = bestOf(roads, function (x) { return roadScore(s, x); });
        pay(hand, COST.road); placeRoad(s, BOT, e); did = 'road';
      }
    }
    if (!did) {
      var goal = towns.length ? COST.town : (cities.length && count(s, BOT, 2) < LIMIT.city) ? COST.city : COST.road;
      var t = botTrade(s, goal);
      if (t) { notes.push('traded ' + t); continue; }
      break;
    }
    notes.push('built ' + did);
    if (checkWin(s)) break;
  }
  addLog(s, notes.join(', ') + '.');
}

// ── Player actions ──────────────────────────────────────────────────────────
function setupAdvance(s) {
  // after a player's setup road: run bot placements until it's your turn again
  s.setupIdx++;
  while (s.setupIdx < 4 && SETUP_ORDER[s.setupIdx] === BOT) { botSetup(s); s.setupIdx++; }
  if (s.setupIdx >= 4) {
    s.phase = 'roll';
    addLog(s, 'Setup done. Your turn: Roll.');
  } else {
    s.setupSub = 'town';
    addLog(s, 'Place your second town (it pays out).');
  }
}

function tapVertex(s, v) {
  if (s.phase === 'setup' && s.setupSub === 'town') {
    if (!canTown(s, YOU, v, true)) return;
    placeTown(s, YOU, v);
    if (s.setupIdx === 3) {
      var g = [0,0,0,0,0];
      VERTS[v].hexes.forEach(function (h) { var t = s.hexes[h].t; if (t < 5) { s.hand[YOU][t]++; g[t]++; } });
      addLog(s, 'You ' + gainText(g) + '.');
    }
    s.setupV = v; s.setupSub = 'road';
    addLog(s, 'Now a road next to it.');
    return;
  }
  if (s.mode === 'town' && canTown(s, YOU, v, false)) {
    pay(s.hand[YOU], COST.town); placeTown(s, YOU, v); s.mode = '';
    addLog(s, 'You built a town.');
    checkWin(s);
  } else if (s.mode === 'city' && canCity(s, YOU, v)) {
    pay(s.hand[YOU], COST.city); s.vl[v] = 2; s.mode = '';
    addLog(s, 'You built a city.');
    checkWin(s);
  }
}
function tapEdge(s, e) {
  if (s.phase === 'setup' && s.setupSub === 'road') {
    if (!canRoad(s, YOU, e, s.setupV)) return;
    placeRoad(s, YOU, e); s.setupV = -1;
    setupAdvance(s);
    return;
  }
  if (s.mode === 'road' && canRoad(s, YOU, e, -1)) {
    pay(s.hand[YOU], COST.road); placeRoad(s, YOU, e); s.mode = '';
    addLog(s, 'You built a road.');
    checkWin(s);
  }
}
function tapHex(s, h) {
  if (s.phase !== 'robber' || h === s.robber) return;
  addLog(s, moveRobber(s, YOU, h));
  s.phase = 'main';
}
function doRoll(s) {
  if (s.phase !== 'roll') return;
  var roll = rollDice(s);
  if (roll === 7) {
    var d = [discardHalf(s, YOU), discardHalf(s, BOT)].filter(Boolean).join(' ');
    addLog(s, 'You rolled 7! ' + (d ? d + ' ' : '') + 'Tap a tile for the robber.');
    s.phase = 'robber';
    return;
  }
  var g = produce(s, roll);
  addLog(s, 'You rolled ' + roll + ': ' + gainText(g[YOU]) + (sum(g[BOT]) ? '; bot ' + gainText(g[BOT]) : '') + '.');
  s.phase = 'main';
}
function doEnd(s) {
  if (s.phase !== 'main') return;
  s.mode = ''; s.tradeGive = -1;
  botTurn(s);
  if (s.phase !== 'over') { s.phase = 'roll'; }
}
function pickBuild(s, kind) {
  if (s.phase !== 'main') { addLog(s, s.phase === 'roll' ? 'Roll first.' : 'Not now.'); return; }
  if (s.mode === kind) { s.mode = ''; return; }
  s.tradeGive = -1;
  var hand = s.hand[YOU];
  var have = kind === 'road' ? roadCount(s, YOU) : count(s, YOU, kind === 'town' ? 1 : 2);
  if (have >= LIMIT[kind]) { addLog(s, 'No ' + kind + 's left.'); return; }
  if (!canPay(hand, COST[kind])) { addLog(s, kind[0].toUpperCase() + kind.slice(1) + ' needs ' + missing(hand, COST[kind]) + ' more.'); return; }
  if (!legalSpots(s, YOU, kind).length) { addLog(s, 'No legal spot for a ' + kind + '.'); return; }
  s.mode = kind;
  addLog(s, 'Tap a marked spot (' + costText(COST[kind]) + ').');
}
function tapRes(s, r) {
  if (s.mode !== 'trade') return;
  var hand = s.hand[YOU];
  if (s.tradeGive < 0) {
    if (hand[r] < 4) { addLog(s, 'Need 4 ' + RES[r] + ' to trade.'); return; }
    s.tradeGive = r;
    addLog(s, 'Give 4 ' + RES[r] + ' for... tap one.');
  } else if (r !== s.tradeGive) {
    hand[s.tradeGive] -= 4; hand[r]++;
    addLog(s, 'Traded 4 ' + RES[s.tradeGive] + ' for 1 ' + RES[r] + '.');
    s.tradeGive = -1; s.mode = '';
  }
}
function pickTrade(s) {
  if (s.phase !== 'main') { addLog(s, s.phase === 'roll' ? 'Roll first.' : 'Not now.'); return; }
  if (s.mode === 'trade') { s.mode = ''; s.tradeGive = -1; return; }
  var any = false;
  for (var r = 0; r < 5; r++) if (s.hand[YOU][r] >= 4) any = true;
  if (!any) { addLog(s, 'Bank trades 4:1. You have no 4 of a kind.'); return; }
  s.mode = 'trade'; s.tradeGive = -1;
  addLog(s, 'Bank 4:1 -- tap the resource to give.');
}

// ── Layout ──────────────────────────────────────────────────────────────────
function layout(env, top) {
  var W = env.w, H = env.h;
  var k = Math.max(1, Math.min(W / 600, H / 800));
  var panelH = Math.round(262 * k);
  var boardTop = top + 2, boardH = H - panelH - boardTop;
  var R = Math.floor(Math.min((W - 12) / (5 * SQ3), (boardH - 6) / 8));
  return {
    k: k, R: R, W: W, H: H,
    cx: Math.round(W / 2), cy: Math.round(boardTop + boardH / 2),
    panelY: H - panelH, panelH: panelH
  };
}
function px(L, x) { return L.cx + x * L.R; }
function py(L, y) { return L.cy + y * L.R; }

// ── Drawing ─────────────────────────────────────────────────────────────────
function hexPoly(L, h, inset) {
  var hx = HEXES[h], pts = [], rr = L.R - (inset || 0);
  for (var i = 0; i < 6; i++) {
    var ang = Math.PI / 180 * (60 * i - 90);
    pts.push(Math.round(L.cx + (hx.x * L.R) + Math.cos(ang) * rr), Math.round(L.cy + (hx.y * L.R) + Math.sin(ang) * rr));
  }
  return pts;
}
function strokePoly(ctx, pts) {
  for (var i = 0; i < pts.length; i += 2) {
    var j = (i + 2) % pts.length;
    ctx.drawLine(pts[i], pts[i + 1], pts[j], pts[j + 1]);
  }
}
function textC(ctx, t, x, y) { var m = ctx.measureText(t); ctx.fillText(t, Math.round(x - m.width / 2), Math.round(y)); }

function drawTown(ctx, x, y, sz, p) {
  var pts = [x - sz, y + sz * 0.8, x - sz, y - sz * 0.1, x, y - sz, x + sz, y - sz * 0.1, x + sz, y + sz * 0.8];
  ctx.setColor('#000000');
  var o = 3, outer = [x - sz - o, y + sz * 0.8 + o, x - sz - o, y - sz * 0.1 - o / 2, x, y - sz - o * 1.4, x + sz + o, y - sz * 0.1 - o / 2, x + sz + o, y + sz * 0.8 + o];
  ctx.fillPolygon(outer);
  ctx.setColor(p === YOU ? '#000000' : '#ffffff');
  ctx.fillPolygon(pts);
  ctx.setColor('#000000');
}
function drawCity(ctx, x, y, sz, p) {
  var w = sz * 1.3;
  var pts = [x - w, y + sz, x - w, y - sz * 0.2, x - w * 0.35, y - sz * 0.2, x - w * 0.35, y - sz * 1.0,
             x + w * 0.2, y - sz * 1.5, x + w * 0.75, y - sz * 1.0, x + w * 0.75, y - sz * 0.2, x + w, y - sz * 0.2, x + w, y + sz];
  ctx.setColor('#000000');
  ctx.fillRect(Math.round(x - w - 3), Math.round(y - sz * 0.2 - 3), Math.round(2 * w + 6), Math.round(sz * 1.2 + 6));
  ctx.fillRect(Math.round(x - w * 0.35 - 3), Math.round(y - sz * 1.2), Math.round(w * 1.1 + 6), Math.round(sz));
  ctx.fillPolygon([x - w * 0.35 - 3, y - sz, x + w * 0.2, y - sz * 1.5 - 4, x + w * 0.75 + 3, y - sz]);
  ctx.setColor(p === YOU ? '#000000' : '#ffffff');
  ctx.fillPolygon(pts);
  ctx.setColor('#000000');
}

function drawDie(ctx, x, y, sz, n) {
  ctx.setColor('#000000');
  ctx.fillRoundRect(x, y, sz, sz, Math.round(sz / 6));
  ctx.setColor('#ffffff');
  ctx.fillRoundRect(x + 2, y + 2, sz - 4, sz - 4, Math.round(sz / 6));
  ctx.setColor('#000000');
  var d = sz / 4, r = Math.max(2, Math.round(sz / 11));
  var P = { 1: [[2,2]], 2: [[1,1],[3,3]], 3: [[1,1],[2,2],[3,3]], 4: [[1,1],[3,1],[1,3],[3,3]],
            5: [[1,1],[3,1],[2,2],[1,3],[3,3]], 6: [[1,1],[3,1],[1,2],[3,2],[1,3],[3,3]] }[n] || [];
  for (var i = 0; i < P.length; i++) ctx.fillCircle(Math.round(x + P[i][0] * d), Math.round(y + P[i][1] * d), r);
}

function drawBoard(ctx, env, s, L) {
  var R = L.R, k = L.k, i, h;
  // sea frame
  ctx.setColor('#000000');
  ctx.setLineWidth(3);
  // tiles
  for (h = 0; h < 19; h++) {
    var hx = s.hexes[h], pts = hexPoly(L, h, 0);
    ctx.setColor(RES_FILL[hx.t]);
    ctx.fillPolygon(pts);
    ctx.setColor('#000000');
    ctx.setLineWidth(3);
    strokePoly(ctx, pts);
  }
  // labels + number tokens
  for (h = 0; h < 19; h++) {
    var t = s.hexes[h], cx = px(L, HEXES[h].x), cy = py(L, HEXES[h].y);
    ctx.setColor('#000000');
    ctx.setFont(Math.round(14 * k));
    textC(ctx, RES_HEX[t.t], cx, cy - R * 0.72);
    if (t.n) {
      var tr = Math.round(R * 0.36), hot = t.n === s.lastRoll && s.phase !== 'setup';
      ctx.fillCircle(cx, cy, tr);
      ctx.setColor(hot ? '#000000' : '#ffffff');
      ctx.fillCircle(cx, cy, tr - 2);
      ctx.setColor(hot ? '#ffffff' : '#000000');
      var fs = Math.round((t.n === 6 || t.n === 8 ? 20 : 17) * k);
      ctx.setFont(fs);
      textC(ctx, String(t.n), cx, cy - fs * 0.62);
      var np = pips(t.n), pr = Math.max(2, Math.round(1.6 * k)), gap = pr * 3;
      for (i = 0; i < np; i++) ctx.fillCircle(Math.round(cx - (np - 1) * gap / 2 + i * gap), Math.round(cy + tr * 0.58), pr);
      ctx.setColor('#000000');
    }
    if (h === s.robber) {
      // robber pawn, offset low so the number stays readable
      var rx = cx + R * 0.5, ry = cy + R * 0.32, rs = R * 0.17;
      ctx.setColor('#ffffff'); ctx.fillCircle(Math.round(rx), Math.round(ry - rs * 1.3), Math.round(rs * 0.8) + 2);
      ctx.fillRect(Math.round(rx - rs - 2), Math.round(ry - rs * 0.5 - 2), Math.round(rs * 2 + 4), Math.round(rs * 1.8 + 4));
      ctx.setColor('#000000'); ctx.fillCircle(Math.round(rx), Math.round(ry - rs * 1.3), Math.round(rs * 0.8));
      ctx.fillRoundRect(Math.round(rx - rs), Math.round(ry - rs * 0.5), Math.round(rs * 2), Math.round(rs * 1.8), Math.round(rs * 0.5));
    }
  }
  // roads
  for (i = 0; i < EDGES.length; i++) {
    var o = s.eo[i];
    if (o < 0) continue;
    var A = VERTS[EDGES[i].a], B = VERTS[EDGES[i].b];
    var ax = px(L, A.x), ay = py(L, A.y), bx = px(L, B.x), by = py(L, B.y);
    var f = 0.2, x1 = ax + (bx - ax) * f, y1 = ay + (by - ay) * f, x2 = bx + (ax - bx) * f, y2 = by + (ay - by) * f;
    ctx.setColor('#000000');
    ctx.setLineWidth(Math.round(R * 0.2));
    ctx.drawLine(Math.round(x1), Math.round(y1), Math.round(x2), Math.round(y2));
    if (o === BOT) {
      ctx.setColor('#ffffff');
      ctx.setLineWidth(Math.max(2, Math.round(R * 0.2) - 6));
      ctx.drawLine(Math.round(x1), Math.round(y1), Math.round(x2), Math.round(y2));
    }
  }
  ctx.setLineWidth(1);
  // buildings
  for (i = 0; i < VERTS.length; i++) {
    if (s.vo[i] < 0) continue;
    var vx = px(L, VERTS[i].x), vy = py(L, VERTS[i].y), sz = R * 0.17;
    if (s.vl[i] === 2) drawCity(ctx, vx, vy, sz, s.vo[i]);
    else drawTown(ctx, vx, vy, sz, s.vo[i]);
  }
}

function activeKind(s) {
  if (s.phase === 'setup') return s.setupSub;
  if (s.phase === 'robber') return 'robber';
  if (s.mode === 'road' || s.mode === 'town' || s.mode === 'city') return s.mode;
  return '';
}

function drawTargets(ctx, env, s, L) {
  var kind = activeKind(s);
  if (!kind) return;
  var spots = legalSpots(s, YOU, kind), R = L.R, z = Math.round(R * 0.5), i;
  for (i = 0; i < spots.length; i++) {
    var x, y, id;
    if (kind === 'robber') {
      var h = spots[i];
      x = px(L, HEXES[h].x); y = py(L, HEXES[h].y);
      ctx.setColor('#000000'); ctx.setLineWidth(3);
      ctx.drawCircle(Math.round(x), Math.round(y), Math.round(R * 0.48));
      ctx.setLineWidth(1);
      env.hitZone(Math.round(x - R * 0.6), Math.round(y - R * 0.6), Math.round(R * 1.2), Math.round(R * 1.2), 'h' + h);
      continue;
    }
    if (kind === 'road') {
      var A = VERTS[EDGES[spots[i]].a], B = VERTS[EDGES[spots[i]].b];
      x = px(L, (A.x + B.x) / 2); y = py(L, (A.y + B.y) / 2); id = 'e' + spots[i];
    } else {
      x = px(L, VERTS[spots[i]].x); y = py(L, VERTS[spots[i]].y); id = 'v' + spots[i];
    }
    var r = Math.round(R * 0.15);
    if (kind === 'city') {
      ctx.setColor('#000000'); ctx.setLineWidth(3);
      ctx.drawCircle(Math.round(x), Math.round(y), Math.round(R * 0.36));
      ctx.setLineWidth(1);
    } else {
      ctx.setColor('#000000'); ctx.fillCircle(Math.round(x), Math.round(y), r + 2);
      ctx.setColor('#ffffff'); ctx.fillCircle(Math.round(x), Math.round(y), r - 1);
      ctx.setColor('#000000'); ctx.fillCircle(Math.round(x), Math.round(y), Math.max(2, Math.round(r / 3)));
    }
    env.hitZone(Math.round(x - z / 2), Math.round(y - z / 2), z, z, id);
  }
}

function drawPanel(ctx, env, s, L) {
  var W = L.W, k = L.k, y = L.panelY, x0 = PAD, w = W - 2 * PAD;
  ctx.setColor('#000000');
  ctx.fillRect(0, y, W, RULE);
  y += Math.round(8 * k);

  // score strip + dice
  var dsz = Math.round(36 * k);
  ctx.setFont(Math.round(FONT.body * k));
  var lr = longestRoad(s, YOU), lb = longestRoad(s, BOT);
  ctx.fillText('You ' + vp(s, YOU) + (s.lrHolder === YOU ? '*' : '') + '  Bot ' + vp(s, BOT) + (s.lrHolder === BOT ? '*' : '') + '  / ' + GOAL_VP, x0, y + 2);
  ctx.setFont(Math.round(FONT.small * k));
  ctx.fillText('Roads ' + lr + ' vs ' + lb + '   Bot cards ' + sum(s.hand[BOT]), x0, y + Math.round(24 * k));
  if (s.dice[0]) {
    drawDie(ctx, W - PAD - dsz * 2 - 6, y, dsz, s.dice[0]);
    drawDie(ctx, W - PAD - dsz, y, dsz, s.dice[1]);
  }
  y += dsz + Math.round(8 * k);

  // resources (tap targets in trade mode)
  var rw = Math.floor((w - 4 * 6) / 5), rh = Math.round(46 * k);
  for (var r = 0; r < 5; r++) {
    var rx = x0 + r * (rw + 6), sel = s.mode === 'trade' && s.tradeGive === r;
    ctx.setColor('#000000');
    if (sel) ctx.fillRect(rx, y, rw, rh);
    else {
      ctx.fillRect(rx, y, rw, 2); ctx.fillRect(rx, y + rh - 2, rw, 2);
      ctx.fillRect(rx, y, 2, rh); ctx.fillRect(rx + rw - 2, y, 2, rh);
    }
    ctx.setColor(sel ? '#ffffff' : '#000000');
    ctx.setFont(Math.round(FONT.small * k));
    textC(ctx, RES[r], rx + rw / 2, y + 4);
    ctx.setFont(Math.round(FONT.body * k));
    textC(ctx, String(s.hand[YOU][r]), rx + rw / 2, y + rh - FONT.body * k - 4);
    if (s.mode === 'trade') env.hitZone(rx, y, rw, rh, 'res' + r);
  }
  ctx.setColor('#000000');
  y += rh + Math.round(6 * k);

  // log
  ctx.setFont(Math.round(FONT.small * k));
  for (var li = 0; li < 2 && li < s.log.length; li++) {
    ctx.fillText(truncateText(ctx, s.log[li], w), x0, y);
    y += Math.round(19 * k);
  }
  y += Math.round(4 * k);

  // buttons
  var bh = L.H - y - Math.round(8 * k), gap = 6, bw = Math.floor((w - 4 * gap) / 5);
  var btns;
  if (s.phase === 'over') btns = [['New game', 'new', true]];
  else btns = [
    s.phase === 'roll' ? ['Roll', 'roll', true] : ['End', 'end', s.phase === 'main'],
    ['Road', 'b_road', s.mode === 'road'],
    ['Town', 'b_town', s.mode === 'town'],
    ['City', 'b_city', s.mode === 'city'],
    ['Trade', 'b_trade', s.mode === 'trade']
  ];
  if (s.phase === 'setup' || s.phase === 'robber') {
    ctx.setFont(Math.round(FONT.body * k));
    textC(ctx, s.phase === 'robber' ? 'Tap a circled tile' : (s.setupSub === 'town' ? 'Tap a dot to place a town' : 'Tap a dot to place a road'), W / 2, y + (bh - FONT.body * k) / 2);
    return;
  }
  if (btns.length === 1) { drawButton(ctx, env, btns[0][0], x0, y, w, bh, btns[0][1], { filled: true }); return; }
  for (var b = 0; b < btns.length; b++)
    drawButton(ctx, env, btns[b][0], x0 + b * (bw + gap), y, bw, bh, btns[b][1], { filled: !!btns[b][2] });
}

// ── Widget ──────────────────────────────────────────────────────────────────
module.exports = {
  name: 'app.inkas',
  params: {},

  init(env) {
    if (!env.state.hexes || !env.state.vo) freshGame(env.state);
  },

  onInput(events, env) {
    return eachInputEvent(env, events, function (env) {
      var s = env.state, hit = env.input.hit, key = env.input.key;
      var txt = env.input.text ? env.input.text.toLowerCase() : '';
      // Escape cancels a pending build/trade instead of leaving the game
      if (key === 'Escape' && s.mode) { s.mode = ''; s.tradeGive = -1; return claimed(); }
      if (handleBack(env)) return true;
      if (!hit && !txt && key !== 'Enter') return false;
      if (hit === 'new' || hit === 'new_hdr') { freshGame(s); return true; }
      if (s.phase === 'over') return false;
      if (hit === 'roll' || ((txt === 'r' || key === 'Enter') && s.phase === 'roll')) doRoll(s);
      else if (hit === 'end' || ((txt === 'e' || key === 'Enter') && s.phase === 'main')) doEnd(s);
      else if (hit === 'b_road' || txt === 'o') pickBuild(s, 'road');
      else if (hit === 'b_town' || txt === 't') pickBuild(s, 'town');
      else if (hit === 'b_city' || txt === 'c') pickBuild(s, 'city');
      else if (hit === 'b_trade' || txt === 'b') pickTrade(s);
      else if (hit && hit[0] === 'v') tapVertex(s, +hit.slice(1));
      else if (hit && hit[0] === 'e') tapEdge(s, +hit.slice(1));
      else if (hit && hit[0] === 'h') tapHex(s, +hit.slice(1));
      else if (hit && hit.slice(0, 3) === 'res') tapRes(s, +hit.slice(3));
      else return false;
      return true;
    });
  },

  render(ctx, env) {
    var s = env.state;
    ctx.clear('#ffffff');
    var top = drawHeader(ctx, env, 'Inkas', { action: { label: 'New', id: 'new_hdr' } });
    var L = layout(env, top);
    drawBoard(ctx, env, s, L);
    drawTargets(ctx, env, s, L);
    drawPanel(ctx, env, s, L);
  }
};
