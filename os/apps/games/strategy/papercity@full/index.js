// Paper City — a city builder for e-ink.
//
// You lay roads and paint zones; the city builds itself. Every year each
// zoned lot within two cells of a road may grow (or decline) one level,
// driven by demand (homes want jobs, shops want people, industry wants
// workers) and by land value (parks, water and woods raise it, industry
// lowers it). Civic buildings shape that: a lot without power stays at
// level 1, unpoliced districts lose value to crime, lots far from a fire
// station can burn, and schools raise value. Taxes pay for upkeep; run out
// of money two years running and the city goes bankrupt.
//
// Input: pick a tool in the strip, then drag on the map. Roads follow an
// L-shaped path, zones/parks/clearing fill the dragged rectangle. The Look
// tool pans on drag and inspects on tap. Next ▶ advances a year.
//
// Night: on a GL host with a VSYNC panel (LCD Android, iPad, Mac, web) the
// header gets a Night button that shows the same city in 3D at night
// (_night.js): orbit, zoom and tap to inspect with Look, build with the
// other tools (cells from a ray onto the ground), or Follow a car or walker
// with a chase camera
// (picking a tool goes back to it). E-ink and hosts without app GL never
// see the button.

var Night = require('./_night.js');

var COLS = 32, ROWS = 32, N = COLS * ROWS;
var SAVE_V = 2;

// Terrain
var G_GRASS = 0, G_WATER = 1, G_HILL = 2, G_FOREST = 3;
// What is built on a cell
var K_EMPTY = 0, K_ROAD = 1, K_RES = 2, K_COM = 3, K_IND = 4, K_PARK = 5;
var K_POWER = 6, K_POLICE = 7, K_FIRE = 8, K_SCHOOL = 9, K_STADIUM = 10, K_UNI = 11, K_AIRPORT = 12;

// Civic buildings: one cell each, serving every cell within `radius`.
var CIVIC = [
  { kind: K_POWER, key: 'power', label: 'Power', name: 'Power plant', cost: 600, upkeep: 30, radius: 8,
    what: 'Powers lots within 8. Unpowered lots stay at level 1.' },
  { kind: K_POLICE, key: 'police', label: 'Police', name: 'Police station', cost: 300, upkeep: 15, radius: 6,
    what: 'Keeps crime off land value within 6 (from 600 people).' },
  { kind: K_FIRE, key: 'fire', label: 'Fire', name: 'Fire station', cost: 300, upkeep: 15, radius: 6,
    what: 'Buildings within 6 rarely burn (from 400 people).' },
  { kind: K_SCHOOL, key: 'school', label: 'School', name: 'School', cost: 400, upkeep: 20, radius: 6,
    what: 'Raises land value within 6.' },
  // Landmarks: one each, unlocked by population, priced for a rich city.
  // They push land value high enough for level-3 towers.
  { kind: K_STADIUM, key: 'stadium', label: 'Stadium', name: 'Stadium', cost: 4000, upkeep: 60, radius: 8, unlock: 1500, size: 2,
    what: '+8 land value within 8; fans make more people want to move in.' },
  { kind: K_UNI, key: 'uni', label: 'University', name: 'University', cost: 7000, upkeep: 100, radius: 10, unlock: 2500, size: 2,
    what: '+12 land value within 10; lets offices become towers sooner.' },
  { kind: K_AIRPORT, key: 'airport', label: 'Airport', name: 'Airport', cost: 10000, upkeep: 150, radius: 3, unlock: 4000, size: 2,
    what: 'Shops and industry boom city-wide; noisy within 3 (-10 value).' }
];
var CI_STADIUM = 4, CI_UNI = 5, CI_AIRPORT = 6;
// Landmarks cover 2x2 cells: the top-left cell holds lvl 0, the other
// three hold lvl 2 ("part of the building to my upper left").
function civicSize(k) { return isCivic(k) ? (CIVIC[k - K_POWER].size || 1) : 1; }
function civicOrigin(s, c, r) {
  var i = idx(c, r);
  if (s.lvl[i] !== 2) return { c: c, r: r };
  var k = s.kind[i], cand = [[c - 1, r], [c, r - 1], [c - 1, r - 1]];
  for (var j = 0; j < 3; j++) {
    var oc = cand[j][0], or = cand[j][1];
    if (inMap(oc, or) && s.kind[idx(oc, or)] === k && s.lvl[idx(oc, or)] === 0) return { c: oc, r: or };
  }
  return { c: c, r: r };
}
function article(name) { return /^[aeiou]/i.test(name) ? 'an ' : 'a '; }
function civicLocked(ci, a) { var cv = CIVIC[ci]; return cv.unlock ? (a.pop < cv.unlock ? 'locked' : a.civic[ci] ? 'built' : null) : null; }
function isCivic(k) { return k >= K_POWER && k <= K_AIRPORT; }
function isZone(k) { return k === K_RES || k === K_COM || k === K_IND; }

var TOOLS = [
  { id: 'look', label: 'Look' },
  { id: 'road', label: 'Road', kind: K_ROAD, cost: 10 },
  { id: 'res',  label: 'Homes', kind: K_RES, cost: 20 },
  { id: 'com',  label: 'Shops', kind: K_COM, cost: 30 },
  { id: 'ind',  label: 'Industry', kind: K_IND, cost: 25 },
  { id: 'park', label: 'Park', kind: K_PARK, cost: 40 },
  { id: 'civic', label: 'Civic' },
  { id: 'doze', label: 'Clear', cost: 5 }
];
var TOOL_LOOK = 0, TOOL_ROAD = 1, TOOL_CIVIC = 6, TOOL_DOZE = 7;
var BRIDGE_COST = 50;
var KIND_NAME = ['Empty', 'Road', 'Homes', 'Shops', 'Industry', 'Park', 'Power plant', 'Police station', 'Fire station', 'School', 'Stadium', 'University', 'Airport'];
var LEVEL_NAME = [
  null, null,
  ['Empty lot', 'Cottage', 'Row houses', 'Apartments'],
  ['Empty lot', 'Corner shop', 'Offices', 'Tower'],
  ['Empty lot', 'Workshop', 'Factory', 'Works']
];
var POP = [0, 12, 40, 110];          // residents per R level
var JOBS_C = [0, 6, 20, 60];         // jobs per C level
var JOBS_I = [0, 10, 25, 50];        // jobs per I level
var RANKS = [[0, 'Hamlet'], [200, 'Village'], [1000, 'Town'], [4000, 'City'], [12000, 'Metropolis']];


function idx(c, r) { return r * COLS + c; }
function inMap(c, r) { return c >= 0 && r >= 0 && c < COLS && r < ROWS; }
function fmt(n) {
  var neg = n < 0, t = String(Math.abs(Math.round(n)));
  for (var i = t.length - 3; i > 0; i -= 3) t = t.slice(0, i) + ',' + t.slice(i);
  return (neg ? '-' : '') + t;
}
function rng(seed) {
  var a = (seed >>> 0) || 1;
  return function () {
    a = (a + 0x6D2B79F5) | 0;
    var t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}
function hash(c, r) {
  var h = Math.imul(c + 1, 374761393) ^ Math.imul(r + 1, 668265263);
  h = Math.imul(h ^ (h >>> 13), 1274126177);
  return (h ^ (h >>> 16)) >>> 0;
}
function rankOf(pop) {
  var n = RANKS[0][1];
  for (var i = 0; i < RANKS.length; i++) if (pop >= RANKS[i][0]) n = RANKS[i][1];
  return n;
}

// ── World generation ─────────────────────────────────────────────────────
function genTerrain(seed) {
  var R = rng(seed), g = [];
  for (var i = 0; i < N; i++) g[i] = G_GRASS;
  function set(c, r, v) { if (inMap(c, r)) g[idx(c, r)] = v; }
  // A river crossing the map, 1-2 cells wide, wandering a little.
  var vertical = R() < 0.5, w = R() < 0.6 ? 1 : 2;
  var pos = 4 + Math.floor(R() * 6) + (R() < 0.5 ? 0 : COLS - 14);
  for (var t = 0; t < COLS; t++) {
    for (var k = 0; k < w; k++) vertical ? set(pos + k, t, G_WATER) : set(t, pos + k, G_WATER);
    if (R() < 0.3) {
      pos = clamp(pos + (R() < 0.5 ? -1 : 1), 1, COLS - 3);
      for (var k2 = 0; k2 < w; k2++) vertical ? set(pos + k2, t, G_WATER) : set(t, pos + k2, G_WATER);
    }
  }
  // A lake
  var lc = 5 + Math.floor(R() * (COLS - 10)), lr = 5 + Math.floor(R() * (ROWS - 10));
  var lrad = 1.6 + R() * 1.6;
  for (var r = lr - 4; r <= lr + 4; r++) for (var c = lc - 4; c <= lc + 4; c++) {
    var d = Math.sqrt((c - lc) * (c - lc) + (r - lr) * (r - lr));
    if (d < lrad + (hash(c, r) % 100) / 140) set(c, r, G_WATER);
  }
  // Hills and woods as random-walk clusters; hills keep off the middle.
  function blob(v, n, steps, avoidMid) {
    for (var b = 0; b < n; b++) {
      var bc, br, tries = 0;
      do {
        bc = Math.floor(R() * COLS); br = Math.floor(R() * ROWS);
      } while (avoidMid && tries++ < 20 && Math.abs(bc - COLS / 2) < 7 && Math.abs(br - ROWS / 2) < 7);
      for (var s = 0; s < steps; s++) {
        if (inMap(bc, br) && g[idx(bc, br)] === G_GRASS) g[idx(bc, br)] = v;
        var dd = Math.floor(R() * 4);
        if (dd === 0) bc++; else if (dd === 1) bc--; else if (dd === 2) br++; else br--;
      }
    }
  }
  blob(G_HILL, 3, 14, true);
  blob(G_FOREST, 6, 22, false);
  return g;
}

function newCity(s, seed) {
  s.v = SAVE_V;
  s.seed = seed >>> 0;
  s.terrain = genTerrain(s.seed);
  s.kind = []; s.lvl = [];
  for (var i = 0; i < N; i++) { s.kind[i] = K_EMPTY; s.lvl[i] = 0; }
  s.money = 5000; s.year = 1900; s.tax = 8; s.debtYears = 0;
  s.tool = TOOL_ROAD; s.civic = 0; s.overlay = null;
  s.camX = Math.floor((COLS - 12) / 2); s.camY = Math.floor((ROWS - 11) / 2);
  s.rank = rankOf(0); s.lastPop = 0; s.news = []; s.lastGrant = 0;
  s.gameOver = false; s.auto = false; s.lastAuto = 0;
  s.menu = null; s.inspect = null; s.overview = false; s.confirmNew = 0;
  s.msg = 'Lay a road, then paint homes, shops and industry beside it.';
}

// ── Analysis: land value, road access, totals, demand ───────────────────
// Summed-area tables give O(1) "how many X within radius k" queries.
function sat(fn) {
  var t = new Int32Array((COLS + 1) * (ROWS + 1)), W = COLS + 1;
  for (var r = 0; r < ROWS; r++) for (var c = 0; c < COLS; c++) {
    t[(r + 1) * W + c + 1] = fn(idx(c, r)) + t[r * W + c + 1] + t[(r + 1) * W + c] - t[r * W + c];
  }
  return function (c, r, k) {
    var c0 = Math.max(0, c - k), r0 = Math.max(0, r - k);
    var c1 = Math.min(COLS, c + k + 1), r1 = Math.min(ROWS, r + k + 1);
    return t[r1 * W + c1] - t[r0 * W + c1] - t[r1 * W + c0] + t[r0 * W + c0];
  };
}

function analyze(s) {
  var K = s.kind, Lv = s.lvl, T = s.terrain;
  var a = { pop: 0, jobsC: 0, jobsI: 0, roads: 0, bridges: 0, parks: 0, lots: 0, civic: [0, 0, 0, 0, 0, 0, 0] };
  for (var i = 0; i < N; i++) {
    var k = K[i];
    if (k === K_ROAD) { a.roads++; if (T[i] === G_WATER) a.bridges++; }
    else if (k === K_PARK) a.parks++;
    else if (isCivic(k)) { if (Lv[i] !== 2) a.civic[k - K_POWER]++; }
    else if (k === K_RES) { a.pop += POP[Lv[i]]; a.lots++; }
    else if (k === K_COM) { a.jobsC += JOBS_C[Lv[i]]; a.lots++; }
    else if (k === K_IND) { a.jobsI += JOBS_I[Lv[i]]; a.lots++; }
  }
  a.jobs = a.jobsC + a.jobsI;
  a.road = sat(function (i) { return K[i] === K_ROAD ? 1 : 0; });
  a.park = sat(function (i) { return K[i] === K_PARK ? 1 : 0; });
  a.water = sat(function (i) { return T[i] === G_WATER && K[i] !== K_ROAD ? 1 : 0; });
  a.wood = sat(function (i) { return T[i] === G_FOREST && K[i] === K_EMPTY ? 1 : 0; });
  a.smoke = sat(function (i) { return K[i] === K_IND ? Lv[i] : K[i] === K_POWER ? 3 : 0; });
  CIVIC.forEach(function (cv) { a[cv.key] = sat(function (i) { return K[i] === cv.kind ? 1 : 0; }); });
  a.shops = sat(function (i) { return K[i] === K_COM ? Lv[i] : 0; });
  demand(s, a);
  return a;
}

function demand(s, a) {
  // Loop gain above 1: a home lot's people want more jobs than it takes to
  // house them, so a city keeps growing while it has zoned, powered land.
  var t = (s.tax - 8) * 0.05 - (a.mod || 0);
  var fans = a.civic[CI_STADIUM] ? 0.12 : 0, trade = a.civic[CI_AIRPORT] ? 0.2 : 0;
  a.dR = clamp((a.jobs * 1.6 + 100 - a.pop) / Math.max(80, a.pop * 0.3) - t + fans, -1, 1);
  a.dC = clamp((a.pop * 0.3 - a.jobsC + 15) / Math.max(30, a.jobsC * 0.5 + 30) - t + trade, -1, 1);
  a.dI = clamp((a.pop * 0.45 - a.jobsI + 40) / Math.max(40, a.jobsI * 0.5 + 40) - t + trade, -1, 1);
}

function hasAccess(a, c, r) { return a.road(c, r, 2) > 0; }
function served(a, ci, c, r) { return a[CIVIC[ci].key](c, r, CIVIC[ci].radius) > 0; }
function crimeHits(a, c, r) { return a.pop >= 600 && !served(a, 1, c, r); }

function landValue(a, c, r) {
  var v = 38;
  v += 6 * Math.min(4, a.park(c, r, 2));
  if (a.water(c, r, 2) > 0) v += 12;
  v += Math.min(8, a.wood(c, r, 1) * 2);
  v += Math.min(10, a.shops(c, r, 3));
  v -= Math.min(40, a.smoke(c, r, 3) * 4);
  if (served(a, 3, c, r)) v += 10;
  if (served(a, CI_STADIUM, c, r)) v += 8;
  if (served(a, CI_UNI, c, r)) v += 12;
  if (served(a, CI_AIRPORT, c, r)) v -= 10;
  if (crimeHits(a, c, r)) v -= 10;
  return clamp(v, 0, 100);
}

function capLevel(kind, lv, pop, powered, uni) {
  if (!powered) return 1;
  if (kind === K_RES) return lv >= 70 ? 3 : lv >= 45 ? 2 : 1;
  if (kind === K_COM) return (lv >= (uni ? 55 : 60) && (uni || pop >= 1500)) ? 3 : lv >= 40 ? 2 : 1;
  return pop >= 800 ? 3 : pop >= 200 ? 2 : 1;
}

function income(s, a, strike) {
  var tax = Math.round((a.pop * 0.5 + (strike ? a.jobsC : a.jobs) * 0.4) * s.tax / 10 * (a.taxMul || 1));
  var upkeep = a.roads + a.bridges * 3 + a.parks * 2;
  for (var i = 0; i < CIVIC.length; i++) upkeep += a.civic[i] * CIVIC[i].upkeep;
  return { tax: tax, upkeep: upkeep, net: tax - upkeep };
}

// ── Events ──────────────────────────────────────────────────────────────
// About one year in five brings an event. Each has a weight and a test for
// whether it can happen to this city now.
function nearWater(s, c, r) {
  for (var dr = -1; dr <= 1; dr++) for (var dc = -1; dc <= 1; dc++)
    if (inMap(c + dc, r + dr) && s.terrain[idx(c + dc, r + dr)] === G_WATER) return true;
  return false;
}
function riverside(s) {
  var out = [];
  for (var i = 0; i < N; i++) if (isZone(s.kind[i]) && s.lvl[i] > 0 && nearWater(s, i % COLS, Math.floor(i / COLS))) out.push(i);
  return out;
}
var EVENTS = [
  { key: 'boom', w: 3, ok: function (s, a) { return a.pop >= 150; } },
  { key: 'slump', w: 3, ok: function (s, a) { return a.pop >= 400; } },
  { key: 'flood', w: 2, ok: function (s, a) { return riverside(s).length >= 3; } },
  { key: 'tornado', w: 1, ok: function (s, a) { return a.pop >= 1500; } },
  { key: 'strike', w: 2, ok: function (s, a) { return a.jobsI >= 120; } },
  { key: 'fair', w: 2, ok: function (s, a) { return a.parks >= 4 && a.pop >= 500; } },
  { key: 'grant', w: 2, ok: function (s, a) { return s.money < 800 && s.year - (s.lastGrant || 0) >= 12; } }
];
function pickEvent(s, a, R) {
  if (s.year < 1903 || R() >= 0.2) return null;
  var ok = [], tw = 0;
  for (var i = 0; i < EVENTS.length; i++) if (EVENTS[i].ok(s, a)) { ok.push(EVENTS[i]); tw += EVENTS[i].w; }
  var x = R() * tw;
  for (var j = 0; j < ok.length; j++) { x -= ok[j].w; if (x < 0) return ok[j].key; }
  return null;
}
// Damage: knock developed lots down; returns how many were hit.
function damage(s, a, cells, R, chance, full) {
  var n = 0;
  for (var i = 0; i < cells.length; i++) {
    var ix = cells[i], lv = s.lvl[ix];
    if (!lv || !isZone(s.kind[ix]) || R() >= chance) continue;
    var nl = full ? 0 : lv - 1;
    if (s.kind[ix] === K_RES) a.pop += POP[nl] - POP[lv];
    s.lvl[ix] = nl; n++;
  }
  return n;
}

// One simulated year: lots grow or decline in random order, re-reading
// demand after every change so a single year can't overshoot.
function nextYear(s) {
  var a = analyze(s), R = rng(s.seed ^ Math.imul(s.year, 2654435761));
  var ev = pickEvent(s, a, R), evText = null;
  if (ev === 'boom') { a.mod = 0.35; evText = 'Boom year: a rail line brings newcomers.'; }
  else if (ev === 'slump') { a.mod = -0.35; a.taxMul = 0.8; evText = 'Slump: trade dries up, taxes fall 20%.'; }
  demand(s, a);
  var order = [];
  for (var i = 0; i < N; i++) {
    var k = s.kind[i];
    if (k === K_RES || k === K_COM || k === K_IND) order.push(i);
  }
  for (var j = order.length - 1; j > 0; j--) {
    var q = Math.floor(R() * (j + 1)), tmp = order[j]; order[j] = order[q]; order[q] = tmp;
  }
  var popBefore = a.pop;
  for (var n = 0; n < order.length; n++) {
    var ix = order[n], c = ix % COLS, r = Math.floor(ix / COLS);
    var kind = s.kind[ix], lv = s.lvl[ix], d = kind === K_RES ? a.dR : kind === K_COM ? a.dC : a.dI;
    var nl = lv;
    if (!hasAccess(a, c, r)) { if (lv > 0 && R() < 0.5) nl = lv - 1; }
    else {
      var cap = capLevel(kind, landValue(a, c, r), a.pop, served(a, 0, c, r), served(a, CI_UNI, c, r));
      if (lv > cap) { if (R() < 0.3) nl = lv - 1; }
      else if (d > 0 && lv < cap && R() < 0.1 + 0.5 * d) nl = lv + 1;
      else if (d < -0.25 && lv > 0 && R() < -d * 0.3) nl = lv - 1;
    }
    if (nl === lv) continue;
    s.lvl[ix] = nl;
    if (kind === K_RES) a.pop += POP[nl] - POP[lv];
    else if (kind === K_COM) a.jobsC += JOBS_C[nl] - JOBS_C[lv];
    else a.jobsI += JOBS_I[nl] - JOBS_I[lv];
    a.jobs = a.jobsC + a.jobsI;
    demand(s, a);
  }
  // Fires: rare inside a fire station's reach, likelier the bigger the
  // building outside it. At most three a year.
  var fires = 0, fireAt = null;
  if (a.pop >= 400) for (var f = 0; f < N && fires < 3; f++) {
    var fl = s.lvl[f];
    if (!fl || !isZone(s.kind[f])) continue;
    var fc = f % COLS, fr = Math.floor(f / COLS);
    if (R() < (served(a, 2, fc, fr) ? 0.0005 : 0.004 * fl)) {
      if (s.kind[f] === K_RES) a.pop -= POP[fl];
      s.lvl[f] = 0; fires++; if (!fireAt) fireAt = { c: fc, r: fr };
    }
  }
  if (ev === 'flood') {
    var hit = damage(s, a, riverside(s), R, 0.25, false);
    evText = 'Flood! ' + hit + ' riverside building' + (hit === 1 ? '' : 's') + ' damaged.';
  } else if (ev === 'tornado') {
    var lots = [];
    for (var ti = 0; ti < N; ti++) if (isZone(s.kind[ti]) && s.lvl[ti] > 0) lots.push(ti);
    var at = lots[Math.floor(R() * lots.length)], tc = at % COLS, tr = Math.floor(at / COLS), area = [];
    for (var dr = -1; dr <= 1; dr++) for (var dc = -2; dc <= 2; dc++) if (inMap(tc + dc, tr + dr)) area.push(idx(tc + dc, tr + dr));
    var lost = damage(s, a, area, R, 0.85, true);
    evText = 'Tornado! ' + lost + ' building' + (lost === 1 ? '' : 's') + ' flattened near (' + tc + ',' + tr + ').';
  } else if (ev === 'strike') evText = 'Factory strike: industry pays no tax this year.';
  var m = income(s, a, ev === 'strike');
  if (ev === 'fair') { var gate = a.parks * 40 + Math.round(a.pop / 20); m.net += gate; evText = 'Summer fair in the parks: +$' + fmt(gate) + ' from visitors.'; }
  else if (ev === 'grant') { m.net += 1500; s.lastGrant = s.year; evText = 'State grant for a struggling town: +$1,500.'; }
  s.money += m.net;
  s.year++;
  var dp = a.pop - popBefore;
  var bits = [s.year + ':'];
  if (evText) bits.push(evText);
  bits = bits.concat([(m.net >= 0 ? '+$' : '-$') + fmt(Math.abs(m.net)),
              '(tax $' + fmt(m.tax) + ', upkeep $' + fmt(m.upkeep) + ').',
              'Pop ' + fmt(a.pop) + (dp ? ' (' + (dp > 0 ? '+' : '') + fmt(dp) + ')' : '') + '.']);
  if (fires) bits.push((fires === 1 ? 'A fire' : fires + ' fires') + ' burned down buildings near (' + fireAt.c + ',' + fireAt.r + ').' +
                       (a.civic[2] ? '' : ' Build a fire station (Civic).'));
  if (!a.civic[0] && a.lots >= 6) bits.push('Lots need power to grow: build a power plant (Civic).');
  var rank = rankOf(a.pop);
  if (rank !== s.rank && a.pop > s.lastPop) bits.push('Now a ' + rank + '!');
  s.rank = rank; s.lastPop = a.pop;
  if (s.money < 0) {
    s.debtYears = (s.debtYears || 0) + 1;
    if (s.debtYears >= 2) { s.gameOver = true; s.auto = false; s.msg = 'Bankrupt in ' + s.year + '. Start a new city.'; logNews(s); return; }
    bits.push('In debt: raise taxes or cut roads, or go bankrupt next year.');
  } else s.debtYears = 0;
  s.msg = bits.join(' ');
  logNews(s);
}
function logNews(s) {
  if (!s.news) s.news = [];
  s.news.unshift(s.msg);
  if (s.news.length > 12) s.news.length = 12;
}

// ── Building ────────────────────────────────────────────────────────────
function rectCells(a, b) {
  var out = [];
  for (var r = Math.min(a.r, b.r); r <= Math.max(a.r, b.r); r++)
    for (var c = Math.min(a.c, b.c); c <= Math.max(a.c, b.c); c++) out.push({ c: c, r: r });
  return out;
}
// L-shaped path: along the longer axis first, then turn.
function pathCells(a, b) {
  var out = [], c = a.c, r = a.r;
  var horizFirst = Math.abs(b.c - a.c) >= Math.abs(b.r - a.r);
  out.push({ c: c, r: r });
  function walk(dc, dr, steps) { for (var i = 0; i < steps; i++) { c += dc; r += dr; out.push({ c: c, r: r }); } }
  var sc = b.c > a.c ? 1 : -1, sr = b.r > a.r ? 1 : -1;
  if (horizFirst) { walk(sc, 0, Math.abs(b.c - a.c)); walk(0, sr, Math.abs(b.r - a.r)); }
  else { walk(0, sr, Math.abs(b.r - a.r)); walk(sc, 0, Math.abs(b.c - a.c)); }
  return out;
}
function dragCells(tool, a, b) { return tool === TOOL_ROAD ? pathCells(a, b) : tool === TOOL_CIVIC ? [b] : rectCells(a, b); }

function cellCost(s, tool, c, r) {
  var i = idx(c, r), g = s.terrain[i], k = s.kind[i];
  if (tool === TOOL_DOZE) return k !== K_EMPTY || g === G_FOREST ? TOOLS[tool].cost : -1;
  if (k !== K_EMPTY || g === G_HILL) return -1;
  if (tool === TOOL_ROAD) return g === G_WATER ? BRIDGE_COST : TOOLS[tool].cost;
  if (g === G_WATER) return -1;
  if (tool === TOOL_CIVIC) {
    var cv = CIVIC[s.civic || 0];
    if (cv.unlock && (s.lastPop < cv.unlock || s.kind.indexOf(cv.kind) >= 0)) return -1;
    for (var dr = 0; dr < (cv.size || 1); dr++) for (var dc = 0; dc < (cv.size || 1); dc++) {
      if (!inMap(c + dc, r + dr)) return -1;
      var j = idx(c + dc, r + dr), gj = s.terrain[j];
      if (s.kind[j] !== K_EMPTY || gj === G_HILL || gj === G_WATER) return -1;
    }
    return cv.cost;
  }
  return TOOLS[tool].cost;
}

function previewCost(s, tool, cells) {
  var n = 0, cost = 0;
  for (var i = 0; i < cells.length; i++) {
    if (!inMap(cells[i].c, cells[i].r)) continue;
    var k = cellCost(s, tool, cells[i].c, cells[i].r);
    if (k >= 0) { n++; cost += k; }
  }
  return { n: n, cost: cost };
}

function applyTool(s, tool, cells) {
  var n = 0, spent = 0, skipped = 0, broke = false;
  for (var i = 0; i < cells.length; i++) {
    var c = cells[i].c, r = cells[i].r;
    if (!inMap(c, r)) continue;
    var cost = cellCost(s, tool, c, r);
    if (cost < 0) { skipped++; continue; }
    if (s.money < cost) { broke = true; break; }
    var ix = idx(c, r);
    if (tool === TOOL_DOZE) {
      if (s.kind[ix] === K_EMPTY && s.terrain[ix] === G_FOREST) s.terrain[ix] = G_GRASS;
      var bs = civicSize(s.kind[ix]);
      if (bs > 1) {
        var o = civicOrigin(s, c, r);
        for (var br = 0; br < bs; br++) for (var bc = 0; bc < bs; bc++) {
          if (inMap(o.c + bc, o.r + br)) { s.kind[idx(o.c + bc, o.r + br)] = K_EMPTY; s.lvl[idx(o.c + bc, o.r + br)] = 0; }
        }
      }
      s.kind[ix] = K_EMPTY;
      s.lvl[ix] = 0;
    } else {
      var nk = tool === TOOL_CIVIC ? CIVIC[s.civic || 0].kind : TOOLS[tool].kind, ns = civicSize(nk);
      for (var pr = 0; pr < ns; pr++) for (var pc = 0; pc < ns; pc++) {
        var pi = idx(c + pc, r + pr);
        s.kind[pi] = nk; s.lvl[pi] = (pr || pc) ? 2 : 0;
        if (s.terrain[pi] === G_FOREST) s.terrain[pi] = G_GRASS;
      }
    }
    s.money -= cost; spent += cost; n++;
  }
  var what = tool === TOOL_DOZE ? 'Cleared ' + n + (n === 1 ? ' cell' : ' cells')
           : tool === TOOL_ROAD ? 'Built ' + n + ' road' + (n === 1 ? '' : 's')
           : tool === TOOL_CIVIC ? 'Built ' + article(CIVIC[s.civic || 0].name) + CIVIC[s.civic || 0].name.toLowerCase()
           : 'Zoned ' + n + ' ' + TOOLS[tool].label.toLowerCase() + ' lot' + (n === 1 ? '' : 's');
  if (n > 0) s.msg = what + ' (-$' + fmt(spent) + ').' + (broke ? ' Out of money.' : '');
  else if (tool === TOOL_CIVIC && CIVIC[s.civic || 0].unlock && (s.lastPop < CIVIC[s.civic || 0].unlock || s.kind.indexOf(CIVIC[s.civic || 0].kind) >= 0))
    s.msg = s.kind.indexOf(CIVIC[s.civic || 0].kind) >= 0 ? 'The city already has ' + article(CIVIC[s.civic || 0].name) + CIVIC[s.civic || 0].name.toLowerCase() + '.'
          : CIVIC[s.civic || 0].name + ' needs ' + fmt(CIVIC[s.civic || 0].unlock) + ' people.';
  else s.msg = broke ? 'Not enough money.' : tool === TOOL_DOZE ? 'Nothing to clear there.'
             : 'Nothing buildable there' + (tool === TOOL_ROAD ? ' (hills block roads).' : ' (needs empty land).');
}

// ── Layout ───────────────────────────────────────────────────────────────
// Recomputed from the screen every frame and before every input pass, so
// hit-testing in onInput agrees with what render drew.
var L = {};
function headerBottom(env) {
  if (isEmbedded(env)) return PAD + FONT.body + GAP * 2;
  return uiHeaderTopInset(env) + PAD - 4 + FONT.back + 14 + GAP + uiPx(env, 2) + RULE + GAP * 2;
}
function layout(env) {
  L.top = headerBottom(env);
  L.tbH = uiTouchSize(env, 72, { min: 72, max: 120 });
  L.brH = uiTouchSize(env, 56, { min: 56, max: 96 });
  L.brY = env.h - GAP - L.brH;
  L.tbY = L.brY - GAP - L.tbH;
  var availW = env.w - GAP * 2, availH = L.tbY - GAP - L.top;
  L.vc = clamp(Math.round(availW / uiPx(env, 46)), 9, COLS);
  L.T = Math.floor(availW / L.vc);
  L.vr = clamp(Math.floor(availH / L.T), 4, ROWS);
  L.mapW = L.vc * L.T; L.mapH = L.vr * L.T;
  L.mapX = Math.floor((env.w - L.mapW) / 2);
  L.mapY = L.top + Math.floor((availH - L.mapH) / 2);
}
function clampCam(s) {
  s.camX = clamp(s.camX, 0, COLS - L.vc);
  s.camY = clamp(s.camY, 0, ROWS - L.vr);
}
function inMapRect(x, y) { return x >= L.mapX && y >= L.mapY && x < L.mapX + L.mapW && y < L.mapY + L.mapH; }
function cellAt(s, x, y) {
  return { c: clamp(s.camX + Math.floor((x - L.mapX) / L.T), 0, COLS - 1),
           r: clamp(s.camY + Math.floor((y - L.mapY) / L.T), 0, ROWS - 1) };
}

// ── Drawing: terrain and roads ───────────────────────────────────────────
function drawGround(ctx, s, c, r, x, y, T) {
  var g = s.terrain[idx(c, r)], h = hash(c, r);
  ctx.setColor('#000000');
  if (g === G_WATER) {
    // Short wave dashes laid out in world space so neighbouring cells join.
    var sp = Math.max(6, Math.floor(T / 4)), dl = Math.max(4, Math.floor(T * 0.28));
    for (var j = 0, yy = y + Math.floor(sp / 2); yy < y + T - 1; yy += sp, j++) {
      var off = ((r * 4 + j) & 1) ? Math.floor(T * 0.08) : Math.floor(T * 0.55);
      ctx.fillRect(x + off, yy, dl, 2);
      if (off > T / 2) ctx.fillRect(x + off - Math.floor(T / 2), yy, Math.floor(dl / 2), 2);
    }
    // Shoreline on the land side of the edge
    var lw = 2;
    if (inMap(c, r - 1) && s.terrain[idx(c, r - 1)] !== G_WATER) ctx.fillRect(x, y, T, lw);
    if (inMap(c, r + 1) && s.terrain[idx(c, r + 1)] !== G_WATER) ctx.fillRect(x, y + T - lw, T, lw);
    if (inMap(c - 1, r) && s.terrain[idx(c - 1, r)] !== G_WATER) ctx.fillRect(x, y, lw, T);
    if (inMap(c + 1, r) && s.terrain[idx(c + 1, r)] !== G_WATER) ctx.fillRect(x + T - lw, y, lw, T);
  } else if (g === G_HILL) {
    ctx.setLineWidth(2);
    var pk = [[0.30, 0.62, 0.22], [0.66, 0.42, 0.18]];
    if (h & 1) pk = [[0.62, 0.64, 0.22], [0.30, 0.38, 0.17]];
    for (var p = 0; p < 2; p++) {
      var px = x + T * pk[p][0], py = y + T * pk[p][1], pw = T * pk[p][2];
      ctx.drawLine(px - pw, py + pw * 0.8, px, py - pw * 0.6);
      ctx.drawLine(px, py - pw * 0.6, px + pw, py + pw * 0.8);
      ctx.fillPolygon([px, py - pw * 0.6, px + pw, py + pw * 0.8, px + pw * 0.3, py + pw * 0.8]);
    }
    ctx.setLineWidth(1);
  } else if (g === G_FOREST) {
    // trees are drawn in the object pass so tall ones overlap correctly
  } else if ((h & 7) === 0) {
    var tx = x + 6 + (h >>> 8) % Math.max(1, T - 14), ty = y + 6 + (h >>> 16) % Math.max(1, T - 14);
    ctx.fillRect(tx, ty, 2, 4); ctx.fillRect(tx + 3, ty - 1, 2, 5);
  }
}

function isRoad(s, c, r) { return inMap(c, r) && s.kind[idx(c, r)] === K_ROAD; }

function drawRoad(ctx, s, c, r, x, y, T) {
  var n = isRoad(s, c, r - 1), e = isRoad(s, c + 1, r), so = isRoad(s, c, r + 1), w = isRoad(s, c - 1, r);
  if (!n && !e && !so && !w) { e = w = true; }
  var bridge = s.terrain[idx(c, r)] === G_WATER;
  var rw = Math.floor(T * 0.56), o = Math.floor((T - rw) / 2), b = 2;
  var cx = x + Math.floor(T / 2), cy = y + Math.floor(T / 2);
  function band(inset) {
    ctx.fillRect(x + o + inset, y + o + inset, rw - inset * 2, rw - inset * 2);
    if (n)  ctx.fillRect(x + o + inset, y, rw - inset * 2, o + inset);
    if (so) ctx.fillRect(x + o + inset, y + o + rw - inset, rw - inset * 2, T - o - rw + inset);
    if (w)  ctx.fillRect(x, y + o + inset, o + inset, rw - inset * 2);
    if (e)  ctx.fillRect(x + o + rw - inset, y + o + inset, T - o - rw + inset, rw - inset * 2);
  }
  if (bridge) {
    // Deck pylons standing in the water
    ctx.setColor('#000000');
    var py = Math.max(3, Math.floor(T * 0.08));
    ctx.fillRect(x + o - py, y + o - py, py, py); ctx.fillRect(x + o + rw, y + o - py, py, py);
    ctx.fillRect(x + o - py, y + o + rw, py, py); ctx.fillRect(x + o + rw, y + o + rw, py, py);
  }
  ctx.setColor('#000000'); band(0);
  ctx.setColor('#FFFFFF'); band(b);
  // Centre-line dashes
  ctx.setColor('#000000');
  var dl = Math.max(3, Math.floor(T / 10));
  if (n)  for (var yy = y + 2; yy < cy - 2; yy += dl * 2) ctx.fillRect(cx - 1, yy, 2, dl);
  if (so) for (var y2 = cy + dl; y2 < y + T - 2; y2 += dl * 2) ctx.fillRect(cx - 1, y2, 2, dl);
  if (w)  for (var xx = x + 2; xx < cx - 2; xx += dl * 2) ctx.fillRect(xx, cy - 1, dl, 2);
  if (e)  for (var x2 = cx + dl; x2 < x + T - 2; x2 += dl * 2) ctx.fillRect(x2, cy - 1, dl, 2);
  ctx.setColor('#000000');
}

// ── Drawing: buildings ──────────────────────────────────────────────────
// A building is a list of boxes, back to front: footprint (fx, fy, fw, fd)
// as fractions of the cell, height h as a fraction of the cell, a roof style
// and a wall pattern. {tree} entries plant a yard tree. Each level has four
// variants, picked per cell, so a street never repeats one shape.
function B(fx, fy, fw, fd, h, roof, wall, extra) {
  var o = { fx: fx, fy: fy, fw: fw, fd: fd, h: h, roof: roof, wall: wall };
  if (extra) for (var k in extra) o[k] = extra[k];
  return o;
}
function TR(fx, fy) { return { tree: true, fx: fx, fy: fy }; }
var CATALOG = {};
CATALOG[K_RES] = [null, [
  [B(0.18, 0.28, 0.64, 0.46, 0.3, 'gable', 'house')],
  [B(0.06, 0.16, 0.4, 0.34, 0.26, 'gable', 'house'), B(0.54, 0.46, 0.4, 0.34, 0.26, 'gable', 'house')],
  [B(0.08, 0.22, 0.56, 0.44, 0.3, 'gable', 'house'), TR(0.82, 0.86)],
  [B(0.12, 0.18, 0.72, 0.3, 0.3, 'gable', 'house'), B(0.12, 0.48, 0.32, 0.34, 0.3, 'gable', 'house'), TR(0.74, 0.9)]
], [
  [B(0.06, 0.26, 0.44, 0.5, 0.42, 'gable', 'house'), B(0.5, 0.3, 0.44, 0.5, 0.32, 'gable', 'house')],
  [B(0.05, 0.3, 0.3, 0.5, 0.38, 'gable', 'house'), B(0.35, 0.3, 0.3, 0.5, 0.5, 'gable', 'house'), B(0.65, 0.3, 0.3, 0.5, 0.38, 'gable', 'house')],
  [B(0.12, 0.2, 0.76, 0.6, 0.55, 'flat', 'windows')],
  [B(0.06, 0.06, 0.5, 0.36, 0.4, 'gable', 'house'), B(0.42, 0.5, 0.52, 0.38, 0.32, 'gable', 'house')]
], [
  [B(0.14, 0.22, 0.72, 0.62, 0.95, 'flat', 'windows')],
  [B(0.25, 0.28, 0.5, 0.5, 1.3, 'flat', 'windows')],
  [B(0.06, 0.12, 0.42, 0.48, 0.75, 'flat', 'windows'), B(0.52, 0.36, 0.42, 0.5, 0.95, 'flat', 'windows')],
  [B(0.08, 0.1, 0.84, 0.32, 0.7, 'flat', 'windows'), B(0.08, 0.42, 0.36, 0.48, 0.7, 'flat', 'windows'), TR(0.72, 0.84)]
]];
CATALOG[K_COM] = [null, [
  [B(0.14, 0.3, 0.72, 0.48, 0.28, 'flat', 'awning')],
  [B(0.06, 0.26, 0.42, 0.46, 0.3, 'flat', 'awning'), B(0.52, 0.34, 0.42, 0.42, 0.24, 'flat', 'awning')],
  [B(0.18, 0.1, 0.64, 0.4, 0.3, 'flat', 'awning'), B(0.08, 0.62, 0.84, 0.3, 0, 'lot', null)],
  [B(0.16, 0.24, 0.68, 0.52, 0.36, 'sign', 'awning')]
], [
  [B(0.16, 0.22, 0.68, 0.62, 0.62, 'flat', 'bands')],
  [B(0.1, 0.3, 0.8, 0.58, 0.35, 'flat', 'bands'), B(0.26, 0.3, 0.48, 0.36, 0.8, 'flat', 'windows')],
  [B(0.06, 0.14, 0.4, 0.44, 0.6, 'flat', 'bands'), B(0.52, 0.32, 0.42, 0.5, 0.45, 'flat', 'windows')],
  [B(0.14, 0.2, 0.72, 0.56, 0.7, 'dark', 'windows')]
], [
  [B(0.2, 0.2, 0.6, 0.6, 1.45, 'dark', 'stripes', { mast: true })],
  [B(0.06, 0.18, 0.38, 0.5, 1.1, 'flat', 'stripes'), B(0.54, 0.3, 0.38, 0.5, 1.5, 'dark', 'stripes', { mast: true })],
  [B(0.06, 0.3, 0.88, 0.62, 0.45, 'flat', 'bands'), B(0.26, 0.32, 0.48, 0.4, 1.5, 'dark', 'windows')],
  [B(0.2, 0.22, 0.6, 0.6, 1.25, 'flat', 'windows')]
]];
CATALOG[K_IND] = [null, [
  [B(0.12, 0.34, 0.66, 0.46, 0.24, 'flat', 'door'), B(0.66, 0.36, 0.12, 0.12, 0.55, 'stack', 'solid')],
  [B(0.08, 0.24, 0.84, 0.6, 0.3, 'saw', 'door')],
  [B(0.08, 0.14, 0.4, 0.4, 0.35, 'tank', 'ribs'), B(0.5, 0.42, 0.44, 0.42, 0.25, 'flat', 'door')],
  [B(0.06, 0.18, 0.44, 0.36, 0.26, 'saw', 'door'), B(0.5, 0.5, 0.44, 0.4, 0.22, 'flat', 'door')]
], [
  [B(0.08, 0.3, 0.84, 0.56, 0.32, 'saw', 'door'), B(0.72, 0.24, 0.14, 0.14, 0.85, 'stack', 'solid', { smoke: true })],
  [B(0.08, 0.08, 0.3, 0.3, 0.45, 'tank', 'ribs'), B(0.42, 0.08, 0.3, 0.3, 0.45, 'tank', 'ribs'), B(0.08, 0.5, 0.84, 0.42, 0.3, 'saw', 'door')],
  [B(0.76, 0.14, 0.14, 0.14, 0.9, 'stack', 'solid'), B(0.06, 0.3, 0.88, 0.58, 0.4, 'flat', 'door')],
  [B(0.06, 0.22, 0.5, 0.66, 0.36, 'saw', 'door'), B(0.6, 0.4, 0.34, 0.34, 0.5, 'tank', 'ribs')]
], [
  [B(0.06, 0.28, 0.88, 0.62, 0.38, 'saw', 'door'), B(0.16, 0.2, 0.14, 0.14, 0.95, 'stack', 'solid'), B(0.62, 0.2, 0.14, 0.14, 1.05, 'stack', 'solid', { smoke: true })],
  [B(0.06, 0.06, 0.36, 0.36, 0.6, 'tank', 'ribs'), B(0.48, 0.1, 0.14, 0.14, 1.1, 'stack', 'solid', { smoke: true }), B(0.06, 0.48, 0.88, 0.44, 0.4, 'saw', 'door')],
  [B(0.04, 0.24, 0.92, 0.68, 0.5, 'flat', 'door'), B(0.7, 0.14, 0.16, 0.16, 1.2, 'stack', 'solid', { smoke: true })],
  [B(0.06, 0.2, 0.4, 0.7, 0.55, 'saw', 'door'), B(0.52, 0.14, 0.4, 0.36, 0.5, 'tank', 'ribs'), B(0.52, 0.56, 0.4, 0.34, 0.3, 'flat', 'door')]
]];
CATALOG[K_POWER] = [null, [[B(0.06, 0.18, 0.44, 0.44, 0.75, 'tank', 'ribs'), B(0.66, 0.2, 0.12, 0.12, 1.0, 'stack', 'solid', { smoke: true }),
                             B(0.54, 0.4, 0.4, 0.5, 0.3, 'flat', 'door')]]];
CATALOG[K_POLICE] = [null, [[B(0.1, 0.26, 0.8, 0.56, 0.38, 'letter', 'windows', { letter: 'P' })]]];
CATALOG[K_FIRE] = [null, [[B(0.68, 0.14, 0.22, 0.22, 0.85, 'flat', 'windows'), B(0.08, 0.3, 0.62, 0.56, 0.36, 'letter', 'garage', { letter: 'F' })]]];
CATALOG[K_SCHOOL] = [null, [[B(0.08, 0.24, 0.8, 0.52, 0.38, 'gable', 'windows', { flag: true }), TR(0.9, 0.94)]]];
CATALOG[K_STADIUM] = [null, [[B(0.04, 0.16, 0.92, 0.72, 0.3, 'oval', 'ribs')]]];
CATALOG[K_UNI] = [null, [[B(0.38, 0.1, 0.24, 0.22, 1.0, 'flat', 'windows', { flag: true }), B(0.06, 0.32, 0.88, 0.54, 0.42, 'gable', 'windows')]]];
CATALOG[K_AIRPORT] = [null, [[B(0.08, 0.1, 0.16, 0.16, 0.9, 'dark', 'windows'), B(0.32, 0.14, 0.6, 0.3, 0.28, 'flat', 'bands'),
                              B(0.0, 0.6, 1.0, 0.28, 0, 'runway', null)]]];
function buildingBoxes(kind, lvl, v) {
  var set = CATALOG[kind] && CATALOG[kind][lvl];
  return set ? set[(v >>> 5) % set.length] : [];
}

function wallPattern(ctx, kind, x, y, w, h, T, v) {
  ctx.setColor('#FFFFFF');
  var ws = Math.max(3, Math.round(T * 0.07));
  if (kind === 'house') {
    var dw = Math.max(4, Math.round(w * 0.22)), dh = Math.max(4, Math.round(h * 0.6));
    ctx.fillRect(x + Math.round(w * ((v & 1) ? 0.62 : 0.18)), y + h - dh, dw, dh);
    if (h > ws * 2 + 2) ctx.fillRect(x + Math.round(w * ((v & 1) ? 0.18 : 0.62)), y + Math.round(h * 0.3), ws + 1, ws);
  } else if (kind === 'windows') {
    for (var yy = y + ws; yy + ws <= y + h - ws; yy += ws * 2)
      for (var xx = x + ws; xx + ws <= x + w - ws + 1; xx += ws * 2)
        if (((xx * 7 + yy * 3 + v) % 9) !== 0) ctx.fillRect(xx, yy, ws, ws);
  } else if (kind === 'bands') {
    for (var by = y + ws; by + ws <= y + h - ws; by += ws * 2) ctx.fillRect(x + ws, by, w - ws * 2, Math.max(2, ws - 1));
  } else if (kind === 'stripes') {
    for (var sx = x + ws; sx + 2 <= x + w - ws + 1; sx += ws + 2) ctx.fillRect(sx, y + ws, 2, h - ws * 2);
  } else if (kind === 'awning') {
    var aw = Math.max(4, Math.round(w / 6));
    ctx.fillRect(x, y, w, Math.max(3, Math.round(h * 0.35)));
    ctx.setColor('#000000');
    for (var ax = x; ax < x + w; ax += aw * 2) ctx.fillRect(ax, y, aw, Math.max(3, Math.round(h * 0.35)));
    ctx.setColor('#FFFFFF');
    ctx.fillRect(x + ws, y + Math.round(h * 0.5), w - ws * 2, Math.max(3, Math.round(h * 0.3)));
  } else if (kind === 'garage') {
    var gw2 = Math.max(6, Math.floor((w - ws * 3) / 2)), gh2 = Math.max(4, h - ws - 2);
    for (var g2 = 0; g2 < 2; g2++) ctx.fillRect(x + ws + g2 * (gw2 + ws), y + h - gh2, gw2, gh2);
    ctx.setColor('#000000');
    for (var gy2 = y + h - gh2 + 3; gy2 < y + h; gy2 += 4) ctx.fillRect(x, gy2, w, 1);
  } else if (kind === 'ribs') {
    for (var rx = x + 3; rx < x + w - 2; rx += 5) ctx.fillRect(rx, y + 2, 2, h - 4);
  } else if (kind === 'door') {
    var gw = Math.max(5, Math.round(w * 0.24)), gh = Math.max(4, Math.round(h * 0.6));
    ctx.fillRect(x + ws, y + h - gh, gw, gh);
    ctx.setColor('#000000');
    for (var gy = y + h - gh + 2; gy < y + h; gy += 3) ctx.fillRect(x + ws, gy, gw, 1);
  }
  ctx.setColor('#000000');
}

function roofPattern(ctx, roof, x, y, w, d, letter) {
  if (roof === 'letter') {
    ctx.setFont(Math.max(10, Math.min(FONT.small + 2, d - 4)), 'bold');
    var lm = ctx.measureText(letter || '?');
    ctx.fillText(letter || '?', x + Math.floor((w - lm.width) / 2), y + Math.floor((d - lm.height) / 2));
    return;
  }
  if (roof === 'gable') {
    // Pitched roof: a ridge, the near slope shingled in vertical strokes
    var my = y + Math.floor(d / 2);
    ctx.fillRect(x, my - 1, w, 2);
    for (var sx0 = x + 3; sx0 < x + w - 2; sx0 += 4) ctx.fillRect(sx0, my, 2, y + d - my);
  } else if (roof === 'saw') {
    var tw = Math.max(5, Math.floor(w / 4));
    for (var sx = x; sx + tw <= x + w + 1; sx += tw) ctx.fillPolygon([sx, y + d, sx + tw, y + 1, sx + tw, y + d]);
  } else if (roof === 'dark') {
    ctx.fillRect(x, y, w, d);
    ctx.setColor('#FFFFFF');
    var cs = Math.max(3, Math.floor(w * 0.2));
    ctx.fillRect(x + Math.floor((w - cs) / 2), y + Math.floor((d - cs) / 2), cs, cs);
    ctx.setColor('#000000');
  } else if (roof === 'oval') {
    // Stands round a pitch
    ctx.setLineWidth(2);
    ctx.beginPath(); ctx.ellipse(x + w / 2, y + d / 2, w / 2 - 3, d / 2 - 3, 0, 0, Math.PI * 2); ctx.stroke();
    ctx.setLineWidth(1);
    var fw = Math.floor(w * 0.5), fd = Math.floor(d * 0.44);
    ctx.fillRect(x + Math.floor((w - fw) / 2), y + Math.floor((d - fd) / 2), fw, fd);
    ctx.setColor('#FFFFFF'); ctx.fillRect(x + Math.floor(w / 2) - 1, y + Math.floor((d - fd) / 2) + 2, 2, fd - 4); ctx.setColor('#000000');
  } else if (roof === 'runway') {
    ctx.fillRect(x, y, w, d);
    ctx.setColor('#FFFFFF');
    for (var rx2 = x + 3; rx2 < x + w - 4; rx2 += 9) ctx.fillRect(rx2, y + Math.floor(d / 2) - 1, 5, 2);
    ctx.setColor('#000000');
  } else if (roof === 'tank') {
    var rr = Math.floor(Math.min(w, d) / 2) - 2;
    ctx.setLineWidth(2); ctx.drawCircle(x + Math.floor(w / 2), y + Math.floor(d / 2), rr); ctx.setLineWidth(1);
    ctx.fillRect(x + Math.floor(w / 2) - 1, y + Math.floor(d / 2) - 1, 3, 3);
  } else if (roof === 'lot') {
    // parking bays
    for (var px = x + 4; px < x + w - 3; px += Math.max(6, Math.floor(w / 6))) ctx.fillRect(px, y + 3, 2, Math.floor(d * 0.6));
  } else if (roof === 'sign') {
    var sw = Math.floor(w * 0.5), sh = Math.max(6, Math.floor(d * 0.36));
    ctx.fillRect(x + Math.floor((w - sw) / 2), y + 2, sw, sh);
    ctx.setColor('#FFFFFF'); ctx.fillRect(x + Math.floor((w - sw) / 2) + 3, y + 2 + Math.floor(sh / 2) - 1, sw - 6, 2); ctx.setColor('#000000');
  } else if (roof === 'stack') {
    ctx.fillRect(x, y, w, d);
  } else if (roof === 'flat' && w > 16) {
    var u = Math.max(3, Math.floor(w * 0.14));
    ctx.fillRect(x + w - u - 3, y + 3, u, u);
  }
}

function drawSmoke(ctx, cx, top, T) {
  var r1 = Math.max(3, Math.round(T * 0.07));
  ctx.setLineWidth(2);
  ctx.drawCircle(cx + r1, top - r1 - 1, r1);
  ctx.setLineWidth(1);
}

// Ground shadow east of a box: a 2px stipple, longer for taller boxes.
function stipple(ctx, x, y, w, h) {
  for (var yy = y - (y & 3); yy < y + h; yy += 4)
    for (var xx = x - (x & 3) + ((yy & 4) ? 2 : 0); xx < x + w; xx += 4)
      if (xx >= x && yy >= y) ctx.fillRect(xx, yy, 2, 2);
}

function drawBuilding(ctx, s, kind, lvl, x, y, T, v) {
  var boxes = buildingBoxes(kind, lvl, v), rad = Math.max(3, Math.round(T * 0.11));
  // Shadows first so no box in this cell is darkened by its neighbour's
  ctx.setColor('#000000');
  for (var j = 0; j < boxes.length; j++) {
    var q = boxes[j];
    if (q.tree || !q.h) continue;
    var sl = Math.max(3, Math.min(Math.round(T * 0.3), Math.round(q.h * T * 0.3)));
    stipple(ctx, Math.round(x + (q.fx + q.fw) * T), Math.round(y + q.fy * T) + 3, sl, Math.round(q.fd * T) - 3);
  }
  for (var i = 0; i < boxes.length; i++) {
    var b = boxes[i];
    if (b.tree) { drawTree(ctx, s, Math.round(x + b.fx * T), Math.round(y + b.fy * T), rad); continue; }
    var bx = Math.round(x + b.fx * T), by = Math.round(y + b.fy * T);
    var bw = Math.round(b.fw * T), bd = Math.round(b.fd * T), h = Math.round(b.h * T);
    // Roof lifted by h above the footprint; the black front wall spans the lift.
    var ry = by - h;
    ctx.setColor(b.roof === 'stack' ? '#000000' : '#FFFFFF'); ctx.fillRect(bx, ry, bw, bd);
    ctx.setColor('#000000'); ctx.setLineWidth(2); ctx.strokeRect(bx, ry, bw, bd); ctx.setLineWidth(1);
    roofPattern(ctx, b.roof, bx, ry, bw, bd, b.letter);
    if (h > 0) {
      ctx.fillRect(bx, by + bd - h, bw, h);
      wallPattern(ctx, b.wall, bx, by + bd - h, bw, h, T, v);
    }
    if (b.mast) ctx.fillRect(bx + Math.floor(bw / 2) - 1, ry - Math.round(T * 0.25), 2, Math.round(T * 0.25) + Math.floor(bd / 2));
    if (b.smoke) drawSmoke(ctx, bx + Math.floor(bw / 2), ry, T);
    if (b.flag) {
      var fx = bx + Math.floor(bw * 0.2), fh = Math.round(T * 0.3), fw = Math.round(T * 0.16);
      ctx.fillRect(fx, ry - fh + Math.floor(bd / 2), 2, fh);
      ctx.fillPolygon([fx + 2, ry - fh + Math.floor(bd / 2), fx + 2 + fw, ry - fh + Math.floor(bd / 2) + fw / 3, fx + 2, ry - fh + Math.floor(bd / 2) + fw * 2 / 3]);
    }
  }
}

function drawTree(ctx, s, cx, base, rad) {
  stipple(ctx, cx + 1, base - Math.round(rad * 0.6), Math.round(rad * 1.4), Math.round(rad * 0.8));
  ctx.fillRect(cx - 1, base - rad, 2, rad);
  ctx.fillCircle(cx, base - rad * 1.7, rad);
  ctx.setColor('#FFFFFF'); ctx.fillCircle(cx - Math.floor(rad / 3), base - rad * 2, Math.max(1, Math.floor(rad / 3))); ctx.setColor('#000000');
}

function drawTrees(ctx, s, x, y, T, v, count) {
  var rad = Math.max(3, Math.round(T * 0.13));
  var spots = [[0.28, 0.48], [0.7, 0.4], [0.5, 0.86], [0.2, 0.9], [0.82, 0.82]];
  for (var i = 0; i < count; i++) {
    var sp = spots[(i + v) % spots.length];
    drawTree(ctx, s, Math.round(x + sp[0] * T), Math.round(y + sp[1] * T), rad);
  }
}

function drawPark(ctx, s, c, r, x, y, T) {
  var v = hash(c, r);
  // Paths join neighbouring park cells
  ctx.setColor('#000000');
  var m = Math.floor(T / 2);
  for (var dx = x + 3; dx < x + T - 3; dx += 6) ctx.fillRect(dx, y + m, 3, 2);
  if ((v & 3) === 0) {
    ctx.setLineWidth(2); ctx.drawCircle(x + m, y + m, Math.round(T * 0.18)); ctx.setLineWidth(1);
    drawTrees(ctx, s, x, y, T, v, 1);
  } else drawTrees(ctx, s, x, y, T, v, 3);
}

function drawLot(ctx, kind, x, y, T) {
  // Zoned but empty: corner brackets and the zone letter
  var m = Math.round(T * 0.14), l = Math.round(T * 0.18), x1 = x + m, y1 = y + m, x2 = x + T - m, y2 = y + T - m;
  ctx.setColor('#000000');
  ctx.fillRect(x1, y1, l, 2); ctx.fillRect(x1, y1, 2, l);
  ctx.fillRect(x2 - l, y1, l, 2); ctx.fillRect(x2 - 2, y1, 2, l);
  ctx.fillRect(x1, y2 - 2, l, 2); ctx.fillRect(x1, y2 - l, 2, l);
  ctx.fillRect(x2 - l, y2 - 2, l, 2); ctx.fillRect(x2 - 2, y2 - l, 2, l);
  ctx.setFont(FONT.small, 'bold');
  var t = kind === K_RES ? 'H' : kind === K_COM ? 'S' : 'I', tm = ctx.measureText(t);
  ctx.fillText(t, x + Math.floor((T - tm.width) / 2), y + Math.floor((T - tm.height) / 2));
}

function drawMap(ctx, env, s, a) {
  var T = L.T, x0 = L.mapX, y0 = L.mapY;
  ctx.setColor('#FFFFFF'); ctx.fillRect(x0, y0, L.mapW, L.mapH);
  ctx.clip(x0, y0, L.mapW, L.mapH);
  var c, r, x, y;
  for (r = 0; r < L.vr; r++) for (c = 0; c < L.vc; c++) {
    drawGround(ctx, s, s.camX + c, s.camY + r, x0 + c * T, y0 + r * T, T);
  }
  for (r = 0; r < L.vr; r++) for (c = 0; c < L.vc; c++) {
    var wc = s.camX + c, wr = s.camY + r;
    if (s.kind[idx(wc, wr)] === K_ROAD) drawRoad(ctx, s, wc, wr, x0 + c * T, y0 + r * T, T);
  }
  // Corner ticks on open land help aim a drag
  ctx.setColor('#000000');
  for (r = 1; r < L.vr; r++) for (c = 1; c < L.vc; c++) {
    var k0 = s.kind[idx(s.camX + c, s.camY + r)];
    if (k0 === K_EMPTY && s.terrain[idx(s.camX + c, s.camY + r)] === G_GRASS) ctx.fillRect(x0 + c * T - 1, y0 + r * T - 1, 2, 2);
  }
  // Objects row by row (and two rows below the view: towers reach up into it)
  for (r = -1; r < L.vr + 2; r++) for (c = -1; c < L.vc; c++) {
    var mc = s.camX + c, mr = s.camY + r;
    if (!inMap(mc, mr)) continue;
    var i = idx(mc, mr), k = s.kind[i];
    x = x0 + c * T; y = y0 + r * T;
    if (k === K_RES || k === K_COM || k === K_IND) {
      if (r < 0 || c < 0) continue;
      if (s.lvl[i] > 0) drawBuilding(ctx, s, k, s.lvl[i], x, y, T, hash(mc, mr));
      else if (r < L.vr) drawLot(ctx, k, x, y, T);
    } else if (k === K_PARK) drawPark(ctx, s, mc, mr, x, y, T);
    else if (isCivic(k)) { if (s.lvl[i] !== 2) drawBuilding(ctx, s, k, 1, x, y, T * civicSize(k), 0); }
    else if (r < 0 || c < 0) continue;
    else if (k === K_EMPTY && s.terrain[i] === G_FOREST) drawTrees(ctx, s, x, y, T, hash(mc, mr), 2 + (hash(mc, mr) & 1));
  }
  if (s.overlay) drawOverlay(ctx, s, a);
  drawPreview(ctx, s);
  ctx.unclip();
  ctx.setColor('#000000'); ctx.setLineWidth(3); ctx.strokeRect(x0, y0, L.mapW, L.mapH); ctx.setLineWidth(1);
}

// Map layers: a badge per cell answering one question.
//   value  - land value in tens (0-9), inverted when 60+
//   power  - lots: filled = powered, open with a slash = unpowered
//   safety - lots: P if policed, F if fire-covered, ! if neither
var OVERLAYS = [null, 'value', 'power', 'safety'];
var OVERLAY_HELP = {
  value: 'Land value in tens: black badges are 60+. Parks, water and schools raise it.',
  power: 'Filled = powered lot. Slashed = no power: it stays at level 1.',
  safety: 'P = police nearby, F = fire station nearby, ! = neither.'
};
function badgeBox(ctx, x, y, T, text, inv) {
  ctx.setFont(FONT.small, 'bold');
  var tm = ctx.measureText(text), bw = Math.max(Math.round(T * 0.5), tm.width + 8), bh = tm.height + 6;
  var bx = x + Math.floor((T - bw) / 2), by = y + Math.floor((T - bh) / 2);
  ctx.setColor(inv ? '#000000' : '#FFFFFF'); ctx.fillRect(bx, by, bw, bh);
  ctx.setColor('#000000'); ctx.setLineWidth(2); ctx.strokeRect(bx, by, bw, bh); ctx.setLineWidth(1);
  ctx.setColor(inv ? '#FFFFFF' : '#000000');
  ctx.fillText(text, bx + Math.floor((bw - tm.width) / 2), by + 3);
  ctx.setColor('#000000');
}
function drawOverlay(ctx, s, a) {
  var T = L.T;
  for (var r = 0; r < L.vr; r++) for (var c = 0; c < L.vc; c++) {
    var mc = s.camX + c, mr = s.camY + r, i = idx(mc, mr), k = s.kind[i], g = s.terrain[i];
    var x = L.mapX + c * T, y = L.mapY + r * T;
    if (s.overlay === 'value') {
      if (!(isZone(k) || (k === K_EMPTY && (g === G_GRASS || g === G_FOREST)))) continue;
      var v = landValue(a, mc, mr);
      badgeBox(ctx, x, y, T, String(Math.min(9, Math.floor(v / 10))), v >= 60);
    } else if (s.overlay === 'power') {
      if (!isZone(k)) continue;
      var on = served(a, 0, mc, mr), q = Math.round(T * 0.36), qx = x + Math.floor((T - q) / 2), qy = y + Math.floor((T - q) / 2);
      ctx.setColor('#FFFFFF'); ctx.fillRect(qx - 3, qy - 3, q + 6, q + 6); ctx.setColor('#000000');
      if (on) ctx.fillRect(qx, qy, q, q);
      else { ctx.setLineWidth(3); ctx.strokeRect(qx, qy, q, q); ctx.drawLine(qx, qy + q, qx + q, qy); ctx.setLineWidth(1); }
    } else if (s.overlay === 'safety') {
      if (!isZone(k)) continue;
      var p = served(a, 1, mc, mr), f = served(a, 2, mc, mr);
      badgeBox(ctx, x, y, T, p && f ? 'PF' : p ? 'P' : f ? 'F' : '!', !p && !f);
    }
  }
}

// Live drag preview (set by onInput while a finger builds)
var _drag = null;
function drawPreview(ctx, s) {
  if (!_drag) return;
  var T = L.T, cells = dragCells(s.tool, _drag.a, _drag.b);
  ctx.setColor('#000000');
  if (s.tool === TOOL_CIVIC) {
    // The building's cell and the square it will serve
    var cv = CIVIC[s.civic || 0], bc = cells[0];
    var qx = L.mapX + (bc.c - cv.radius - s.camX) * T, qy = L.mapY + (bc.r - cv.radius - s.camY) * T, qs = (cv.radius * 2 + 1) * T;
    ctx.setLineWidth(3); ctx.strokeRect(qx, qy, qs, qs);
    var fs = (cv.size || 1) * T;
    ctx.setLineWidth(5); ctx.strokeRect(L.mapX + (bc.c - s.camX) * T + 2, L.mapY + (bc.r - s.camY) * T + 2, fs - 4, fs - 4);
    ctx.setLineWidth(1);
  } else if (s.tool === TOOL_ROAD) {
    ctx.setLineWidth(3);
    for (var i = 0; i < cells.length; i++) {
      var x = L.mapX + (cells[i].c - s.camX) * T, y = L.mapY + (cells[i].r - s.camY) * T;
      ctx.strokeRect(x + 3, y + 3, T - 6, T - 6);
    }
    ctx.setLineWidth(1);
  } else {
    var c0 = Math.min(_drag.a.c, _drag.b.c), r0 = Math.min(_drag.a.r, _drag.b.r);
    var rx = L.mapX + (c0 - s.camX) * T, ry = L.mapY + (r0 - s.camY) * T;
    var rw = (Math.abs(_drag.a.c - _drag.b.c) + 1) * T, rh = (Math.abs(_drag.a.r - _drag.b.r) + 1) * T;
    ctx.setLineWidth(4); ctx.strokeRect(rx + 2, ry + 2, rw - 4, rh - 4); ctx.setLineWidth(1);
    ctx.setColor('#FFFFFF'); ctx.setLineWidth(2); ctx.strokeRect(rx + 6, ry + 6, rw - 12, rh - 12); ctx.setLineWidth(1);
    ctx.setColor('#000000');
  }
  var pc = previewCost(s, s.tool, cells);
  var lbl = s.tool === TOOL_CIVIC ? CIVIC[s.civic || 0].label + (pc.n ? '' : ' (blocked)') + '  $' + fmt(CIVIC[s.civic || 0].cost)
          : pc.n + (s.tool === TOOL_DOZE ? ' to clear' : s.tool === TOOL_ROAD ? ' road' : ' lots') + '  $' + fmt(pc.cost);
  ctx.setFont(FONT.body, 'bold');
  var tm = ctx.measureText(lbl), last = cells[cells.length - 1];
  var lx = clamp(L.mapX + (last.c - s.camX) * T + T, L.mapX + 4, L.mapX + L.mapW - tm.width - 20);
  var ly = clamp(L.mapY + (last.r - s.camY) * T - tm.height - 18, L.mapY + 4, L.mapY + L.mapH - tm.height - 16);
  ctx.setColor(pc.cost > s.money ? '#FFFFFF' : '#000000');
  ctx.fillRoundRect(lx, ly, tm.width + 16, tm.height + 10, 6);
  ctx.setColor('#000000'); ctx.setLineWidth(2); ctx.strokeRect(lx, ly, tm.width + 16, tm.height + 10); ctx.setLineWidth(1);
  ctx.setColor(pc.cost > s.money ? '#000000' : '#FFFFFF');
  ctx.fillText(lbl, lx + 8, ly + 5);
  ctx.setColor('#000000');
}

// ── Drawing: overview (whole map, tap to jump) ──────────────────────────
function overviewGeom() {
  var o = Math.floor(Math.min(L.mapW, L.mapH) / COLS);
  return { o: o, x: L.mapX + Math.floor((L.mapW - o * COLS) / 2), y: L.mapY + Math.floor((L.mapH - o * ROWS) / 2) };
}
function drawOverview(ctx, env, s) {
  var G = overviewGeom(), o = G.o;
  ctx.setColor('#FFFFFF'); ctx.fillRect(L.mapX, L.mapY, L.mapW, L.mapH);
  ctx.setColor('#000000');
  for (var r = 0; r < ROWS; r++) for (var c = 0; c < COLS; c++) {
    var i = idx(c, r), x = G.x + c * o, y = G.y + r * o, k = s.kind[i], g = s.terrain[i];
    if (k === K_ROAD) ctx.fillRect(x, y, o, o);
    else if (k === K_RES || k === K_COM || k === K_IND) {
      var lv = s.lvl[i], q = lv === 0 ? 3 : Math.round(o * (0.35 + lv * 0.2));
      if (lv === 0) ctx.fillRect(x + (o >> 1) - 1, y + (o >> 1) - 1, 3, 3);
      else if (k === K_COM) { ctx.setLineWidth(2); ctx.strokeRect(x + ((o - q) >> 1), y + ((o - q) >> 1), q, q); ctx.setLineWidth(1); }
      else if (k === K_IND) ctx.fillPolygon([x + 1, y + o - 1, x + o - 1, y + o - 1, x + o - 1, y + o - q]);
      else ctx.fillRect(x + ((o - q) >> 1), y + ((o - q) >> 1), q, q);
    } else if (isCivic(k)) {
      ctx.fillRect(x, y, o, o); ctx.setColor('#FFFFFF'); ctx.fillRect(x + (o >> 1) - 1, y + (o >> 1) - 1, 3, 3); ctx.setColor('#000000');
    } else if (k === K_PARK || g === G_FOREST) ctx.fillCircle(x + o / 2, y + o / 2, Math.max(2, o * 0.28));
    else if (g === G_WATER) { ctx.fillRect(x, y + (o >> 2), o, 1); ctx.fillRect(x, y + 3 * (o >> 2), o, 1); }
    else if (g === G_HILL) ctx.fillPolygon([x + 2, y + o - 2, x + o / 2, y + 2, x + o - 2, y + o - 2]);
  }
  ctx.setLineWidth(4);
  ctx.strokeRect(G.x + s.camX * o, G.y + s.camY * o, L.vc * o, L.vr * o);
  ctx.setLineWidth(3); ctx.strokeRect(G.x - 2, G.y - 2, o * COLS + 4, o * ROWS + 4); ctx.setLineWidth(1);
  env.hitZone(L.mapX, L.mapY, L.mapW, L.mapH, 'ov_map');
}

// ── Chrome ──────────────────────────────────────────────────────────────
function drawPerson(ctx, x, y, sz) {
  ctx.fillCircle(x + sz / 2, y + sz * 0.26, sz * 0.2);
  ctx.fillPolygon([x + sz * 0.18, y + sz, x + sz * 0.28, y + sz * 0.5, x + sz * 0.72, y + sz * 0.5, x + sz * 0.82, y + sz]);
}

function nightOn(env, s) { return !!s.night && Night.available(env); }
// The e-ink postcard: the night view as one dithered still (Night.render
// with still on)
function postcardOn(env, s) { return !!s.night && Night.stillAvailable(env); }

function drawTop(ctx, env, s, a) {
  var slot = {}, cy, acts = [{ icon: 'menu', id: 'menu' }];
  if (Night.available(env)) acts.push({ label: s.night ? 'Map' : 'Night', id: 'night' });
  else if (Night.stillAvailable(env)) acts.push({ label: s.night ? 'Map' : 'Postcard', id: 'night' });
  drawHeader(ctx, env, 'Paper City', { titleReserveOnly: true, titleSlot: slot, actions: acts });
  if (slot.y == null) cy = PAD / 2 + FONT.body / 2 + 2;
  else cy = slot.y + slot.h / 2;
  // Money, people, year centred in the title band
  ctx.setFont(FONT.body, 'bold');
  var is = FONT.body, money = '$' + fmt(s.money), pop = fmt(a.pop), yr = String(s.year);
  var wM = ctx.measureText(money).width, wP = ctx.measureText(pop).width, wY = ctx.measureText(yr).width, g = GAP * 3;
  var tot = wM + g + is + 4 + wP + g + wY, x = Math.floor((env.w - tot) / 2);
  var th = ctx.measureText(money).height, ty = Math.round(cy - th / 2);
  ctx.setColor('#000000');
  ctx.fillText(money, x, ty); x += wM + g;
  drawPerson(ctx, x, Math.round(cy - is / 2), is); x += is + 4;
  ctx.fillText(pop, x, ty); x += wP + g;
  ctx.fillText(yr, x, ty);
}

function drawToolGlyph(ctx, t, x, y, sz) {
  var m = Math.round(sz * 0.12);
  if (t === TOOL_LOOK) {
    var r = Math.round(sz * 0.24), cx = x + Math.round(sz * 0.42), cy = y + Math.round(sz * 0.42);
    ctx.setLineWidth(3); ctx.drawCircle(cx, cy, r);
    ctx.drawLine(cx + r * 0.7, cy + r * 0.7, x + sz - m, y + sz - m); ctx.setLineWidth(1);
  } else if (t === TOOL_ROAD) {
    var rh = Math.round(sz * 0.36), ry = y + Math.round((sz - rh) / 2);
    ctx.fillRect(x + 2, ry, sz - 4, rh);
    return 'road';
  } else if (t === 2) {
    var bw = sz - m * 2, roofH = Math.round(sz * 0.36), by = y + m + roofH;
    ctx.fillPolygon([x + m - 2, by, x + sz / 2, y + m, x + sz - m + 2, by]);
    ctx.fillRect(x + m + 3, by, bw - 6, sz - m - (by - y));
  } else if (t === 3) {
    ctx.fillRect(x + m, y + m + 4, sz - m * 2, sz - m * 2 - 4);
    return 'shop';
  } else if (t === 4) {
    var base = y + Math.round(sz * 0.5);
    ctx.fillRect(x + m, base, sz - m * 2, sz - m - (base - y));
    ctx.fillRect(x + sz - m - Math.round(sz * 0.2), y + m, Math.round(sz * 0.14), base - y - m);
    var tw = Math.floor((sz - m * 2 - Math.round(sz * 0.24)) / 2);
    for (var k = 0; k < 2; k++) ctx.fillPolygon([x + m + k * tw, base, x + m + (k + 1) * tw, base - Math.round(sz * 0.18), x + m + (k + 1) * tw, base]);
  } else if (t === 5) {
    var tr = Math.round(sz * 0.26);
    ctx.fillCircle(x + sz / 2, y + m + tr, tr);
    ctx.fillRect(x + sz / 2 - 2, y + m + tr, 4, sz - m * 2 - tr);
  } else if (t === TOOL_CIVIC) {
    // Columns under a pediment
    var pb = y + Math.round(sz * 0.36), cb = y + sz - m - 4, cw = Math.max(3, Math.round(sz * 0.1));
    ctx.fillPolygon([x + m - 2, pb, x + sz / 2, y + m, x + sz - m + 2, pb]);
    for (var ci = 0; ci < 3; ci++) ctx.fillRect(x + m + 2 + Math.round(ci * (sz - m * 2 - 4 - cw) / 2), pb + 2, cw, cb - pb - 2);
    ctx.fillRect(x + m - 2, cb, sz - m * 2 + 4, 4);
  } else if (t === TOOL_DOZE) {
    ctx.setLineWidth(4);
    ctx.drawLine(x + m, y + m, x + sz - m, y + sz - m);
    ctx.drawLine(x + sz - m, y + m, x + m, y + sz - m);
    ctx.setLineWidth(1);
  }
  return null;
}

function drawToolbar(ctx, env, s) {
  var n = TOOLS.length, x0 = GAP, w = env.w - GAP * 2, y = L.tbY, h = L.tbH;
  for (var i = 0; i < n; i++) {
    var bx = x0 + Math.floor(w * i / n), bw = x0 + Math.floor(w * (i + 1) / n) - bx;
    var inv = (s.tool === i) !== pressing(env, bx, y, bw, h);
    ctx.setColor(inv ? '#000000' : '#FFFFFF'); ctx.fillRect(bx, y, bw, h);
    ctx.setColor('#000000'); ctx.setLineWidth(2); ctx.strokeRect(bx, y, bw, h); ctx.setLineWidth(1);
    ctx.setFont(FONT.small, s.tool === i ? 'bold' : undefined);
    var lbl = i === TOOL_CIVIC && s.tool === i ? CIVIC[s.civic || 0].label : TOOLS[i].label, lh = FONT.small + GAP;
    var gs = clamp(h - lh - GAP * 2, 20, 56), gx = bx + Math.floor((bw - gs) / 2), gy = y + GAP;
    var fg = inv ? '#FFFFFF' : '#000000', bg = inv ? '#000000' : '#FFFFFF';
    ctx.setColor(fg);
    var extra = drawToolGlyph(ctx, i, gx, gy, gs);
    if (extra === 'road') {
      ctx.setColor(bg);
      for (var dx = gx + 4; dx < gx + gs - 4; dx += 8) ctx.fillRect(dx, gy + Math.floor(gs / 2) - 1, 4, 2);
    } else if (extra === 'shop') {
      ctx.setColor(bg);
      var m = Math.round(gs * 0.12), aw = Math.max(3, Math.floor((gs - m * 2) / 6));
      for (var ax = gx + m; ax < gx + gs - m; ax += aw * 2) ctx.fillRect(ax, gy + m + 4, aw, Math.round(gs * 0.18));
      ctx.fillRect(gx + Math.round(gs * 0.4), gy + Math.round(gs * 0.55), Math.round(gs * 0.2), gs - m - Math.round(gs * 0.55));
    }
    ctx.setColor(fg);
    var lt = truncateText(ctx, lbl, bw - 4), tm = ctx.measureText(lt);
    ctx.fillText(lt, bx + Math.floor((bw - tm.width) / 2), y + h - lh);
    ctx.setColor('#000000');
    env.hitZone(bx, y, bw, h, 'tool_' + i);
  }
}

function drawDemand(ctx, x, y, w, h, a) {
  var labels = ['H', 'S', 'I'], d = [a.dR, a.dC, a.dI];
  ctx.setFont(FONT.small, 'bold');
  var lh = FONT.small + 2, zone = h - lh - 4, mid = y + Math.floor(zone / 2) + 2, half = Math.floor(zone / 2) - 2;
  var bw = Math.floor((w - 8) / 3) - 6;
  ctx.setColor('#000000');
  ctx.fillRect(x, mid - 1, w, 2);
  for (var i = 0; i < 3; i++) {
    var bx = x + 4 + i * (bw + 6) + 3, bh = Math.round(Math.abs(d[i]) * half);
    if (d[i] >= 0) ctx.fillRect(bx, mid - bh, bw, bh);
    else { ctx.setLineWidth(2); ctx.strokeRect(bx, mid, bw, Math.max(2, bh)); ctx.setLineWidth(1); }
    var tm = ctx.measureText(labels[i]);
    ctx.fillText(labels[i], bx + Math.floor((bw - tm.width) / 2), y + h - lh);
  }
}

function drawBottom(ctx, env, s, a) {
  var y = L.brY, h = L.brH, dw = uiPx(env, 84), bw = uiPx(env, 150);
  drawDemand(ctx, GAP, y, dw, h, a);
  var bx = env.w - GAP - bw;
  var label = s.gameOver ? 'New city' : s.auto ? 'Pause ❚❚' : 'Next ▶';
  var inv = !pressing(env, bx, y, bw, h);
  ctx.setColor('#000000');
  if (inv) ctx.fillRoundRect(bx, y, bw, h, 8);
  else { ctx.setLineWidth(2); ctx.strokeRect(bx, y, bw, h); ctx.setLineWidth(1); }
  ctx.setColor(inv ? '#FFFFFF' : '#000000');
  ctx.setFont(FONT.body, 'bold');
  var tm = ctx.measureText(label);
  ctx.fillText(label, bx + Math.floor((bw - tm.width) / 2), y + Math.floor((h - tm.height) / 2));
  env.hitZone(bx, y, bw, h, 'next');
  // Message: up to two lines between the meter and the button; tap for the
  // news log (the full text of the last twelve years)
  ctx.setColor('#000000'); ctx.setFont(FONT.small);
  var mx = GAP + dw + GAP * 2, mw = bx - GAP * 2 - mx;
  env.hitZone(GAP, y, bx - GAP * 2, h, 'news');
  var lines = wrapText(ctx, s.msg || '', mw), lh = FONT.small + 4;
  var nl = Math.min(lines.length, Math.max(1, Math.floor(h / lh)));
  var ty = y + Math.floor((h - nl * lh) / 2);
  for (var i = 0; i < nl; i++) {
    var t = lines[i];
    if (i === nl - 1 && lines.length > nl) t = truncateText(ctx, t + ' ' + lines.slice(nl).join(' '), mw);
    ctx.fillText(t, mx, ty + i * lh);
  }
}

function sheetButton(ctx, env, label, x, y, w, h, id, on, size) {
  var inv = !!on !== pressing(env, x, y, w, h);
  ctx.setColor(inv ? '#000000' : '#FFFFFF'); ctx.fillRect(x, y, w, h);
  ctx.setColor('#000000'); ctx.setLineWidth(2); ctx.strokeRect(x, y, w, h); ctx.setLineWidth(1);
  ctx.setColor(inv ? '#FFFFFF' : '#000000'); ctx.setFont(size || FONT.body, 'bold');
  var tm = ctx.measureText(label);
  ctx.fillText(label, x + Math.floor((w - tm.width) / 2), y + Math.floor((h - tm.height) / 2));
  ctx.setColor('#000000');
  env.hitZone(x, y, w, h, id);
}

function drawMenu(ctx, env, s, a) {
  var rowH = L.tbH, pad = GAP * 2, x = GAP, w = env.w - GAP * 2;
  var h = rowH * 2 + pad * 3 + FONT.small + GAP, y = L.tbY - GAP - h;
  ctx.setColor('#FFFFFF'); ctx.fillRect(x, y, w, h);
  ctx.setColor('#000000'); ctx.setLineWidth(3); ctx.strokeRect(x, y, w, h); ctx.setLineWidth(1);
  var ix = x + pad, iw = w - pad * 2, ry = y + pad;
  // Row 1: tax with − / +, and the yearly budget
  var m = income(s, a);
  var bw = Math.floor(iw / 4);
  sheetButton(ctx, env, '−', ix, ry, bw, rowH, 'tax_down', false, FONT.title * 2);
  sheetButton(ctx, env, '+', ix + iw - bw, ry, bw, rowH, 'tax_up', false, FONT.title * 2);
  ctx.setFont(FONT.title, 'bold');
  var tt = 'Tax ' + s.tax + '%', tm = ctx.measureText(tt);
  ctx.fillText(tt, ix + Math.floor((iw - tm.width) / 2), ry + Math.floor(rowH / 2) - tm.height);
  ctx.setFont(FONT.small);
  var bt = (m.net >= 0 ? '+$' : '-$') + fmt(Math.abs(m.net)) + '/yr', bm = ctx.measureText(bt);
  ctx.fillText(bt, ix + Math.floor((iw - bm.width) / 2), ry + Math.floor(rowH / 2) + 4);
  ry += rowH + pad;
  var cw = Math.floor((iw - GAP * 3) / 4);
  var armed = s.confirmNew && env.system.time - s.confirmNew < 3000;
  var ov = s.overlay ? s.overlay.charAt(0).toUpperCase() + s.overlay.slice(1) : 'Layer';
  sheetButton(ctx, env, s.auto ? 'Auto on' : 'Auto', ix, ry, cw, rowH, 'auto', s.auto);
  sheetButton(ctx, env, 'Map', ix + cw + GAP, ry, cw, rowH, 'overview');
  sheetButton(ctx, env, ov, ix + (cw + GAP) * 2, ry, cw, rowH, 'overlay', !!s.overlay);
  sheetButton(ctx, env, armed ? 'Sure?' : 'New', ix + (cw + GAP) * 3, ry, iw - (cw + GAP) * 3, rowH, 'newcity', armed);
  ctx.setFont(FONT.small);
  ctx.fillText(truncateText(ctx, rankOf(a.pop) + ' · ' + fmt(a.jobs) + ' jobs · ' + 'Layer cycles value / power / safety', iw), ix, ry + rowH + GAP);
}

function drawNews(ctx, env, s) {
  var x = GAP, w = env.w - GAP * 2, y = L.mapY, h = L.tbY - GAP - y, pad = GAP * 2;
  ctx.setColor('#FFFFFF'); ctx.fillRect(x, y, w, h);
  ctx.setColor('#000000'); ctx.setLineWidth(3); ctx.strokeRect(x, y, w, h); ctx.setLineWidth(1);
  ctx.setFont(FONT.title, 'bold');
  ctx.fillText('News', x + pad, y + pad);
  var ty = y + pad + FONT.title + GAP * 2, lh = FONT.small + 5, iw = w - pad * 2;
  var items = s.news && s.news.length ? s.news : ['Nothing yet. Tap Next to start the first year.'];
  ctx.setFont(FONT.small);
  for (var i = 0; i < items.length; i++) {
    var lines = wrapText(ctx, items[i], iw);
    if (ty + lines.length * lh > y + h - pad) break;
    for (var j = 0; j < lines.length; j++) ctx.fillText(lines[j], x + pad, ty + j * lh);
    ty += lines.length * lh + GAP;
    ctx.fillRect(x + pad, ty - Math.floor(GAP / 2) - 1, iw, 1);
  }
  env.hitZone(x, y, w, h, 'news_close');
}

function drawCivicSheet(ctx, env, s, a) {
  var rowH = L.tbH, pad = GAP * 2, x = GAP, w = env.w - GAP * 2;
  var rows = Math.ceil(CIVIC.length / 2);
  var h = rowH * rows + GAP * (rows - 1) + pad * 2 + GAP + FONT.small + GAP, y = L.tbY - GAP - h;
  ctx.setColor('#FFFFFF'); ctx.fillRect(x, y, w, h);
  ctx.setColor('#000000'); ctx.setLineWidth(3); ctx.strokeRect(x, y, w, h); ctx.setLineWidth(1);
  var ix = x + pad, iw = w - pad * 2, cw = Math.floor((iw - GAP) / 2);
  for (var i = 0; i < CIVIC.length; i++) {
    var bx = ix + (i % 2) * (cw + GAP), by = y + pad + Math.floor(i / 2) * (rowH + GAP);
    var lock = civicLocked(i, a), cv = CIVIC[i];
    var label = lock === 'locked' ? cv.label + '  ' + fmt(cv.unlock) + ' ppl'
              : lock === 'built' ? cv.label + '  ✓'
              : cv.label + '  $' + fmt(cv.cost) + (a.civic[i] ? '  ×' + a.civic[i] : '');
    sheetButton(ctx, env, label, bx, by, i % 2 ? iw - cw - GAP : cw, rowH, 'civic_' + i, s.civic === i);
    if (lock) {
      // a locked or finished landmark: dashed inner frame
      ctx.setColor(s.civic === i ? '#FFFFFF' : '#000000');
      var bw2 = i % 2 ? iw - cw - GAP : cw;
      for (var dx = bx + 6; dx < bx + bw2 - 10; dx += 10) { ctx.fillRect(dx, by + 5, 5, 2); ctx.fillRect(dx, by + rowH - 7, 5, 2); }
      ctx.setColor('#000000');
    }
  }
  ctx.setFont(FONT.small);
  ctx.fillText(truncateText(ctx, CIVIC[s.civic || 0].what, iw), ix, y + pad + rows * (rowH + GAP) + GAP);
}

function inspectLines(s, a, c, r) {
  var i = idx(c, r), k = s.kind[i], g = s.terrain[i];
  var where = ' (' + c + ',' + r + ')';
  if (k === K_EMPTY) {
    if (g === G_WATER) return ['Water' + where, 'Roads cross it as bridges ($' + BRIDGE_COST + ').', 'Raises land value within 2.'];
    if (g === G_HILL) return ['Hills' + where, 'Nothing can be built here.'];
    if (g === G_FOREST) return ['Woods' + where, 'Zoning clears the trees.', 'Raises value of lots next to it.'];
    return ['Open land' + where, 'Land value ' + landValue(a, c, r) + '.', hasAccess(a, c, r) ? 'Near a road: zone it.' : 'No road within 2 yet.'];
  }
  if (k === K_ROAD) return [(g === G_WATER ? 'Bridge' : 'Road') + where, 'Upkeep $' + (g === G_WATER ? 4 : 1) + '/yr.', 'Lots within 2 cells can develop.'];
  if (k === K_PARK) return ['Park' + where, 'Upkeep $2/yr.', 'Raises land value within 2.'];
  if (isCivic(k)) { var cv = CIVIC[k - K_POWER]; return [cv.name + where, 'Upkeep $' + cv.upkeep + '/yr.', cv.what]; }
  var lv = landValue(a, c, r), lvl = s.lvl[i], acc = hasAccess(a, c, r);
  var d = k === K_RES ? a.dR : k === K_COM ? a.dC : a.dI;
  var pw = served(a, 0, c, r), cap = capLevel(k, lv, a.pop, pw, served(a, CI_UNI, c, r));
  var out = [KIND_NAME[k] + ': ' + LEVEL_NAME[k][lvl] + where,
             'Land value ' + lv + (k === K_IND ? '' : ' (allows level ' + cap + ')') + '.'];
  if (!acc) out.push('No road within 2 cells: will not grow.');
  else if (!pw) out.push('No power: stuck at level 1. Build a plant.');
  else if (d <= 0) out.push('Demand is ' + (d < -0.25 ? 'falling' : 'flat') + '.');
  else if (lvl >= cap) out.push(k === K_IND ? 'Grows as population rises.' : 'Raise value (parks, water) to grow.');
  else out.push('Demand is rising: may grow next year.');
  if (k !== K_IND && a.smoke(c, r, 3) > 0) out.push('Industry nearby lowers its value.');
  if (crimeHits(a, c, r)) out.push('Crime: no police nearby (-10 value).');
  out.push('Power ' + (pw ? '✓' : '✗') + '   Police ' + (served(a, 1, c, r) ? '✓' : '✗') +
           '   Fire ' + (served(a, 2, c, r) ? '✓' : '✗') + '   School ' + (served(a, 3, c, r) ? '✓' : '✗'));
  return out;
}

function drawInspector(ctx, env, s, a) {
  var lines = inspectLines(s, a, s.inspect.c, s.inspect.r);
  var lh = FONT.body + 8, h = PAD + FONT.title + GAP + (lines.length - 1) * lh + PAD;
  var x = L.mapX + GAP, w = L.mapW - GAP * 2, y = L.mapY + L.mapH - GAP - h;
  // Keep the card off the inspected cell
  var cellY = L.mapY + (s.inspect.r - s.camY) * L.T;
  if (cellY + L.T > y) y = L.mapY + GAP;
  ctx.setColor('#FFFFFF'); ctx.fillRect(x, y, w, h);
  ctx.setColor('#000000'); ctx.setLineWidth(3); ctx.strokeRect(x, y, w, h); ctx.setLineWidth(1);
  ctx.setFont(FONT.title, 'bold');
  ctx.fillText(truncateText(ctx, lines[0], w - PAD * 2), x + PAD, y + PAD);
  ctx.setFont(FONT.body);
  for (var i = 1; i < lines.length; i++) ctx.fillText(truncateText(ctx, lines[i], w - PAD * 2), x + PAD, y + PAD + FONT.title + GAP + (i - 1) * lh);
  // Mark the cell
  var cx = L.mapX + (s.inspect.c - s.camX) * L.T, cyy = L.mapY + (s.inspect.r - s.camY) * L.T;
  ctx.setLineWidth(4); ctx.strokeRect(cx, cyy, L.T, L.T); ctx.setLineWidth(1);
}

function drawPostcard(ctx, env, s) {
  ctx.setColor('#000000'); ctx.fillRect(L.mapX, L.mapY, L.mapW, L.mapH);
  return Night.render(env, s, L, mapRect(), null, null, true);
}

// The 3D view in the map rect; the inspector rides above it as a painted
// card (ctx draws under the layers). -> false when GL is not up.
var _inspTex = 0;
function mapRect() { return { x: L.mapX, y: L.mapY, w: L.mapW, h: L.mapH }; }
function drawNight(ctx, env, s, a) {
  var pick = null;
  if (s.inspect) {
    var o = civicOrigin(s, s.inspect.c, s.inspect.r), k = s.kind[idx(o.c, o.r)];
    pick = { c: o.c, r: o.r, size: isCivic(k) ? civicSize(k) : 1 };
  }
  ctx.setColor('#0B1020'); ctx.fillRect(L.mapX, L.mapY, L.mapW, L.mapH);
  if (!Night.render(env, s, L, mapRect(), pick, _drag ? nightPreview(s) : null)) return false;
  if (s.inspect && !Night.followed(s)) {
    var lines = inspectLines(s, a, s.inspect.c, s.inspect.r);
    var lh = FONT.body + 8, w = L.mapW - GAP * 2, h = PAD + FONT.title + GAP + (lines.length - 1) * lh + PAD;
    var y = L.mapY + L.mapH - GAP - h;
    _inspTex = env.layers.paint(w, h, function (c2) {
      c2.setColor('#FFFFFF'); c2.fillRect(0, 0, w, h);
      c2.setColor('#000000'); c2.setLineWidth(3); c2.strokeRect(0, 0, w, h); c2.setLineWidth(1);
      c2.setFont(FONT.title, 'bold');
      c2.fillText(truncateText(c2, lines[0], w - PAD * 2), PAD, PAD);
      c2.setFont(FONT.body);
      for (var i = 1; i < lines.length; i++) c2.fillText(truncateText(c2, lines[i], w - PAD * 2), PAD, PAD + FONT.title + GAP + (i - 1) * lh);
    }, _inspTex) || 0;
    if (_inspTex) {
      env.layers.card('pc_insp', { cx: L.mapX + GAP + w / 2, cy: y + h / 2, w: w, h: h, z: 2, radius: 0,
                                   fill: '#FFFFFF', border: '#000000' });
      env.layers.useTexture('pc_insp', _inspTex);
    }
  }
  return true;
}

// The cells a 3D drag would build on, and whether each can be built.
function nightPreview(s) {
  var cells = dragCells(s.tool, _drag.a, _drag.b), out = [];
  for (var i = 0; i < cells.length; i++) {
    var q = cells[i];
    if (!inMap(q.c, q.r)) continue;
    var ok = cellCost(s, s.tool, q.c, q.r) >= 0, n = s.tool === TOOL_CIVIC ? (CIVIC[s.civic || 0].size || 1) : 1;
    for (var dr = 0; dr < n; dr++) for (var dc = 0; dc < n; dc++)
      if (inMap(q.c + dc, q.r + dr)) out.push({ c: q.c + dc, r: q.r + dr, ok: ok });
  }
  return out;
}
// Which cell a window point is over: the 2D grid, or in the 3D view the
// ground under the ray (null over the sky).
function cellUnder(env, s, x, y) {
  if (nightOn(env, s) && !s.menu) { var g = Night.groundAt(x, y); return g ? { c: g.c, r: g.r } : null; }
  return cellAt(s, x, y);
}

// The Follow / Next / Orbit buttons over the top of the 3D view (a painted
// card; the zones go on after the map's so they win).
var _followTex = 0;
function drawNightButtons(ctx, env, s) {
  var f = Night.followed(s), h = 64, y = L.mapY + GAP;
  var btns = f ? [{ id: 'nnext', label: 'Next' }, { id: 'norbit', label: 'Orbit' }] : [{ id: 'nfollow', label: 'Follow' }];
  ctx.setFont(FONT.body, 'bold');
  var bw = 0;
  for (var i = 0; i < btns.length; i++) bw = Math.max(bw, ctx.measureText(btns[i].label).width + PAD * 2);
  bw = Math.max(bw, 120);
  var title = f ? (f.k === 2 ? 'Walker' : 'Car') : '';
  var tw = title ? ctx.measureText(title).width + PAD * 2 : 0;
  var w = tw + btns.length * bw, x = L.mapX + L.mapW - GAP - w;
  _followTex = env.layers.paint(w, h, function (c2) {
    c2.setColor('#FFFFFF'); c2.fillRect(0, 0, w, h);
    c2.setColor('#000000'); c2.setLineWidth(3); c2.strokeRect(0, 0, w, h);
    c2.setFont(FONT.body, 'bold');
    if (title) c2.fillText(title, PAD, (h - FONT.body) / 2);
    for (var j = 0; j < btns.length; j++) {
      var bx = tw + j * bw;
      if (j || title) c2.fillRect(bx, 0, 3, h);
      c2.fillText(btns[j].label, bx + (bw - c2.measureText(btns[j].label).width) / 2, (h - FONT.body) / 2);
    }
    c2.setLineWidth(1);
  }, _followTex) || 0;
  if (!_followTex) return;
  env.layers.card('pc_follow', { cx: x + w / 2, cy: y + h / 2, w: w, h: h, z: 2, radius: 0, fill: '#FFFFFF', border: '#000000' });
  env.layers.useTexture('pc_follow', _followTex);
  for (var k = 0; k < btns.length; k++) env.hitZone(x + tw + k * bw, y, bw, h, btns[k].id);
}

// ── Widget ──────────────────────────────────────────────────────────────
var _pan = null, _gesture = -1;

function render(ctx, env, s) {
  layout(env);
  clampCam(s);
  var a = analyze(s);
  ctx.clear('#FFFFFF');
  drawTop(ctx, env, s, a);
  if (s.overview) { if (Night.available(env)) Night.idle(env); drawOverview(ctx, env, s); }
  else if (nightOn(env, s) && !s.menu && drawNight(ctx, env, s, a)) {
    env.hitZone(L.mapX, L.mapY, L.mapW, L.mapH, 'map');
    drawNightButtons(ctx, env, s);
  } else if (postcardOn(env, s) && !s.menu && drawPostcard(ctx, env, s)) {
    // a still: nothing on it is touchable
  } else {
    if (Night.available(env)) Night.idle(env);
    drawMap(ctx, env, s, a);
    env.hitZone(L.mapX, L.mapY, L.mapW, L.mapH, 'map');
    if (s.inspect && !s.menu) drawInspector(ctx, env, s, a);
  }
  drawToolbar(ctx, env, s);
  drawBottom(ctx, env, s, a);
  if (s.menu === 'civic') drawCivicSheet(ctx, env, s, a);
  else if (s.menu === 'news') drawNews(ctx, env, s);
  else if (s.menu) drawMenu(ctx, env, s, a);
}

function selectTool(s, t) {
  s.tool = t; s.menu = null; s.overview = false; s.follow = null;
  if (t !== TOOL_LOOK) s.inspect = null;
  s.msg = t === TOOL_LOOK ? 'Look: drag to move around, tap a cell for details.'
        : t === TOOL_ROAD ? 'Road: drag a path. Lots within 2 cells of a road can grow.'
        : t === TOOL_DOZE ? 'Clear: drag over anything to remove it.'
        : t === TOOL_CIVIC ? CIVIC[s.civic || 0].name + ' ($' + CIVIC[s.civic || 0].cost + '): tap a cell. ' + CIVIC[s.civic || 0].what
        : TOOLS[t].label + ': drag a rectangle to zone it ($' + TOOLS[t].cost + '/lot).';
}

function cycleOverlay(s) {
  s.overlay = OVERLAYS[(OVERLAYS.indexOf(s.overlay || null) + 1) % OVERLAYS.length];
  s.msg = s.overlay ? OVERLAY_HELP[s.overlay] : 'Layer off.';
}

function advance(s) {
  if (s.gameOver) { newCity(s, (Date.now() ^ s.seed) >>> 0); return; }
  nextYear(s);
}

function handle(env, s, ev) {
  var inp = env.input, hit = inp.hit, d = inp.drag;
  if (inp.key === 'Escape' || hit === 'back_btn') {
    if (_drag) { _drag = null; return claimed(); }
    if (s.menu || s.inspect || s.overview) { s.menu = null; s.inspect = null; s.overview = false; return claimed(); }
    if (s.night && s.follow) { s.follow = null; s.msg = ''; return claimed(); }
    if (s.night) { s.night = false; return claimed(); }
    return true;
  }
  if (hit === 'nfollow' || hit === 'nnext') {
    if (Night.followNext(s)) s.msg = 'Following a ' + (s.follow.k === 2 ? 'walker' : 'car') + ': tap or swipe for another, Back for the orbit view.';
    return true;
  }
  if (hit === 'norbit') { s.follow = null; s.msg = ''; return true; }
  if (hit === 'night') {
    s.night = !s.night; s.menu = null; s.overview = false; s.inspect = null; s.follow = null;
    s.msg = s.night && !Night.available(env) ? 'A postcard of the city at night. Map to go back.'
          : s.night ? (s.tool === TOOL_LOOK ? 'Night: drag to turn, pinch to zoom, double-tap to reset, tap a building for details.'
                                            : 'Night: tap or drag to build, pinch to zoom, arrows turn; Look to orbit.') : '';
    return true;
  }
  if (hit) {
    if (hit.indexOf('tool_') === 0) {
      var nt = parseInt(hit.slice(5), 10);
      selectTool(s, nt);
      if (nt === TOOL_CIVIC) s.menu = 'civic';
      return true;
    }
    if (hit.indexOf('civic_') === 0) { s.civic = parseInt(hit.slice(6), 10); selectTool(s, TOOL_CIVIC); return true; }
    if (hit === 'overlay') { cycleOverlay(s); s.menu = null; return true; }
    if (hit === 'news') { s.menu = s.menu === 'news' ? null : 'news'; s.inspect = null; return true; }
    if (hit === 'news_close') { s.menu = null; return true; }
    if (hit === 'menu') { s.menu = s.menu ? null : 'menu'; s.inspect = null; return true; }
    if (hit === 'next') { s.menu = null; if (s.auto) { s.auto = false; s.msg = 'Paused.'; } else advance(s); return true; }
    if (hit === 'tax_down' || hit === 'tax_up') { s.tax = clamp(s.tax + (hit === 'tax_up' ? 1 : -1), 0, 20); return true; }
    if (hit === 'auto') { s.auto = !s.auto; s.lastAuto = env.system.time; s.menu = null; s.msg = s.auto ? 'Years pass on their own. Tap Pause to stop.' : 'Paused.'; return true; }
    if (hit === 'overview') { s.overview = true; s.menu = null; s.msg = 'Tap anywhere to jump there.'; return true; }
    if (hit === 'newcity') {
      if (s.confirmNew && env.system.time - s.confirmNew < 3000) { newCity(s, (Date.now() ^ s.seed) >>> 0); }
      else { s.confirmNew = env.system.time; }
      return true;
    }
    if (hit === 'ov_map') {
      var G = overviewGeom();
      s.camX = Math.floor((inp.touch.x - G.x) / G.o - L.vc / 2);
      s.camY = Math.floor((inp.touch.y - G.y) / G.o - L.vr / 2);
      clampCam(s); s.overview = false; s.msg = '';
      return true;
    }
  }
  if (s.menu && (hit === 'map' || (d && (d.active || d.ended)))) { if (hit === 'map') s.menu = null; return true; }
  if (s.overview) return false;
  // The postcard is a still: the map under it takes no taps or drags
  if (postcardOn(env, s) && (hit === 'map' || (d && (d.active || d.ended) && inMapRect(d.startX, d.startY)))) return false;
  if (nightOn(env, s) && ev) {
    var nr = Night.input(env, ev, s, L, mapRect(), s.tool !== TOOL_LOOK);
    if (nr != null) return nr;
  }

  var gid = inp.touch && inp.touch.gestureId;
  // Drags on the map: pan with Look, build with everything else
  if (d && (d.active || d.ended) && inMapRect(d.startX, d.startY)) {
    if (s.tool === TOOL_LOOK) {
      if (!_pan || _pan.g !== gid) _pan = { g: gid, x: s.camX, y: s.camY };
      s.camX = _pan.x - Math.round((d.x - d.startX) / L.T);
      s.camY = _pan.y - Math.round((d.y - d.startY) / L.T);
      clampCam(s);
      if (d.ended) _pan = null;
      return true;
    }
    if (s.gameOver) return false;
    // In 3D the start cell is fixed when the drag starts (the camera may not
    // move under it); a point over the sky keeps the last cell
    var a0 = _drag && _drag.g === gid ? _drag.a : cellUnder(env, s, d.startX, d.startY);
    var b0 = cellUnder(env, s, d.x, d.y) || (_drag && _drag.g === gid ? _drag.b : a0);
    if (!a0) { _drag = null; return true; }
    _drag = { g: gid, a: a0, b: b0 };
    if (d.ended) {
      if (_gesture !== gid) { _gesture = gid; applyTool(s, s.tool, dragCells(s.tool, _drag.a, _drag.b)); }
      _drag = null;
    }
    return true;
  }
  if (hit === 'map') {
    var cell = cellUnder(env, s, inp.touch.x, inp.touch.y);
    if (!cell) return false;
    if (s.tool === TOOL_LOOK) {
      s.inspect = (s.inspect && s.inspect.c === cell.c && s.inspect.r === cell.r) ? null : cell;
    } else if (!s.gameOver && _gesture !== gid) {
      _gesture = gid; applyTool(s, s.tool, [cell]);
    }
    return true;
  }
  // Keys: 1-8 tools, arrows pan, Enter/space next year, a auto, m overview, v layer
  var k = inp.key, t = inp.text || '';
  if (t >= '1' && t <= '8') { selectTool(s, t.charCodeAt(0) - 49); if (s.tool === TOOL_CIVIC) s.menu = 'civic'; return true; }
  if (t === 'v' || t === 'V') { cycleOverlay(s); return true; }
  if (k === 'ArrowUp') { s.camY -= 2; clampCam(s); return true; }
  if (k === 'ArrowDown') { s.camY += 2; clampCam(s); return true; }
  if (k === 'ArrowLeft') { s.camX -= 2; clampCam(s); return true; }
  if (k === 'ArrowRight') { s.camX += 2; clampCam(s); return true; }
  if (k === 'Enter' || t === ' ') { advance(s); return true; }
  if (t === 'a' || t === 'A') { s.auto = !s.auto; s.lastAuto = env.system.time; return true; }
  if (t === 'm' || t === 'M') { s.overview = !s.overview; return true; }
  return false;
}

Night.setup({ COLS: COLS, ROWS: ROWS, POP: POP, K_EMPTY: K_EMPTY, K_ROAD: K_ROAD, K_RES: K_RES, K_COM: K_COM,
              K_IND: K_IND, K_PARK: K_PARK, K_POWER: K_POWER, K_POLICE: K_POLICE, K_FIRE: K_FIRE,
              K_SCHOOL: K_SCHOOL, K_STADIUM: K_STADIUM, K_UNI: K_UNI, K_AIRPORT: K_AIRPORT,
              G_GRASS: G_GRASS, G_WATER: G_WATER, G_HILL: G_HILL, G_FOREST: G_FOREST,
              idx: idx, inMap: inMap, hash: hash, isCivic: isCivic, civicSize: civicSize,
              buildingBoxes: buildingBoxes });

module.exports = {
  init: function (env) {
    var s = env.state;
    if (s.v !== SAVE_V || !s.kind || s.kind.length !== N) newCity(s, (Date.now() & 0x7fffffff) >>> 0);
    if (s.civic == null) s.civic = 0;
    s.menu = null; s.overview = false;
  },

  onInput: function (events, env) {
    return eachInputEvent(env, events, function (env, ev) {
      layout(env);
      return handle(env, env.state, ev);
    });
  },

  render: function (ctx, env) {
    var s = env.state;
    if (s.auto && !s.gameOver) {
      env.timer(!layersAnimate(env) ? 2500 : 500);
      if (env.system.time - (s.lastAuto || 0) >= 2500) { s.lastAuto = env.system.time; nextYear(s); }
    } else env.cancelTimers();
    render(ctx, env, s);
  },

  destroy: function (env) { env.cancelTimers(); if (Night.available(env)) Night.idle(env); }
};
