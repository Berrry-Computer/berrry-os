// Inkas -- a solo Catan-style island game for Berrry OS, built from a photo of
// the "Catan: Rise of the Inkas" box. You vs one bot on the classic 19-hex
// board. Rolls produce Wood / Clay / Llama / Quinoa / Stone; spend them on
// roads, towns, cities and development cards. Harbors (3:1 / 2:1), robber on
// 7 with a chosen discard, Longest Road and Largest Army (+2 each).
// First to GOAL_VP wins.
//
// Portable: only ctx, env.state and env.hitZone. Layout scales from env.w/h.

var GOAL_VP = 10;
var RES = ['Wood', 'Clay', 'Llama', 'Quinoa', 'Stone'];
var RES_HEX = ['WOOD', 'CLAY', 'LLAMA', 'QUINOA', 'STONE', 'DESERT'];
var RES_FILL = ['#b4b4b4', '#d2d2d2', '#f4f4f4', '#e2e2e2', '#9c9c9c', '#ffffff'];
var COST = {
  road: [1, 1, 0, 0, 0],
  town: [1, 1, 1, 1, 0],
  city: [0, 0, 0, 2, 3],
  dev:  [0, 0, 1, 1, 1]
};
var LIMIT = { road: 15, town: 5, city: 4 };
var YOU = 0, BOT = 1;
var WHO = ['You', 'Bot'];

// Development cards
var KNIGHT = 0, ROADS2 = 1, MONO = 2, PLENTY = 3, VPCARD = 4;
var DEV_NAME = ['Knight', 'Road Building', 'Monopoly', 'Year of Plenty', 'Victory Point'];
var DEV_DESC = [
  'Move the robber and steal a card.',
  'Build 2 roads for free.',
  'Take all of one resource from the bot.',
  'Take any 2 resources from the bank.',
  '+1 point, counted automatically.'
];
var DEV_DECK = [14, 2, 2, 2, 5];

// ── Board topology (unit hex radius, pointy-top), computed once ─────────────
var SQ3 = Math.sqrt(3);
var HEXES = [];      // {q, r, x, y}
var VERTS = [];      // {x, y, hexes:[], nbrs:[], edges:[]}
var EDGES = [];      // {a, b}
var HEX_V = [];      // hex -> 6 vertex ids
var HEX_NB = [];     // hex -> neighbour hex ids
var COAST = [];      // coastal edge ids, ordered around the island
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
      if (ekey[ek] != null) { EDGES[ekey[ek]].n++; continue; }
      ekey[ek] = EDGES.length;
      VERTS[a].nbrs.push(b); VERTS[b].nbrs.push(a);
      VERTS[a].edges.push(EDGES.length); VERTS[b].edges.push(EDGES.length);
      EDGES.push({ a: a, b: b, n: 1 });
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
  for (var e = 0; e < EDGES.length; e++) if (EDGES[e].n === 1) COAST.push(e);
  COAST.sort(function (p, q2) {
    function ang(id) { var A = VERTS[EDGES[id].a], B = VERTS[EDGES[id].b]; return Math.atan2(A.y + B.y, A.x + B.x); }
    return ang(p) - ang(q2);
  });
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
function cap(t) { return t[0].toUpperCase() + t.slice(1); }

function newBoard() {
  var types = [0,0,0,0, 1,1,1, 2,2,2,2, 3,3,3,3, 4,4,4, 5];
  var nums = [2,3,3,4,4,5,5,6,6,8,8,9,9,10,10,11,11,12];
  var hexes;
  for (var tries = 0; tries < 300; tries++) {
    shuffle(types); shuffle(nums);
    hexes = [];
    var ni = 0;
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
    if (ok) break;
  }
  return hexes;
}

function newPorts() {
  // 9 harbors spread evenly round the coast: four 3:1, one 2:1 per resource
  var kinds = shuffle([-1, -1, -1, -1, 0, 1, 2, 3, 4]);
  var off = rint(3), ports = [];
  for (var i = 0; i < 9; i++) ports.push({ e: COAST[(off + Math.round(i * COAST.length / 9)) % COAST.length], r: kinds[i] });
  return ports;
}

function newDeck() {
  var d = [];
  for (var t = 0; t < 5; t++) for (var i = 0; i < DEV_DECK[t]; i++) d.push(t);
  return shuffle(d);
}

function freshGame(s) {
  s.hexes = newBoard();
  s.ports = newPorts();
  s.robber = 0;
  for (var h = 0; h < 19; h++) if (s.hexes[h].t === 5) s.robber = h;
  s.vo = []; s.vl = []; s.eo = [];
  for (var v = 0; v < VERTS.length; v++) { s.vo.push(-1); s.vl.push(0); }
  for (var e = 0; e < EDGES.length; e++) s.eo.push(-1);
  s.hand = [[0,0,0,0,0], [0,0,0,0,0]];
  s.dev = [[0,0,0,0,0], [0,0,0,0,0]];       // cards held
  s.devNew = [[0,0,0,0,0], [0,0,0,0,0]];    // bought this turn (not playable yet)
  s.devPlayed = false;                       // one card per turn
  s.deck = newDeck();
  s.knights = [0, 0];
  s.lrHolder = -1;
  s.laHolder = -1;
  s.phase = 'setup';
  s.setupIdx = 0;          // order YOU, BOT, BOT, YOU
  s.setupSub = 'town';
  s.setupV = -1;
  s.mode = '';
  s.view = '';             // '' board | 'cards'
  s.confirmNew = false;
  s.tradeGive = -1;
  s.freeRoads = 0;
  s.plentyLeft = 0;
  s.discardLeft = 0;
  s.discardThen = '';
  s.robberThen = '';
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

// Best bank rate for resource r: 4:1, 3:1 at any harbor, 2:1 at its own one.
function rate(s, p, r) {
  var best = 4;
  for (var i = 0; i < s.ports.length; i++) {
    var pt = s.ports[i], E = EDGES[pt.e];
    if (s.vo[E.a] !== p && s.vo[E.b] !== p) continue;
    if (pt.r === -1) best = Math.min(best, 3);
    else if (pt.r === r) best = 2;
  }
  return best;
}
function portAt(s, v) {
  for (var i = 0; i < s.ports.length; i++) {
    var E = EDGES[s.ports[i].e];
    if (E.a === v || E.b === v) return s.ports[i];
  }
  return null;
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
function updateArmy(s, p) {
  var held = s.laHolder >= 0 ? s.knights[s.laHolder] : 2;
  if (s.laHolder !== p && s.knights[p] > held) {
    s.laHolder = p;
    addLog(s, WHO[p] + (p === YOU ? ' take' : ' takes') + ' Largest Army (+2).');
  }
}
// Points everyone can see; hidden Victory Point cards are added for the owner.
function publicVp(s, p) {
  return count(s, p, 1) + 2 * count(s, p, 2) + (s.lrHolder === p ? 2 : 0) + (s.laHolder === p ? 2 : 0);
}
function vp(s, p) { return publicVp(s, p) + s.dev[p][VPCARD]; }
function checkWin(s) {
  for (var p = 0; p < 2; p++) if (vp(s, p) >= GOAL_VP) {
    s.winner = p; s.phase = 'over'; s.mode = ''; s.view = '';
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

// Bot discards automatically, keeping a spread.
function botDiscard(s) {
  var n = sum(s.hand[BOT]);
  if (n <= 7) return '';
  var drop = Math.floor(n / 2);
  for (var k = 0; k < drop; k++) {
    var m = 0;
    for (var r = 1; r < 5; r++) if (s.hand[BOT][r] > s.hand[BOT][m]) m = r;
    s.hand[BOT][m]--;
  }
  return 'bot discarded ' + drop;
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

function playable(s, p, t) {
  return t !== VPCARD && !s.devPlayed && s.dev[p][t] - s.devNew[p][t] > 0;
}
function useCard(s, p, t) { s.dev[p][t]--; s.devPlayed = true; }
function endTurnReset(s, p) { s.devNew[p] = [0,0,0,0,0]; s.devPlayed = false; }

// ── Bot ─────────────────────────────────────────────────────────────────────
function vertScore(s, v, p) {
  var sc = 0, seen = {};
  var hs = VERTS[v].hexes;
  for (var i = 0; i < hs.length; i++) {
    var hx = s.hexes[hs[i]];
    if (hx.t === 5) continue;
    var w = pips(hx.n);
    if (hs[i] === s.robber) w *= 0.3;
    sc += w;
    if (!seen[hx.t]) { sc += 1.2; seen[hx.t] = 1; }
  }
  if (portAt(s, v)) sc += 1;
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
function botRobberHex(s) {
  return bestOf(legalSpots(s, BOT, 'robber'), function (x) {
    var sc = 0, vs = HEX_V[x];
    for (var i = 0; i < 6; i++) {
      if (s.vo[vs[i]] === YOU) sc += pips(s.hexes[x].n) * s.vl[vs[i]];
      if (s.vo[vs[i]] === BOT) sc -= 20;
    }
    return sc;
  });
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
      var rt = rate(s, BOT, give);
      if (hand[give] - cost[give] >= rt) { hand[give] -= rt; hand[need]++; return rt + ' ' + RES[give] + '>' + RES[need]; }
    }
  }
  return '';
}

// Progress cards: returns a note when the bot played one.
function botProgress(s, goal) {
  var hand = s.hand[BOT];
  if (playable(s, BOT, PLENTY)) {
    useCard(s, BOT, PLENTY);
    var took = [];
    for (var k = 0; k < 2; k++) {
      var r = 0, gap = -1;
      for (var i = 0; i < 5; i++) if (goal[i] - hand[i] > gap) { gap = goal[i] - hand[i]; r = i; }
      hand[r]++; took.push(RES[r]);
    }
    return 'played Year of Plenty (' + took.join('+') + ')';
  }
  if (playable(s, BOT, MONO)) {
    var best = 0;
    for (var j = 1; j < 5; j++) if (s.hand[YOU][j] > s.hand[YOU][best]) best = j;
    if (s.hand[YOU][best] >= 2) {
      useCard(s, BOT, MONO);
      var n = s.hand[YOU][best];
      s.hand[YOU][best] = 0; hand[best] += n;
      return 'played Monopoly, took your ' + n + ' ' + RES[best];
    }
  }
  if (playable(s, BOT, ROADS2) && roadCount(s, BOT) < LIMIT.road && legalSpots(s, BOT, 'road').length) {
    useCard(s, BOT, ROADS2);
    for (var m = 0; m < 2 && roadCount(s, BOT) < LIMIT.road; m++) {
      var roads = legalSpots(s, BOT, 'road');
      if (!roads.length) break;
      placeRoad(s, BOT, bestOf(roads, function (x) { return roadScore(s, x); }));
    }
    return 'played Road Building';
  }
  return '';
}

function botKnight(s, notes) {
  var vs = HEX_V[s.robber], hurt = false;
  for (var i = 0; i < 6; i++) if (s.vo[vs[i]] === BOT) hurt = true;
  var wantsArmy = s.knights[BOT] + 1 >= 3 && s.laHolder !== BOT;
  if (!playable(s, BOT, KNIGHT) || !(hurt || wantsArmy)) return;
  useCard(s, BOT, KNIGHT);
  s.knights[BOT]++;
  notes.push('played a Knight, ' + moveRobber(s, BOT, botRobberHex(s)).replace('Bot ', '').replace('.', ''));
  updateArmy(s, BOT);
}

// Bot's turn, phase 1: maybe a knight, then roll. Pauses if you must discard.
function botTurn(s) {
  var notes = [];
  botKnight(s, notes);
  if (checkWin(s)) { addLog(s, 'Bot ' + notes.join(', ') + '.'); return; }
  var roll = rollDice(s);
  notes.push('rolled ' + roll);
  if (roll === 7) {
    var d = botDiscard(s);
    if (d) notes.push(d);
    s.botNotes = notes;
    if (sum(s.hand[YOU]) > 7) {
      s.discardLeft = Math.floor(sum(s.hand[YOU]) / 2);
      s.discardThen = 'bot';
      s.phase = 'discard';
      addLog(s, 'Bot ' + notes.join(', ') + '.');
      addLog(s, 'Discard ' + s.discardLeft + ': tap your resources.');
      return;
    }
    botRest(s);
    return;
  }
  var g = produce(s, roll);
  if (sum(g[YOU])) addLog(s, 'You ' + gainText(g[YOU]) + '.');
  s.botNotes = notes;
  botBuild(s);
}
// phase 2 after a 7: move the robber, then build
function botRest(s) {
  var notes = s.botNotes || [];
  notes.push(moveRobber(s, BOT, botRobberHex(s)).replace('Bot ', '').replace('.', ''));
  s.botNotes = notes;
  botBuild(s);
}
function botBuild(s) {
  var notes = s.botNotes || [];
  if (!s.devPlayed) botKnight(s, notes);
  for (var step = 0; step < 14 && s.phase !== 'over'; step++) {
    var hand = s.hand[BOT], did = '';
    // a spot only counts while there is a town piece left to put on it
    var towns = count(s, BOT, 1) < LIMIT.town ? legalSpots(s, BOT, 'town') : [];
    var cities = legalSpots(s, BOT, 'city');
    var canCityMore = count(s, BOT, 2) < LIMIT.city;
    if (cities.length && canCityMore && canPay(hand, COST.city)) {
      var cv = bestOf(cities, function (x) { return vertScore(s, x, BOT); });
      pay(hand, COST.city); s.vl[cv] = 2; did = 'built city';
    } else if (towns.length && canPay(hand, COST.town)) {
      var tv = bestOf(towns, function (x) { return vertScore(s, x, BOT); });
      pay(hand, COST.town); placeTown(s, BOT, tv); did = 'built town';
    } else if (!towns.length && roadCount(s, BOT) < LIMIT.road && canPay(hand, COST.road) && legalSpots(s, BOT, 'road').length) {
      var e = bestOf(legalSpots(s, BOT, 'road'), function (x) { return roadScore(s, x); });
      pay(hand, COST.road); placeRoad(s, BOT, e); did = 'built road';
    } else if (s.deck.length && canPay(hand, COST.dev) && !(towns.length && hand[0] && hand[1])) {
      pay(hand, COST.dev);
      var c = s.deck.pop();
      s.dev[BOT][c]++; s.devNew[BOT][c]++;
      did = 'bought a card';
    }
    if (!did) {
      var goal = towns.length ? COST.town : (cities.length && canCityMore) ? COST.city : COST.road;
      if (!s.devPlayed) {
        var pr = botProgress(s, goal);
        if (pr) { notes.push(pr); if (checkWin(s)) break; continue; }
      }
      var t = botTrade(s, goal);
      if (t) { notes.push('traded ' + t); continue; }
      break;
    }
    notes.push(did);
    if (checkWin(s)) break;
  }
  s.botNotes = null;
  addLog(s, 'Bot ' + notes.join(', ') + '.');
  endTurnReset(s, BOT);
  if (s.phase !== 'over') s.phase = 'roll';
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
  if (s.mode !== 'road' || !canRoad(s, YOU, e, -1)) return;
  if (s.freeRoads > 0) {
    placeRoad(s, YOU, e);
    s.freeRoads--;
    var more = s.freeRoads > 0 && roadCount(s, YOU) < LIMIT.road && legalSpots(s, YOU, 'road').length;
    if (!more) { s.freeRoads = 0; s.mode = ''; }
    addLog(s, more ? 'Free road built. One more.' : 'Free roads built.');
  } else {
    pay(s.hand[YOU], COST.road); placeRoad(s, YOU, e); s.mode = '';
    addLog(s, 'You built a road.');
  }
  checkWin(s);
}
function tapHex(s, h) {
  if (s.phase !== 'robber' || h === s.robber) return;
  addLog(s, moveRobber(s, YOU, h));
  s.phase = s.robberThen || 'main';
  s.robberThen = '';
}
function doRoll(s) {
  if (s.phase !== 'roll') return;
  s.view = '';
  var roll = rollDice(s);
  if (roll === 7) {
    var bd = botDiscard(s);
    if (sum(s.hand[YOU]) > 7) {
      s.discardLeft = Math.floor(sum(s.hand[YOU]) / 2);
      s.discardThen = 'robber';
      s.phase = 'discard';
      addLog(s, 'You rolled 7! ' + (bd ? cap(bd) + '. ' : '') + 'Discard ' + s.discardLeft + ': tap resources.');
      return;
    }
    addLog(s, 'You rolled 7! ' + (bd ? cap(bd) + '. ' : '') + 'Tap a tile for the robber.');
    s.phase = 'robber'; s.robberThen = 'main';
    return;
  }
  var g = produce(s, roll);
  addLog(s, 'You rolled ' + roll + ': ' + gainText(g[YOU]) + (sum(g[BOT]) ? '; bot ' + gainText(g[BOT]) : '') + '.');
  s.phase = 'main';
}
function doEnd(s) {
  if (s.phase !== 'main') return;
  s.mode = ''; s.tradeGive = -1; s.freeRoads = 0; s.view = '';
  endTurnReset(s, YOU);
  botTurn(s);
}
// A card mid-play (free roads, Monopoly, Year of Plenty) must finish first.
function cardPending(s) { return s.freeRoads > 0 || s.mode === 'mono' || s.mode === 'plenty'; }
// '' when you can build `kind` right now, else the reason you can't.
function whyNotBuild(s, kind) {
  if (s.phase !== 'main') return s.phase === 'roll' ? 'Roll first.' : 'Not now.';
  if (cardPending(s)) return 'Finish your card first.';
  var hand = s.hand[YOU];
  var have = kind === 'road' ? roadCount(s, YOU) : count(s, YOU, kind === 'town' ? 1 : 2);
  if (have >= LIMIT[kind]) return 'No ' + kind + 's left.';
  if (!canPay(hand, COST[kind])) return cap(kind) + ' needs ' + missing(hand, COST[kind]) + ' more.';
  if (!legalSpots(s, YOU, kind).length) return 'No legal spot for a ' + kind + '.';
  return '';
}
function canTradeAny(s) {
  for (var r = 0; r < 5; r++) if (s.hand[YOU][r] >= rate(s, YOU, r)) return true;
  return false;
}
function pickBuild(s, kind) {
  if (s.mode === kind && !cardPending(s)) { s.mode = ''; return; }
  var why = whyNotBuild(s, kind);
  if (why) { addLog(s, why); return; }
  s.tradeGive = -1; s.view = '';
  s.mode = kind;
  addLog(s, 'Tap a marked spot (' + costText(COST[kind]) + ').');
}
function tapRes(s, r) {
  var hand = s.hand[YOU];
  if (s.phase === 'discard') {
    if (hand[r] <= 0) return;
    hand[r]--; s.discardLeft--;
    if (s.discardLeft > 0) { s.log[0] = 'Discard ' + s.discardLeft + ' more: tap resources.'; return; }
    addLog(s, 'Discarded.');
    if (s.discardThen === 'bot') { s.phase = 'bot'; botRest(s); }
    else { s.phase = 'robber'; s.robberThen = 'main'; addLog(s, 'Tap a tile for the robber.'); }
    s.discardThen = '';
    return;
  }
  if (s.mode === 'mono') {
    var n = s.hand[BOT][r];
    s.hand[BOT][r] = 0; hand[r] += n;
    s.mode = '';
    addLog(s, 'Monopoly: took ' + n + ' ' + RES[r] + ' from the bot.');
    return;
  }
  if (s.mode === 'plenty') {
    hand[r]++; s.plentyLeft--;
    if (s.plentyLeft > 0) addLog(s, '+1 ' + RES[r] + '. Pick one more.');
    else { s.mode = ''; addLog(s, '+1 ' + RES[r] + '. Year of Plenty done.'); }
    return;
  }
  if (s.mode !== 'trade') return;
  if (s.tradeGive < 0) {
    var rt = rate(s, YOU, r);
    if (hand[r] < rt) { addLog(s, 'Need ' + rt + ' ' + RES[r] + ' to trade.'); return; }
    s.tradeGive = r;
    addLog(s, 'Give ' + rt + ' ' + RES[r] + ' for... tap one.');
  } else if (r === s.tradeGive) {
    s.tradeGive = -1;
    addLog(s, 'Bank trade: tap the resource to give.');
  } else {
    var g = s.tradeGive, rg = rate(s, YOU, g);
    hand[g] -= rg; hand[r]++;
    addLog(s, 'Traded ' + rg + ' ' + RES[g] + ' for 1 ' + RES[r] + '.');
    s.tradeGive = -1; s.mode = '';
  }
}
function pickTrade(s) {
  if (s.phase !== 'main') { addLog(s, s.phase === 'roll' ? 'Roll first.' : 'Not now.'); return; }
  if (s.freeRoads > 0 || s.mode === 'mono' || s.mode === 'plenty') { addLog(s, 'Finish your card first.'); return; }
  if (s.mode === 'trade') { s.mode = ''; s.tradeGive = -1; return; }
  s.view = '';
  if (!canTradeAny(s)) { addLog(s, 'Not enough of anything to trade (rates shown on cards).'); return; }
  s.mode = 'trade'; s.tradeGive = -1;
  addLog(s, 'Bank trade: tap the resource to give.');
}
function toggleCards(s) {
  if (s.phase !== 'main' && s.phase !== 'roll') { addLog(s, 'Not now.'); return; }
  if (s.freeRoads > 0 || s.mode === 'mono' || s.mode === 'plenty') { addLog(s, 'Finish your card first.'); return; }
  s.view = s.view === 'cards' ? '' : 'cards';
  if (s.view) { s.mode = ''; s.tradeGive = -1; }
}
function buyCard(s) {
  if (s.phase !== 'main') { addLog(s, 'Roll first.'); return; }
  if (!s.deck.length) { addLog(s, 'The deck is empty.'); return; }
  if (!canPay(s.hand[YOU], COST.dev)) { addLog(s, 'A card needs ' + missing(s.hand[YOU], COST.dev) + ' more.'); return; }
  pay(s.hand[YOU], COST.dev);
  var c = s.deck.pop();
  s.dev[YOU][c]++; s.devNew[YOU][c]++;
  addLog(s, 'You drew ' + DEV_NAME[c] + (c === VPCARD ? ' (+1 point).' : ' (playable next turn).'));
  checkWin(s);
}
function playCard(s, t) {
  if (!playable(s, YOU, t)) {
    addLog(s, s.devPlayed ? 'One card per turn.' : 'Cards bought this turn wait a turn.');
    return;
  }
  if (t !== KNIGHT && s.phase !== 'main') { addLog(s, 'Roll first.'); return; }
  if (t === ROADS2 && (roadCount(s, YOU) >= LIMIT.road || !legalSpots(s, YOU, 'road').length)) { addLog(s, 'No room for roads.'); return; }
  useCard(s, YOU, t);
  s.view = '';
  if (t === KNIGHT) {
    s.knights[YOU]++;
    updateArmy(s, YOU);
    s.robberThen = s.phase;
    s.phase = 'robber';
    addLog(s, 'Knight! Tap a tile for the robber.');
    checkWin(s);
  } else if (t === ROADS2) {
    s.freeRoads = 2; s.mode = 'road';
    addLog(s, 'Road Building: tap 2 spots.');
  } else if (t === MONO) {
    s.mode = 'mono';
    addLog(s, 'Monopoly: tap a resource to take.');
  } else if (t === PLENTY) {
    s.mode = 'plenty'; s.plentyLeft = 2;
    addLog(s, 'Year of Plenty: tap 2 resources.');
  }
}

// ── Layout ──────────────────────────────────────────────────────────────────
// Panel unit: the larger of the pixel room factor and the DPI factor the
// host applied to FONT, so the HUD grows with the type on a dense phone
// (A142 420dpi) as well as on a big panel. fk turns FONT.* (already DPI
// scaled) into the panel's text size.
function panelUnit(env) {
  var k = Math.max(1, Math.min(env.w / 600, env.h / 800));
  return Math.max(k, FONT.body / 18);
}
function panelFk(env) { return panelUnit(env) / (FONT.body / 18); }

function layout(env, top) {
  var W = env.w, H = env.h;
  var k = Math.max(1, Math.min(W / 600, H / 800));
  var u = panelUnit(env);
  var panelH = Math.round(222 * u);
  var boardTop = top + 2, boardH = H - panelH - boardTop;
  // island is ~8.7R wide x 8R tall; harbor labels hang ~0.8R + a label box
  // further out on each side
  var R = Math.floor(Math.min((W - 8 - 60 * k) / 10.3, (boardH - 4 - 36 * k) / 9.6));
  return {
    // k: board pixel factor. u/fk: panel unit and text multiplier (see
    // panelUnit). bf: board text scale -- labels live inside the hexes, so
    // they follow the hex radius (R is ~49 at 600x800), not the DPI.
    k: k, u: u, fk: panelFk(env), bf: Math.max(1, R / 49), R: R, W: W, H: H, top: boardTop, boardH: boardH,
    cx: Math.round(W / 2), cy: Math.round(boardTop + boardH / 2),
    panelY: H - panelH, panelH: panelH
  };
}
function px(L, x) { return L.cx + x * L.R; }
function py(L, y) { return L.cy + y * L.R; }

// ── Drawing ─────────────────────────────────────────────────────────────────
function hexPoly(L, h) {
  var hx = HEXES[h], pts = [];
  for (var i = 0; i < 6; i++) {
    var ang = Math.PI / 180 * (60 * i - 90);
    pts.push(Math.round(L.cx + (hx.x + Math.cos(ang)) * L.R), Math.round(L.cy + (hx.y + Math.sin(ang)) * L.R));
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
function box(ctx, x, y, w, h, t) {
  ctx.fillRect(x, y, w, t); ctx.fillRect(x, y + h - t, w, t);
  ctx.fillRect(x, y, t, h); ctx.fillRect(x + w - t, y, t, h);
}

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

function drawPorts(ctx, s, L) {
  var k = L.k;
  for (var i = 0; i < s.ports.length; i++) {
    var pt = s.ports[i], A = VERTS[EDGES[pt.e].a], B = VERTS[EDGES[pt.e].b];
    var mx = (A.x + B.x) / 2, my = (A.y + B.y) / 2, len = Math.sqrt(mx * mx + my * my);
    var ox = mx + mx / len * 0.8, oy = my + my / len * 0.8;
    var cx = px(L, ox), cy = py(L, oy);
    // piers to both corners
    ctx.setColor('#000000');
    ctx.setLineWidth(3);
    ctx.drawLine(Math.round(cx), Math.round(cy), Math.round(px(L, A.x)), Math.round(py(L, A.y)));
    ctx.drawLine(Math.round(cx), Math.round(cy), Math.round(px(L, B.x)), Math.round(py(L, B.y)));
    ctx.setLineWidth(1);
    var l1 = pt.r < 0 ? '3:1' : '2:1', l2 = pt.r < 0 ? 'any' : RES[pt.r];
    var pf = Math.max(14, Math.round(14 * L.bf));
    ctx.setFont(pf);
    var bw = Math.max(ctx.measureText(l2).width, ctx.measureText(l1).width) + 8, bh = Math.max(Math.round(34 * k), pf * 2 + 6);
    var bx = Math.round(cx - bw / 2), by = Math.round(cy - bh / 2);
    ctx.setColor('#ffffff'); ctx.fillRect(bx, by, Math.round(bw), bh);
    ctx.setColor('#000000'); box(ctx, bx, by, Math.round(bw), bh, 2);
    textC(ctx, l1, cx, by + 1);
    textC(ctx, l2, cx, by + bh - Math.max(Math.round(16 * k), pf + 3));
  }
}

function drawRoad(ctx, L, e, o) {
  var A = VERTS[EDGES[e].a], B = VERTS[EDGES[e].b];
  var ax = px(L, A.x), ay = py(L, A.y), bx = px(L, B.x), by = py(L, B.y);
  var f = 0.2, x1 = ax + (bx - ax) * f, y1 = ay + (by - ay) * f, x2 = bx + (ax - bx) * f, y2 = by + (ay - by) * f;
  var wd = Math.max(8, Math.round(L.R * 0.22));
  ctx.setColor('#000000');
  ctx.setLineWidth(wd);
  ctx.drawLine(Math.round(x1), Math.round(y1), Math.round(x2), Math.round(y2));
  if (o === BOT) {
    // white rail with black cross-ties: reads as "other player" even where it
    // sits on a black tile border
    ctx.setColor('#ffffff');
    ctx.setLineWidth(wd - 6);
    ctx.drawLine(Math.round(x1), Math.round(y1), Math.round(x2), Math.round(y2));
    ctx.setColor('#000000');
    ctx.setLineWidth(3);
    var dx = x2 - x1, dy = y2 - y1, len = Math.sqrt(dx * dx + dy * dy);
    var nx = -dy / len * (wd / 2), ny = dx / len * (wd / 2);
    var ties = Math.max(2, Math.round(len / 9));
    for (var i = 1; i < ties; i++) {
      var tx = x1 + dx * i / ties, ty = y1 + dy * i / ties;
      ctx.drawLine(Math.round(tx - nx), Math.round(ty - ny), Math.round(tx + nx), Math.round(ty + ny));
    }
  }
  ctx.setLineWidth(1);
}

function drawBoard(ctx, env, s, L) {
  var R = L.R, k = L.k, i, h;
  drawPorts(ctx, s, L);
  for (h = 0; h < 19; h++) {
    var hx = s.hexes[h], pts = hexPoly(L, h);
    ctx.setColor(RES_FILL[hx.t]);
    ctx.fillPolygon(pts);
    ctx.setColor('#000000');
    ctx.setLineWidth(3);
    strokePoly(ctx, pts);
  }
  ctx.setLineWidth(1);
  for (h = 0; h < 19; h++) {
    var t = s.hexes[h], cx = px(L, HEXES[h].x), cy = py(L, HEXES[h].y);
    ctx.setColor('#000000');
    ctx.setFont(Math.max(14, Math.round(14 * L.bf)));
    textC(ctx, RES_HEX[t.t], cx, cy - R * 0.72);
    if (t.n) {
      var tr = Math.round(R * 0.37), hot = t.n === s.lastRoll && s.phase !== 'setup';
      ctx.fillCircle(cx, cy, tr);
      ctx.setColor(hot ? '#000000' : '#ffffff');
      ctx.fillCircle(cx, cy, tr - 2);
      ctx.setColor(hot ? '#ffffff' : '#000000');
      var fs = Math.max(14, Math.round((t.n === 6 || t.n === 8 ? 19 : 16) * L.bf));
      ctx.setFont(Math.max(14, Math.round((t.n === 6 || t.n === 8 ? 19 : 16) * L.bf)));
      textC(ctx, String(t.n), cx, cy - fs * 0.62);
      var np = pips(t.n), pr = Math.max(2, Math.round(1.6 * k)), gap = pr * 3;
      for (i = 0; i < np; i++) ctx.fillCircle(Math.round(cx - (np - 1) * gap / 2 + i * gap), Math.round(cy + tr * 0.58), pr);
      ctx.setColor('#000000');
    }
    if (h === s.robber) {
      var rx = cx + R * 0.5, ry = cy + R * 0.32, rs = R * 0.17;
      ctx.setColor('#ffffff'); ctx.fillCircle(Math.round(rx), Math.round(ry - rs * 1.3), Math.round(rs * 0.8) + 2);
      ctx.fillRect(Math.round(rx - rs - 2), Math.round(ry - rs * 0.5 - 2), Math.round(rs * 2 + 4), Math.round(rs * 1.8 + 4));
      ctx.setColor('#000000'); ctx.fillCircle(Math.round(rx), Math.round(ry - rs * 1.3), Math.round(rs * 0.8));
      ctx.fillRoundRect(Math.round(rx - rs), Math.round(ry - rs * 0.5), Math.round(rs * 2), Math.round(rs * 1.8), Math.round(rs * 0.5));
    }
  }
  for (i = 0; i < EDGES.length; i++) if (s.eo[i] >= 0) drawRoad(ctx, L, i, s.eo[i]);
  for (i = 0; i < VERTS.length; i++) {
    if (s.vo[i] < 0) continue;
    var vx = px(L, VERTS[i].x), vy = py(L, VERTS[i].y), sz = R * 0.18;
    if (s.vl[i] === 2) drawCity(ctx, vx, vy, sz, s.vo[i]);
    else drawTown(ctx, vx, vy, sz, s.vo[i]);
  }
}

function activeKind(s) {
  if (s.phase === 'setup') return s.setupSub;
  if (s.phase === 'robber') return 'robber';
  if (s.phase !== 'main') return '';
  if (s.mode === 'road' || s.mode === 'town' || s.mode === 'city') return s.mode;
  return '';
}

function drawTargets(ctx, env, s, L) {
  var kind = activeKind(s);
  if (!kind) return;
  // Dot targets: half a hex side, grown toward the physical touch minimum
  // but under the road-midpoint spacing (0.87 R), so neighbours never overlap.
  var spots = legalSpots(s, YOU, kind), R = L.R, z = Math.round(R * 0.5), i;
  z = Math.max(z, Math.min(Math.round(R * 0.8), uiMinTouchPx(env)));
  for (i = 0; i < spots.length; i++) {
    var x, y, id;
    if (kind === 'robber') {
      var h = spots[i];
      x = px(L, HEXES[h].x); y = py(L, HEXES[h].y);
      ctx.setColor('#000000'); ctx.setLineWidth(3);
      ctx.drawCircle(Math.round(x), Math.round(y), Math.round(R * 0.5));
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
      ctx.drawCircle(Math.round(x), Math.round(y), Math.round(R * 0.38));
      ctx.setLineWidth(1);
    } else {
      ctx.setColor('#000000'); ctx.fillCircle(Math.round(x), Math.round(y), r + 2);
      ctx.setColor('#ffffff'); ctx.fillCircle(Math.round(x), Math.round(y), r - 1);
      ctx.setColor('#000000'); ctx.fillCircle(Math.round(x), Math.round(y), Math.max(2, Math.round(r / 3)));
    }
    env.hitZone(Math.round(x - z / 2), Math.round(y - z / 2), z, z, id);
  }
}

// Development cards screen, drawn over the board area.
function drawCards(ctx, env, s, L) {
  var k = L.u, x0 = PAD, w = L.W - 2 * PAD, y = L.top + Math.round(10 * k);
  var hand = s.dev[YOU];
  ctx.setColor('#000000');
  ctx.setFont(Math.round(FONT.title * L.fk));
  ctx.fillText('Development cards', x0, y);
  ctx.setFont(Math.round(FONT.small * L.fk));
  rightText(ctx, s.deck.length + ' left in deck', y + 6, L.W - PAD);
  y += Math.round(36 * k);

  var bw = Math.round(120 * k), bh = Math.round(50 * k);
  ctx.setFont(Math.round(FONT.body * L.fk));
  ctx.fillText('Buy a card', x0, y + 2);
  ctx.setFont(Math.round(FONT.small * L.fk));
  ctx.fillText(costText(COST.dev), x0, y + Math.round(26 * k));
  var canBuy = s.phase === 'main' && canPay(s.hand[YOU], COST.dev) && s.deck.length > 0;
  actionButton(ctx, env, 'Buy', L.W - PAD - bw, y, bw, bh, 'buy', false, canBuy);
  y += bh + Math.round(10 * k);
  ctx.fillRect(x0, y, w, RULE);
  y += Math.round(10 * k);

  var rowH = Math.round((L.panelY - y - 8) / 5);
  for (var t = 0; t < 5; t++) {
    var n = hand[t], fresh = s.devNew[YOU][t];
    ctx.setColor('#000000');
    ctx.setFont(Math.round(FONT.body * L.fk), 'bold');
    ctx.fillText(DEV_NAME[t] + '  x' + n + (fresh ? ' (' + fresh + ' new)' : ''), x0, y + 2);
    ctx.setFont(Math.round(FONT.small * L.fk));
    ctx.fillText(truncateText(ctx, DEV_DESC[t], w - bw - GAP), x0, y + Math.round(26 * k));
    if (t !== VPCARD && n > 0) {
      var ok = playable(s, YOU, t) && (t === KNIGHT || s.phase === 'main');
      actionButton(ctx, env, 'Play', L.W - PAD - bw, y, bw, Math.min(bh, rowH - 8), 'play' + t, false, ok);
    }
    y += rowH;
  }
}

function drawPanel(ctx, env, s, L) {
  var W = L.W, k = L.u, y = L.panelY, x0 = PAD, w = W - 2 * PAD;
  ctx.setColor('#000000');
  ctx.fillRect(0, y, W, RULE);
  y += Math.round(6 * k);

  // score strip + dice
  var dsz = Math.round(34 * k);
  ctx.setFont(Math.round(FONT.body * L.fk), 'bold');
  ctx.fillText('You ' + vp(s, YOU) + '  Bot ' + publicVp(s, BOT) + (sum(s.dev[BOT]) ? '+?' : '') + '  / ' + GOAL_VP, x0, y + 1);
  ctx.setFont(Math.round(FONT.small * L.fk));
  var tag = function (p, h) { return h === p ? '*' : ''; };
  ctx.fillText('Road ' + longestRoad(s, YOU) + tag(YOU, s.lrHolder) + ':' + longestRoad(s, BOT) + tag(BOT, s.lrHolder) +
    '  Army ' + s.knights[YOU] + tag(YOU, s.laHolder) + ':' + s.knights[BOT] + tag(BOT, s.laHolder) +
    '  Bot ' + sum(s.hand[BOT]) + 'c ' + sum(s.dev[BOT]) + 'd', x0, y + Math.round(22 * k));
  if (s.dice[0]) {
    drawDie(ctx, W - PAD - dsz * 2 - 6, y, dsz, s.dice[0]);
    drawDie(ctx, W - PAD - dsz, y, dsz, s.dice[1]);
  }
  y += dsz + Math.round(6 * k);

  // resources: tap targets while trading, discarding or playing a card
  var pickRes = s.phase === 'discard' || s.mode === 'trade' || s.mode === 'mono' || s.mode === 'plenty';
  // Box height from the measured label + count lines, so the count never
  // lands on the label whatever the host's font scaling.
  ctx.setFont(Math.round(FONT.small * L.fk));
  var lblH = textHeight(ctx, FONT.small);
  ctx.setFont(Math.round(FONT.body * L.fk), 'bold');
  var cntH = textHeight(ctx, FONT.body);
  var rw = Math.floor((w - 4 * 6) / 5);
  var rh = Math.max(Math.round(52 * k), lblH + cntH + 10);
  for (var r = 0; r < 5; r++) {
    var rx = x0 + r * (rw + 6), sel = s.mode === 'trade' && s.tradeGive === r;
    ctx.setColor('#000000');
    if (sel) ctx.fillRect(rx, y, rw, rh);
    else box(ctx, rx, y, rw, rh, pickRes ? 3 : 2);
    ctx.setColor(sel ? '#ffffff' : '#000000');
    ctx.setFont(Math.round(FONT.small * L.fk));
    var lbl = RES[r];
    if (s.mode === 'trade' && s.tradeGive < 0) lbl += ' ' + rate(s, YOU, r) + ':1';
    textC(ctx, lbl, rx + rw / 2, y + 3);
    ctx.setFont(Math.round(FONT.body * L.fk), 'bold');
    textC(ctx, String(s.hand[YOU][r]), rx + rw / 2, y + rh - cntH - 4);
    if (pickRes) env.hitZone(rx, y, rw, rh, 'res' + r);
  }
  ctx.setColor('#000000');
  y += rh + Math.round(5 * k);

  // log
  ctx.setFont(Math.round(FONT.small * L.fk));
  for (var li = 0; li < 2 && li < s.log.length; li++) {
    ctx.fillText(truncateText(ctx, s.log[li], w), x0, y);
    y += Math.round(18 * k);
  }
  y += Math.round(3 * k);

  var bh = L.H - y - Math.round(6 * k), gap = 6;
  if (s.confirmNew) {
    var hw = Math.floor((w - gap) / 2);
    drawButton(ctx, env, 'New game', x0, y, hw, bh, 'new_yes', { filled: true });
    drawButton(ctx, env, 'Keep playing', x0 + hw + gap, y, hw, bh, 'new_no', {});
    return;
  }
  if (s.phase === 'over') { drawButton(ctx, env, 'New game', x0, y, w, bh, 'new_yes', { filled: true }); return; }
  if (s.phase === 'setup' || s.phase === 'robber' || s.phase === 'discard') {
    ctx.setFont(Math.round(FONT.body * L.fk));
    var hint = s.phase === 'robber' ? 'Tap a circled tile' :
               s.phase === 'discard' ? 'Discard ' + s.discardLeft + ' more' :
               s.setupSub === 'town' ? 'Tap a dot to place a town' : 'Tap a dot to place a road';
    textC(ctx, hint, W / 2, y + (bh - FONT.body * k) / 2);
    return;
  }
  // [label, id, on (selected / primary), enabled]
  var main = s.phase === 'main' && !cardPending(s);
  var btns = [
    s.phase === 'roll' ? ['Roll', 'roll', true, true] : ['End', 'end', main && !s.mode, main],
    ['Road', 'b_road', s.mode === 'road', !whyNotBuild(s, 'road')],
    ['Town', 'b_town', s.mode === 'town', !whyNotBuild(s, 'town')],
    ['City', 'b_city', s.mode === 'city', !whyNotBuild(s, 'city')],
    ['Cards', 'b_cards', s.view === 'cards', (s.phase === 'main' || s.phase === 'roll') && !cardPending(s)],
    ['Trade', 'b_trade', s.mode === 'trade', main && canTradeAny(s)]
  ];
  var bw = Math.floor((w - (btns.length - 1) * gap) / btns.length);
  for (var b = 0; b < btns.length; b++)
    actionButton(ctx, env, btns[b][0], x0 + b * (bw + gap), y, bw, bh, btns[b][1], btns[b][2], btns[b][3]);
}

// Action button with three looks: on (filled), ready (outlined) and not yet
// available (light-gray fill, dashed border). The label stays black -- gray is
// decoration only on e-ink -- and a disabled button still takes taps so it can
// say what is missing.
function actionButton(ctx, env, label, x, y, w, h, id, on, enabled) {
  ctx.setFont(Math.round(FONT.body * panelFk(env)));
  if (enabled || on) { drawButton(ctx, env, label, x, y, w, h, id, { filled: on }); return; }
  var pressed = pressing(env, x, y, w, h);
  ctx.setColor(pressed ? '#bdbdbd' : '#e4e4e4');
  ctx.fillRect(x, y, w, h);
  ctx.setColor('#000000');
  var dash = 8, t = 2;
  for (var dx = 0; dx < w; dx += dash * 2) {
    var dw = Math.min(dash, w - dx);
    ctx.fillRect(x + dx, y, dw, t); ctx.fillRect(x + dx, y + h - t, dw, t);
  }
  for (var dy = 0; dy < h; dy += dash * 2) {
    var dh = Math.min(dash, h - dy);
    ctx.fillRect(x, y + dy, t, dh); ctx.fillRect(x + w - t, y + dy, t, dh);
  }
  var fitted = truncateText(ctx, label, w - GAP * 2), m = ctx.measureText(fitted);
  ctx.fillText(fitted, x + Math.floor((w - m.width) / 2), y + Math.floor((h - m.height) / 2));
  env.hitZone(x, y, w, h, id);
}

function askNew(s) {
  if (s.phase === 'over') { freshGame(s); return; }
  s.confirmNew = !s.confirmNew;
  if (s.confirmNew) addLog(s, 'Start over? This game will be lost.');
}

// ── Retained tree ───────────────────────────────────────────────────────────
var INKAS_HDR = { action: { label: 'New game', id: 'new_hdr' } };

function inkasTree(env) {
  var s = env.state, W = env.w, H = env.h;
  var top = uiHeaderHeight(env, INKAS_HDR);
  var t = env.input && env.input.touch;  // lint-render-input: allow
  var screen = ui.canvas({
    key: 'screen', x: 0, y: 0, w: W, h: H, origin: 'widget', zones: true,
    deps: [W, H, top, JSON.stringify(s), t && t.down ? [t.downX, t.downY] : null],
    transition: _UI_CUT,
    draw: function (ctx) {
      ctx.setColor('#ffffff');
      ctx.fillRect(0, 0, W, H);
      ctx.setColor('#000000');
      var L = layout(env, top);
      if (s.view === 'cards') drawCards(ctx, env, s, L);
      else { drawBoard(ctx, env, s, L); drawTargets(ctx, env, s, L); }
      drawPanel(ctx, env, s, L);
    }
  }).enter({ opacity: 1, scale: 1 });
  return ui.zstack({ key: 'inkas' }, [ui.header(env, 'Inkas', INKAS_HDR), screen]);
}

// ── Widget ──────────────────────────────────────────────────────────────────
module.exports = {
  name: 'app.inkas',
  params: {},

  init(env) {
    var s = env.state;
    if (!s.hexes || !s.vo || !s.ports || !s.dev) freshGame(s);   // old saves predate harbors/cards
  },

  onInput(events, env) {
    return eachInputEvent(env, events, function (env) {
      var s = env.state, hit = env.input.hit, key = env.input.key;
      var txt = env.input.text ? env.input.text.toLowerCase() : '';
      // Escape closes a dialog / sub-view / pending build instead of leaving
      if (key === 'Escape') {
        if (s.confirmNew) { s.confirmNew = false; return claimed(); }
        if (s.view) { s.view = ''; return claimed(); }
        if (s.mode === 'road' && s.freeRoads > 0) return claimed(false);
        if (s.mode && s.mode !== 'mono' && s.mode !== 'plenty') { s.mode = ''; s.tradeGive = -1; return claimed(); }
      }
      if (handleBack(env)) return true;
      if (!hit && !txt && key !== 'Enter') return false;
      if (hit === 'new_hdr') { askNew(s); return true; }
      if (hit === 'new_yes') { freshGame(s); return true; }
      if (hit === 'new_no') { s.confirmNew = false; return true; }
      if (s.confirmNew) {
        if (key === 'Enter' || txt === 'y') { freshGame(s); return true; }
        if (txt === 'n') { s.confirmNew = false; return true; }
        return false;
      }
      if (s.phase === 'over') return false;
      if (hit === 'roll' || ((txt === 'r' || key === 'Enter') && s.phase === 'roll')) doRoll(s);
      else if (hit === 'end' || ((txt === 'e' || key === 'Enter') && s.phase === 'main' && !s.mode)) doEnd(s);
      else if (hit === 'b_road' || txt === 'o') pickBuild(s, 'road');
      else if (hit === 'b_town' || txt === 't') pickBuild(s, 'town');
      else if (hit === 'b_city' || txt === 'c') pickBuild(s, 'city');
      else if (hit === 'b_cards' || txt === 'd') toggleCards(s);
      else if (hit === 'b_trade' || txt === 'b') pickTrade(s);
      else if (hit === 'buy') buyCard(s);
      else if (hit && hit.slice(0, 4) === 'play') playCard(s, +hit.slice(4));
      else if (hit && hit.slice(0, 3) === 'res') tapRes(s, +hit.slice(3));
      else if (hit && hit[0] === 'v') tapVertex(s, +hit.slice(1));
      else if (hit && hit[0] === 'e') tapEdge(s, +hit.slice(1));
      else if (hit && hit[0] === 'h') tapHex(s, +hit.slice(1));
      else return false;
      return true;
    });
  },

  // Retained tree (uiTreeMode): the header card (with New game) over one
  // screen card -- board and targets or the cards view, plus the panel --
  // repainted when the game or a press changes it. The card spans the whole
  // screen so the board's fractional geometry lands exactly as the frame drew
  // it (a layer at a nonzero offset rounds). Without a layer engine (or
  // embedded in modal_host) render() paints the same tree.
  layout(env) { return uiTreeMode(env) ? inkasTree(env) : null; },

  render(ctx, env) {
    var s = env.state;
    // Inside modal_host our own header is hidden, so New lives in the host's
    // title bar; the host reports a tap on it via _modalActionFired.
    if (isEmbedded(env) && env.cacheShared) {
      env.cacheShared('_modalHdr', { title: 'Inkas', action: 'New game' });
      if (env.cacheShared('_modalActionFired')) { env.cacheShared('_modalActionFired', null); askNew(s); }
    }
    ctx.clear('#ffffff');
    if (!uiTreeMode(env)) uiPaintTree(ctx, env, inkasTree(env));
  }
};
