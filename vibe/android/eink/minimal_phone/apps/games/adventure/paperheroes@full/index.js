// Heroes of Might and Paper — a Heroes-of-Might-and-Magic-lite for e-ink.
// A paper-craft world: roam a fogged adventure map, grab gold, flag mines,
// race a rival hero, recruit paper creatures at your keep, and fight tactical
// stack battles on a hex grid. Beat the enemy keep to win. Pure ctx drawing,
// portable (no android APIs). Art lives in _art.js (cut-paper silhouettes).

var art = require('./_art.js');
var STYLE = 'cut';
var VER = 3; // bump when the saved-state shape changes (old saves start fresh)

// ── Creatures ──────────────────────────────────────────────────────────
// att/def, min/max melee damage, hp, spd (battle move range in cells),
// shots (0 = melee only), tier, cost (gold), grow (weekly refill).
var CR = [
  {name:'Papercut',    att:3,  def:2,  min:1,  max:2,  hp:3,   spd:4, shots:0, tier:1, cost:60,   grow:14},
  {name:'Paper Archer',att:4,  def:3,  min:2,  max:3,  hp:5,   spd:4, shots:8, tier:1, cost:110,  grow:9},
  {name:'Card Golem',  att:6,  def:9,  min:3,  max:5,  hp:18,  spd:3, shots:0, tier:2, cost:250,  grow:7},
  {name:'Paper Wolf',  att:7,  def:4,  min:3,  max:5,  hp:10,  spd:7, shots:0, tier:2, cost:200,  grow:7},
  {name:'Ink Mage',    att:9,  def:6,  min:6,  max:9,  hp:20,  spd:5, shots:6, tier:3, cost:500,  grow:4},
  {name:'Paper Dragon',att:16, def:14, min:18, max:28, hp:120, spd:9, shots:0, tier:4, cost:2200, grow:1}
];
var C_CUT=0, C_ARCH=1, C_GOLEM=2, C_WOLF=3, C_MAGE=4, C_DRAGON=5;

// ── Map ────────────────────────────────────────────────────────────────
// A generated world, much larger than the screen: the map view is a camera
// you drag around (it follows the hero), plus a whole-world overview.
var WCOLS = 28, WROWS = 36;
var TREE=1, ROCK=2, WATER=3;          // terrain; all three block movement
var ROAD=1, BRIDGE=2;                 // s.road: decoration + guaranteed path
var HERO_MP = 8, RIVAL_MP = 6, SIGHT = 2, MINE_GOLD = 250, SHRINE_XP = 120;

// ── Battle grid ──
var BCOLS = 11, BROWS = 11;

// ── RNG ──
function rng(seed) { return (seed * 1103515245 + 12345) & 0x7fffffff; }
// LCG low bits cycle fast; hand out the high bits only.
function rnd(s) { s.rseed = rng(s.rseed); return s.rseed >>> 8; }
function randInt(s, a, b) { return a + (rnd(s) % (b - a + 1)); }

// ── Hex math (pointy-top, odd-r offset) — adventure map + battlefield ─────
function hexPtsWH(sx, sy, w, h) {
  var hw = w * 0.5, q = h * 0.25;
  return [sx + hw, sy, sx + w, sy + q, sx + w, sy + h - q,
          sx + hw, sy + h, sx, sy + h - q, sx, sy + q];
}
function inHexWH(lx, ly, w, h) {
  var hw = w * 0.5, q = h * 0.25, sl = q / hw;
  if (lx < 0 || lx > w || ly < 0 || ly > h) return false;
  if (lx < hw) { if (ly < q - sl * lx) return false; if (ly > h - q + sl * lx) return false; }
  else { if (ly < sl * (lx - hw)) return false; if (ly > h - sl * (lx - hw)) return false; }
  return true;
}
function strokeHexWH(ctx, sx, sy, w, h, lw) {
  var p = hexPtsWH(sx, sy, w, h);
  ctx.setLineWidth(lw || 2);
  for (var i = 0; i < 6; i++) { var a = i * 2, b = ((i + 1) % 6) * 2; ctx.drawLine(p[a], p[a + 1], p[b], p[b + 1]); }
  ctx.setLineWidth(1);
}
// Six hex neighbors of offset (col,row), returned as [col,row] pairs.
function hNeighbors(col, row) {
  var d = (row & 1) === 1
    ? [[-1, 0], [1, 0], [0, -1], [1, -1], [0, 1], [1, 1]]
    : [[-1, 0], [1, 0], [-1, -1], [0, -1], [-1, 1], [0, 1]];
  var o = [];
  for (var i = 0; i < 6; i++) o.push([col + d[i][0], row + d[i][1]]);
  return o;
}
function offToCube(col, row) { var q = col - ((row - (row & 1)) >> 1); return [q, row, -q - row]; }
function hDist(c1, r1, c2, r2) {
  var a = offToCube(c1, r1), b = offToCube(c2, r2);
  return (Math.abs(a[0] - b[0]) + Math.abs(a[1] - b[1]) + Math.abs(a[2] - b[2])) / 2;
}
function hAdjacent(c1, r1, c2, r2) { return hDist(c1, r1, c2, r2) === 1; }

// drawButton grows a button to at least FONT.body + PAD (99px on the 420dpi
// A142), so reserve the height it will actually draw, not a hardcoded 48.
function barH() { return Math.max(48, FONT.body + PAD); }
function estHdrY(env) {
  var top = 0; try { top = uiHeaderTopInset(env); } catch (e) {}
  return top + (PAD - 4) + (FONT.back + 14) + GAP + RULE + GAP;
}
// Fit regular pointy-top hexes (w = sqrt3/2 * h) into availW x availH.
function fitHex(cols, rows, availW, availH) {
  var R = 0.8660254;
  var hFromW = (availW / (cols + 0.5)) / R;
  var hFromH = availH / (0.75 * (rows - 1) + 1);
  var hexH = Math.max(24, Math.floor(Math.min(hFromW, hFromH)));
  var hexW = Math.floor(R * hexH), vrow = Math.round(hexH * 0.75);
  return { hexW: hexW, hexH: hexH, vrow: vrow,
           gw: cols * hexW + Math.floor(hexW / 2), gh: (rows - 1) * vrow + hexH };
}
function topLeft(L, col, row) {
  return { x: L.gx + col * L.hexW + ((row & 1) ? Math.floor(L.hexW / 2) : 0), y: L.gy + row * L.vrow };
}
function hexAt(L, cols, rows, tx, ty) {
  for (var r = 0; r < rows; r++) for (var c = 0; c < cols; c++) {
    var tl = topLeft(L, c, r);
    if (inHexWH(tx - tl.x, ty - tl.y, L.hexW, L.hexH)) return { c: c, r: r };
  }
  return null;
}

// Battlefield layout: info line, turn strip, grid, 2-line log, button bar.
// Derived purely from env + header y so render and hit-testing agree.
function battleLayout(env, y) {
  var W = env.w, H = env.h;
  var stripY = y;
  var stripS = Math.max(36, Math.min(64, Math.floor((W - PAD * 2) / 9)));
  var gridTop = stripY + stripS + GAP;
  var barY = H - uiFooterBottomPad(env) - barH() - GAP;
  var logY = barY - (FONT.small + 4) * 2 - 2;
  var availH = logY - gridTop - GAP;
  var L = fitHex(BCOLS, BROWS, W - PAD, availH);
  L.gx = Math.floor((W - L.gw) / 2);
  L.gy = gridTop + Math.max(0, Math.floor((availH - L.gh) / 2));
  L.stripY = stripY; L.stripS = stripS; L.barY = barY; L.logY = logY;
  return L;
}
// Map view: a camera over the world. Hexes are sized from the screen (about
// nine across), the view shows visC x visR whole hexes centred in the band,
// and partial hexes peek in at the edges so it reads as "the map goes on".
function mapLayout(env, y) {
  var W = env.w, H = env.h;
  var top = y;
  var barY = H - uiFooterBottomPad(env) - barH() - GAP;
  var msgY = barY - FONT.small - 6;
  var mh = msgY - GAP - top;
  var hexH = Math.max(44, Math.round(Math.min(W, H) / 9.5));
  var hexW = Math.round(0.8660254 * hexH), vrow = Math.round(hexH * 0.75);
  var visC = Math.max(3, Math.min(WCOLS, Math.floor((W - hexW / 2) / hexW)));
  var visR = Math.max(3, Math.min(WROWS, Math.floor((mh - hexH) / vrow) + 1));
  return { top: top, h: mh, w: W, hexW: hexW, hexH: hexH, vrow: vrow, visC: visC, visR: visR,
           gx: Math.floor((W - (visC * hexW + hexW / 2)) / 2),
           gy: top + Math.floor((mh - ((visR - 1) * vrow + hexH)) / 2),
           barY: barY, msgY: msgY };
}
function mapL(env, s) { return mapLayout(env, s.mapHdrY != null ? s.mapHdrY : estHdrY(env)); }
// Screen top-left of world cell (c,r) under the camera, plus a live pan offset.
function cellXY(L, s, c, r, pdx, pdy) {
  return { x: L.gx + (c - s.cam.c) * L.hexW + ((r & 1) ? Math.floor(L.hexW / 2) : 0) + (pdx || 0),
           y: L.gy + (r - s.cam.r) * L.vrow + (pdy || 0) };
}
function clampCam(s, L) {
  s.cam.c = Math.max(0, Math.min(WCOLS - L.visC, s.cam.c));
  s.cam.r = Math.max(0, Math.min(WROWS - L.visR, s.cam.r));
}
function centerCam(s, L, c, r) {
  s.cam.c = c - Math.floor(L.visC / 2); s.cam.r = r - Math.floor(L.visR / 2);
  clampCam(s, L);
}
// Keep the hero a hex away from the view's edge; recentre when it gets close.
function followHero(s, L) {
  var dc = s.hero.c - s.cam.c, dr = s.hero.r - s.cam.r;
  if (dc < 1 || dc > L.visC - 2 || dr < 1 || dr > L.visR - 2) centerCam(s, L, s.hero.c, s.hero.r);
}
function hexAtPoint(env, s, tx, ty) {
  var y = (s.battle && s.battle.hdrY != null) ? s.battle.hdrY : estHdrY(env);
  return hexAt(battleLayout(env, y), BCOLS, BROWS, tx, ty);
}
function hexAtPointMap(env, s, tx, ty) {
  var L = mapL(env, s);
  if (ty < L.top || ty > L.top + L.h) return null;
  for (var r = s.cam.r - 1; r <= s.cam.r + L.visR; r++) for (var c = s.cam.c - 1; c <= s.cam.c + L.visC; c++) {
    if (c < 0 || r < 0 || c >= WCOLS || r >= WROWS) continue;
    var p = cellXY(L, s, c, r);
    if (inHexWH(tx - p.x, ty - p.y, L.hexW, L.hexH)) return { c: c, r: r };
  }
  return null;
}
// Pick a hex neighbor from an arrow-key direction (best match by pixel angle).
function hexStep(s, dc, dr) {
  var h = s.hero, nb = hNeighbors(h.c, h.r);
  var best = null, bestScore = -1e9;
  for (var i = 0; i < 6; i++) {
    var nc = nb[i][0], nr = nb[i][1];
    var vx = (nc + (nr & 1) * 0.5) - (h.c + (h.r & 1) * 0.5);
    var vy = (nr - h.r) * 0.75;
    var score = vx * dc + vy * dr;
    if (score > bestScore) { bestScore = score; best = [nc, nr]; }
  }
  return best;
}

// ── Army helpers (garrison = [{cid,count}], count>0) ─────────────────────
function armyAdd(army, cid, n) {
  for (var i = 0; i < army.length; i++) if (army[i].cid === cid) { army[i].count += n; return; }
  army.push({ cid: cid, count: n });
}
function armyCount(army) { var t = 0; for (var i = 0; i < army.length; i++) t += army[i].count; return t; }
function armyHp(army) { var t = 0; for (var i = 0; i < army.length; i++) t += army[i].count * CR[army[i].cid].hp; return t; }

// ── Hero levels ──────────────────────────────────────────────────────────
var XP_AT = [0, 0, 100, 250, 450, 700, 1000];
function xpFor(level) { return level < XP_AT.length ? XP_AT[level] : 1000 + (level - 6) * 400; }
function gainXp(s, xp) {
  var h = s.hero, ups = [];
  h.xp += xp;
  while (h.xp >= xpFor(h.level + 1)) {
    h.level++;
    if (h.level % 2 === 0) { h.att++; h.spow++; ups.push('+1 att, +bolt'); }
    else { h.def++; ups.push('+1 def'); }
    h.maxMana += 2;
  }
  return ups.length ? ' Level ' + h.level + '! ' + ups[ups.length - 1] + ', +mana.' : '';
}

// ── World generation ─────────────────────────────────────────────────────
function idx(c, r) { return r * WCOLS + c; }
function inWorld(c, r) { return c >= 0 && r >= 0 && c < WCOLS && r < WROWS; }
// Random walk painting `kind`; dir >= 0 biases the walk into a ridge/line.
function walk(s, c, r, len, kind, dir) {
  for (var k = 0; k < len; k++) {
    if (inWorld(c, r)) s.map[idx(c, r)] = kind;
    var nb = hNeighbors(c, r), d = (dir >= 0 && rnd(s) % 10 < 7) ? dir : rnd(s) % 6;
    c = nb[d][0]; r = nb[d][1];
  }
}
// Cheapest path a -> b over terrain (grass 1, forest 3, water 4, rock 7;
// existing road is cheap so branches join it). Returns cell indices.
function roadPath(s, a, b) {
  var N = WCOLS * WROWS, dist = [], prev = [], done = [];
  for (var i = 0; i < N; i++) { dist.push(1e9); prev.push(-1); done.push(0); }
  var COST = [1, 3, 7, 4];
  dist[a] = 0;
  for (;;) {
    var u = -1, ud = 1e9;
    for (var j = 0; j < N; j++) if (!done[j] && dist[j] < ud) { ud = dist[j]; u = j; }
    if (u < 0 || u === b) break;
    done[u] = 1;
    var nb = hNeighbors(u % WCOLS, Math.floor(u / WCOLS));
    for (var k = 0; k < 6; k++) {
      if (!inWorld(nb[k][0], nb[k][1])) continue;
      var v = idx(nb[k][0], nb[k][1]);
      var w = s.road[v] ? 0.5 : COST[s.map[v]];
      if (ud + w < dist[v]) { dist[v] = ud + w; prev[v] = u; }
    }
  }
  var path = [];
  for (var p = b; p >= 0; p = prev[p]) path.unshift(p);
  return path;
}
function carveRoad(s, path) {
  for (var i = 0; i < path.length; i++) {
    var v = path[i];
    if (s.road[v]) continue;
    s.road[v] = s.map[v] === WATER ? BRIDGE : ROAD;
    s.map[v] = 0;
  }
}
function genWorld(s) {
  var N = WCOLS * WROWS, i;
  s.map = []; s.road = []; s.seen = [];
  for (i = 0; i < N; i++) { s.map.push(0); s.road.push(0); s.seen.push(0); }
  for (i = 0; i < 30; i++) walk(s, randInt(s, 0, WCOLS - 1), randInt(s, 0, WROWS - 1), randInt(s, 4, 11), TREE, -1);
  for (i = 0; i < 11; i++) walk(s, randInt(s, 0, WCOLS - 1), randInt(s, 0, WROWS - 1), randInt(s, 4, 8), ROCK, rnd(s) % 6);
  for (i = 0; i < 2; i++) walk(s, randInt(s, 2, WCOLS - 3), randInt(s, 4, WROWS - 5), randInt(s, 3, 6), WATER, -1);
  for (i = 0; i < 2; i++) { // rivers: meander top to bottom
    var c = randInt(s, 5 + i * 10, 12 + i * 10), r = 0;
    while (r < WROWS) {
      s.map[idx(c, r)] = WATER;
      var m = rnd(s) % 10;
      if (m < 1 && c > 1) c--; else if (m < 2 && c < WCOLS - 2) c++; else r++;
    }
  }
  s.home = { c: 2, r: WROWS - 3 };
  var keep = { c: WCOLS - 3, r: 2 };
  [s.home, keep].forEach(function (p) {
    for (var rr = p.r - 2; rr <= p.r + 2; rr++) for (var cc = p.c - 3; cc <= p.c + 3; cc++)
      if (inWorld(cc, rr) && hDist(p.c, p.r, cc, rr) <= 2) s.map[idx(cc, rr)] = 0;
  });
  var H = idx(s.home.c, s.home.r);
  carveRoad(s, roadPath(s, H, idx(keep.c, keep.r)));
  carveRoad(s, roadPath(s, H, idx(WCOLS - 3, WROWS - 4)));
  carveRoad(s, roadPath(s, idx(3, 3), idx(Math.floor(WCOLS / 2), Math.floor(WROWS / 2))));
  return keep;
}
// Cells reachable on foot from home (objects only go where you can walk).
function reachable(s) {
  var seenR = {}, q = [idx(s.home.c, s.home.r)], out = [];
  seenR[q[0]] = 1;
  while (q.length) {
    var u = q.shift(); out.push(u);
    var nb = hNeighbors(u % WCOLS, Math.floor(u / WCOLS));
    for (var k = 0; k < 6; k++) {
      if (!inWorld(nb[k][0], nb[k][1])) continue;
      var v = idx(nb[k][0], nb[k][1]);
      if (seenR[v] || s.map[v] !== 0) continue;
      seenR[v] = 1; q.push(v);
    }
  }
  return out;
}
var POOLS = [[C_CUT, C_ARCH], [C_WOLF, C_ARCH, C_GOLEM], [C_GOLEM, C_WOLF, C_MAGE], [C_MAGE, C_GOLEM, C_DRAGON]];
function populate(s, keep) {
  var cells = reachable(s), far = hDist(s.home.c, s.home.r, keep.c, keep.r);
  function frac(c, r) { return Math.min(1.1, hDist(s.home.c, s.home.r, c, r) / far); }
  function free(c, r, gap) {
    if (hDist(c, r, s.home.c, s.home.r) < 3 || hDist(c, r, keep.c, keep.r) < 2) return false;
    for (var i = 0; i < s.objs.length; i++) if (hDist(c, r, s.objs[i].c, s.objs[i].r) < gap) return false;
    return true;
  }
  function place(n, gap, make, onRoad) {
    for (var tries = 0; n > 0 && tries < 600; tries++) {
      var v = cells[rnd(s) % cells.length], c = v % WCOLS, r = Math.floor(v / WCOLS);
      if (onRoad && !s.road[v]) continue;
      if (!free(c, r, gap)) continue;
      var o = make(c, r, frac(c, r)); o.c = c; o.r = r; s.objs.push(o); n--;
    }
  }
  function mon(c, r, t) {
    var pool = POOLS[Math.min(3, Math.floor(t * 4))], cid = pool[rnd(s) % pool.length];
    var budget = 50 + t * t * 1100 + randInt(s, 0, 40);
    var o = { kind: 'mon', army: [{ cid: cid, count: Math.max(1, Math.round(budget / CR[cid].hp)) }],
              reward: { gold: Math.round((300 + t * 1300) / 50) * 50 } };
    if (t > 0.6 && rnd(s) % 3 === 0) o.reward.chest = 1;
    return o;
  }
  s.objs = [];
  s.objs.push({ kind: 'enemy', c: keep.c, r: keep.r,
    army: [{ cid: C_ARCH, count: 20 }, { cid: C_WOLF, count: 14 }, { cid: C_GOLEM, count: 10 }, { cid: C_MAGE, count: 6 }, { cid: C_DRAGON, count: 2 }] });
  s.objs.push({ kind: 'rival', c: keep.c - 1, r: keep.r + 2,
    army: [{ cid: C_WOLF, count: 8 }, { cid: C_ARCH, count: 12 }, { cid: C_GOLEM, count: 4 }], reward: { gold: 1500 } });
  place(7, 4, function () { return { kind: 'mine', owner: null }; });
  place(2, 6, function () { return { kind: 'den' }; });
  place(4, 5, function () { return { kind: 'shrine', used: false }; });
  place(8, 3, mon, true);    // road guards
  place(12, 2, mon);
  place(7, 3, function (c, r, t) { return { kind: 'chest', amt: Math.round((1000 + t * 1500) / 100) * 100 }; });
  place(18, 2, function (c, r, t) { return { kind: 'gold', amt: Math.round((300 + t * 700) / 50) * 50 }; });
}

function newGame(env) { newGameState(env.state, (Date.now() & 0x7fffffff) || 12345); }
function newGameState(s, seed) {
  s.ver = VER;
  s.rseed = seed;
  s.screen = 'map';
  s.day = 1;
  s.gold = 2500;
  s.msg = 'Drag to look around. Tap a bold hex to march.';
  var keep = genWorld(s);
  s.hero = { c: s.home.c + 1, r: s.home.r, mp: HERO_MP, spow: 3, maxMana: 12, att: 0, def: 0, xp: 0, level: 1 };
  s.army = [{ cid: C_CUT, count: 20 }, { cid: C_ARCH, count: 12 }];
  s.garrison = [];
  s.townAvail = {}; s.townAvail[C_CUT] = 14; s.townAvail[C_ARCH] = 9; s.townAvail[C_GOLEM] = 7;
  s.denAvail = 8;
  populate(s, keep);
  s.cam = { c: 0, r: WROWS };   // clamped + centred on first render
  s.needFollow = true;
  s.battle = null;
  s.recruitAt = null;
  s.result = null;
  reveal(s, s.home.c, s.home.r, SIGHT);
  reveal(s, s.hero.c, s.hero.r, SIGHT);
}

function reveal(s, c, r, rad) {
  for (var rr = Math.max(0, r - rad); rr <= Math.min(WROWS - 1, r + rad); rr++)
    for (var cc = Math.max(0, c - rad - 1); cc <= Math.min(WCOLS - 1, c + rad + 1); cc++)
      if (hDist(c, r, cc, rr) <= rad) s.seen[rr * WCOLS + cc] = 1;
}
function seen(s, c, r) { return s.seen[r * WCOLS + c] === 1; }
function isFighter(o) { return o.kind === 'mon' || o.kind === 'enemy' || o.kind === 'rival'; }
// Index of the object on (c,r); a fighter wins over loot it is standing on.
function objAt(s, c, r) {
  var any = -1;
  for (var i = 0; i < s.objs.length; i++) {
    var o = s.objs[i];
    if (o.c !== c || o.r !== r) continue;
    if (isFighter(o)) return i;
    if (any < 0) any = i;
  }
  return any;
}
function findKind(s, kind) { for (var i = 0; i < s.objs.length; i++) if (s.objs[i].kind === kind) return i; return -1; }
function terrainBlocked(s, c, r) {
  if (c < 0 || c >= WCOLS || r < 0 || r >= WROWS) return true;
  return s.map[r * WCOLS + c] !== 0;
}
function mineIncome(s, who) {
  var n = 0;
  for (var i = 0; i < s.objs.length; i++) if (s.objs[i].kind === 'mine' && s.objs[i].owner === who) n += MINE_GOLD;
  return n;
}

// ── Map interaction ──────────────────────────────────────────────────────
function tryMove(s, c, r) {
  var h = s.hero;
  if (!hAdjacent(h.c, h.r, c, r)) return false;
  if (terrainBlocked(s, c, r)) { s.msg = 'Blocked terrain.'; return true; }
  if (h.mp <= 0) { s.msg = 'Out of moves — End day.'; return true; }

  var oi = objAt(s, c, r);
  if (oi >= 0 && isFighter(s.objs[oi])) {
    var o = s.objs[oi];
    startBattle(s, o.army, {
      moveTo: { c: c, r: r }, removeObj: oi,
      reward: o.reward || null, winGame: o.kind === 'enemy'
    });
    return true;
  }
  h.c = c; h.r = r; h.mp--;
  s.needFollow = true;
  reveal(s, c, r, SIGHT);
  resolveTile(s, c, r);
  return true;
}

function resolveTile(s, c, r) {
  if (c === s.home.c && r === s.home.r) {
    var g = joinGarrison(s);
    s.msg = g ? 'Home. ' + g + ' troops from the garrison joined you.' : 'Home at the keep.';
    return;
  }
  var oi = objAt(s, c, r);
  if (oi < 0) { s.msg = 'Marching. (' + s.hero.mp + ' moves left)'; return; }
  var o = s.objs[oi];
  if (o.kind === 'gold') { s.gold += o.amt; s.msg = 'Found ' + o.amt + ' gold!'; s.objs.splice(oi, 1); }
  else if (o.kind === 'chest') { s.gold += o.amt; s.msg = 'Treasure chest: +' + o.amt + ' gold!'; s.objs.splice(oi, 1); }
  else if (o.kind === 'mine') {
    if (o.owner === 'you') s.msg = 'Your mine. +' + MINE_GOLD + ' gold a day.';
    else { s.msg = (o.owner === 'rival' ? 'Mine retaken!' : 'Mine flagged!') + ' +' + MINE_GOLD + ' gold a day.'; o.owner = 'you'; }
  }
  else if (o.kind === 'shrine') {
    if (o.used) s.msg = 'The shrine is quiet.';
    else { o.used = true; s.msg = 'Paper shrine: +' + SHRINE_XP + ' xp.' + gainXp(s, SHRINE_XP); }
  }
  else if (o.kind === 'den') { s.recruitAt = 'den'; s.screen = 'town'; s.msg = 'Wolf den — recruit here.'; }
  else s.msg = 'Marching. (' + s.hero.mp + ' moves left)';
}

function endDay(s) {
  s.hero.mp = HERO_MP;
  s.day++;
  var notes = [];
  var inc = mineIncome(s, 'you');
  if (inc) { s.gold += inc; notes.push('Mines +' + inc + '.'); }
  if (s.day % 7 === 1) {
    s.townAvail[C_CUT] = (s.townAvail[C_CUT] || 0) + CR[C_CUT].grow;
    s.townAvail[C_ARCH] = (s.townAvail[C_ARCH] || 0) + CR[C_ARCH].grow;
    s.townAvail[C_GOLEM] = (s.townAvail[C_GOLEM] || 0) + CR[C_GOLEM].grow;
    s.denAvail += CR[C_WOLF].grow;
    var ri = findKind(s, 'rival');
    if (ri >= 0) { armyAdd(s.objs[ri].army, C_WOLF, 3); armyAdd(s.objs[ri].army, C_ARCH, 4); }
    notes.push('Week ' + (Math.floor((s.day - 1) / 7) + 1) + ': creatures replenished!');
  }
  s.msg = 'Day ' + s.day + '. ' + notes.join(' ');
  var rv = rivalTurn(s);
  if (rv) s.msg = rv;
}

// ── Rival hero ───────────────────────────────────────────────────────────
// Each night the rival walks up to RIVAL_MP hexes toward the nearest loot,
// mine it doesn't own, or (after the first week) you, when you're close. Gold makes its army grow.
function rivalTurn(s) {
  var ri = findKind(s, 'rival');
  if (ri < 0) return null;
  var R = s.objs[ri], h = s.hero;
  var N = WCOLS * WROWS, dist = [], prev = [];
  for (var i = 0; i < N; i++) { dist.push(-1); prev.push(-1); }
  function passable(c, r) {
    if (terrainBlocked(s, c, r)) return false;
    if (c === s.home.c && r === s.home.r) return false;
    var oi = objAt(s, c, r);
    return !(oi >= 0 && isFighter(s.objs[oi]) && s.objs[oi] !== R) || (c === h.c && r === h.r);
  }
  var start = R.r * WCOLS + R.c, q = [start];
  dist[start] = 0;
  while (q.length) {
    var k = q.shift(), kc = k % WCOLS, kr = Math.floor(k / WCOLS);
    if (kc === h.c && kr === h.r && k !== start) continue; // can't path through the hero
    var nb = hNeighbors(kc, kr);
    for (var j = 0; j < 6; j++) {
      var nc = nb[j][0], nr = nb[j][1];
      if (nc < 0 || nc >= WCOLS || nr < 0 || nr >= WROWS) continue;
      var nk = nr * WCOLS + nc;
      if (dist[nk] >= 0 || !passable(nc, nr)) continue;
      dist[nk] = dist[k] + 1; prev[nk] = k; q.push(nk);
    }
  }
  var best = -1, bestD = 1e9;
  var hk = h.r * WCOLS + h.c;
  if (s.day > 7 && dist[hk] > 0 && dist[hk] <= 6 && armyHp(R.army) > armyHp(s.army) * 0.6) { best = hk; bestD = dist[hk] - 2; }
  for (var t = 0; t < s.objs.length; t++) {
    var o = s.objs[t];
    if (!(o.kind === 'gold' || o.kind === 'chest' || (o.kind === 'mine' && o.owner !== 'rival'))) continue;
    var ok = o.r * WCOLS + o.c;
    if (dist[ok] > 0 && dist[ok] < bestD) { bestD = dist[ok]; best = ok; }
  }
  if (best < 0) return null;
  var path = [];
  for (var p = best; p !== start && p >= 0; p = prev[p]) path.unshift(p);
  for (var st = 0; st < path.length && st < RIVAL_MP; st++) {
    var pc = path[st] % WCOLS, pr = Math.floor(path[st] / WCOLS);
    if (pc === h.c && pr === h.r) {
      if (armyCount(s.army) <= 0) { s.screen = 'over'; s.result = 'lose'; return 'The rival hero caught you unguarded.'; }
      startBattle(s, R.army, { removeObj: s.objs.indexOf(R), reward: R.reward });
      s.battle.log = 'The rival hero attacks you!';
      return 'Ambush!';
    }
    R.c = pc; R.r = pr;
    var li = -1;
    for (var x = 0; x < s.objs.length; x++) if (s.objs[x] !== R && s.objs[x].c === pc && s.objs[x].r === pr) li = x;
    if (li >= 0) {
      var L = s.objs[li], vis = seen(s, pc, pr);
      if (L.kind === 'gold' || L.kind === 'chest') {
        armyAdd(R.army, C_ARCH, Math.floor(L.amt / 300));
        s.objs.splice(li, 1);
        return vis ? 'The rival hero grabs a treasure!' : 'Somewhere in the fog, the rival grows stronger.';
      }
      if (L.kind === 'mine') {
        var was = L.owner; L.owner = 'rival';
        return was === 'you' ? 'The rival hero seized your mine!' : (vis ? 'The rival hero flags a mine.' : null);
      }
    }
  }
  return null;
}

// ── Recruiting ─────────────────────────────────────────────────────────
function recruitList(s) {
  if (s.recruitAt === 'den') return [{ cid: C_WOLF, availKey: 'den' }];
  return [{ cid: C_CUT, availKey: C_CUT }, { cid: C_ARCH, availKey: C_ARCH }, { cid: C_GOLEM, availKey: C_GOLEM }];
}
function availOf(s, key) { return key === 'den' ? s.denAvail : (s.townAvail[key] || 0); }
function setAvail(s, key, v) { if (key === 'den') s.denAvail = v; else s.townAvail[key] = v; }

// The keep can be managed from anywhere. With the hero away, recruits wait
// in the garrison and join the army the next time the hero walks in.
function heroHome(s) { return s.hero.c === s.home.c && s.hero.r === s.home.r; }
function joinGarrison(s) {
  var g = s.garrison || [], n = armyCount(g);
  for (var i = 0; i < g.length; i++) armyAdd(s.army, g[i].cid, g[i].count);
  s.garrison = [];
  return n;
}
function openKeep(s) {
  s.recruitAt = 'home'; s.screen = 'town';
  var n = heroHome(s) ? joinGarrison(s) : 0;
  s.msg = n ? n + ' troops from the garrison joined your army.' : (heroHome(s) ? s.msg : 'Hero away: recruits wait here in the garrison.');
}
function recruit(s, cid, key, want) {
  var avail = availOf(s, key);
  var canAfford = Math.floor(s.gold / CR[cid].cost);
  var n = Math.min(want, avail, canAfford);
  if (n <= 0) { s.msg = (avail <= 0 ? 'None available.' : 'Not enough gold.'); return; }
  s.gold -= n * CR[cid].cost;
  setAvail(s, key, avail - n);
  var away = key !== 'den' && !heroHome(s);
  if (away) { s.garrison = s.garrison || []; armyAdd(s.garrison, cid, n); }
  else armyAdd(s.army, cid, n);
  s.msg = 'Recruited ' + n + ' ' + CR[cid].name + (away ? ' into the garrison.' : '.');
}

// ── Battle setup ─────────────────────────────────────────────────────────
function placeSide(arr, side) {
  var stacks = [], live = [];
  for (var i = 0; i < arr.length; i++) if (arr[i].count > 0) live.push(arr[i]);
  var n = live.length;
  // spread stacks down the edge column, one empty row between when they fit
  var gap = n * 2 - 1 <= BROWS ? 2 : 1;
  var start = Math.floor((BROWS - ((n - 1) * gap + 1)) / 2);
  var col = side === 0 ? 0 : BCOLS - 1;
  for (var j = 0; j < n; j++) {
    var cid = live[j].cid;
    stacks.push({
      cid: cid, count: live[j].count, hp: CR[cid].hp,
      col: col, row: start + j * gap, side: side,
      shots: CR[cid].shots, ret: false, defend: false, waited: false
    });
  }
  return stacks;
}

function startBattle(s, enemyArmy, onWin) {
  if (armyCount(s.army) <= 0) { s.msg = 'No army! Recruit at your keep.'; return; }
  s.battle = {
    stacks: placeSide(s.army, 0).concat(placeSide(enemyArmy, 1)),
    round: 1, queue: [], castUsed: false, casting: false, sel: -1,
    mana: s.hero.maxMana, onWin: onWin, xp: armyHp(enemyArmy), log: 'Battle begins!'
  };
  s.screen = 'battle';
  buildQueue(s.battle);
  advanceBattle(s);
}

function aliveStacks(b, side) {
  var o = [];
  for (var i = 0; i < b.stacks.length; i++) {
    var st = b.stacks[i];
    if (st.count > 0 && (side == null || st.side === side)) o.push(st);
  }
  return o;
}
// queue holds INDICES into b.stacks (survives JSON persistence across restart;
// object refs would deserialize into copies that desync from the board).
function buildQueue(b) {
  var idx = [];
  for (var i = 0; i < b.stacks.length; i++) if (b.stacks[i].count > 0) idx.push(i);
  idx.sort(function (a, c) {
    var A = b.stacks[a], C = b.stacks[c];
    if (CR[C.cid].spd !== CR[A.cid].spd) return CR[C.cid].spd - CR[A.cid].spd;
    if (A.side !== C.side) return A.side - C.side;
    return A.row - C.row;
  });
  b.queue = idx;
}
function stackAt(b, c, r) {
  for (var i = 0; i < b.stacks.length; i++) {
    var st = b.stacks[i];
    if (st.count > 0 && st.col === c && st.row === r) return st;
  }
  return null;
}
function curStack(b) { return b.queue.length ? b.stacks[b.queue[0]] : null; }
function battleOver(b) { return aliveStacks(b, 0).length === 0 || aliveStacks(b, 1).length === 0; }

// Advance through dead/enemy turns until a living player stack is active,
// or the battle ends. Enemy stacks act instantly (no e-ink animation).
function advanceBattle(s) {
  var b = s.battle;
  b.sel = -1;
  var guard = 0;
  while (guard++ < 500) {
    if (battleOver(b)) { finishBattle(s); return; }
    while (b.queue.length && b.stacks[b.queue[0]].count <= 0) b.queue.shift();
    if (b.queue.length === 0) { newRound(b); if (b.queue.length === 0) { finishBattle(s); return; } }
    var cur = b.stacks[b.queue[0]];
    if (cur.side === 1) { aiAct(s, cur); b.queue.shift(); continue; }
    return;
  }
}
function newRound(b) {
  b.round++;
  b.castUsed = false;
  for (var i = 0; i < b.stacks.length; i++) {
    b.stacks[i].ret = false; b.stacks[i].defend = false; b.stacks[i].waited = false;
  }
  buildQueue(b);
}

// ── Combat math ──────────────────────────────────────────────────────────
// Your hero's level bonuses apply to every one of your stacks.
function attOf(s, st) { return CR[st.cid].att + (st.side === 0 ? s.hero.att : 0); }
function defOf(s, st) { return CR[st.cid].def + (st.side === 0 ? s.hero.def : 0) + (st.defend ? 4 : 0); }
function dmgMult(s, atk, def) {
  var a = attOf(s, atk), d = defOf(s, def);
  var mult = a >= d ? (1 + 0.05 * (a - d)) : (1 / (1 + 0.05 * (d - a)));
  return Math.min(4, Math.max(0.1, mult));
}
function computeDamage(s, atk, def) {
  var A = CR[atk.cid];
  return Math.max(1, Math.round(atk.count * randInt(s, A.min, A.max) * dmgMult(s, atk, def)));
}
function dmgRange(s, atk, def) {
  var A = CR[atk.cid], m = dmgMult(s, atk, def);
  return [Math.max(1, Math.round(atk.count * A.min * m)), Math.max(1, Math.round(atk.count * A.max * m))];
}
function killsFor(def, dmg) {
  var D = CR[def.cid], before = (def.count - 1) * D.hp + def.hp;
  if (dmg >= before) return def.count;
  return def.count - Math.ceil((before - dmg) / D.hp);
}
// Apply raw damage to a stack; returns kills.
function applyDamage(def, dmg) {
  var D = CR[def.cid];
  var after = (def.count - 1) * D.hp + def.hp - dmg;
  if (after <= 0) { var k = def.count; def.count = 0; def.hp = 0; return k; }
  var newCount = Math.ceil(after / D.hp);
  var kills = def.count - newCount;
  def.count = newCount; def.hp = after - (newCount - 1) * D.hp;
  return kills;
}
function meleeStrike(s, atk, def) {
  var dmg = computeDamage(s, atk, def);
  var kills = applyDamage(def, dmg);
  var msg = CR[atk.cid].name + ' hits ' + CR[def.cid].name + ' (-' + dmg + (kills ? ', ' + kills + ' slain' : '') + ')';
  if (def.count > 0 && !def.ret) {
    def.ret = true;
    var rdmg = computeDamage(s, def, atk);
    var rk = applyDamage(atk, rdmg);
    msg += '. ' + CR[def.cid].name + ' strikes back (-' + rdmg + (rk ? ', ' + rk + ' slain' : '') + ')';
  } else if (def.count === 0) {
    msg = CR[atk.cid].name + ' destroys ' + CR[def.cid].name + '! (-' + dmg + ')';
  }
  s.battle.log = msg;
}
function shootStrike(s, atk, def) {
  atk.shots--;
  var dmg = computeDamage(s, atk, def);
  var kills = applyDamage(def, dmg);
  s.battle.log = CR[atk.cid].name + ' shoots ' + CR[def.cid].name + ' (-' + dmg + (kills ? ', ' + kills + ' slain' : '') + ')';
}
function hasAdjacentEnemy(b, st) {
  var nb = hNeighbors(st.col, st.row);
  for (var i = 0; i < nb.length; i++) {
    var o = stackAt(b, nb[i][0], nb[i][1]);
    if (o && o.side !== st.side) return true;
  }
  return false;
}
function canShoot(b, st) { return CR[st.cid].shots > 0 && st.shots > 0 && !hasAdjacentEnemy(b, st); }

// ── Player battle actions ──────────────────────────────────────────────
function reachableEmpty(b, st, c, r) {
  if (c < 0 || c >= BCOLS || r < 0 || r >= BROWS) return false;
  if (stackAt(b, c, r)) return false;
  return hDist(st.col, st.row, c, r) <= CR[st.cid].spd;
}
// Best empty hex adjacent to target reachable by st; null if none.
function stepToAdjacent(b, st, target) {
  if (hAdjacent(st.col, st.row, target.col, target.row)) return { c: st.col, r: st.row };
  var best = null, bestD = 1e9;
  var nb = hNeighbors(target.col, target.row);
  for (var i = 0; i < nb.length; i++) {
    var c = nb[i][0], r = nb[i][1];
    if (!reachableEmpty(b, st, c, r)) continue;
    var d = hDist(st.col, st.row, c, r);
    if (d < bestD) { bestD = d; best = { c: c, r: r }; }
  }
  return best;
}
// Attack forecast shown on the first tap of an enemy stack.
function previewText(s, cur, target) {
  var b = s.battle, ranged = canShoot(b, cur);
  if (!ranged && !stepToAdjacent(b, cur, target)) return CR[target.cid].name + ' is out of reach.';
  var d = dmgRange(s, cur, target), k0 = killsFor(target, d[0]), k1 = killsFor(target, d[1]);
  var t = (ranged ? 'Shoot ' : 'Attack ') + CR[target.cid].name + ' x' + target.count + ': ' + d[0] + '-' + d[1] +
    ' dmg, kills ' + (k0 === k1 ? k0 : k0 + '-' + k1) + '.';
  if (!ranged && !target.ret && k1 < target.count) t += ' It strikes back.';
  return t + ' Tap again to go.';
}
function playerActMove(s, c, r) {
  var b = s.battle, cur = curStack(b);
  cur.col = c; cur.row = r;
  b.log = CR[cur.cid].name + ' moves.';
  b.queue.shift();
  advanceBattle(s);
}
function playerActAttack(s, target) {
  var b = s.battle, cur = curStack(b);
  if (canShoot(b, cur)) { shootStrike(s, cur, target); b.queue.shift(); advanceBattle(s); return; }
  var spot = stepToAdjacent(b, cur, target);
  if (!spot) { b.log = 'Out of reach.'; return; }
  cur.col = spot.c; cur.row = spot.r;
  meleeStrike(s, cur, target);
  b.queue.shift(); advanceBattle(s);
}
function playerWait(s) {
  var b = s.battle, cur = curStack(b);
  if (cur.waited) { b.log = 'Already waited.'; return; }
  cur.waited = true;
  b.log = CR[cur.cid].name + ' waits.';
  b.queue.push(b.queue.shift());
  advanceBattle(s);
}
function playerDefend(s) {
  var b = s.battle, cur = curStack(b);
  cur.defend = true;
  b.log = CR[cur.cid].name + ' braces (+4 def).';
  b.queue.shift(); advanceBattle(s);
}
function boltDamage(s) { return 30 + s.hero.spow * 20; }
function castLightning(s, target) {
  var b = s.battle;
  var dmg = boltDamage(s);
  var kills = applyDamage(target, dmg);
  b.mana -= 6; b.castUsed = true; b.casting = false;
  b.log = 'Lightning strikes ' + CR[target.cid].name + '! (-' + dmg + (kills ? ', ' + kills + ' slain' : '') + ')';
  advanceBattle(s);
}

// ── Enemy AI ──────────────────────────────────────────────────────────
function aiAct(s, cur) {
  var b = s.battle;
  var foes = aliveStacks(b, 0);
  if (foes.length === 0) return;
  if (canShoot(b, cur)) { shootStrike(s, cur, nearestFoe(cur, foes)); return; }
  var target = nearestFoe(cur, foes);
  var spot = stepToAdjacent(b, cur, target);
  if (spot) { cur.col = spot.c; cur.row = spot.r; meleeStrike(s, cur, target); return; }
  // can't reach — greedily hop toward target across hex neighbors, up to spd.
  var steps = CR[cur.cid].spd, pc = cur.col, pr = cur.row, moved = false;
  for (var st2 = 0; st2 < steps; st2++) {
    var nb = hNeighbors(pc, pr), bc = -1, br = -1, bd = hDist(pc, pr, target.col, target.row);
    for (var i = 0; i < nb.length; i++) {
      var c = nb[i][0], r = nb[i][1];
      if (c < 0 || c >= BCOLS || r < 0 || r >= BROWS) continue;
      if (stackAt(b, c, r)) continue;
      var d = hDist(c, r, target.col, target.row);
      if (d < bd) { bd = d; bc = c; br = r; }
    }
    if (bc < 0) break;
    pc = bc; pr = br; moved = true;
    if (hAdjacent(pc, pr, target.col, target.row)) break;
  }
  cur.col = pc; cur.row = pr;
  if (hAdjacent(pc, pr, target.col, target.row)) meleeStrike(s, cur, target);
  else b.log = CR[cur.cid].name + (moved ? ' advances.' : ' holds.');
}
function nearestFoe(st, foes) {
  var best = foes[0], bd = 1e9;
  for (var i = 0; i < foes.length; i++) {
    var d = hDist(st.col, st.row, foes[i].col, foes[i].row);
    if (d < bd) { bd = d; best = foes[i]; }
  }
  return best;
}

// ── Battle resolution ──────────────────────────────────────────────────
function finishBattle(s) {
  var b = s.battle;
  var won = aliveStacks(b, 1).length === 0 && aliveStacks(b, 0).length > 0;
  if (!won) { s.battle = null; s.screen = 'over'; s.result = 'lose'; return; }
  var newArmy = [];
  for (var i = 0; i < b.stacks.length; i++) {
    var st = b.stacks[i];
    if (st.side === 0 && st.count > 0) armyAdd(newArmy, st.cid, st.count);
  }
  s.army = newArmy;
  var w = b.onWin || {};
  if (w.moveTo) {
    s.hero.c = w.moveTo.c; s.hero.r = w.moveTo.r; s.hero.mp = Math.max(0, s.hero.mp - 1);
    reveal(s, s.hero.c, s.hero.r, SIGHT);
    s.needFollow = true;
  }
  if (w.removeObj != null && w.removeObj >= 0 && w.removeObj < s.objs.length) s.objs.splice(w.removeObj, 1);
  var got = 0;
  if (w.reward) got = (w.reward.gold || 0) + (w.reward.chest ? 1000 : 0);
  s.gold += got;
  var lv = gainXp(s, b.xp || 0);
  s.battle = null;
  if (w.winGame) { s.screen = 'over'; s.result = 'win'; return; }
  s.screen = 'map';
  var head = "Victory! " + (got ? "+" + got + " gold. " : "") + "+" + (b.xp || 0) + " xp." + lv;
  s.msg = "";
  if (w.moveTo && objAt(s, s.hero.c, s.hero.r) >= 0) resolveTile(s, s.hero.c, s.hero.r);
  s.msg = head + (s.msg ? " " + s.msg : "");
}

// ═══════════════════════ DRAWING ═══════════════════════════════════════

// Count pill centred at (cx, y). inv = white pill on a black background.
function badge(ctx, cx, y, n, inv) {
  ctx.setFont(FONT.small, 'bold');
  var t = String(n), m = ctx.measureText(t), w = m.width + 10, h = FONT.small + 4;
  ctx.setColor(inv ? '#FFFFFF' : '#000000');
  ctx.fillRoundRect(cx - w / 2, y, w, h, 4);
  ctx.setColor(inv ? '#000000' : '#FFFFFF');
  ctx.fillText(t, cx - m.width / 2, y + 2);
  ctx.setColor('#000000');
}
// Header with stats instead of a title: icon + number pairs centred between
// Back and the right margin. The title still names the recents card; items
// drop from the end when they don't fit. Returns the y below the header.
function statHeader(ctx, env, title, items) {
  var W = env.w, slot = {};
  var y = drawHeader(ctx, env, title, { titleReserveOnly: true, titleSlot: slot });
  var embedded = slot.y == null;
  var cy = embedded ? PAD / 2 + FONT.body / 2 : slot.y + slot.h / 2;
  ctx.setFont(FONT.body, 'bold');
  var is = FONT.body, back = embedded ? PAD : PAD + Math.round(FONT.back * 1.8) + ctx.measureText('Back').width + GAP * 2;
  ctx.setFont(FONT.body, 'bold');
  var gap = GAP * 2, n = items.length, ws = [];
  for (var i = 0; i < n; i++) ws.push(is + 4 + ctx.measureText(String(items[i].text)).width);
  function total(k, g) { var t = 0; for (var j = 0; j < k; j++) t += ws[j]; return t + g * (k - 1); }
  var avail = W - PAD - back;
  if (total(n, gap) > avail) gap = GAP;
  while (n > 1 && total(n, gap) > avail) n--;
  var x = back + Math.floor((avail - total(n, gap)) / 2);
  for (var k = 0; k < n; k++) {
    art.drawStatIcon(ctx, items[k].icon, x, cy - is / 2, is);
    ctx.setColor('#000000'); ctx.setFont(FONT.body, 'bold');
    var tm = ctx.measureText(String(items[k].text));
    ctx.fillText(String(items[k].text), x + is + 4, cy - tm.height / 2);
    x += ws[k] + gap;
  }
  return embedded ? PAD + FONT.body + GAP : y;
}

// Clip segment (x1,y1)-(x2,y2) to a convex clockwise polygon (Cyrus-Beck).
function clipSeg(p, x1, y1, x2, y2) {
  var t0 = 0, t1 = 1, dx = x2 - x1, dy = y2 - y1;
  for (var i = 0; i < p.length; i += 2) {
    var ax = p[i], ay = p[i + 1], bx = p[(i + 2) % p.length], by = p[(i + 3) % p.length];
    var nx = -(by - ay), ny = bx - ax;
    var num = nx * (x1 - ax) + ny * (y1 - ay), den = nx * dx + ny * dy;
    if (den === 0) { if (num < 0) return null; continue; }
    var t = -num / den;
    if (den > 0) { if (t > t0) t0 = t; } else { if (t < t1) t1 = t; }
    if (t0 > t1) return null;
  }
  return [x1 + dx * t0, y1 + dy * t0, x1 + dx * t1, y1 + dy * t1];
}
// Unscouted land: an engraved diagonal hatch. Lines are x+y = k*sp in screen
// space, so neighbouring fog hexes join into one continuous texture.
function drawFog(ctx, p, x, y, w, h, sp) {
  ctx.setColor('#000000'); ctx.setLineWidth(1);
  var k0 = Math.ceil((x + y) / sp) * sp, k1 = x + w + y + h;
  for (var k = k0; k <= k1; k += sp) {
    var seg = clipSeg(p, x - 1, k - x + 1, x + w + 1, k - x - w - 1);
    if (seg) ctx.drawLine(seg[0], seg[1], seg[2], seg[3]);
  }
}
function dashLine(ctx, x1, y1, x2, y2, on, off, lw) {
  var len = Math.sqrt((x2 - x1) * (x2 - x1) + (y2 - y1) * (y2 - y1));
  if (len < 1) return;
  var ux = (x2 - x1) / len, uy = (y2 - y1) / len;
  ctx.setLineWidth(lw);
  for (var d = 0; d < len; d += on + off) {
    var e = Math.min(len, d + on);
    ctx.drawLine(x1 + ux * d, y1 + uy * d, x1 + ux * e, y1 + uy * e);
  }
  ctx.setLineWidth(1);
}
// Road: dashes from this hex's centre to the edge shared with each road
// neighbour (the neighbour draws the other half). Bridges are a plank deck.
function drawRoadCell(ctx, L, s, c, r, x, y, pdx, pdy) {
  var cx = x + L.hexW / 2, cy = y + L.hexH / 2, bridge = s.road[idx(c, r)] === BRIDGE;
  var nb = hNeighbors(c, r), lw = Math.max(3, Math.round(L.hexH / 18));
  ctx.setColor('#000000');
  for (var k = 0; k < 6; k++) {
    var nc = nb[k][0], nr = nb[k][1];
    if (!inWorld(nc, nr) || !s.road[idx(nc, nr)]) continue;
    var q = cellXY(L, s, nc, nr, pdx, pdy);
    var mx = (cx + q.x + L.hexW / 2) / 2, my = (cy + q.y + L.hexH / 2) / 2;
    if (bridge) {
      ctx.setLineWidth(lw * 4); ctx.drawLine(cx, cy, mx, my);
      ctx.setColor('#FFFFFF'); ctx.setLineWidth(lw * 2.4); ctx.drawLine(cx, cy, mx, my);
      ctx.setColor('#000000'); ctx.setLineWidth(1);
      var ux = mx - cx, uy = my - cy, ln = Math.sqrt(ux * ux + uy * uy) || 1, px = -uy / ln * lw * 1.2, py = ux / ln * lw * 1.2;
      for (var t = 0.2; t < 1; t += 0.25) ctx.drawLine(cx + ux * t - px, cy + uy * t - py, cx + ux * t + px, cy + uy * t + py);
    } else dashLine(ctx, cx, cy, mx, my, lw * 2, lw * 1.4, lw);
  }
  if (bridge) { ctx.setColor('#FFFFFF'); ctx.fillCircle(cx, cy, lw * 1.2); ctx.setColor('#000000'); }
}

function mapStats(s) {
  var inc = mineIncome(s, 'you');
  return [{ icon: 'day', text: s.day }, { icon: 'moves', text: s.hero.mp },
          { icon: 'gold', text: s.gold + (inc ? '+' + inc : '') }, { icon: 'level', text: s.hero.level },
          { icon: 'army', text: armyCount(s.army) }];
}

var _pan = null; // live drag offset while a finger pans the map (VSYNC hosts)

function drawMapScreen(ctx, env, s, W, H) {
  var y = statHeader(ctx, env, 'Paper Heroes', mapStats(s));
  s.mapHdrY = y;
  var h = s.hero;
  var L = mapLayout(env, y);
  if (s.needFollow) { followHero(s, L); s.needFollow = false; }
  clampCam(s, L);
  var hw = L.hexW, hh = L.hexH, sz = Math.min(hw, hh);
  var pdx = _pan ? _pan.dx : 0, pdy = _pan ? _pan.dy : 0;
  env.hitZone(0, L.top, W, L.h, 'mgrid');
  ctx.clip(0, L.top, W, L.h);
  var r0 = s.cam.r - 2, r1 = s.cam.r + L.visR + 1, c0 = s.cam.c - 2, c1 = s.cam.c + L.visC + 1;
  if (_pan) { r0 -= Math.ceil(Math.abs(pdy) / L.vrow); r1 += Math.ceil(Math.abs(pdy) / L.vrow); c0 -= Math.ceil(Math.abs(pdx) / hw); c1 += Math.ceil(Math.abs(pdx) / hw); }
  function each(fn) {
    for (var r = Math.max(0, r0); r <= Math.min(WROWS - 1, r1); r++)
      for (var c = Math.max(0, c0); c <= Math.min(WCOLS - 1, c1); c++) {
        var p = cellXY(L, s, c, r, pdx, pdy);
        if (p.x > W || p.x + hw < 0 || p.y > L.top + L.h || p.y + hh < L.top) continue;
        fn(c, r, p.x, p.y);
      }
  }
  var fogSp = Math.max(6, Math.round(hh / 8));
  // ground
  each(function (c, r, x, ty) {
    var poly = hexPtsWH(x, ty, hw, hh), v = idx(c, r);
    if (!seen(s, c, r)) { drawFog(ctx, poly, x, ty, hw, hh, fogSp); return; }
    var t = s.map[v];
    if (s.road[v] === BRIDGE) t = WATER;
    if (t) art.drawTerrain(ctx, t, x, ty, hw, hh, poly, STYLE);
    else if (!s.road[v] && objAt(s, c, r) < 0) art.drawTuft(ctx, x, ty, hw, hh, c, r);
  });
  // roads
  each(function (c, r, x, ty) { if (seen(s, c, r) && s.road[idx(c, r)]) drawRoadCell(ctx, L, s, c, r, x, ty, pdx, pdy); });
  // grid
  ctx.setColor('#000000');
  each(function (c, r, x, ty) { if (seen(s, c, r)) strokeHexWH(ctx, x, ty, hw, hh, 1); });
  // home keep, objects
  var hk = s.home;
  if (seen(s, hk.c, hk.r)) { var hp = cellXY(L, s, hk.c, hk.r, pdx, pdy); art.drawKeep(ctx, hp.x + hw / 2, hp.y + hh / 2, sz * 0.9, false); }
  for (var i = 0; i < s.objs.length; i++) {
    var o = s.objs[i];
    if (!seen(s, o.c, o.r)) continue;
    var op = cellXY(L, s, o.c, o.r, pdx, pdy);
    if (op.x > W || op.x + hw < 0 || op.y > L.top + L.h || op.y + hh < L.top) continue;
    var cx = op.x + hw / 2, cy = op.y + hh / 2;
    if (o.kind === 'gold') art.drawCoins(ctx, cx, cy, sz * 0.8);
    else if (o.kind === 'chest') art.drawChest(ctx, cx, cy, sz * 0.8);
    else if (o.kind === 'shrine') art.drawShrine(ctx, cx, cy, sz * 0.9, o.used);
    else if (o.kind === 'mine') {
      art.drawMine(ctx, cx, cy, sz * 0.86, o.owner === 'you');
      if (o.owner === 'rival') { ctx.setColor('#000000'); ctx.fillRect(cx - sz * 0.3, cy + sz * 0.3, sz * 0.6, 3); }
    }
    else if (o.kind === 'den') {
      art.drawCreature(ctx, C_WOLF, cx, cy, sz * 0.66, { style: STYLE });
      ctx.setColor('#000000'); strokeHexWH(ctx, op.x + 4, op.y + 4, hw - 8, hh - 8, 2);
    }
    else if (o.kind === 'mon') {
      art.drawCreature(ctx, o.army[0].cid, cx - hw * 0.06, cy - sz * 0.04, sz * 0.7, { style: STYLE, flip: true });
      badge(ctx, op.x + hw * 0.74, op.y + hh * 0.56, o.army[0].count, false);
    }
    else if (o.kind === 'rival') {
      ctx.setColor('#000000'); ctx.fillPolygon(hexPtsWH(op.x, op.y, hw, hh));
      art.drawHero(ctx, cx, cy, sz * 0.74, '#FFFFFF');
    }
    else if (o.kind === 'enemy') art.drawKeep(ctx, cx, cy, sz * 0.95, true);
  }
  // hero (on a white plate so it reads over a keep, mine or road)
  var hp2 = cellXY(L, s, h.c, h.r, pdx, pdy), hx = hp2.x + hw / 2, hy = hp2.y + hh / 2;
  if (objAt(s, h.c, h.r) >= 0 || (h.c === hk.c && h.r === hk.r) || s.road[idx(h.c, h.r)]) {
    ctx.setColor('#FFFFFF'); ctx.fillPolygon(hexPtsWH(hp2.x + 3, hp2.y + 3, hw - 6, hh - 6));
  }
  art.drawHero(ctx, hx, hy, sz * 0.8);
  if (h.mp > 0 && !_pan) {
    var nb = hNeighbors(h.c, h.r);
    ctx.setColor('#000000');
    for (var k = 0; k < 6; k++) {
      if (terrainBlocked(s, nb[k][0], nb[k][1])) continue;
      var np = cellXY(L, s, nb[k][0], nb[k][1]);
      strokeHexWH(ctx, np.x, np.y, hw, hh, 3);
    }
  }
  ctx.unclip();
  ctx.setColor('#000000'); ctx.fillRect(0, L.top + L.h, W, RULE);

  ctx.setFont(FONT.small);
  ctx.fillText(truncateText(ctx, s.msg || '', W - PAD * 2), PAD, L.msgY);
  var bw = Math.floor((W - PAD * 2 - GAP * 3) / 4), bx = PAD;
  drawButton(ctx, env, 'End day', bx, L.barY, bw, barH(), 'endday', { filled: true, size: FONT.body }); bx += bw + GAP;
  drawButton(ctx, env, 'Keep', bx, L.barY, bw, barH(), 'entertown', { size: FONT.body }); bx += bw + GAP;
  drawButton(ctx, env, 'Hero', bx, L.barY, bw, barH(), 'findhero', { size: FONT.body }); bx += bw + GAP;
  drawButton(ctx, env, 'World', bx, L.barY, bw, barH(), 'world', { size: FONT.body });
}

// ── World overview: the whole map, tap to jump the camera there ──────────
function worldLayout(env, y) {
  var W = env.w, H = env.h;
  var barY = H - uiFooterBottomPad(env) - barH() - GAP;
  var top = y + GAP, availH = barY - GAP - top;
  var L = fitHex(WCOLS, WROWS, W - PAD * 2, availH);
  L.gx = Math.floor((W - L.gw) / 2);
  L.gy = top + Math.max(0, Math.floor((availH - L.gh) / 2));
  L.barY = barY;
  return L;
}
function drawWorldScreen(ctx, env, s, W, H) {
  var y = statHeader(ctx, env, 'Paper Heroes', mapStats(s));
  s.worldHdrY = y;
  var L = worldLayout(env, y), hw = L.hexW, hh = L.hexH, sz = Math.min(hw, hh);
  env.hitZone(L.gx, L.gy, L.gw, L.gh, 'wgrid');
  var fogSp = Math.max(4, Math.round(hh / 4));
  for (var r = 0; r < WROWS; r++) for (var c = 0; c < WCOLS; c++) {
    var tl = topLeft(L, c, r), p = hexPtsWH(tl.x, tl.y, hw, hh), cx = tl.x + hw / 2, cy = tl.y + hh / 2, v = idx(c, r);
    if (!seen(s, c, r)) { drawFog(ctx, p, tl.x, tl.y, hw, hh, fogSp); continue; }
    ctx.setColor('#000000');
    var t = s.road[v] === BRIDGE ? WATER : s.map[v];
    if (t === WATER) ctx.fillPolygon(p);
    else if (t === ROCK) ctx.fillPolygon([cx, cy - sz * 0.36, cx + sz * 0.34, cy + sz * 0.28, cx - sz * 0.34, cy + sz * 0.28]);
    else if (t === TREE) ctx.fillPolygon([cx, cy - sz * 0.3, cx + sz * 0.2, cy + sz * 0.2, cx - sz * 0.2, cy + sz * 0.2]);
    if (s.road[v]) { ctx.setColor(t === WATER ? '#FFFFFF' : '#000000'); ctx.fillRect(cx - 1, cy - 1, 3, 3); ctx.setColor('#000000'); }
  }
  function mark(c, r, fn) { if (!seen(s, c, r)) return; var tl = topLeft(L, c, r); fn(tl.x + hw / 2, tl.y + hh / 2); }
  mark(s.home.c, s.home.r, function (x, y2) { ctx.fillRect(x - sz * 0.4, y2 - sz * 0.4, sz * 0.8, sz * 0.8); ctx.setColor('#FFFFFF'); ctx.fillRect(x - sz * 0.2, y2 - sz * 0.2, sz * 0.4, sz * 0.4); ctx.setColor('#000000'); });
  for (var i = 0; i < s.objs.length; i++) {
    var o = s.objs[i];
    mark(o.c, o.r, function (x, y2) {
      if (o.kind === 'enemy') ctx.fillRect(x - sz * 0.45, y2 - sz * 0.45, sz * 0.9, sz * 0.9);
      else if (o.kind === 'rival') { ctx.fillCircle(x, y2, sz * 0.48); ctx.setColor('#FFFFFF'); ctx.fillCircle(x, y2, sz * 0.18); ctx.setColor('#000000'); }
      else if (o.kind === 'mon') { ctx.setLineWidth(2); ctx.drawCircle(x, y2, sz * 0.3); ctx.setLineWidth(1); }
      else if (o.kind === 'mine') { ctx.fillPolygon([x - sz * 0.36, y2 + sz * 0.28, x, y2 - sz * 0.3, x + sz * 0.36, y2 + sz * 0.28]); if (o.owner === 'you') { ctx.setColor('#FFFFFF'); ctx.fillCircle(x, y2 + sz * 0.06, sz * 0.1); ctx.setColor('#000000'); } }
      else ctx.fillCircle(x, y2, Math.max(2, sz * 0.14));
    });
  }
  var h = s.hero, ht = topLeft(L, h.c, h.r);
  ctx.fillCircle(ht.x + hw / 2, ht.y + hh / 2, sz * 0.6);
  ctx.setColor('#FFFFFF'); ctx.fillCircle(ht.x + hw / 2, ht.y + hh / 2, sz * 0.3); ctx.setColor('#000000');
  // camera frame
  var ML = mapL(env, s), a = topLeft(L, s.cam.c, s.cam.r);
  ctx.setLineWidth(3); ctx.strokeRect(a.x, a.y, ML.visC * hw + hw / 2, (ML.visR - 1) * L.vrow + hh); ctx.setLineWidth(1);
  ctx.setFont(FONT.small);
  var bw = Math.floor((W - PAD * 2 - GAP) / 2);
  drawButton(ctx, env, 'Back to map', PAD, L.barY, bw, barH(), 'tomap', { filled: true, size: FONT.body });
  drawButton(ctx, env, 'New game', PAD + bw + GAP, L.barY, bw, barH(), 'newgame', { size: FONT.body });
}

// ── Town / recruit screen ─────────────────────────────────────────────
function framedCreature(ctx, cid, x, y, s, count) {
  ctx.setColor('#000000'); ctx.setLineWidth(2); ctx.strokeRect(x, y, s, s); ctx.setLineWidth(1);
  art.drawCreature(ctx, cid, x + s / 2, y + s / 2 - (count != null ? s * 0.08 : 0), s * 0.74, { style: STYLE });
  if (count != null) badge(ctx, x + s / 2, y + s - FONT.small - 6, count, false);
}
function drawTownScreen(ctx, env, s, W, H) {
  var den = s.recruitAt === 'den';
  var h = s.hero, inc = mineIncome(s, 'you');
  var y = statHeader(ctx, env, 'Paper Heroes', [{ icon: 'gold', text: s.gold + (inc ? '+' + inc : '') },
    { icon: 'level', text: h.level }, { icon: 'army', text: armyCount(s.army) }]);
  ctx.setColor('#000000');
  ctx.setFont(FONT.body, 'bold');
  ctx.fillText(den ? 'Wolf den' : 'Your keep', PAD, y + 4);
  ctx.setFont(FONT.small);
  rightText(ctx, inc ? '+' + inc + ' gold a day' : 'No mines yet', y + 8, W - PAD);
  var ry = y + FONT.body + GAP * 2;

  var list = recruitList(s);
  var rowH = Math.max(84, FONT.body + FONT.small * 2 + 30);
  var btnH = Math.max(44, Math.min(rowH - 16, barH()));
  for (var i = 0; i < list.length; i++) {
    var it = list[i], cid = it.cid, avail = availOf(s, it.availKey), C = CR[cid];
    var ty = ry + i * (rowH + GAP);
    ctx.setColor('#000000'); ctx.setLineWidth(uiLine(env, 2));
    ctx.strokeRect(PAD, ty, W - PAD * 2, rowH); ctx.setLineWidth(1);
    var ps = rowH - 12;
    framedCreature(ctx, cid, PAD + 6, ty + 6, ps, null);
    var tx = PAD + ps + 18, bw = Math.max(68, Math.floor(W * 0.12)), bx = W - PAD - 8 - bw * 2 - GAP;
    ctx.setFont(FONT.body, 'bold');
    ctx.fillText(truncateText(ctx, C.name, bx - tx - 4), tx, ty + 10);
    ctx.setFont(FONT.small);
    ctx.fillText(C.cost + 'g each   ' + avail + ' ready', tx, ty + 14 + FONT.body);
    ctx.fillText(truncateText(ctx, 'A' + C.att + ' D' + C.def + ' HP' + C.hp + ' Dmg' + C.min + '-' + C.max + (C.shots ? ' Ranged' : ''), bx - tx - 4),
                 tx, ty + 16 + FONT.body + FONT.small);
    drawButton(ctx, env, '+1', bx, ty + (rowH - btnH) / 2, bw, btnH, 'rec1:' + cid + ':' + it.availKey, { compact: true });
    drawButton(ctx, env, 'Max', bx + bw + GAP, ty + (rowH - btnH) / 2, bw, btnH, 'recmax:' + cid + ':' + it.availKey, { compact: true });
  }

  // hero panel
  var hy = ry + list.length * (rowH + GAP) + GAP;
  ctx.setColor('#000000'); ctx.fillRect(PAD, hy, W - PAD * 2, RULE);
  hy += GAP * 2;
  var hs = Math.max(64, FONT.body * 2 + FONT.small + 24);
  ctx.setLineWidth(2); ctx.strokeRect(PAD, hy, hs, hs); ctx.setLineWidth(1);
  art.drawHero(ctx, PAD + hs / 2, hy + hs / 2, hs * 0.8);
  var hx = PAD + hs + 14;
  ctx.setFont(FONT.body, 'bold');
  ctx.fillText('Hero  Lv ' + h.level, hx, hy + 2);
  ctx.setFont(FONT.small);
  ctx.fillText('XP ' + h.xp + ' / ' + xpFor(h.level + 1), hx, hy + FONT.body + 8);
  ctx.fillText('Att +' + h.att + '  Def +' + h.def + '  Mana ' + h.maxMana + '  Bolt ' + boltDamage(s), hx, hy + FONT.body + FONT.small + 14);
  // xp bar
  var xb = hx, xw = W - PAD - hx, xy = hy + hs - 12;
  var lo = xpFor(h.level), hi = xpFor(h.level + 1), f = Math.max(0, Math.min(1, (h.xp - lo) / Math.max(1, hi - lo)));
  ctx.setLineWidth(2); ctx.strokeRect(xb, xy, xw, 12); ctx.setLineWidth(1);
  ctx.fillRect(xb, xy, Math.round(xw * f), 12);

  // army tiles
  var ay = hy + hs + GAP * 2;
  ctx.setFont(FONT.body, 'bold');
  var away = !den && !heroHome(s), shown = away ? (s.garrison || []) : s.army;
  ctx.fillText(away ? 'Garrison' : 'Army', PAD, ay);
  if (away) { ctx.setFont(FONT.small); rightText(ctx, 'Hero away with ' + armyCount(s.army), ay + 4, W - PAD); }
  ay += FONT.body + GAP;
  var barY = H - uiFooterBottomPad(env) - barH();
  var msgY = barY - FONT.small - 8;
  var ts = Math.min(Math.floor((W - PAD * 2 - GAP * 5) / 6), msgY - ay - GAP);
  if (!shown.length) { ctx.setFont(FONT.small); ctx.fillText('(empty — recruit above)', PAD, ay); }
  else if (ts >= 36) for (var j = 0; j < shown.length; j++) framedCreature(ctx, shown[j].cid, PAD + j * (ts + GAP), ay, ts, shown[j].count);
  else {
    var parts = [];
    for (var q = 0; q < shown.length; q++) parts.push(shown[q].count + ' ' + CR[shown[q].cid].name);
    ctx.setFont(FONT.small); ctx.fillText(truncateText(ctx, parts.join(', '), W - PAD * 2), PAD, ay);
  }

  drawButton(ctx, env, 'Leave', PAD, barY, W - PAD * 2, barH(), 'townback', { filled: true, size: FONT.body });
  ctx.setFont(FONT.small); ctx.setColor('#000000');
  ctx.fillText(truncateText(ctx, s.msg || '', W - PAD * 2), PAD, msgY);
}

// ── Battle screen ─────────────────────────────────────────────────────
function drawStack(ctx, L, st, isCur, isSel) {
  var tl = topLeft(L, st.col, st.row), w = L.hexW, h = L.hexH, s = Math.min(w, h);
  var cx = tl.x + w / 2, cy = tl.y + h / 2, en = st.side === 1;
  var p = hexPtsWH(tl.x, tl.y, w, h);
  ctx.setColor(en ? '#000000' : '#FFFFFF'); ctx.fillPolygon(p);
  ctx.setColor('#000000'); strokeHexWH(ctx, tl.x, tl.y, w, h, isCur ? 4 : 2);
  art.drawCreature(ctx, st.cid, cx - w * 0.08, cy - s * 0.04, s * 0.74, { style: STYLE, flip: en, invert: en });
  badge(ctx, tl.x + w * 0.74, tl.y + h * 0.56, st.count, en);
  if (isSel) { ctx.setColor(en ? '#FFFFFF' : '#000000'); strokeHexWH(ctx, tl.x + 4, tl.y + 4, w - 8, h - 8, 2); ctx.setColor('#000000'); }
  if (st.defend) { // small shield, top-left
    var sx = tl.x + w * 0.16, sy = tl.y + h * 0.22, ss = s * 0.16;
    ctx.setColor(en ? '#FFFFFF' : '#000000');
    ctx.fillPolygon([sx, sy, sx + ss, sy, sx + ss, sy + ss * 0.6, sx + ss / 2, sy + ss, sx, sy + ss * 0.6]);
    ctx.setColor('#000000');
  }
}

// Wrap text into at most n lines of width w.
function wrapLines(ctx, text, w, n) {
  var words = String(text || '').split(' '), lines = [], cur = '';
  for (var i = 0; i < words.length; i++) {
    var t = cur ? cur + ' ' + words[i] : words[i];
    if (ctx.measureText(t).width <= w || !cur) cur = t;
    else { lines.push(cur); cur = words[i]; }
  }
  if (cur) lines.push(cur);
  if (lines.length > n) { lines = lines.slice(0, n); lines[n - 1] = truncateText(ctx, lines[n - 1] + '…', w); }
  return lines;
}

function drawBattleScreen(ctx, env, s, W, H) {
  var b = s.battle;
  var cur = curStack(b);
  var pC = 0, eC = 0, pa = aliveStacks(b, 0), ea = aliveStacks(b, 1);
  for (var i = 0; i < pa.length; i++) pC += pa[i].count;
  for (var j = 0; j < ea.length; j++) eC += ea[j].count;
  var y = statHeader(ctx, env, 'Paper Heroes', [{ icon: 'round', text: b.round },
    { icon: 'army', text: pC + ' vs ' + eC }, { icon: 'mana', text: b.mana }]);
  b.hdrY = y;

  var L = battleLayout(env, y);
  env.hitZone(L.gx, L.gy, L.gw, L.gh, 'bgrid');

  // turn strip: who acts next this round
  var bs = L.stripS, nFit = Math.floor((W - PAD * 2 + 6) / (bs + 6));
  for (var q = 0; q < b.queue.length && q < nFit; q++) {
    var qs = b.stacks[b.queue[q]], bx = PAD + q * (bs + 6), en = qs.side === 1;
    if (en) { ctx.setColor('#000000'); ctx.fillRect(bx, L.stripY, bs, bs); }
    else { ctx.setColor('#000000'); ctx.setLineWidth(q === 0 ? 4 : 2); ctx.strokeRect(bx, L.stripY, bs, bs); ctx.setLineWidth(1); }
    art.drawCreature(ctx, qs.cid, bx + bs / 2, L.stripY + bs / 2, bs * 0.78, { style: STYLE, flip: en, invert: en });
  }

  // grid
  ctx.setColor('#000000');
  for (var r = 0; r < BROWS; r++) for (var c = 0; c < BCOLS; c++) {
    var tl = topLeft(L, c, r);
    strokeHexWH(ctx, tl.x, tl.y, L.hexW, L.hexH, 1);
  }
  // reachable markers for the active player stack
  if (cur && cur.side === 0 && !b.casting) {
    var dr = Math.max(3, Math.min(L.hexW, L.hexH) * 0.08);
    for (var r2 = 0; r2 < BROWS; r2++) for (var c2 = 0; c2 < BCOLS; c2++) {
      if (reachableEmpty(b, cur, c2, r2)) {
        var tl2 = topLeft(L, c2, r2);
        ctx.fillCircle(tl2.x + L.hexW / 2, tl2.y + L.hexH / 2, dr);
      }
    }
  }
  for (var k = 0; k < b.stacks.length; k++) {
    var st = b.stacks[k];
    if (st.count > 0) drawStack(ctx, L, st, st === cur, k === b.sel);
  }
  if (cur && cur.side === 0) { // pointer above the active stack
    var tlc = topLeft(L, cur.col, cur.row), ax = tlc.x + L.hexW / 2;
    ctx.setColor('#000000');
    ctx.fillPolygon([ax, tlc.y - 1, ax - 7, tlc.y - 11, ax + 7, tlc.y - 11]);
  }

  // log (2 lines)
  ctx.setColor('#000000'); ctx.setFont(FONT.small);
  var log = b.casting ? 'Bolt: tap an enemy stack (' + boltDamage(s) + ' dmg).' : b.log;
  var lines = wrapLines(ctx, log, W - PAD * 2, 2);
  for (var li = 0; li < lines.length; li++) ctx.fillText(lines[li], PAD, L.logY + li * (FONT.small + 4));

  var canCast = !b.castUsed && b.mana >= 6 && cur && cur.side === 0;
  var bw = Math.floor((W - PAD * 2 - GAP * 2) / 3);
  drawButton(ctx, env, 'Wait', PAD, L.barY, bw, barH(), 'b_wait', { size: FONT.body });
  drawButton(ctx, env, 'Defend', PAD + bw + GAP, L.barY, bw, barH(), 'b_defend', { size: FONT.body });
  drawButton(ctx, env, b.casting ? 'Cancel' : 'Bolt (6)', PAD + (bw + GAP) * 2, L.barY, bw, barH(), 'b_cast',
             { filled: b.casting || canCast, ghost: !canCast && !b.casting, size: FONT.body });
}

// ── Game over ─────────────────────────────────────────────────────────
function drawOverScreen(ctx, env, s, W, H) {
  ctx.clear('#FFFFFF'); ctx.setColor('#000000');
  var win = s.result === 'win', big = Math.min(W, H) * 0.4;
  var cy = H * 0.3;
  if (win) { art.drawKeep(ctx, W / 2, cy, big, false); art.drawHero(ctx, W / 2 + big * 0.42, cy + big * 0.2, big * 0.5); }
  else art.drawCreature(ctx, C_DRAGON, W / 2, cy, big, { style: STYLE, flip: true });
  var ty = cy + big / 2 + GAP * 3;
  ctx.setFont(FONT.heading || FONT.title, 'bold');
  centerText(ctx, win ? 'Victory!' : 'Defeat', ty, W);
  ty += (FONT.heading || FONT.title) + GAP * 2;
  ctx.setFont(FONT.body);
  centerText(ctx, win ? 'The enemy keep is yours.' : 'Your hero has fallen.', ty, W);
  ty += FONT.body + GAP;
  ctx.setFont(FONT.small);
  centerText(ctx, 'Day ' + s.day + ' · Hero level ' + (s.hero ? s.hero.level : 1), ty, W);
  ty += FONT.small + GAP * 3;
  var bw = Math.min(W - PAD * 2, 260), bx = (W - bw) / 2;
  drawButton(ctx, env, 'New game', bx, ty, bw, barH(), 'newgame', { filled: true, size: FONT.body });
}

// ═══════════════════════ INPUT ═════════════════════════════════════════

// Drag pans the camera. While the finger is down we only keep a pixel offset
// (VSYNC hosts repaint it live; e-ink hosts draw nothing until release); on
// release the offset snaps to whole hexes. One commit per gesture.
var _panGid = -1;
function panInput(env, s, ev) {
  var kind = ev && ev.kind;
  if (kind !== 'drag' && kind !== 'dragend' && kind !== 'swipe' && kind !== 'cancel') return null;
  var L = mapL(env, s), dr = env.input.drag || {}, t = env.input.touch || {};
  var gid = t.gestureId != null ? t.gestureId : -2;
  if (kind === 'cancel') { var had = !!_pan; _pan = null; return had; }
  var sx, sy, x, y;
  if (kind === 'swipe') {
    var sw = env.input.swipe || {};
    sx = sw.startX != null ? sw.startX : t.downX; sy = sw.startY != null ? sw.startY : t.downY;
    x = sw.x != null ? sw.x : t.x; y = sw.y != null ? sw.y : t.y;
  } else { sx = dr.startX; sy = dr.startY; x = dr.x; y = dr.y; }
  if (sx == null || x == null || sy < L.top || sy > L.top + L.h) return null;
  var ended = kind === 'dragend' || kind === 'swipe' || !!dr.ended;
  if (!ended) { _pan = { dx: x - sx, dy: y - sy }; return true; }
  _pan = null;
  if (gid === _panGid) return true;
  _panGid = gid;
  var dc = Math.round((x - sx) / L.hexW), drow = Math.round((y - sy) / L.vrow);
  if (!dc && !drow) return true;
  s.cam.c -= dc; s.cam.r -= drow;
  clampCam(s, L);
  return claimed();
}

function mapInput(env, s, ev) {
  var hit = env.input.hit;
  var key = env.input.key;
  var pan = panInput(env, s, ev);
  if (pan != null) return pan;
  if (hit === 'endday' || key === 'e') { endDay(s); return claimed(); }
  if (hit === 'entertown' || key === 'k') { openKeep(s); return claimed(); }
  if (hit === 'findhero' || key === 'h') { centerCam(s, mapL(env, s), s.hero.c, s.hero.r); return claimed(); }
  if (hit === 'world' || key === 'w') { s.screen = 'world'; return claimed(); }
  if (hit === 'mgrid') {
    var t = env.input.touch;
    var cell = hexAtPointMap(env, s, t.x, t.y);
    if (!cell) return claimed();
    var atKeep = cell.c === s.home.c && cell.r === s.home.r;
    // the keep opens from anywhere; from next door the hero walks in first
    if (atKeep && !heroHome(s) && !(hAdjacent(s.hero.c, s.hero.r, cell.c, cell.r) && s.hero.mp > 0)) { openKeep(s); return claimed(); }
    if (atKeep && heroHome(s)) { openKeep(s); return claimed(); }
    if (!tryMove(s, cell.c, cell.r)) s.msg = 'Tap a bold hex next to your hero.';
    else if (atKeep && s.screen === 'map') openKeep(s);
    return claimed();
  }
  var dc = 0, dr = 0;
  if (key === 'ArrowUp') dr = -1; else if (key === 'ArrowDown') dr = 1;
  else if (key === 'ArrowLeft') dc = -1; else if (key === 'ArrowRight') dc = 1;
  if (dc || dr) { var st = hexStep(s, dc, dr); if (st) tryMove(s, st[0], st[1]); return claimed(); }
  return false;
}

function worldInput(env, s) {
  var hit = env.input.hit, key = env.input.key;
  if (hit === 'newgame') { newGame(env); return claimed(); }
  if (hit === 'tomap' || hit === 'back_btn' || key === 'Escape' || key === 'w') { s.screen = 'map'; return claimed(); }
  if (hit === 'wgrid') {
    var t = env.input.touch, L = worldLayout(env, s.worldHdrY != null ? s.worldHdrY : estHdrY(env));
    var cell = hexAt(L, WCOLS, WROWS, t.x, t.y);
    if (cell) { centerCam(s, mapL(env, s), cell.c, cell.r); s.screen = 'map'; }
    return claimed();
  }
  return false;
}

function townInput(env, s) {
  var hit = env.input.hit;
  if (hit === 'townback' || env.input.key === 'Escape' || hit === 'back_btn') {
    s.screen = 'map';
    s.msg = 'Back on the road.';
    return claimed();
  }
  if (hit && hit.indexOf('rec1:') === 0) {
    var p = hit.split(':'); recruit(s, parseInt(p[1], 10), keyDecode(p[2]), 1); return claimed();
  }
  if (hit && hit.indexOf('recmax:') === 0) {
    var q = hit.split(':'); recruit(s, parseInt(q[1], 10), keyDecode(q[2]), 9999); return claimed();
  }
  return false;
}
function keyDecode(k) { return k === 'den' ? 'den' : parseInt(k, 10); }

function battleInput(env, s) {
  var b = s.battle;
  if (!b) return false;
  var hit = env.input.hit;
  var cur = curStack(b);
  if (!cur || cur.side !== 0) return false;

  if (hit === 'b_wait') { playerWait(s); return claimed(); }
  if (hit === 'b_defend') { playerDefend(s); return claimed(); }
  if (hit === 'b_cast') {
    b.sel = -1;
    if (b.casting) { b.casting = false; b.log = 'Spell cancelled.'; }
    else if (!b.castUsed && b.mana >= 6) b.casting = true;
    else b.log = (b.castUsed ? 'Already cast this round.' : 'Not enough mana.');
    return claimed();
  }
  if (hit === 'bgrid') {
    var t = env.input.touch;
    var cellSel = hexAtPoint(env, s, t.x, t.y);
    if (!cellSel) return claimed();
    var c = cellSel.c, r = cellSel.r;
    var st = stackAt(b, c, r);
    if (b.casting) {
      if (st && st.side === 1) castLightning(s, st);
      else b.log = 'Pick an enemy stack.';
      return claimed();
    }
    if (st && st.side === 1) {
      var idx = b.stacks.indexOf(st);
      if (b.sel === idx) playerActAttack(s, st);
      else { b.sel = idx; b.log = previewText(s, cur, st); }
      return claimed();
    }
    b.sel = -1;
    if (st && st === cur) { b.log = CR[cur.cid].name + ': A' + attOf(s, cur) + ' D' + defOf(s, cur) + ', ' + cur.count + ' left.'; return claimed(); }
    if (st) { b.log = CR[st.cid].name + ' x' + st.count + ' (yours).'; return claimed(); }
    if (reachableEmpty(b, cur, c, r)) { playerActMove(s, c, r); return claimed(); }
    b.log = 'Too far — dots show where it can move.';
    return claimed();
  }
  return false;
}

module.exports = {
  name: 'app.paperheroes',

  init(env) {
    initState(env, { screen: null });
    if (!env.state.screen || env.state.ver !== VER) newGame(env);
  },

  onInput(events, env) {
    var s = env.state;
    return eachInputEvent(env, events, function (env, ev) {
      if (s.screen === 'battle') return battleInput(env, s);
      if (s.screen === 'town') return townInput(env, s);
      if (s.screen === 'world') return worldInput(env, s);
      if (s.screen === 'over') {
        if (env.input.hit === 'newgame') { newGame(env); return claimed(); }
        return false;
      }
      return mapInput(env, s, ev);
    });
  },

  render(ctx, env) {
    var s = env.state;
    var W = env.w, H = env.h;
    ctx.clear('#FFFFFF');
    ctx.setColor('#000000');
    if (s.screen === 'battle' && s.battle) drawBattleScreen(ctx, env, s, W, H);
    else if (s.screen === 'town') drawTownScreen(ctx, env, s, W, H);
    else if (s.screen === 'over') drawOverScreen(ctx, env, s, W, H);
    else if (s.screen === 'world') drawWorldScreen(ctx, env, s, W, H);
    else drawMapScreen(ctx, env, s, W, H);
  }
};

