// Heroes of Might and Paper — a Heroes-of-Might-and-Magic-lite for e-ink.
// A paper-craft world: roam a fogged adventure map, grab gold, flag mines,
// race a rival hero, recruit paper creatures at your keep, and fight tactical
// stack battles on a hex grid. Beat the enemy keep to win. Pure ctx drawing,
// portable (no android APIs). Art lives in _art.js (cut-paper silhouettes).

var art = require('./_art.js');
var STYLE = 'cut';
var VER = 4; // bump when the saved-state shape changes (old saves start fresh)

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
var WCOLS = 28, WROWS = 36;           // set per game by applySize()
// New-game setup choices. World size also sets the zone grid.
var SIZES = { small: [20, 26, 3, 3], medium: [28, 36, 3, 4], large: [36, 46, 4, 5] };
var DIFFS = { easy: { gold: 4000, mon: 0.65, rival: 0.7 }, normal: { gold: 2500, mon: 0.95, rival: 1 }, hard: { gold: 1500, mon: 1.2, rival: 1.3 } }; // tuned with scripts/paperheroes-bot.js
var GOLD_WIN = 30000, TOWN_HOLD = 7;
function applySize(s) {
  var z = SIZES[(s.setup && s.setup.size) || 'medium'];
  if (s.wc) { WCOLS = s.wc; WROWS = s.wr; ZC = s.zc; ZR = s.zr; }
  else { WCOLS = z[0]; WROWS = z[1]; ZC = z[2]; ZR = z[3]; }
}
function diffOf(s) { return DIFFS[(s.setup && s.setup.diff) || 'normal']; }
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
// hexPtsWH edge e (point e -> e+1) faces hNeighbors index EDGE_NB[e]: NE, E, SE, SW, W, NW
var EDGE_NB = [3, 1, 5, 4, 0, 2];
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
  var top = y - GAP * 2; // flush under the header rule (drawHeader returns rule + RULE + 2*GAP)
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
// XP to reach a level: 100 at L2, then steeper (L5 ~2100, L10 ~12600)
function xpFor(level) { return level <= 1 ? 0 : Math.round(100 * Math.pow(level - 1, 2.2)); }
function gainXp(s, xp) {
  var h = s.hero, ups = [];
  h.xp += xp;
  while (h.xp >= xpFor(h.level + 1)) {
    h.level++;
    if (h.level % 2 === 0) { h.att++; h.spow++; ups.push('+1 att, +bolt'); }
    else { h.def++; ups.push('+1 def'); }
    h.maxMana += 2;
    h.picks = (h.picks || 0) + 1;
  }
  return ups.length ? ' Level ' + h.level + '! Pick a skill.' : '';
}

// ── More heroes ──────────────────────────────────────────────────────────
// s.hero + s.army are the hero you are moving; the others wait in
// s.heroes, each carrying its own army. "Hero" cycles through them.
var HERO_NAMES = ['Quill', 'Vellum', 'Folio', 'Inkwell', 'Parchment', 'Margin'];
var HIRE_COST = 2500, MAX_HEROES = 3;
function newHero(s, c, r, name) {
  return { c: c, r: r, mp: HERO_MP, spow: 3, maxMana: 12, mana: 12, att: 0, def: 0, xp: 0, level: 1,
           arts: [], spells: ['bolt'], skills: {}, picks: 0, name: name };
}
function heroCount(s) { return 1 + (s.heroes ? s.heroes.length : 0); }
function otherHeroAt(s, c, r) {
  for (var i = 0; s.heroes && i < s.heroes.length; i++) if (s.heroes[i].c === c && s.heroes[i].r === r) return i;
  return -1;
}
// Make s.heroes[i] the active hero; the old one goes to the back of the line.
function switchHero(s, i) {
  if (!s.heroes || i < 0 || i >= s.heroes.length) return;
  var next = s.heroes.splice(i, 1)[0], prev = s.hero;
  prev.army = s.army; s.heroes.push(prev);
  s.army = next.army || []; delete next.army; s.hero = next;
  s.route = null; s.needFollow = true;
  s.msg = next.name + ' takes the lead (' + next.mp + ' moves).';
}
function hireHero(s) {
  if (heroCount(s) >= MAX_HEROES) { s.msg = 'You already lead ' + MAX_HEROES + ' heroes.'; return; }
  if (s.gold < HIRE_COST) { s.msg = 'Hiring a hero costs ' + HIRE_COST + ' gold.'; return; }
  var spot = null, cells = [[s.home.c, s.home.r]].concat(hNeighbors(s.home.c, s.home.r));
  for (var i = 0; i < cells.length && !spot; i++) {
    var c = cells[i][0], r = cells[i][1];
    if (terrainBlocked(s, c, r) || objAt(s, c, r) >= 0 || otherHeroAt(s, c, r) >= 0 || (s.hero.c === c && s.hero.r === r)) continue;
    spot = cells[i];
  }
  if (!spot) { s.msg = 'No room at the keep. Move a hero out first.'; return; }
  var used = {}; used[s.hero.name] = 1; (s.heroes || []).forEach(function (h) { used[h.name] = 1; });
  var name = HERO_NAMES.filter(function (n) { return !used[n]; })[0] || 'Hero';
  var h = newHero(s, spot[0], spot[1], name);
  h.army = s.garrison && s.garrison.length ? s.garrison : [{ cid: C_CUT, count: 8 }];
  s.garrison = [];
  s.gold -= HIRE_COST;
  s.heroes = s.heroes || []; s.heroes.push(h);
  s.msg = name + ' joins you' + (h.army.length ? ' with ' + armyCount(h.army) + ' troops' : '') + '. Tap Hero to switch.';
}
// Two of your heroes meet: move troops between them.
function meetHero(s, i) {
  var o = s.heroes[i];
  s.pending = { title: s.hero.name + ' meets ' + o.name, text: s.hero.name + ': ' + armyCount(s.army) + ' troops. ' + o.name + ': ' + armyCount(o.army || []) + '.', icon: 'tent',
    opts: [{ label: 'Give all to ' + o.name, act: 'give', i: i }, { label: 'Take all from ' + o.name, act: 'take', i: i }, { label: 'Switch to ' + o.name, act: 'switch', i: i }] };
}
function mergeArmy(into, from) { for (var k = 0; k < from.length; k++) armyAdd(into, from[k].cid, from[k].count); }

// ── Artifacts, spells, buildings ─────────────────────────────────────────
var ARTS = {
  boots:  { name: 'Seven-league boots', desc: '+3 moves a day', mp: 3 },
  crown:  { name: 'Paper crown', desc: '+2 att, +2 def', att: 2, def: 2 },
  ink:    { name: 'Inkwell', desc: '+6 max mana', mana: 6 },
  lens:   { name: 'Lens of far sight', desc: 'see 2 hexes farther', sight: 2 },
  sword:  { name: 'Folded blade', desc: '+3 att', att: 3 },
  shield: { name: 'Cardboard shield', desc: '+3 def', def: 3 }
};
var ART_IDS = ['boots', 'crown', 'ink', 'lens', 'sword', 'shield'];
// Hero stats: gear + skills. h defaults to the active hero.
function artSum(s, k, h) { var t = 0, a = (h || s.hero).arts || []; for (var i = 0; i < a.length; i++) t += ARTS[a[i]][k] || 0; return t; }
function heroMP(s, h) { return HERO_MP + artSum(s, 'mp', h) + 2 * sk(s, 'logistics', h); }
function sightOf(s, h) { return SIGHT + artSum(s, 'sight', h) + sk(s, 'scouting', h); }
function manaMax(s, h) { return (h || s.hero).maxMana + artSum(s, 'mana', h) + 3 * sk(s, 'wisdom', h); }
function heroAtt(s) { return s.hero.att + artSum(s, 'att') + sk(s, 'leadership'); }
function heroDef(s) { return s.hero.def + artSum(s, 'def') + sk(s, 'leadership'); }

// ── Skills: each level-up offers 3; each skill stacks to III ──────────────
var SKILLS = {
  logistics:  { name: 'Logistics',  desc: '+2 moves a day' },
  scouting:   { name: 'Scouting',   desc: 'see 1 hex farther' },
  wisdom:     { name: 'Wisdom',     desc: '+3 max mana, spells +10 dmg' },
  archery:    { name: 'Archery',    desc: 'your shots +20%' },
  offense:    { name: 'Offense',    desc: 'your melee +15%' },
  armorer:    { name: 'Armorer',    desc: 'your troops take 8% less' },
  leadership: { name: 'Leadership', desc: '+1 attack and defense' },
  estates:    { name: 'Estates',    desc: '+150 gold a day' }
};
var SKILL_IDS = ['logistics', 'scouting', 'wisdom', 'archery', 'offense', 'armorer', 'leadership', 'estates'];
var ROMAN = ['', 'I', 'II', 'III'];
function sk(s, id, h) { var H = h || s.hero; return H && H.skills ? (H.skills[id] || 0) : 0; }
// Offer the next pending skill pick as a choice card (map screen only).
function offerSkill(s) {
  var h = s.hero;
  if (!h || !h.picks || s.pending || s.screen !== 'map') return;
  h.skills = h.skills || {};
  var pool = SKILL_IDS.filter(function (id) { return (h.skills[id] || 0) < 3; }), opts = [];
  while (opts.length < 3 && pool.length) {
    var id = pool.splice(rnd(s) % pool.length, 1)[0], lv = (h.skills[id] || 0) + 1;
    opts.push({ label: SKILLS[id].name + ' ' + ROMAN[lv] + ': ' + SKILLS[id].desc, act: 'skill', id: id });
  }
  if (!opts.length) { h.picks = 0; return; }
  s.pending = { title: (h.name || 'Hero') + ' reached level ' + h.level, text: 'Pick a skill. Each one stacks up to III.', icon: 'statue', opts: opts };
}
function giveArt(s, id) {
  var h = s.hero;
  if (h.arts.indexOf(id) >= 0) { s.gold += 500; return 'You already own ' + ARTS[id].name + ': sold for 500 gold.'; }
  h.arts.push(id);
  if (ARTS[id].mp) h.mp += ARTS[id].mp;
  if (ARTS[id].mana) h.mana += ARTS[id].mana;
  if (ARTS[id].sight) reveal(s, h.c, h.r, sightOf(s));
  return 'Found ' + ARTS[id].name + ' (' + ARTS[id].desc + ')!';
}

// target: foe / ally stack in battle, or 'map' (cast from the keep's Hero tab)
var SPELLS = {
  bolt:   { name: 'Bolt', cost: 6, target: 'foe' },
  shield: { name: 'Shield', cost: 5, target: 'ally' },
  haste:  { name: 'Haste', cost: 4, target: 'ally' },
  meteor: { name: 'Meteor', cost: 12, target: 'foe' },
  portal: { name: 'Town portal', cost: 10, target: 'map' }
};
var SPELL_ORDER = ['bolt', 'shield', 'haste', 'meteor', 'portal'];
function boltDamage(s) { return 30 + s.hero.spow * 20 + 10 * sk(s, 'wisdom'); }
function meteorDamage(s) { return 20 + s.hero.spow * 12 + 10 * sk(s, 'wisdom'); }
function spellDesc(s, id) {
  if (id === 'bolt') return boltDamage(s) + ' dmg to one stack';
  if (id === 'shield') return 'one of yours takes half damage';
  if (id === 'haste') return 'one of yours gets +3 speed';
  if (id === 'meteor') return meteorDamage(s) + ' dmg to a stack + its neighbours';
  return 'hero jumps back to the keep';
}
function learnNext(s) {
  for (var i = 0; i < SPELL_ORDER.length; i++) {
    var id = SPELL_ORDER[i];
    if (s.hero.spells.indexOf(id) < 0) { s.hero.spells.push(id); return id; }
  }
  return null;
}

var BUILDS = [
  { id: 'pens',   name: 'Wolf pens',    desc: 'Recruit Paper Wolves here', cost: 1500, cid: C_WOLF },
  { id: 'market', name: 'Market',       desc: '+200 gold a day',            cost: 2000 },
  { id: 'tower',  name: 'Mage tower',   desc: 'Ink Mages, +4 mana, a spell', cost: 3000, cid: C_MAGE },
  { id: 'roost',  name: 'Dragon roost', desc: 'Paper Dragons (needs tower)', cost: 8000, cid: C_DRAGON, needs: 'tower' }
];
function income(s) {
  var est = sk(s, 'estates');
  for (var i = 0; s.heroes && i < s.heroes.length; i++) est += sk(s, 'estates', s.heroes[i]);
  return mineIncome(s, 'you') + (s.built.market ? 200 : 0) + townIncome(s) + 150 * est;
}
function build(s, id) {
  var B = null;
  for (var i = 0; i < BUILDS.length; i++) if (BUILDS[i].id === id) B = BUILDS[i];
  if (!B || s.built[id]) return;
  if (s.builtDay === s.day) { s.msg = 'One building a day. Come back tomorrow.'; return; }
  if (B.needs && !s.built[B.needs]) { s.msg = 'Needs the ' + B.needs + ' first.'; return; }
  if (s.gold < B.cost) { s.msg = 'Not enough gold.'; return; }
  s.gold -= B.cost; s.built[id] = true; s.builtDay = s.day;
  if (B.cid != null) s.townAvail[B.cid] = (s.townAvail[B.cid] || 0) + CR[B.cid].grow;
  s.msg = B.name + ' built!';
  if (id === 'tower') {
    s.hero.maxMana += 4;
    var sp = learnNext(s);
    if (sp) s.msg += ' Learned ' + SPELLS[sp].name + '.';
  }
}
// Older saves (VER 3) gain the new fields instead of restarting.
function migrate(s) {
  if (s.hero && !s.hero.name) { s.hero.name = HERO_NAMES[0]; s.hero.skills = s.hero.skills || {}; s.hero.picks = 0; }
  if (s.hero && !s.heroes) s.heroes = [];
  if (s.hero && !s.quests) { s.quests = [{ kind: 'main', id: 'keep', title: 'Defeat the Ink Lord at his keep', done: false }]; s.story = { title: 'Chapter 1', text: 'Take the enemy keep.' }; }
  if (s.ver === 3) {
    s.hero.arts = []; s.hero.spells = ['bolt']; s.hero.mana = s.hero.maxMana;
    s.built = {}; s.builtDay = 0; s.route = null; s.pending = null; s.townTab = 'recruit';
    s.ver = VER;
  }
}

// ── World generation ─────────────────────────────────────────────────────
// HoMM-style regions: the world is cut into ~12 zones (jittered Voronoi)
// walled off by mountain, forest or river borders. Neighbouring zones meet
// at one pass (a bridge on a river), and every pass is held by a guard
// sized for the harder side. Inside a zone, mines, chests, shrines and dens
// sit in small pockets whose only way in is blocked by their own guard.
// Zones get tougher the more passes lie between them and home.
function idx(c, r) { return r * WCOLS + c; }
function inWorld(c, r) { return c >= 0 && r >= 0 && c < WCOLS && r < WROWS; }
// Random walk painting `kind` onto grass, never onto a protected cell.
function walk(s, c, r, len, kind, dir, keep) {
  for (var k = 0; k < len; k++) {
    if (inWorld(c, r) && !keep[idx(c, r)] && s.map[idx(c, r)] === 0) s.map[idx(c, r)] = kind;
    var nb = hNeighbors(c, r), d = (dir >= 0 && rnd(s) % 10 < 7) ? dir : rnd(s) % 6;
    c = nb[d][0]; r = nb[d][1];
  }
}
// Cheapest path a -> b (grass 1, forest 3, water 4, rock 7, zone wall 400,
// road 0.5 so branches join the network). Returns cell indices.
function roadPath(s, a, b, wall) {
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
      var w = s.road[v] ? 0.5 : (wall && wall[v] ? 400 : COST[s.map[v]]);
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

// ── Biomes, region names, landmarks ──────────────────────────────────────
var BIOMES = ['meadow', 'snow', 'desert', 'swamp', 'badlands'];
var BIOME_NAME = { meadow: 'meadow', snow: 'snowfield', desert: 'desert', swamp: 'swamp', badlands: 'badlands' };
// interior terrain mix per biome: [tree, rock, water] weights
var BIOME_MIX = { meadow: [5, 1, 2], snow: [3, 4, 1], desert: [2, 4, 1], swamp: [3, 1, 5], badlands: [3, 4, 0] };
var BIOME_DECO = {
  meadow: ['house', 'windmill', 'house', 'stones', 'sign'],
  snow: ['stones', 'tent', 'statue', 'ruins'],
  desert: ['bones', 'tent', 'ruins', 'statue'],
  swamp: ['ruins', 'bones', 'stones', 'tent'],
  badlands: ['bones', 'ruins', 'statue', 'bones']
};
var DECO_KINDS = ['house', 'windmill', 'ruins', 'stones', 'sign', 'bones', 'tent', 'statue'];
var NAME_ADJ = ['Folded', 'Crumpled', 'Inky', 'Torn', 'Creased', 'Blotted', 'Quill', 'Pulp', 'Vellum', 'Scribbled', 'Faded', 'Dog-eared', 'Smudged', 'Gilded'];
var NAME_NOUN = {
  meadow: ['Vale', 'Fields', 'Meadows', 'Downs', 'Greens'],
  snow: ['Peaks', 'Drifts', 'Glacier', 'Heights', 'Tundra'],
  desert: ['Dunes', 'Sands', 'Waste', 'Mesas', 'Flats'],
  swamp: ['Fen', 'Mire', 'Bog', 'Marsh', 'Sloughs'],
  badlands: ['Barrens', 'Scar', 'Crags', 'Wastes', 'Ash']
};
var ZCH = 'abcdefghijklmnop';
function zoneAt(s, c, r) { return s.zoneOf ? ZCH.indexOf(s.zoneOf.charAt(idx(c, r))) : -1; }
function biomeAt(s, c, r) { var z = zoneAt(s, c, r); return z >= 0 && s.regions ? s.regions[z].biome : 'meadow'; }
// Spread biomes so neighbours differ where possible: north leans cold,
// south leans green; home is meadow, the enemy keep sits in badlands.
function assignBiomes(s, seeds, adj, homeZ, keepZ) {
  var Z = seeds.length, out = [], used = {};
  for (var z = 0; z < Z; z++) out.push(null);
  out[homeZ] = 'meadow'; out[keepZ] = 'badlands';
  for (z = 0; z < Z; z++) {
    if (out[z]) continue;
    var north = seeds[z].r / WROWS < 0.35, south = seeds[z].r / WROWS > 0.65;
    var pool = north ? ['snow', 'snow', 'badlands', 'desert', 'swamp'] : south ? ['meadow', 'swamp', 'meadow', 'desert', 'snow'] : ['desert', 'swamp', 'meadow', 'snow', 'badlands'];
    var best = pool[rnd(s) % pool.length], tries = 0;
    function clash(b) { for (var k = 0; k < adj[z].length; k++) if (out[adj[z][k]] === b) return true; return false; }
    while (clash(best) && tries++ < 8) best = pool[rnd(s) % pool.length];
    out[z] = best;
  }
  var names = {};
  s.regions = [];
  for (z = 0; z < Z; z++) {
    var nm;
    var adj, guard = 0; // every region gets its own adjective
    do { adj = NAME_ADJ[rnd(s) % NAME_ADJ.length]; } while (names[adj] && guard++ < 40);
    names[adj] = 1;
    nm = adj + ' ' + NAME_NOUN[out[z]][rnd(s) % NAME_NOUN[out[z]].length];
    s.regions.push({ name: nm, biome: out[z], c: seeds[z].c, r: seeds[z].r });
  }
}
// Scenery after objects are placed: 2-4 props per region on open grass,
// mills and houses beside roads, a signpost next to each road fork.
function placeDeco(s) {
  var N = WCOLS * WROWS, taken = {}, i, v;
  s.deco = [];
  for (i = 0; i < s.objs.length; i++) taken[idx(s.objs[i].c, s.objs[i].r)] = 1;
  taken[idx(s.home.c, s.home.r)] = 1; taken[idx(s.hero.c, s.hero.r)] = 1;
  function roadNb(c, r) { var n = 0, nb = hNeighbors(c, r); for (var k = 0; k < 6; k++) if (inWorld(nb[k][0], nb[k][1]) && s.road[idx(nb[k][0], nb[k][1])]) n++; return n; }
  function open(v) { return s.map[v] === 0 && !s.road[v] && !taken[v]; }
  function add(v, kind) { s.deco.push([v, DECO_KINDS.indexOf(kind)]); taken[v] = 1; for (var k = 0, nb = hNeighbors(v % WCOLS, Math.floor(v / WCOLS)); k < 6; k++) if (inWorld(nb[k][0], nb[k][1])) taken[idx(nb[k][0], nb[k][1])] = 1; }
  // signposts at forks
  for (v = 0; v < N; v++) {
    if (!s.road[v] || roadNb(v % WCOLS, Math.floor(v / WCOLS)) < 3) continue;
    var nearSign = false;
    for (var sd = 0; sd < s.deco.length && !nearSign; sd++) if (DECO_KINDS[s.deco[sd][1]] === 'sign' && hDist(s.deco[sd][0] % WCOLS, Math.floor(s.deco[sd][0] / WCOLS), v % WCOLS, Math.floor(v / WCOLS)) < 4) nearSign = true;
    if (nearSign) continue;
    var nb = hNeighbors(v % WCOLS, Math.floor(v / WCOLS));
    for (var k = 0; k < 6; k++) { if (!inWorld(nb[k][0], nb[k][1])) continue; var u = idx(nb[k][0], nb[k][1]); if (open(u)) { add(u, 'sign'); break; } }
  }
  // label spot: nearest cell to the centre with nothing on or around it
  for (var lz = 0; lz < s.regions.length; lz++) {
    var RG = s.regions[lz], best = -1, bd = 1e9;
    for (v = 0; v < N; v++) {
      if (ZCH.indexOf(s.zoneOf.charAt(v)) !== lz || taken[v]) continue;
      var vc = v % WCOLS, vr = Math.floor(v / WCOLS), clear = true, nb2 = hNeighbors(vc, vr);
      for (var q = 0; q < 6 && clear; q++) if (inWorld(nb2[q][0], nb2[q][1]) && taken[idx(nb2[q][0], nb2[q][1])]) clear = false;
      if (!clear || hDist(vc, vr, s.home.c, s.home.r) < 2) continue;
      var d = hDist(vc, vr, RG.c, RG.r);
      if (d < bd) { bd = d; best = v; }
    }
    if (best >= 0) { RG.lc = best % WCOLS; RG.lr = Math.floor(best / WCOLS); taken[best] = 1; }
  }
  for (var z = 0; z < s.regions.length; z++) {
    var list = BIOME_DECO[s.regions[z].biome], want = 2 + rnd(s) % 3, cells = [];
    for (v = 0; v < N; v++) if (ZCH.indexOf(s.zoneOf.charAt(v)) === z && open(v)) cells.push(v);
    for (var t = 0; t < 40 && want > 0 && cells.length; t++) {
      var kind = list[rnd(s) % list.length], cv = cells[rnd(s) % cells.length];
      if (!open(cv)) continue;
      if ((kind === 'house' || kind === 'windmill') && !roadNb(cv % WCOLS, Math.floor(cv / WCOLS))) continue;
      add(cv, kind); want--;
    }
  }
}

var ZC = 3, ZR = 4; // zone grid (jittered), set by applySize()
function genWorld(s) {
  var N = WCOLS * WROWS, i, c, r;
  s.map = []; s.road = []; s.seen = [];
  for (i = 0; i < N; i++) { s.map.push(0); s.road.push(0); s.seen.push(0); }
  // 1. zone seeds + Voronoi (hex distance)
  var seeds = [];
  for (var zr = 0; zr < ZR; zr++) for (var zc = 0; zc < ZC; zc++) {
    var cw = WCOLS / ZC, ch = WROWS / ZR;
    seeds.push({ c: Math.floor(zc * cw + cw * 0.25 + rnd(s) % Math.max(1, Math.floor(cw * 0.5))),
                 r: Math.floor(zr * ch + ch * 0.25 + rnd(s) % Math.max(1, Math.floor(ch * 0.5))) });
  }
  var zone = [];
  for (r = 0; r < WROWS; r++) for (c = 0; c < WCOLS; c++) {
    var best = 0, bd = 1e9;
    for (i = 0; i < seeds.length; i++) { var d = hDist(c, r, seeds[i].c, seeds[i].r) + (rnd(s) % 3) * 0.3; if (d < bd) { bd = d; best = i; } }
    zone.push(best);
  }
  var Z = seeds.length;
  // 2. borders: cells touching another zone; one terrain per zone pair
  var pairType = {}, wall = [], border = {};
  for (i = 0; i < N; i++) wall.push(0);
  function pkey(a, b) { return a < b ? a + ',' + b : b + ',' + a; }
  for (r = 0; r < WROWS; r++) for (c = 0; c < WCOLS; c++) {
    var v = idx(c, r), nb = hNeighbors(c, r);
    for (var k = 0; k < 6; k++) {
      if (!inWorld(nb[k][0], nb[k][1])) continue;
      var u = idx(nb[k][0], nb[k][1]);
      if (zone[u] === zone[v]) continue;
      var key = pkey(zone[u], zone[v]);
      if (!pairType[key]) { var t = rnd(s) % 10; pairType[key] = t < 5 ? ROCK : (t < 8 ? TREE : WATER); }
      wall[v] = 1; s.map[v] = pairType[key];
      (border[key] = border[key] || []).push([v, u]);
    }
  }
  // 3. home and keep zones, then zone depth = passes from home
  var homeZ = zone[idx(2, WROWS - 3)], keepZ = zone[idx(WCOLS - 3, 2)];
  s.home = { c: seeds[homeZ].c, r: seeds[homeZ].r };
  var keep = { c: seeds[keepZ].c, r: seeds[keepZ].r };
  var adj = []; for (i = 0; i < Z; i++) adj.push([]);
  for (var key2 in border) { var ab = key2.split(','); adj[+ab[0]].push(+ab[1]); adj[+ab[1]].push(+ab[0]); }
  var depth = []; for (i = 0; i < Z; i++) depth.push(-1);
  depth[homeZ] = 0; var q = [homeZ];
  while (q.length) { var zz = q.shift(); for (k = 0; k < adj[zz].length; k++) if (depth[adj[zz][k]] < 0) { depth[adj[zz][k]] = depth[zz] + 1; q.push(adj[zz][k]); } }
  var maxD = 1; for (i = 0; i < Z; i++) maxD = Math.max(maxD, depth[i]);
  // 4. passes: every zone gets one toward home (its BFS parent), plus about a
  //    third of the other borders; the rest stay solid walls.
  var treeEdge = {};
  for (i = 0; i < Z; i++) if (depth[i] > 0) {
    var par = -1;
    for (k = 0; k < adj[i].length; k++) if (depth[adj[i][k]] === depth[i] - 1 && (par < 0 || rnd(s) % 2)) par = adj[i][k];
    if (par >= 0) treeEdge[pkey(i, par)] = 1;
  }
  var keepCell = []; for (i = 0; i < N; i++) keepCell.push(0);
  var gates = [];
  for (var key3 in border) {
    var list = border[key3];
    if (list.length < 2 || (!treeEdge[key3] && rnd(s) % 3)) continue;
    var pick = list[Math.floor(list.length / 2 + (rnd(s) % Math.max(1, Math.floor(list.length / 3))) - list.length / 6)] || list[0];
    var ga = pick[0], gb = pick[1], water = pairType[key3] === WATER;
    [ga, gb].forEach(function (g) {
      s.map[g] = 0; wall[g] = 0; if (water) s.road[g] = BRIDGE;
      keepCell[g] = 1;
      var nb2 = hNeighbors(g % WCOLS, Math.floor(g / WCOLS));
      for (var m = 0; m < 6; m++) if (inWorld(nb2[m][0], nb2[m][1]) && !wall[idx(nb2[m][0], nb2[m][1])]) keepCell[idx(nb2[m][0], nb2[m][1])] = 1;
    });
    var zA = zone[ga], zB = zone[gb];
    // the guard stands on the harder side of the pass
    var hard = depth[zA] >= depth[zB] ? ga : gb;
    gates.push({ cell: hard, t: Math.max(depth[zA], depth[zB]) / Math.max(4, maxD) });
  }
  assignBiomes(s, seeds, adj, homeZ, keepZ);
  var zs = ''; for (i = 0; i < N; i++) zs += ZCH.charAt(zone[i]); s.zoneOf = zs;
  // 5. clear around home/keep, decorate zone interiors by biome
  [s.home, keep].forEach(function (p) {
    for (var rr = p.r - 2; rr <= p.r + 2; rr++) for (var cc = p.c - 3; cc <= p.c + 3; cc++)
      if (inWorld(cc, rr) && hDist(p.c, p.r, cc, rr) <= 2 && !wall[idx(cc, rr)]) { keepCell[idx(cc, rr)] = 1; s.map[idx(cc, rr)] = 0; }
  });
  for (i = 0; i < Z * 4; i++) {
    var zi = rnd(s) % Z, sz2 = seeds[zi], mix = BIOME_MIX[s.regions[zi].biome];
    var roll = rnd(s) % (mix[0] + mix[1] + mix[2]), kind = roll < mix[0] ? TREE : (roll < mix[0] + mix[1] ? ROCK : WATER);
    // lakes come as fat blobs, ridges as lines, woods as clumps
    walk(s, sz2.c + randInt(s, -3, 3), sz2.r + randInt(s, -3, 3), kind === WATER ? randInt(s, 4, 8) : randInt(s, 2, 5), kind, kind === ROCK ? rnd(s) % 6 : -1, keepCell);
  }
  // 6. roads: home -> keep through the passes, plus a spur into every zone
  var H = idx(s.home.c, s.home.r);
  carveRoad(s, roadPath(s, H, idx(keep.c, keep.r), wall));
  for (i = 0; i < Z; i++) if (i !== homeZ && i !== keepZ && rnd(s) % 3) carveRoad(s, roadPath(s, idx(seeds[i].c, seeds[i].r), H, wall));
  // tScale: guard strength follows passes from home, not map depth, so a
  // small (shallow) map does not put mid-game guards next door
  _gen = { zone: zone, depth: depth, maxD: maxD, tScale: Math.max(4, maxD), seeds: seeds, gates: gates, wall: wall, keepCell: keepCell, homeZ: homeZ, keepZ: keepZ };
  return keep;
}
var _gen = null; // generation scratch shared by genWorld -> populate (not saved)

var POOLS = [[C_CUT, C_ARCH], [C_WOLF, C_ARCH, C_GOLEM], [C_GOLEM, C_WOLF, C_MAGE], [C_MAGE, C_GOLEM, C_DRAGON]];
function populate(s, keep) {
  var G = _gen, N = WCOLS * WROWS;
  var arts = ART_IDS.slice();
  for (var ai = arts.length - 1; ai > 0; ai--) { var aj = rnd(s) % (ai + 1), tmp = arts[ai]; arts[ai] = arts[aj]; arts[aj] = tmp; }
  function mon(t, art) {
    var pool = POOLS[Math.min(3, Math.floor(t * 3.99))], cid = pool[rnd(s) % pool.length];
    var budget = (50 + t * t * 1100 + randInt(s, 0, 40)) * diffOf(s).mon;
    if (CR[cid].shots) budget *= 0.6; // shooters punch above their hp: smaller stacks
    var o = { kind: 'mon', army: [{ cid: cid, count: Math.max(1, Math.round(budget / CR[cid].hp)) }],
              reward: { gold: Math.round((300 + t * 1300) / 50) * 50 } };
    if (art && arts.length) o.reward.art = arts.pop();
    return o;
  }
  function tOf(v) { return G.depth[G.zone[v]] / G.tScale; }
  function at(v) { for (var i = 0; i < s.objs.length; i++) if (idx(s.objs[i].c, s.objs[i].r) === v) return true; return false; }
  function put(o, v) { o.c = v % WCOLS; o.r = Math.floor(v / WCOLS); o.id = s.nextId = (s.nextId || 0) + 1; s.objs.push(o); }
  s.objs = [];
  s.objs.push({ kind: 'enemy', c: keep.c, r: keep.r,
    army: [{ cid: C_ARCH, count: 20 }, { cid: C_WOLF, count: 14 }, { cid: C_GOLEM, count: 10 }, { cid: C_MAGE, count: 6 }, { cid: C_DRAGON, count: 2 }] });
  // pass guards
  for (var g = 0; g < G.gates.length; g++) if (!at(G.gates[g].cell)) put(mon(Math.max(0.15, G.gates[g].t), G.gates[g].t > 0.7 && rnd(s) % 3 === 0), G.gates[g].cell);
  // rival starts in the keep zone, next to the keep
  var rnb = hNeighbors(keep.c, keep.r);
  function rivalArmy() { var m = diffOf(s).rival; return [{ cid: C_WOLF, count: Math.round(8 * m) }, { cid: C_ARCH, count: Math.round(12 * m) }, { cid: C_GOLEM, count: Math.round(4 * m) }]; }
  for (var ri = 0; ri < 6; ri++) { var rv = idx(rnb[ri][0], rnb[ri][1]); if (inWorld(rnb[ri][0], rnb[ri][1]) && s.map[rv] === 0 && !at(rv)) { put({ kind: 'rival', army: rivalArmy(), reward: { gold: 1500 } }, rv); break; } }
  var nr = ((s.setup && s.setup.rivals) || 1) - 1, farZ = [];
  for (var fz = 0; fz < G.seeds.length; fz++) if (fz !== G.keepZ && G.depth[fz] >= Math.max(2, G.maxD - 1)) farZ.push(fz);
  for (var xr = 0; xr < nr && farZ.length; xr++) {
    var zf = farZ.splice(rnd(s) % farZ.length, 1)[0], sd = G.seeds[zf], rsp = spots(zf), sv = -1, sbd = 1e9;
    for (var q0 = 0; q0 < rsp.length; q0++) { var sdd = hDist(rsp[q0] % WCOLS, Math.floor(rsp[q0] / WCOLS), sd.c, sd.r); if (sdd < sbd) { sbd = sdd; sv = rsp[q0]; } }
    if (sv >= 0) put({ kind: 'rival', army: rivalArmy(), reward: { gold: 1500 } }, sv);
  }

  // Path parent from home over walkable cells (fighters ignored): the cell
  // you approach v from, where its guard will stand.
  function approach() {
    var prev = {}, q = [idx(s.home.c, s.home.r)];
    prev[q[0]] = -1;
    while (q.length) {
      var u = q.shift(), nb = hNeighbors(u % WCOLS, Math.floor(u / WCOLS));
      for (var k = 0; k < 6; k++) {
        if (!inWorld(nb[k][0], nb[k][1])) continue;
        var v = idx(nb[k][0], nb[k][1]);
        if (prev[v] !== undefined || s.map[v] !== 0) continue;
        prev[v] = u; q.push(v);
      }
    }
    return prev;
  }
  // Everything that must stay reachable: home, keep's door, passes, objects.
  function allReachable() {
    var R = {}, cells = reachable(s);
    for (var i = 0; i < cells.length; i++) R[cells[i]] = 1;
    for (var j = 0; j < s.objs.length; j++) {
      var o = s.objs[j], v = idx(o.c, o.r);
      if (o.kind === 'enemy') { var ok = false, nb = hNeighbors(o.c, o.r); for (var k = 0; k < 6; k++) if (inWorld(nb[k][0], nb[k][1]) && R[idx(nb[k][0], nb[k][1])]) ok = true; if (!ok) return false; }
      else if (!R[v]) return false;
    }
    return true;
  }
  // Wall a treasure into a pocket: every other open neighbour becomes forest
  // or rock, so the only way in is the approach cell, where a guard stands.
  // Reverted if it would cut anything off.
  function pocket(v, from, t, art) {
    var nb = hNeighbors(v % WCOLS, Math.floor(v / WCOLS)), changed = [];
    for (var k = 0; k < 6; k++) {
      if (!inWorld(nb[k][0], nb[k][1])) continue;
      var u = idx(nb[k][0], nb[k][1]);
      if (u === from || s.map[u] !== 0 || s.road[u] || G.keepCell[u] || at(u)) continue;
      changed.push(u); s.map[u] = rnd(s) % 2 ? TREE : ROCK;
    }
    if (from < 0 || at(from) || G.keepCell[from] && s.road[from] === BRIDGE) { /* no guard spot */ }
    else put(mon(Math.max(0.1, t), art), from);
    if (!allReachable()) {
      for (var i = 0; i < changed.length; i++) s.map[changed[i]] = 0;
      if (s.objs.length && s.objs[s.objs.length - 1].c === from % WCOLS && s.objs[s.objs.length - 1].r === Math.floor(from / WCOLS)) {
        s.objs.pop();
        // no safe pocket: guard the treasure from its approach anyway
        if (!at(from) && from >= 0) put(mon(Math.max(0.1, t), art), from);
      }
    }
  }
  // Candidate interior cells of a zone: walkable, off-road, not a pass, no object.
  function spots(z) {
    var cells = reachable(s), out = [];
    for (var i = 0; i < cells.length; i++) {
      var v = cells[i];
      if (G.zone[v] !== z || s.road[v] || G.keepCell[v] || at(v)) continue;
      if (hDist(v % WCOLS, Math.floor(v / WCOLS), s.home.c, s.home.r) < 3) continue;
      out.push(v);
    }
    return out;
  }
  function guarded(o, z, t, art) {
    var sp = spots(z);
    for (var tries = 0; tries < 20 && sp.length; tries++) {
      var v = sp[rnd(s) % sp.length], prev = approach(), from = prev[v];
      if (from === undefined || from < 0 || at(from) || idx(s.home.c, s.home.r) === from) continue;
      put(o, v); pocket(v, from, t, art); return true;
    }
    return false;
  }
  function loose(o, z) { var sp = spots(z); if (!sp.length) return; put(o, sp[rnd(s) % sp.length]); }

  var order = [];
  for (var z = 0; z < G.seeds.length; z++) order.push(z);
  order.sort(function (a, b) { return G.depth[a] - G.depth[b]; });
  var mines = 0, dens = 0, shrines = 0;
  for (var oi = 0; oi < order.length; oi++) {
    z = order[oi];
    var t = G.depth[z] / G.tScale, home = z === G.homeZ;
    if (home) { // starter zone: a free mine and some loose gold
      loose({ kind: 'mine', owner: null }, z);
      loose({ kind: 'gold', amt: 400 }, z); loose({ kind: 'gold', amt: 300 }, z);
      continue;
    }
    if (mines < 7 && rnd(s) % 10 < 7) { guarded({ kind: 'mine', owner: null }, z, t, false); mines++; }
    if (rnd(s) % 10 < 7) {
      var ch = { kind: 'chest', amt: Math.round((1000 + t * 1500) / 100) * 100 };
      if (t > 0.4 && arts.length && rnd(s) % 2 === 0) ch.art = arts.pop();
      guarded(ch, z, t, false);
    }
    if (shrines < 5 && rnd(s) % 10 < 4) { guarded({ kind: 'shrine', used: false }, z, t * 0.8, false); shrines++; }
    if (dens < 2 && G.depth[z] === 1) { guarded({ kind: 'den' }, z, t, false); dens++; }
    loose({ kind: 'gold', amt: Math.round((300 + t * 700) / 50) * 50 }, z);
    loose({ kind: 'gold', amt: Math.round((300 + t * 700) / 50) * 50 }, z);
    if (rnd(s) % 2) { var wv = spots(z); if (wv.length) put(mon(t, t > 0.6 && rnd(s) % 2 === 0), wv[rnd(s) % wv.length]); } // a wanderer
  }
  // towns: in deep regions (not the keep's), near the region centre, garrisoned
  var nTowns = ((s.setup && s.setup.win) === 'towns' ? 3 : 2) + (WCOLS > 30 ? 1 : 0), deep = [];
  for (z = 0; z < G.seeds.length; z++) if (z !== G.keepZ && z !== G.homeZ && G.depth[z] >= 2) deep.push(z);
  while (nTowns > 0 && deep.length) {
    z = deep.splice(rnd(s) % deep.length, 1)[0];
    var tsp = spots(z), tbest = -1, tbd = 1e9;
    for (var ti = 0; ti < tsp.length; ti++) { var tdd = hDist(tsp[ti] % WCOLS, Math.floor(tsp[ti] / WCOLS), G.seeds[z].c, G.seeds[z].r); if (tdd < tbd) { tbd = tdd; tbest = tsp[ti]; } }
    if (tbest < 0) continue;
    var tt = G.depth[z] / G.tScale, g1 = mon(tt * 0.85, false), g2 = mon(tt * 0.55, false);
    var tarmy = g1.army.concat(g2.army.filter(function (a) { return a.cid !== g1.army[0].cid; }));
    put({ kind: 'town', name: s.regions[z].name, owner: null, army: tarmy, reward: { gold: 1500 },
          dw: tt > 0.8 ? [C_GOLEM, C_MAGE, C_DRAGON] : (tt > 0.5 ? [C_WOLF, C_GOLEM, C_MAGE] : [C_ARCH, C_WOLF, C_GOLEM]), avail: {} }, tbest);
    nTowns--;
  }
  // map events: most regions get one; the gentle ones sometimes have a guard
  var EV = ['sphinx', 'merchant', 'witch', 'fountain', 'refugee', 'grave'], evUsed = {};
  for (oi = 0; oi < order.length; oi++) {
    z = order[oi];
    if (z === G.homeZ || z === G.keepZ || rnd(s) % 10 >= 7) continue;
    var evk = EV[rnd(s) % EV.length];
    if ((evUsed[evk] || 0) >= 2) evk = EV[rnd(s) % EV.length];
    evUsed[evk] = (evUsed[evk] || 0) + 1;
    var te = G.depth[z] / G.tScale, eo = { kind: 'event', ev: evk, t: te };
    if (evk === 'sphinx') eo.q = rnd(s) % RIDDLES.length;
    if (evk === 'merchant') { var left = ART_IDS.filter(function (a) { return arts.indexOf(a) >= 0; }); eo.art = left.length ? arts.splice(arts.indexOf(left[0]), 1)[0] : ART_IDS[rnd(s) % ART_IDS.length]; eo.price = 2500 + Math.round(te * 2000 / 100) * 100; }
    if (evk === 'refugee') { eo.cid = POOLS[Math.min(3, Math.floor(te * 3.99))][0]; eo.avail = Math.max(1, Math.round(CR[eo.cid].grow / 2)); }
    if ((evk === 'merchant' || evk === 'witch' || evk === 'refugee') && rnd(s) % 2) guarded(eo, z, te, false); else loose(eo, z);
  }
  // the main quest's map piece, guarded, in a middle-depth region
  var midZ = -1, md = 1e9;
  for (z = 0; z < G.seeds.length; z++) { if (z === G.homeZ || z === G.keepZ) continue; var dd = Math.abs(G.depth[z] - G.maxD / 2); if (dd < md) { md = dd; midZ = z; } }
  if (midZ >= 0 && !guarded({ kind: 'piece' }, midZ, G.depth[midZ] / G.tScale, false)) loose({ kind: 'piece' }, midZ);
  // villages near home offer side quests
  var vz = order.filter(function (zz) { return zz !== G.homeZ && zz !== G.keepZ && G.depth[zz] <= 2; });
  for (var vi = 0; vi < 2 && vz.length; vi++) { var vzz = vz.splice(rnd(s) % vz.length, 1)[0]; loose({ kind: 'event', ev: 'village', name: s.regions[vzz].name.split(' ')[0] + ' village', t: G.depth[vzz] / G.tScale }, vzz); }
  // leftover artifacts: give them to the toughest pass guards
  for (var gi = s.objs.length - 1; gi >= 0 && arts.length; gi--) {
    var go = s.objs[gi];
    if (go.kind === 'mon' && !go.reward.art && armyHp(go.army) > 500) go.reward.art = arts.pop();
  }
  var Rc = {}, rc = reachable(s);
  for (var x = 0; x < rc.length; x++) Rc[rc[x]] = 1;
  s.objs = s.objs.filter(function (o) { return o.kind !== 'mon' || Rc[idx(o.c, o.r)]; });
  _gen = null;
}

function randomSeed() { return 1000 + (Date.now() % 9000); }
function newGame(env) { var s = env.state; newGameState(s, (s.setup && s.setup.seed) || randomSeed()); if (s.setup) s.setup.seed = null; }
function newGameState(s, seed) {
  s.setup = s.setup || { size: 'medium', diff: 'normal', rivals: 1, win: 'keep' };
  var z = SIZES[s.setup.size] || SIZES.medium;
  s.wc = z[0]; s.wr = z[1]; s.zc = z[2]; s.zr = z[3];
  applySize(s);
  s.ver = VER;
  s.seed = seed;
  s.rseed = seed;
  s.screen = 'map';
  s.day = 1;
  s.gold = diffOf(s).gold;
  s.townHeld = 0;
  s.msg = 'Drag to look around. Tap any scouted hex to plan a route.';
  var keep = genWorld(s);
  s.hero = newHero(s, s.home.c + 1, s.home.r, HERO_NAMES[0]);
  s.heroes = [];
  s.built = {}; s.builtDay = 0; s.route = null; s.pending = null; s.townTab = 'recruit';
  s.army = [{ cid: C_CUT, count: 20 }, { cid: C_ARCH, count: 12 }, { cid: C_GOLEM, count: 5 }];
  s.garrison = [];
  s.townAvail = {}; s.townAvail[C_CUT] = 14; s.townAvail[C_ARCH] = 9; s.townAvail[C_GOLEM] = 7;
  s.denAvail = 8;
  populate(s, keep);
  placeDeco(s);
  setupStory(s);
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
function isFighter(o) { return o.kind === 'mon' || o.kind === 'enemy' || o.kind === 'rival' || (o.kind === 'town' && o.owner !== 'you'); }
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
  var oh = otherHeroAt(s, c, r);
  if (oh >= 0) { meetHero(s, oh); return true; }
  if (h.mp <= 0) { s.msg = 'Out of moves — End day.'; return true; }

  var oi = objAt(s, c, r);
  if (oi >= 0 && isFighter(s.objs[oi])) {
    var o = s.objs[oi];
    startBattle(s, o.army, {
      moveTo: { c: c, r: r }, removeObj: o.kind === 'town' ? -1 : oi, captureTown: o.kind === 'town' ? oi : -1,
      reward: o.reward || null, winGame: o.kind === 'enemy'
    });
    return true;
  }
  var fromZ = zoneAt(s, h.c, h.r);
  h.c = c; h.r = r; h.mp--;
  s.needFollow = true;
  reveal(s, c, r, sightOf(s));
  resolveTile(s, c, r);
  var toZ = zoneAt(s, c, r);
  offerSkill(s);
  if (toZ >= 0 && toZ !== fromZ && s.msg.indexOf('Marching') === 0) s.msg = 'Entering ' + s.regions[toZ].name + ', a ' + BIOME_NAME[s.regions[toZ].biome] + '. (' + h.mp + ' moves left)';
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
  else if (o.kind === 'chest') {
    s.objs.splice(oi, 1);
    if (o.art) s.msg = 'Treasure chest: ' + giveArt(s, o.art);
    else { s.pending = { title: 'Treasure chest', text: 'Take the gold, or study the maps inside?', icon: 'chest',
      opts: [{ label: o.amt + ' gold', act: 'gold', v: o.amt }, { label: Math.round(o.amt * 0.8) + ' xp', act: 'xp', v: Math.round(o.amt * 0.8) }] };
      s.msg = 'A chest! Gold or experience?'; }
  }
  else if (o.kind === 'mine') {
    if (o.owner === 'you') s.msg = 'Your mine. +' + MINE_GOLD + ' gold a day.';
    else { s.msg = (o.owner === 'rival' ? 'Mine retaken!' : 'Mine flagged!') + ' +' + MINE_GOLD + ' gold a day.'; o.owner = 'you'; }
  }
  else if (o.kind === 'shrine') {
    if (o.used) s.msg = 'The shrine is quiet.';
    else {
      o.used = true;
      var sp = learnNext(s);
      s.msg = sp ? 'Paper shrine: you learn ' + SPELLS[sp].name + '!' : 'Paper shrine: +' + SHRINE_XP + ' xp.' + gainXp(s, SHRINE_XP);
    }
  }
  else if (o.kind === 'den') { s.recruitAt = 'den'; s.screen = 'town'; s.msg = 'Wolf den — recruit here.'; }
  else if (o.kind === 'event' && o.ev === 'village') visitVillage(s, oi);
  else if (o.kind === 'event') visitEvent(s, oi);
  else if (o.kind === 'piece') {
    s.objs.splice(oi, 1);
    var pq = (s.quests || []).filter(function (q) { return q.id === 'piece'; })[0];
    s.msg = 'You found the torn map piece! ' + (pq ? completeQuest(s, pq) : '');
  }
  else if (o.kind === 'town' && o.owner === 'you') openTownAt(s, oi);
  else s.msg = 'Marching. (' + s.hero.mp + ' moves left)';
}

// ── Tap-to-travel ────────────────────────────────────────────────────────
// Route over scouted land only (no peeking through fog). Fighters block the
// way unless they are the destination; loot on the way is picked up.
function planRoute(s, tc, tr) {
  if (!inWorld(tc, tr) || !seen(s, tc, tr) || terrainBlocked(s, tc, tr)) return null;
  var h = s.hero, start = idx(h.c, h.r), goal = idx(tc, tr), prev = {}, q = [start];
  prev[start] = -1;
  while (q.length) {
    var u = q.shift();
    if (u === goal) break;
    var nb = hNeighbors(u % WCOLS, Math.floor(u / WCOLS));
    for (var k = 0; k < 6; k++) {
      var nc = nb[k][0], nr = nb[k][1];
      if (!inWorld(nc, nr)) continue;
      var v = idx(nc, nr);
      if (prev[v] !== undefined || !seen(s, nc, nr) || terrainBlocked(s, nc, nr)) continue;
      var oi = objAt(s, nc, nr);
      if (v !== goal && oi >= 0 && isFighter(s.objs[oi])) continue;
      prev[v] = u; q.push(v);
    }
  }
  if (prev[goal] === undefined) return null;
  var path = [];
  for (var p = goal; p !== start; p = prev[p]) path.unshift(p);
  return path;
}
// Walk the stored route until it ends, moves run out, or something happens
// (a fight, a find, a den, a chest choice) so the player sees it.
function walkRoute(s) {
  var R = s.route, h = s.hero;
  while (R && R.path.length && h.mp > 0 && s.screen === 'map' && !s.pending) {
    var v = R.path[0], c = v % WCOLS, r = Math.floor(v / WCOLS);
    if (!hAdjacent(h.c, h.r, c, r)) { s.route = null; s.msg = 'Route lost. Tap the place again.'; return; }
    tryMove(s, c, r);
    if (h.c !== c || h.r !== r) { s.route = null; return; }   // a battle started, or blocked
    R.path.shift();
    if (s.msg && s.msg.indexOf('Marching') !== 0 && s.msg.indexOf('Entering') !== 0) break; // found something: stop and show it
  }
  if (!s.route) return;
  if (!R.path.length) { s.route = null; if (s.msg.indexOf('Marching') === 0) s.msg = 'Arrived.'; }
  else if (h.mp <= 0 && s.screen === 'map') s.msg = 'Out of moves. End day, then tap the flag to go on.';
}
function routeTap(s, c, r) {
  var R = s.route;
  if (R && R.c === c && R.r === r && R.path.length) { walkRoute(s); return; }
  var path = planRoute(s, c, r);
  if (!path) { s.route = null; s.msg = seen(s, c, r) ? 'No known way there.' : 'Scout it first: no routes through fog.'; return; }
  s.route = { c: c, r: r, path: path };
  var mp = Math.max(1, heroMP(s)), extra = Math.max(0, path.length - s.hero.mp);
  var days = s.hero.mp >= path.length ? 0 : Math.ceil(extra / mp);
  s.msg = path.length + ' hexes' + (days ? ', ' + (days + 1) + ' days' : ', today') + '. Tap again to go.';
}

// ── Choice card (chests, sphinx, witch, merchant, ...) ───────────────────
// s.pending = { title, text, icon, opts: [{ label, act, ... }] }; one tap picks.
function choiceRect(env, L, p) {
  var n = p.opts.length, w = Math.min(env.w - PAD * 2, 460);
  var rows = n > 2 ? n : 1, h = FONT.body * 2 + FONT.small * 2 + rows * (barH() + GAP) + GAP * 5;
  return { x: Math.floor((env.w - w) / 2), y: L.top + Math.max(GAP, Math.floor((L.h - h) / 2)), w: w, h: h, rows: rows };
}
function drawChoice(ctx, env, s, L) {
  var p = s.pending, R = choiceRect(env, L, p);
  ctx.setColor('#000000'); ctx.fillRect(R.x + 5, R.y + 5, R.w, R.h);
  ctx.setColor('#FFFFFF'); ctx.fillRect(R.x, R.y, R.w, R.h);
  ctx.setColor('#000000'); ctx.setLineWidth(3); ctx.strokeRect(R.x, R.y, R.w, R.h); ctx.setLineWidth(1);
  env.hitZone(R.x, R.y, R.w, R.h, 'pc_none');
  var cs = FONT.body * 2, tx = R.x + GAP * 4 + cs;
  if (p.icon === 'chest') art.drawChest(ctx, R.x + GAP * 2 + cs / 2, R.y + GAP * 2 + cs / 2, cs);
  else art.drawLandmark(ctx, p.icon, R.x + GAP * 2 + cs / 2, R.y + GAP * 2 + cs / 2, cs);
  ctx.setColor('#000000'); ctx.setFont(FONT.body, 'bold'); ctx.fillText(p.title, tx, R.y + GAP * 2);
  ctx.setFont(FONT.small);
  var lines = wrapLines(ctx, p.text, R.x + R.w - tx - GAP * 2, 2);
  for (var i = 0; i < lines.length; i++) ctx.fillText(lines[i], tx, R.y + GAP * 2 + FONT.body + 4 + i * (FONT.small + 4));
  var by = R.y + R.h - R.rows * (barH() + GAP) - GAP;
  if (R.rows === 1) {
    var bw = Math.floor((R.w - GAP * 2 * (p.opts.length + 1)) / p.opts.length);
    for (var j = 0; j < p.opts.length; j++)
      drawButton(ctx, env, p.opts[j].label, R.x + GAP * 2 + j * (bw + GAP * 2), by, bw, barH(), 'pc:' + j, { filled: j === 0, size: FONT.body });
  } else for (var k = 0; k < p.opts.length; k++)
    drawButton(ctx, env, p.opts[k].label, R.x + GAP * 2, by + k * (barH() + GAP), R.w - GAP * 4, barH(), 'pc:' + k, { size: FONT.body });
}
function chooseOpt(s, i) {
  var p = s.pending, o = p && p.opts[i];
  if (!o) return;
  s.pending = null;
  var h = s.hero;
  if (o.act === 'gold') { s.gold += o.v; s.msg = '+' + o.v + ' gold.'; }
  else if (o.act === 'xp') { s.msg = '+' + o.v + ' xp.' + gainXp(s, o.v); }
  else if (o.act === 'riddle') {
    if (o.ok) { s.gold += 2000; s.msg = '"Correct." The sphinx steps aside: +2000 gold, +200 xp.' + gainXp(s, 200); }
    else { h.mp = 0; s.gold = Math.max(0, s.gold - 500); s.msg = '"Wrong." The sphinx curses you: no more moves today, -500 gold.'; }
  }
  else if (o.act === 'quest') { var V = s.objs[o.v]; if (V) V.quest = o.q; s.quests = s.quests || []; s.quests.push(o.q); s.msg = 'Quest taken: ' + o.q.title + '.'; }
  else if (o.act === 'deliver') {
    var VV = s.objs[o.v], QQ = VV && VV.quest;
    if (QQ) { for (var ai2 = 0; ai2 < s.army.length; ai2++) if (s.army[ai2].cid === QQ.cid) s.army[ai2].count -= QQ.n; s.army = s.army.filter(function (a) { return a.count > 0; }); s.msg = completeQuest(s, QQ); }
  }
  else if (o.act === 'give') { var G = s.heroes[o.i]; G.army = G.army || []; mergeArmy(G.army, s.army); s.army = []; s.msg = G.name + ' now leads ' + armyCount(G.army) + ' troops.'; }
  else if (o.act === 'take') { var T2 = s.heroes[o.i]; mergeArmy(s.army, T2.army || []); T2.army = []; s.msg = h.name + ' now leads ' + armyCount(s.army) + ' troops.'; }
  else if (o.act === 'switch') switchHero(s, o.i);
  else if (o.act === 'skill') {
    h.skills = h.skills || {}; h.skills[o.id] = (h.skills[o.id] || 0) + 1; h.picks = Math.max(0, (h.picks || 0) - 1);
    if (o.id === 'logistics') h.mp += 2;
    if (o.id === 'wisdom') h.mana += 3;
    if (o.id === 'scouting') reveal(s, h.c, h.r, sightOf(s));
    s.msg = SKILLS[o.id].name + ' ' + ROMAN[h.skills[o.id]] + ' learned.';
  }
  else if (o.act === 'att') { h.att++; s.msg = 'The witch\'s brew: +1 attack for good.'; }
  else if (o.act === 'def') { h.def++; s.msg = 'The witch\'s charm: +1 defense for good.'; }
  else if (o.act === 'spell') { var sp = learnNext(s); s.msg = sp ? 'The witch teaches you ' + SPELLS[sp].name + '.' : 'Nothing left to learn.'; }
  else if (o.act === 'buy') {
    if (s.gold < o.v) { s.msg = 'Not enough gold.'; return; }
    s.gold -= o.v; var ev = s.objs[o.obj]; if (ev) ev.art = null; s.msg = giveArt(s, o.art);
  }
  else s.msg = 'Maybe later.';
  offerSkill(s);
}

// ── Map events ───────────────────────────────────────────────────────────
var EVENTS = { village: 'house', sphinx: 'statue', merchant: 'tent', witch: 'ruins', fountain: 'stones', refugee: 'house', grave: 'bones' };
var EVENT_NAME = { village: 'Village', sphinx: 'Sphinx', merchant: 'Merchant camp', witch: 'Witch hut', fountain: 'Fountain', refugee: 'Refugee camp', grave: 'Graveyard' };
var RIDDLES = [
  ['What has keys but opens no lock?', 'A piano', ['A map', 'A jailer']],
  ['The more you take, the more you leave behind?', 'Footsteps', ['Gold', 'Days']],
  ['What gets wetter the more it dries?', 'A towel', ['Ink', 'A river']],
  ['What has a neck but no head?', 'A bottle', ['A dragon', 'A wolf']],
  ['What can you catch but never throw?', 'A cold', ['A ball', 'A fish']],
  ['What has pages, folds, and no voice, yet tells?', 'A map', ['A drum', 'A sword']]
];
function weekOf(s) { return Math.floor((s.day - 1) / 7); }
function visitEvent(s, oi) {
  var o = s.objs[oi], h = s.hero, nm = EVENT_NAME[o.ev];
  if (o.ev !== 'fountain' && o.ev !== 'refugee' && o.ev !== 'merchant' && o.used) { s.msg = nm + ': nothing more here.'; return; }
  if (o.ev === 'sphinx') {
    var R = RIDDLES[o.q % RIDDLES.length], opts = [{ label: R[1], act: 'riddle', ok: true }, { label: R[2][0], act: 'riddle' }, { label: R[2][1], act: 'riddle' }];
    for (var i = opts.length - 1; i > 0; i--) { var j = rnd(s) % (i + 1), t = opts[i]; opts[i] = opts[j]; opts[j] = t; }
    o.used = true;
    s.pending = { title: 'Sphinx', text: R[0], icon: 'statue', opts: opts };
    s.msg = 'A sphinx blocks the way with a riddle.';
  } else if (o.ev === 'witch') {
    o.used = true;
    var w = [{ label: '+1 attack', act: 'att' }, { label: '+1 defense', act: 'def' }];
    if (h.spells.length < SPELL_ORDER.length) w.push({ label: 'Learn a spell', act: 'spell' });
    s.pending = { title: 'Witch hut', text: 'Pick one gift. Choose well, it is the only one.', icon: 'ruins', opts: w };
    s.msg = 'A witch peers out of the hut.';
  } else if (o.ev === 'merchant') {
    if (!o.art || h.arts.indexOf(o.art) >= 0) { // restock with something this hero lacks
      var stock = ART_IDS.filter(function (x) { return h.arts.indexOf(x) < 0; });
      o.art = stock.length ? stock[rnd(s) % stock.length] : null;
    }
    if (!o.art) { s.msg = 'Merchant camp: "You have everything I sell."'; return; }
    s.pending = { title: 'Merchant camp', text: ARTS[o.art].name + ' (' + ARTS[o.art].desc + ') for ' + o.price + ' gold.', icon: 'tent',
                  opts: [{ label: 'Buy ' + o.price + 'g', act: 'buy', v: o.price, art: o.art, obj: oi }, { label: 'Leave', act: 'leave' }] };
    s.msg = 'A merchant waves you over.';
  } else if (o.ev === 'fountain') {
    if (o.week === weekOf(s)) { s.msg = 'The fountain is dry until next week.'; return; }
    o.week = weekOf(s); h.mana += 5; s.msg = 'Fountain: +5 mana (' + h.mana + ').';
  } else if (o.ev === 'refugee') {
    if (!o.avail) { s.msg = 'Refugee camp: nobody new this week.'; return; }
    armyAdd(s.army, o.cid, o.avail); s.msg = o.avail + ' ' + CR[o.cid].name + ' join you for free.'; o.avail = 0;
  } else if (o.ev === 'grave') {
    o.used = true;
    if (rnd(s) % 100 < 55) {
      var left = ART_IDS.filter(function (a) { return h.arts.indexOf(a) < 0; });
      if (left.length && rnd(s) % 3 === 0) s.msg = 'You dig up gear! ' + giveArt(s, left[rnd(s) % left.length]);
      else { s.gold += 1500; s.msg = 'You dig up a buried chest: +1500 gold.'; }
    } else {
      var t = o.t || 0.4;
      startBattle(s, [{ cid: C_CUT, count: Math.round((20 + t * 40) * diffOf(s).mon) }, { cid: C_MAGE, count: Math.max(1, Math.round((1 + t * 4) * diffOf(s).mon)) }],
                  { reward: { gold: 1000 } });
      if (s.battle) s.battle.log = 'The dead rise from the graves!';
    }
  }
}

// ── Quests + story ───────────────────────────────────────────────────────
// Main quests: find the torn map piece, free a town, defeat the Ink Lord.
// Villages hand out side quests: bring troops, or clear a nearby guard.
var STORY_TITLES = ['The Torn Map', 'The Blotted Crown', 'Ink and Ash', 'The Folded Realm'];
function setupStory(s) {
  var piece = s.objs.filter(function (o) { return o.kind === 'piece'; })[0];
  var town = s.objs.filter(function (o) { return o.kind === 'town'; })[0];
  var pz = piece ? zoneAt(s, piece.c, piece.r) : -1;
  s.story = { title: 'Chapter 1: ' + STORY_TITLES[s.seed % STORY_TITLES.length],
              text: 'The Ink Lord tore the realm\'s map and hid a piece in ' + (pz >= 0 ? s.regions[pz].name : 'the wilds') + '. Recover it, free the towns, end his reign.' };
  s.quests = [];
  if (piece) s.quests.push({ kind: 'main', id: 'piece', title: 'Find the map piece in ' + (pz >= 0 ? s.regions[pz].name : 'the wilds'), done: false, reward: { gold: 1500, pick: 1 } });
  if (town) s.quests.push({ kind: 'main', id: 'town', title: 'Free the town of ' + town.name, town: town.id, done: false, reward: { gold: 2000 } });
  s.quests.push({ kind: 'main', id: 'keep', title: 'Defeat the Ink Lord at his keep', done: false });
}
function questReward(s, q) {
  var r = q.reward || {}, out = [];
  if (r.gold) { s.gold += r.gold; out.push('+' + r.gold + ' gold'); }
  if (r.pick) { s.hero.picks = (s.hero.picks || 0) + r.pick; out.push('a skill pick'); }
  if (r.art) out.push(giveArt(s, r.art));
  if (r.troops) { armyAdd(s.army, r.troops.cid, r.troops.n); out.push(r.troops.n + ' ' + CR[r.troops.cid].name); }
  return out.join(', ');
}
function completeQuest(s, q) {
  if (q.done) return '';
  q.done = true;
  var got = questReward(s, q);
  return 'Quest done: ' + q.title + (got ? ' (' + got + ')' : '') + '.';
}
// Re-check goals that complete off-screen (a town changes hands).
function checkQuests(s) {
  var msgs = [];
  for (var i = 0; s.quests && i < s.quests.length; i++) {
    var q = s.quests[i];
    if (q.done) continue;
    if (q.id === 'town') { var t = objById(s, q.town); if (t && t.owner === 'you') msgs.push(completeQuest(s, q)); }
  }
  return msgs.join(' ');
}
function objById(s, id) { for (var i = 0; i < s.objs.length; i++) if (s.objs[i].id === id) return s.objs[i]; return null; }
function visitVillage(s, oi) {
  var v = s.objs[oi], q = v.quest;
  if (q && q.done) { s.msg = v.name + ': "Thank you, hero."'; return; }
  if (!q) {
    var t = v.t || 0.3, offer;
    var near = null, nd = 1e9;
    for (var i = 0; i < s.objs.length; i++) { var o = s.objs[i]; if (o.kind !== 'mon') continue; var d = hDist(o.c, o.r, v.c, v.r); if (d < nd && d <= 8) { nd = d; near = o; } }
    var left = ART_IDS.filter(function (a) { return s.hero.arts.indexOf(a) < 0; });
    var reward = rnd(s) % 3 === 0 && left.length ? { art: left[rnd(s) % left.length] } : { gold: 1000 + Math.round(t * 2000 / 100) * 100 };
    if (near && rnd(s) % 2) offer = { kind: 'side', id: 'clear', target: near.id, title: v.name + ': clear the ' + CR[near.army[0].cid].name + 's nearby', reward: reward };
    else { var cid = POOLS[Math.min(2, Math.floor(t * 3))][rnd(s) % 2], n = Math.max(3, Math.round(CR[cid].grow * (0.8 + t))); offer = { kind: 'side', id: 'bring', cid: cid, n: n, title: v.name + ': bring ' + n + ' ' + CR[cid].name, reward: reward }; }
    var rtxt = reward.art ? ARTS[reward.art].name : reward.gold + ' gold';
    s.pending = { title: v.name, text: '"Help us: ' + offer.title.split(': ')[1] + '." Reward: ' + rtxt + '.', icon: 'house',
                  opts: [{ label: 'Accept', act: 'quest', q: offer, v: oi }, { label: 'Not now', act: 'leave' }] };
    s.msg = 'Villagers ask for help.';
    return;
  }
  if (q.id === 'bring') {
    var have = 0; for (var a = 0; a < s.army.length; a++) if (s.army[a].cid === q.cid) have = s.army[a].count;
    if (have < q.n) { s.msg = v.name + ': "Still waiting for ' + q.n + ' ' + CR[q.cid].name + ' (you have ' + have + ')."'; return; }
    s.pending = { title: v.name, text: 'Hand over ' + q.n + ' ' + CR[q.cid].name + '?', icon: 'house', opts: [{ label: 'Give ' + q.n, act: 'deliver', v: oi }, { label: 'Later', act: 'leave' }] };
    return;
  }
  if (q.id === 'clear') {
    if (objById(s, q.target)) { s.msg = v.name + ': "The beasts are still out there."'; return; }
    s.msg = completeQuest(s, q);
  }
}

// ── Towns ────────────────────────────────────────────────────────────────
function townIncome(s) { var n = 0; for (var i = 0; i < s.objs.length; i++) if (s.objs[i].kind === 'town' && s.objs[i].owner === 'you') n += 300; return n; }
function openTownAt(s, oi) { s.recruitAt = 'town'; s.townAt = oi; s.screen = 'town'; s.msg = 'Welcome to ' + s.objs[oi].name + '.'; }


function endDay(s) {
  s.hero.mp = heroMP(s);
  s.hero.mana = manaMax(s);
  for (var hi = 0; s.heroes && hi < s.heroes.length; hi++) { s.heroes[hi].mp = heroMP(s, s.heroes[hi]); s.heroes[hi].mana = manaMax(s, s.heroes[hi]); }
  s.day++;
  var notes = [];
  var inc = income(s);
  if (inc) { s.gold += inc; notes.push('Income +' + inc + '.'); }
  if (s.day % 7 === 1) {
    s.townAvail[C_CUT] = (s.townAvail[C_CUT] || 0) + CR[C_CUT].grow;
    s.townAvail[C_ARCH] = (s.townAvail[C_ARCH] || 0) + CR[C_ARCH].grow;
    s.townAvail[C_GOLEM] = (s.townAvail[C_GOLEM] || 0) + CR[C_GOLEM].grow;
    s.denAvail += CR[C_WOLF].grow;
    for (var bi = 0; bi < BUILDS.length; bi++) if (BUILDS[bi].cid != null && s.built[BUILDS[bi].id]) s.townAvail[BUILDS[bi].cid] = (s.townAvail[BUILDS[bi].cid] || 0) + CR[BUILDS[bi].cid].grow;
    for (var tw = 0; tw < s.objs.length; tw++) {
      var T = s.objs[tw];
      if (T.kind === 'town' && T.owner === 'you') for (var di = 0; di < T.dw.length; di++) T.avail[T.dw[di]] = (T.avail[T.dw[di]] || 0) + CR[T.dw[di]].grow;
      if (T.kind === 'event' && T.ev === 'refugee') T.avail = (T.avail || 0) + Math.max(1, Math.round(CR[T.cid].grow / 2));
    }
    var nRiv = s.objs.filter(function (o) { return o.kind === 'rival'; }).length || 1;
    var rm = diffOf(s).rival / Math.sqrt(nRiv); // several rivals each grow a bit slower
    for (var ri = 0; ri < s.objs.length; ri++) if (s.objs[ri].kind === 'rival') { armyAdd(s.objs[ri].army, C_WOLF, Math.round(3 * rm)); armyAdd(s.objs[ri].army, C_ARCH, Math.round(4 * rm)); }
    notes.push('Week ' + (Math.floor((s.day - 1) / 7) + 1) + ': creatures replenished!');
  }
  s.msg = 'Day ' + s.day + '. ' + notes.join(' ');
  var rivals = s.objs.filter(function (o) { return o.kind === 'rival'; });
  for (var rj = 0; rj < rivals.length && s.screen === 'map'; rj++) {
    if (s.objs.indexOf(rivals[rj]) < 0) continue;
    var rv = rivalTurn(s, rivals[rj]);
    if (rv) s.msg = rv;
  }
  checkWin(s);
}
// Alternate wins (taking the enemy keep always wins).
function checkWin(s) {
  var qmsg = checkQuests(s);
  if (qmsg) s.msg = qmsg;
  if (s.screen !== 'map') return;
  var mode = (s.setup && s.setup.win) || 'keep';
  if (mode === 'gold' && s.gold >= GOLD_WIN) { s.screen = 'over'; s.result = 'win'; s.winWhy = 'You amassed ' + GOLD_WIN + ' gold.'; return; }
  if (mode === 'towns') {
    var towns = s.objs.filter(function (o) { return o.kind === 'town'; }), mine = towns.filter(function (o) { return o.owner === 'you'; }).length;
    if (towns.length && mine === towns.length) {
      s.townHeld = (s.townHeld || 0) + 1;
      if (s.townHeld >= TOWN_HOLD) { s.screen = 'over'; s.result = 'win'; s.winWhy = 'You held every town for a week.'; return; }
      s.msg = 'All towns are yours: hold them ' + (TOWN_HOLD - s.townHeld) + ' more days.';
    } else s.townHeld = 0;
  }
}

// ── Rival hero ───────────────────────────────────────────────────────────
// Each night the rival walks up to RIVAL_MP hexes toward the nearest loot,
// mine it doesn't own, or (after the first week) you, when you're close. Gold makes its army grow.
function rivalTurn(s, R) {
  var h = s.hero;
  var N = WCOLS * WROWS, dist = [], prev = [];
  for (var i = 0; i < N; i++) { dist.push(-1); prev.push(-1); }
  function passable(c, r) {
    if (terrainBlocked(s, c, r)) return false;
    if (c === s.home.c && r === s.home.r) return false;
    if (c === h.c && r === h.r) return true;
    if (otherHeroAt(s, c, r) >= 0) return false;
    var oi = objAt(s, c, r);
    if (oi < 0 || s.objs[oi] === R) return true;
    // neutral guards let the dark lord's rival slip past (it can't stop on them)
    return !isFighter(s.objs[oi]) || s.objs[oi].kind === 'mon';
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
  var grace = WCOLS < 24 ? 10 : 7; // small maps put rivals close: a few more quiet days
  if (s.day > grace && dist[hk] > 0 && dist[hk] <= 6 && armyHp(R.army) > armyHp(s.army) * 1.1) { best = hk; bestD = dist[hk] - 2; }
  for (var t = 0; t < s.objs.length; t++) {
    var o = s.objs[t];
    if (!(o.kind === 'gold' || o.kind === 'chest' || (o.kind === 'mine' && o.owner !== 'rival') || (o.kind === 'town' && o.owner === 'you'))) continue;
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
    var gi = objAt(s, pc, pr);
    if (gi >= 0 && s.objs[gi].kind === 'mon') { if (st >= Math.min(path.length, RIVAL_MP) - 1) break; continue; }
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
      if (L.kind === 'town' && L.owner === 'you') {
        L.owner = 'rival'; L.army = [{ cid: C_GOLEM, count: 4 + Math.floor(s.day / 4) }, { cid: C_ARCH, count: 6 + Math.floor(s.day / 3) }];
        return 'The rival hero took ' + L.name + '!';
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
function availOf(s, key, cid) { if (key === 'town') return s.objs[s.townAt].avail[cid] || 0; return key === 'den' ? s.denAvail : (s.townAvail[key] || 0); }
function setAvail(s, key, v, cid) { if (key === 'town') s.objs[s.townAt].avail[cid] = v; else if (key === 'den') s.denAvail = v; else s.townAvail[key] = v; }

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
  var avail = availOf(s, key, cid);
  var canAfford = Math.floor(s.gold / CR[cid].cost);
  var n = Math.min(want, avail, canAfford);
  if (n <= 0) { s.msg = (avail <= 0 ? 'None available.' : 'Not enough gold.'); return; }
  s.gold -= n * CR[cid].cost;
  setAvail(s, key, avail - n, cid);
  var away = typeof key === 'number' && !heroHome(s);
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

// ── Battlefield terrain + creature abilities ─────────────────────────────
// Obstacles come from the region you fight in; they block walking and give
// cover against shots. Swamp slows walkers by 1, snow blunts shots by 25%.
var ABIL = ['', 'Half damage on far shots', 'Never strikes back; takes 25% less', 'Strikes twice', 'Shots ignore cover', 'Flies; breath also hits the stack behind'];
function flies(st) { return st.cid === C_DRAGON; }
function obstAt(b, c, r) { var o = b.obst || []; for (var i = 0; i < o.length; i++) if (o[i].c === c && o[i].r === r) return o[i]; return null; }
function makeObstacles(s, b) {
  var bio = b.biome, kinds = bio === 'swamp' ? [1, 3, 3] : bio === 'desert' || bio === 'badlands' ? [2, 2, 1] : bio === 'snow' ? [2, 1, 3] : [1, 1, 2];
  var n = 4 + rnd(s) % 4, tries = 0;
  b.obst = [];
  while (b.obst.length < n && tries++ < 60) {
    var c = 2 + rnd(s) % (BCOLS - 4), r = rnd(s) % BROWS;
    if (stackAt(b, c, r) || obstAt(b, c, r)) continue;
    b.obst.push({ c: c, r: r, k: kinds[rnd(s) % kinds.length] });
  }
}
// Cells a stack can reach this turn: walkers path around stacks and
// obstacles; flyers only need an empty landing spot within range.
function reachMap(b, st) {
  var spd = spdOf(st), out = {};
  if (flies(st)) {
    for (var r = 0; r < BROWS; r++) for (var c = 0; c < BCOLS; c++)
      if (hDist(st.col, st.row, c, r) <= spd && !stackAt(b, c, r) && !obstAt(b, c, r)) out[c + ',' + r] = hDist(st.col, st.row, c, r);
    return out;
  }
  var q = [[st.col, st.row, 0]], seenC = {};
  seenC[st.col + ',' + st.row] = 1;
  while (q.length) {
    var p = q.shift();
    if (p[2] >= spd) continue;
    var nb = hNeighbors(p[0], p[1]);
    for (var k = 0; k < 6; k++) {
      var nc = nb[k][0], nr = nb[k][1], key = nc + ',' + nr;
      if (nc < 0 || nc >= BCOLS || nr < 0 || nr >= BROWS || seenC[key]) continue;
      seenC[key] = 1;
      if (stackAt(b, nc, nr) || obstAt(b, nc, nr)) continue;
      out[key] = p[2] + 1; q.push([nc, nr, p[2] + 1]);
    }
  }
  return out;
}
function cubeToOff(x, z) { return [x + ((z - (z & 1)) >> 1), z]; }
function cubeRound(x, y, z) {
  var rx = Math.round(x), ry = Math.round(y), rz = Math.round(z);
  var dx = Math.abs(rx - x), dy = Math.abs(ry - y), dz = Math.abs(rz - z);
  if (dx > dy && dx > dz) rx = -ry - rz; else if (dy > dz) ry = -rx - rz; else rz = -rx - ry;
  return [rx, ry, rz];
}
// Any obstacle on the straight line between two stacks (excluding ends)?
function coverBetween(b, a, t) {
  var A = offToCube(a.col, a.row), T = offToCube(t.col, t.row), n = hDist(a.col, a.row, t.col, t.row);
  for (var i = 1; i < n; i++) {
    var f = i / n, cr = cubeRound(A[0] + (T[0] - A[0]) * f + 1e-6, A[1] + (T[1] - A[1]) * f + 1e-6, A[2] + (T[2] - A[2]) * f - 2e-6);
    var o = cubeToOff(cr[0], cr[1]);
    if (obstAt(b, o[0], o[1])) return true;
  }
  return false;
}
// Extra multiplier for a shot (and why), shared by the strike and the preview.
function shotMods(s, atk, def) {
  var b = s.battle, m = 1, why = [];
  if (atk.side === 0 && sk(s, 'archery')) m *= 1 + 0.2 * sk(s, 'archery');
  if (atk.cid === C_ARCH && hDist(atk.col, atk.row, def.col, def.row) > 6) { m *= 0.5; why.push('far'); }
  if (atk.cid !== C_MAGE && coverBetween(b, atk, def)) { m *= 0.5; why.push('cover'); }
  if (b.biome === 'snow') { m *= 0.75; why.push('snow'); }
  return { m: m, why: why };
}
// The stack straight behind `def` as seen from `atk` (dragon breath).
function behind(b, atk, def) {
  var A = offToCube(atk.col, atk.row), D = offToCube(def.col, def.row);
  var o = cubeToOff(D[0] + (D[0] - A[0]), D[1] + (D[1] - A[1]));
  var st = stackAt(b, o[0], o[1]);
  return st && st.side === def.side ? st : null;
}

function startBattle(s, enemyArmy, onWin) {
  if (armyCount(s.army) <= 0) { s.msg = 'No army! Recruit at your keep.'; return; }
  s.battle = {
    stacks: placeSide(s.army, 0).concat(placeSide(enemyArmy, 1)),
    round: 1, queue: [], castUsed: false, casting: false, sel: -1,
    mana: s.hero.mana, onWin: onWin, xp: armyHp(enemyArmy), log: 'Battle begins!'
  };
  var B = s.battle;
  B.biome = biomeAt(s, s.hero.c, s.hero.r);
  makeObstacles(s, B);
  if (B.biome === 'swamp') for (var si = 0; si < B.stacks.length; si++) if (!flies(B.stacks[si])) B.stacks[si].slow = true;
  if (B.biome !== 'meadow') B.log = 'Battle in the ' + BIOME_NAME[B.biome] + (B.biome === 'swamp' ? ': walkers -1 speed.' : B.biome === 'snow' ? ': shots -25%.' : '.');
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
    if (spdOf(C) !== spdOf(A)) return spdOf(C) - spdOf(A);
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
  while (guard++ < 20000) {
    if (battleOver(b)) { finishBattle(s); return; }
    // a stalemate (nobody can reach anybody) ends after 60 rounds: weaker side breaks
    if (b.round > 60) { var hp0 = sideHp(b, 0), hp1 = sideHp(b, 1); for (var x = 0; x < b.stacks.length; x++) if (b.stacks[x].side === (hp0 < hp1 ? 0 : 1)) b.stacks[x].count = 0; finishBattle(s); return; }
    while (b.queue.length && b.stacks[b.queue[0]].count <= 0) b.queue.shift();
    if (b.queue.length === 0) { newRound(b); if (b.queue.length === 0) { finishBattle(s); return; } }
    var cur = b.stacks[b.queue[0]];
    if (cur.side === 1 || b.auto) { aiAct(s, cur); b.queue.shift(); continue; }
    return;
  }
}
function sideHp(b, side) { var t = 0; for (var i = 0; i < b.stacks.length; i++) if (b.stacks[i].side === side && b.stacks[i].count > 0) t += (b.stacks[i].count - 1) * CR[b.stacks[i].cid].hp + b.stacks[i].hp; return t; }
// Auto: your stacks fight with the enemy AI's logic until the battle ends.
function autoBattle(s) { var b = s.battle; if (!b) return; b.auto = true; b.casting = false; b.sheet = false; advanceBattle(s); }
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
function attOf(s, st) { return CR[st.cid].att + (st.side === 0 ? heroAtt(s) : 0); }
function defOf(s, st) { return CR[st.cid].def + (st.side === 0 ? heroDef(s) : 0) + (st.defend ? 4 : 0); }
function dmgMult(s, atk, def) {
  var a = attOf(s, atk), d = defOf(s, def);
  var mult = a >= d ? (1 + 0.05 * (a - d)) : (1 / (1 + 0.05 * (d - a)));
  return Math.min(4, Math.max(0.1, mult)) * (def.shield ? 0.5 : 1) * (def.cid === C_GOLEM ? 0.75 : 1) * (def.side === 0 ? 1 - 0.08 * sk(s, 'armorer') : 1);
}
function computeDamage(s, atk, def, extra) {
  var A = CR[atk.cid];
  return Math.max(1, Math.round(atk.count * randInt(s, A.min, A.max) * dmgMult(s, atk, def) * (extra || 1)));
}
function dmgRange(s, atk, def, extra) {
  var A = CR[atk.cid], m = dmgMult(s, atk, def) * (extra || 1);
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
function offenseMult(s, atk) { return atk.side === 0 ? 1 + 0.15 * sk(s, 'offense') : 1; }
function meleeStrike(s, atk, def) {
  var dmg = computeDamage(s, atk, def, offenseMult(s, atk));
  var kills = applyDamage(def, dmg);
  var msg = CR[atk.cid].name + ' hits ' + CR[def.cid].name + ' (-' + dmg + (kills ? ', ' + kills + ' slain' : '') + ')';
  if (flies(atk)) {
    var bh = behind(s.battle, atk, def);
    if (bh) { var bk = applyDamage(bh, dmg); msg += ', breath scorches ' + CR[bh.cid].name + (bk ? ' (' + bk + ' slain)' : ''); }
  }
  if (def.count > 0 && !def.ret && def.cid !== C_GOLEM) {
    def.ret = true;
    var rdmg = computeDamage(s, def, atk);
    var rk = applyDamage(atk, rdmg);
    msg += '. ' + CR[def.cid].name + ' strikes back (-' + rdmg + (rk ? ', ' + rk + ' slain' : '') + ')';
  } else if (def.count === 0) {
    msg = CR[atk.cid].name + ' destroys ' + CR[def.cid].name + '! (-' + dmg + ')';
  }
  if (atk.cid === C_WOLF && atk.count > 0 && def.count > 0) {
    var d2 = computeDamage(s, atk, def, offenseMult(s, atk)), k2 = applyDamage(def, d2);
    msg += '. Bites again (-' + d2 + (k2 ? ', ' + k2 + ' slain' : '') + ')';
  }
  s.battle.log = msg;
}
function shootStrike(s, atk, def) {
  atk.shots--;
  var sm = shotMods(s, atk, def);
  var dmg = computeDamage(s, atk, def, sm.m);
  var kills = applyDamage(def, dmg);
  s.battle.log = CR[atk.cid].name + ' shoots ' + CR[def.cid].name + ' (-' + dmg + (kills ? ', ' + kills + ' slain' : '') + ')' + (sm.why.length ? ' [' + sm.why.join(', ') + ']' : '');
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
function reachableEmpty(b, st, c, r, rm) {
  if (c < 0 || c >= BCOLS || r < 0 || r >= BROWS) return false;
  return (rm || reachMap(b, st))[c + ',' + r] != null;
}
// Best empty hex adjacent to target reachable by st; null if none.
function stepToAdjacent(b, st, target) {
  if (hAdjacent(st.col, st.row, target.col, target.row)) return { c: st.col, r: st.row };
  var best = null, bestD = 1e9, rm = reachMap(b, st);
  var nb = hNeighbors(target.col, target.row);
  for (var i = 0; i < nb.length; i++) {
    var c = nb[i][0], r = nb[i][1];
    if (!reachableEmpty(b, st, c, r, rm)) continue;
    var d = rm[c + ',' + r];
    if (d < bestD) { bestD = d; best = { c: c, r: r }; }
  }
  return best;
}
// Attack forecast shown on the first tap of an enemy stack.
function previewText(s, cur, target) {
  var b = s.battle, ranged = canShoot(b, cur);
  if (!ranged && !stepToAdjacent(b, cur, target)) return CR[target.cid].name + ' is out of reach.';
  var sm = ranged ? shotMods(s, cur, target) : { m: 1, why: [] };
  var d = dmgRange(s, cur, target, sm.m), k0 = killsFor(target, d[0]), k1 = killsFor(target, d[1]);
  var t = (ranged ? 'Shoot ' : 'Attack ') + CR[target.cid].name + ' x' + target.count + ': ' + d[0] + '-' + d[1] +
    ' dmg, kills ' + (k0 === k1 ? k0 : k0 + '-' + k1) + (sm.why.length ? ' (' + sm.why.join(', ') + ')' : '') + '.';
  if (!ranged && cur.cid === C_WOLF) t += ' Bites twice.';
  if (!ranged && !target.ret && target.cid !== C_GOLEM && k1 < target.count) t += ' It strikes back.';
  return t + (ABIL[target.cid] ? ' ' + CR[target.cid].name + ': ' + ABIL[target.cid].toLowerCase() + '.' : '') + ' Tap again to go.';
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
function spdOf(st) { return CR[st.cid].spd + (st.haste ? 3 : 0) - (st.slow ? 1 : 0); }
// Cast the readied spell b.casting on stack st. Casting doesn't use up the
// active stack's turn; one spell per round.
function castSpell(s, st) {
  var b = s.battle, id = b.casting, sp = SPELLS[id];
  if (!sp) { b.casting = false; return; }
  var foe = st.side === 1;
  if (sp.target === 'foe' && !foe) { b.log = 'Pick an enemy stack.'; return; }
  if (sp.target === 'ally' && foe) { b.log = 'Pick one of your stacks.'; return; }
  b.mana -= sp.cost; b.castUsed = true; b.casting = false;
  if (id === 'bolt') {
    var dmg = boltDamage(s), k = applyDamage(st, dmg);
    b.log = 'Lightning strikes ' + CR[st.cid].name + '! (-' + dmg + (k ? ', ' + k + ' slain' : '') + ')';
  } else if (id === 'meteor') {
    var md = meteorDamage(s), hit = 0, slain = 0, nb = hNeighbors(st.col, st.row);
    var targets = [st];
    for (var i = 0; i < 6; i++) { var o = stackAt(b, nb[i][0], nb[i][1]); if (o && o.side === 1) targets.push(o); }
    for (var j = 0; j < targets.length; j++) { slain += applyDamage(targets[j], md); hit++; }
    b.log = 'Meteor! ' + hit + ' stack' + (hit > 1 ? 's' : '') + ' hit for ' + md + (slain ? ', ' + slain + ' slain' : '') + '.';
  } else if (id === 'shield') { st.shield = true; b.log = CR[st.cid].name + ' is shielded: half damage this battle.'; }
  else if (id === 'haste') { st.haste = true; b.log = CR[st.cid].name + ' is hasted: +3 speed this battle.'; }
  advanceBattle(s);
}
function battleSpells(s) {
  var o = [], k = s.hero.spells || ['bolt'];
  for (var i = 0; i < k.length; i++) if (SPELLS[k[i]].target !== 'map') o.push(k[i]);
  return o;
}
function drawSpellSheet(ctx, env, s, L) {
  var b = s.battle, list = battleSpells(s), W = env.w;
  var rowH = Math.max(56, FONT.body + FONT.small + 22), top = L.stripY, x = PAD, w = W - PAD * 2;
  var h = (list.length + 1) * (rowH + GAP) + GAP + FONT.body;
  ctx.setColor('#000000'); ctx.fillRect(x + 5, top + 5, w, h);
  ctx.setColor('#FFFFFF'); ctx.fillRect(x, top, w, h);
  ctx.setColor('#000000'); ctx.setLineWidth(3); ctx.strokeRect(x, top, w, h); ctx.setLineWidth(1);
  env.hitZone(x, top, w, h, 'sp_none');
  ctx.setFont(FONT.body, 'bold'); ctx.fillText('Spellbook   mana ' + b.mana, x + GAP * 2, top + GAP);
  var y = top + FONT.body + GAP * 2;
  for (var i = 0; i < list.length; i++) {
    var id = list[i], sp = SPELLS[id], ok = !b.castUsed && b.mana >= sp.cost;
    var ry = y + i * (rowH + GAP);
    ctx.setColor('#000000'); ctx.setLineWidth(ok ? 2 : 1); ctx.strokeRect(x + GAP, ry, w - GAP * 2, rowH); ctx.setLineWidth(1);
    art.drawStatIcon(ctx, 'mana', x + GAP * 3, ry + (rowH - FONT.body * 1.4) / 2, FONT.body * 1.4);
    var tx = x + GAP * 5 + FONT.body * 1.4;
    ctx.setFont(FONT.body, 'bold'); ctx.fillText(sp.name, tx, ry + 8);
    ctx.setFont(FONT.small); ctx.fillText(truncateText(ctx, spellDesc(s, id), w - (tx - x) - 60), tx, ry + 12 + FONT.body);
    ctx.setFont(FONT.body, 'bold'); rightText(ctx, String(sp.cost), ry + (rowH - FONT.body) / 2, x + w - GAP * 3);
    if (ok) env.hitZone(x + GAP, ry, w - GAP * 2, rowH, 'sp:' + id);
  }
  drawButton(ctx, env, 'Close', x + GAP, y + list.length * (rowH + GAP), w - GAP * 2, rowH, 'sp_close', { size: FONT.body });
}

// ── Enemy AI ──────────────────────────────────────────────────────────
function aiAct(s, cur) {
  var b = s.battle;
  var foes = aliveStacks(b, 1 - cur.side);
  if (foes.length === 0) return;
  if (canShoot(b, cur)) { shootStrike(s, cur, nearestFoe(cur, foes)); return; }
  var target = nearestFoe(cur, foes);
  var spot = stepToAdjacent(b, cur, target);
  if (spot) { cur.col = spot.c; cur.row = spot.r; meleeStrike(s, cur, target); return; }
  // can't reach — greedily hop toward target across hex neighbors, up to spd.
  var rm = reachMap(b, cur), pc = cur.col, pr = cur.row, moved = false, bd = hDist(pc, pr, target.col, target.row);
  for (var key in rm) {
    var kc = +key.split(',')[0], kr = +key.split(',')[1], d = hDist(kc, kr, target.col, target.row);
    if (d < bd || (d === bd && moved && rm[key] < rm[pc + ',' + pr])) { bd = d; pc = kc; pr = kr; moved = true; }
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
  s.hero.mana = b.mana;
  if (!won) {
    s.battle = null;
    if (s.heroes && s.heroes.length) {
      var fallen = s.hero.name, nx = s.heroes.shift();
      s.army = nx.army || []; delete nx.army; s.hero = nx; s.route = null; s.needFollow = true;
      s.screen = 'map'; s.msg = fallen + ' has fallen. ' + nx.name + ' takes command.';
      return;
    }
    s.screen = 'over'; s.result = 'lose'; return;
  }
  var newArmy = [];
  for (var i = 0; i < b.stacks.length; i++) {
    var st = b.stacks[i];
    if (st.side === 0 && st.count > 0) armyAdd(newArmy, st.cid, st.count);
  }
  s.army = newArmy;
  var w = b.onWin || {};
  if (w.moveTo) {
    s.hero.c = w.moveTo.c; s.hero.r = w.moveTo.r; s.hero.mp = Math.max(0, s.hero.mp - 1);
    reveal(s, s.hero.c, s.hero.r, sightOf(s));
    s.needFollow = true;
  }
  var captured = w.captureTown != null && w.captureTown >= 0 ? s.objs[w.captureTown] : null;
  if (captured) { captured.owner = 'you'; captured.army = []; }
  if (w.removeObj != null && w.removeObj >= 0 && w.removeObj < s.objs.length) s.objs.splice(w.removeObj, 1);
  var got = 0;
  if (w.reward) got = (w.reward.gold || 0) + (w.reward.chest ? 1000 : 0);
  s.gold += got;
  var lv = gainXp(s, b.xp || 0) + (captured ? ' ' + captured.name + ' is yours!' : '');
  if (w.reward && w.reward.art) lv += ' ' + giveArt(s, w.reward.art);
  s.battle = null;
  if (w.winGame) { var kq = (s.quests || []).filter(function (q) { return q.id === 'keep'; })[0]; if (kq) kq.done = true; s.screen = 'over'; s.result = 'win'; return; }
  s.screen = 'map';
  var qm = checkQuests(s);
  if (qm) lv += ' ' + qm;
  var head = "Victory! " + (got ? "+" + got + " gold. " : "") + "+" + (b.xp || 0) + " xp." + lv;
  s.msg = "";
  if (w.moveTo && objAt(s, s.hero.c, s.hero.r) >= 0) resolveTile(s, s.hero.c, s.hero.r);
  s.msg = head + (s.msg ? " " + s.msg : "");
  offerSkill(s);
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
  var L = prepareMap(env, s, y);
  env.hitZone(0, L.top, W, L.h, 'mgrid');
  ctx.clip(0, L.top, W, L.h);
  drawMapGround(ctx, env, s, W, L);
  var hp = cellXY(L, s, s.hero.c, s.hero.r, _pan ? _pan.dx : 0, _pan ? _pan.dy : 0);
  drawHeroAt(ctx, s, hp.x, hp.y, L);
  drawMapMarks(ctx, env, s, L);
  ctx.unclip();
  drawMapBar(ctx, env, s, W, L);
}

// Map geometry under a header ending at y, with the camera kept on it.
function prepareMap(env, s, y) {
  s.mapHdrY = y;
  var L = mapLayout(env, y);
  if (s.needFollow) { followHero(s, L); s.needFollow = false; }
  clampCam(s, L);
  return L;
}

// Terrain, landmarks, roads, grid, shores, keeps, objects and region names:
// the map under the hero.
function drawMapGround(ctx, env, s, W, L) {
  var hw = L.hexW, hh = L.hexH, sz = Math.min(hw, hh);
  var pdx = _pan ? _pan.dx : 0, pdy = _pan ? _pan.dy : 0;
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
  var decoAt = {};
  for (var dz = 0; s.deco && dz < s.deco.length; dz++) decoAt[s.deco[dz][0]] = 1;
  function wet(c, r) { var v = idx(c, r); return s.map[v] === WATER || s.road[v] === BRIDGE; }
  // past the world's edge: the same hatch as fog, so the view never shows bare paper
  for (var er = r0; er <= r1; er++) for (var ec = c0; ec <= c1; ec++) {
    if (inWorld(ec, er)) continue;
    var ep = cellXY(L, s, ec, er, pdx, pdy);
    if (ep.x > W || ep.x + hw < 0 || ep.y > L.top + L.h || ep.y + hh < L.top) continue;
    drawFog(ctx, hexPtsWH(ep.x, ep.y, hw, hh), ep.x, ep.y, hw, hh, fogSp);
  }
  // ground
  each(function (c, r, x, ty) {
    var poly = hexPtsWH(x, ty, hw, hh), v = idx(c, r);
    if (!seen(s, c, r)) { drawFog(ctx, poly, x, ty, hw, hh, fogSp); return; }
    var t = s.map[v];
    if (s.road[v] === BRIDGE) t = WATER;
    var bio = biomeAt(s, c, r);
    if (t) art.drawBiomeTerrain(ctx, bio, t, x, ty, hw, hh, poly, c, r);
    else if (!s.road[v] && objAt(s, c, r) < 0 && !decoAt[v]) art.drawGround(ctx, bio, x, ty, hw, hh, c, r);
  });
  // landmarks
  for (var di = 0; s.deco && di < s.deco.length; di++) {
    var dv = s.deco[di][0], dc = dv % WCOLS, dr = Math.floor(dv / WCOLS);
    if (!seen(s, dc, dr) || objAt(s, dc, dr) >= 0) continue;
    var dp = cellXY(L, s, dc, dr, pdx, pdy);
    if (dp.x > W || dp.x + hw < 0 || dp.y > L.top + L.h || dp.y + hh < L.top) continue;
    art.drawLandmark(ctx, DECO_KINDS[s.deco[di][1]], dp.x + hw / 2, dp.y + hh / 2, sz * 0.8);
  }
  // roads
  each(function (c, r, x, ty) { if (seen(s, c, r) && s.road[idx(c, r)]) drawRoadCell(ctx, L, s, c, r, x, ty, pdx, pdy); });
  // grid
  ctx.setColor('#000000');
  each(function (c, r, x, ty) { if (seen(s, c, r) && !wet(c, r)) strokeHexWH(ctx, x, ty, hw, hh, 1); });
  // shores: bold edge wherever water touches land (EDGE_NB maps hex edge -> neighbour)
  var lwS = Math.max(3, Math.round(hh / 16));
  each(function (c, r, x, ty) {
    if (!seen(s, c, r) || !wet(c, r)) return;
    var P = hexPtsWH(x, ty, hw, hh), nb = hNeighbors(c, r);
    ctx.setLineWidth(lwS);
    for (var e = 0; e < 6; e++) {
      var n = nb[EDGE_NB[e]];
      if (!inWorld(n[0], n[1]) || wet(n[0], n[1])) continue;
      var j = (e + 1) % 6;
      ctx.drawLine(P[e * 2], P[e * 2 + 1], P[j * 2], P[j * 2 + 1]);
    }
    ctx.setLineWidth(1);
  });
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
    else if (o.kind === 'town') {
      art.drawKeep(ctx, cx, cy - sz * 0.04, sz * 0.86, o.owner === 'rival');
      if (o.owner === 'you') { ctx.setColor('#000000'); strokeHexWH(ctx, op.x + 3, op.y + 3, hw - 6, hh - 6, 3); }
      else if (!o.owner) badge(ctx, op.x + hw * 0.74, op.y + hh * 0.6, armyCount(o.army), false);
    }
    else if (o.kind === 'piece') art.drawScroll(ctx, cx, cy, sz * 0.8);
    else if (o.kind === 'event') {
      art.drawLandmark(ctx, EVENTS[o.ev], cx, cy, sz * 0.8);
      if (o.ev === 'village') badge(ctx, op.x + hw * 0.74, op.y + hh * 0.6, !o.quest ? '!' : (o.quest.done ? '✓' : '?'), !o.quest);
      if (o.used && o.ev !== 'fountain' && o.ev !== 'refugee' && o.ev !== 'merchant') badge(ctx, op.x + hw * 0.74, op.y + hh * 0.6, '✓', false);
    }
  }
  // region names over their centres
  for (var rg = 0; s.regions && rg < s.regions.length; rg++) {
    var RG = s.regions[rg];
    var lc = RG.lc != null ? RG.lc : RG.c, lr = RG.lr != null ? RG.lr : RG.r;
    if (!seen(s, lc, lr)) continue;
    var bp = cellXY(L, s, lc, lr, pdx, pdy);
    if (bp.x + hw < -W / 2 || bp.x > W * 1.5 || bp.y > L.top + L.h || bp.y + hh < L.top) continue;
    art.drawBanner(ctx, RG.name, bp.x + hw / 2, bp.y + hh / 2, FONT.small);
  }
  // your other heroes: smaller, on a white plate, with an initial
  for (var oh2 = 0; s.heroes && oh2 < s.heroes.length; oh2++) {
    var OH = s.heroes[oh2], ohp = cellXY(L, s, OH.c, OH.r, pdx, pdy);
    ctx.setColor('#FFFFFF'); ctx.fillPolygon(hexPtsWH(ohp.x + 3, ohp.y + 3, hw - 6, hh - 6));
    ctx.setColor('#000000'); strokeHexWH(ctx, ohp.x + 3, ohp.y + 3, hw - 6, hh - 6, 1);
    art.drawHero(ctx, ohp.x + hw / 2, ohp.y + hh / 2, sz * 0.62);
    badge(ctx, ohp.x + hw * 0.74, ohp.y + hh * 0.58, OH.name.charAt(0), false);
  }
}

// Does the hero stand on a white plate (so it reads over a keep, mine or road)?
function heroPlate(s) {
  var h = s.hero, hk = s.home;
  return objAt(s, h.c, h.r) >= 0 || (h.c === hk.c && h.r === hk.r) || !!s.road[idx(h.c, h.r)];
}

// The hero in the hex whose box is at (x, y).
function drawHeroAt(ctx, s, x, y, L) {
  var hw = L.hexW, hh = L.hexH, sz = Math.min(hw, hh);
  if (heroPlate(s)) { ctx.setColor('#FFFFFF'); ctx.fillPolygon(hexPtsWH(x + 3, y + 3, hw - 6, hh - 6)); }
  art.drawHero(ctx, x + hw / 2, y + hh / 2, sz * 0.8);
}

// Over the hero: the hexes it can step to, a planned route, a pending choice.
function drawMapMarks(ctx, env, s, L) {
  var h = s.hero, hw = L.hexW, hh = L.hexH, sz = Math.min(hw, hh);
  if (h.mp > 0 && !_pan) {
    var nb = hNeighbors(h.c, h.r);
    ctx.setColor('#000000');
    for (var k = 0; k < 6; k++) {
      if (terrainBlocked(s, nb[k][0], nb[k][1])) continue;
      var np = cellXY(L, s, nb[k][0], nb[k][1]);
      strokeHexWH(ctx, np.x, np.y, hw, hh, 3);
    }
  }
  if (s.route && !_pan) { // route: today = dots, later days = rings, flag at the end
    var R = s.route, dr = Math.max(4, Math.round(sz * 0.1));
    for (var ri = 0; ri < R.path.length; ri++) {
      var rc = R.path[ri] % WCOLS, rr = Math.floor(R.path[ri] / WCOLS), rp = cellXY(L, s, rc, rr);
      var rx = rp.x + hw / 2, ry = rp.y + hh / 2;
      ctx.setColor('#FFFFFF'); ctx.fillCircle(rx, ry, dr + 2); ctx.setColor('#000000');
      if (ri < h.mp) ctx.fillCircle(rx, ry, dr);
      else { ctx.setLineWidth(2); ctx.drawCircle(rx, ry, dr); ctx.setLineWidth(1); }
    }
    var fp = cellXY(L, s, R.c, R.r);
    strokeHexWH(ctx, fp.x + 2, fp.y + 2, hw - 4, hh - 4, 4);
  }
  if (s.pending && s.pending.opts) drawChoice(ctx, env, s, L);
}

// Under the map: the rule, the message line and the day's buttons.
function drawMapBar(ctx, env, s, W, L) {
  ctx.setColor('#000000'); ctx.fillRect(0, L.top + L.h, W, RULE);

  ctx.setFont(FONT.small);
  ctx.fillText(truncateText(ctx, s.msg || '', W - PAD * 2), PAD, L.msgY);
  var bw = Math.floor((W - PAD * 2 - GAP * 3) / 4), bx = PAD;
  drawButton(ctx, env, 'End day', bx, L.barY, bw, barH(), 'endday', { filled: true, size: FONT.body }); bx += bw + GAP;
  drawButton(ctx, env, 'Keep', bx, L.barY, bw, barH(), 'entertown', { size: FONT.body }); bx += bw + GAP;
  drawButton(ctx, env, s.heroes && s.heroes.length ? 'Next' : 'Hero', bx, L.barY, bw, barH(), 'findhero', { size: FONT.body }); bx += bw + GAP;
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
      else if (o.kind === 'town') { ctx.setLineWidth(2); ctx.strokeRect(x - sz * 0.42, y2 - sz * 0.42, sz * 0.84, sz * 0.84); ctx.setLineWidth(1); if (o.owner !== 'you') ctx.fillRect(x - sz * 0.22, y2 - sz * 0.22, sz * 0.44, sz * 0.44); }
      else if (o.kind === 'event') { ctx.fillPolygon([x, y2 - sz * 0.32, x + sz * 0.3, y2, x, y2 + sz * 0.32, x - sz * 0.3, y2]); }
      else if (o.kind === 'mine') { ctx.fillPolygon([x - sz * 0.36, y2 + sz * 0.28, x, y2 - sz * 0.3, x + sz * 0.36, y2 + sz * 0.28]); if (o.owner === 'you') { ctx.setColor('#FFFFFF'); ctx.fillCircle(x, y2 + sz * 0.06, sz * 0.1); ctx.setColor('#000000'); } }
      else ctx.fillCircle(x, y2, Math.max(2, sz * 0.14));
    });
  }
  for (var rg = 0; s.regions && rg < s.regions.length; rg++) {
    var RG = s.regions[rg];
    var wlc = RG.lc != null ? RG.lc : RG.c, wlr = RG.lr != null ? RG.lr : RG.r;
    if (!seen(s, wlc, wlr)) continue;
    var rt = topLeft(L, wlc, wlr);
    art.drawBanner(ctx, RG.name, rt.x + hw / 2, rt.y + hh / 2, Math.max(12, FONT.small - 2));
  }
  var h = s.hero, ht = topLeft(L, h.c, h.r);
  ctx.fillCircle(ht.x + hw / 2, ht.y + hh / 2, sz * 0.6);
  ctx.setColor('#FFFFFF'); ctx.fillCircle(ht.x + hw / 2, ht.y + hh / 2, sz * 0.3); ctx.setColor('#000000');
  // camera frame
  var ML = mapL(env, s);
  if (s.needFollow) { followHero(s, ML); s.needFollow = false; }
  clampCam(s, ML);
  var a = topLeft(L, s.cam.c, s.cam.r);
  ctx.setLineWidth(3); ctx.strokeRect(a.x, a.y, ML.visC * hw + hw / 2, (ML.visR - 1) * L.vrow + hh); ctx.setLineWidth(1);
  ctx.setFont(FONT.small);
  var bw = Math.floor((W - PAD * 2 - GAP) / 2);
  drawButton(ctx, env, 'Back to map', PAD, L.barY, bw, barH(), 'tomap', { filled: true, size: FONT.body });
  drawButton(ctx, env, 'New game', PAD + bw + GAP, L.barY, bw, barH(), 'newgame', { size: FONT.body });
}

// ── Town / keep screen: Recruit | Build | Hero tabs (a den only recruits) ──
function framedCreature(ctx, cid, x, y, s, count) {
  ctx.setColor('#000000'); ctx.setLineWidth(2); ctx.strokeRect(x, y, s, s); ctx.setLineWidth(1);
  art.drawCreature(ctx, cid, x + s / 2, y + s / 2 - (count != null ? s * 0.08 : 0), s * 0.74, { style: STYLE });
  if (count != null) badge(ctx, x + s / 2, y + s - FONT.small - 6, count, false);
}
var TOWN_TABS = ['recruit', 'build', 'hero', 'quests'];
function townFrame(env) {
  var H = env.h;
  var barY = H - uiFooterBottomPad(env) - barH();
  return { barY: barY, msgY: barY - FONT.small - 8 };
}
function drawTownScreen(ctx, env, s, W, H) {
  var den = s.recruitAt === 'den' || s.recruitAt === 'town', h = s.hero, inc = income(s);
  var y = statHeader(ctx, env, 'Paper Heroes', [{ icon: 'gold', text: s.gold + (inc ? '+' + inc : '') },
    { icon: 'level', text: h.level }, { icon: 'mana', text: h.mana }, { icon: 'army', text: armyCount(s.army) }]);
  var F = townFrame(env), tab = den ? 'recruit' : (s.townTab || 'recruit');
  ctx.setColor('#000000');
  if (den) {
    ctx.setFont(FONT.body, 'bold'); ctx.fillText(s.recruitAt === 'town' ? s.objs[s.townAt].name : 'Wolf den', PAD, y + 4);
    y += FONT.body + GAP * 2;
  } else {
    var th = Math.max(44, FONT.body + 22);
    drawSegmented(ctx, env, ['Recruit', 'Build', 'Hero', 'Quests'], PAD, y + 2, W - PAD * 2, th, TOWN_TABS.indexOf(tab), 'ttab_', { size: FONT.body });
    y += th + GAP * 2;
  }
  if (tab === 'build') drawBuildTab(ctx, env, s, y, F);
  else if (tab === 'hero') drawHeroTab(ctx, env, s, y, F);
  else if (tab === 'quests') drawQuestTab(ctx, env, s, y, F);
  else drawRecruitTab(ctx, env, s, y, F, den);
  drawButton(ctx, env, 'Leave', PAD, F.barY, W - PAD * 2, barH(), 'townback', { filled: true, size: FONT.body });
  ctx.setFont(FONT.small); ctx.setColor('#000000');
  ctx.fillText(truncateText(ctx, s.msg || '', W - PAD * 2), PAD, F.msgY);
}
function recruitList(s) {
  if (s.recruitAt === 'den') return [{ cid: C_WOLF, availKey: 'den' }];
  if (s.recruitAt === 'town') return s.objs[s.townAt].dw.map(function (cid) { return { cid: cid, availKey: 'town' }; });
  var L = [{ cid: C_CUT, availKey: C_CUT }, { cid: C_ARCH, availKey: C_ARCH }, { cid: C_GOLEM, availKey: C_GOLEM }];
  for (var i = 0; i < BUILDS.length; i++) if (BUILDS[i].cid != null && s.built[BUILDS[i].id]) L.push({ cid: BUILDS[i].cid, availKey: BUILDS[i].cid });
  return L;
}
// A boxed row: icon square on the left, two text lines, up to two buttons.
function drawRow(ctx, env, x, y, w, rh, icon, title, l1, l2, btns) {
  ctx.setColor('#000000'); ctx.setLineWidth(uiLine(env, 2)); ctx.strokeRect(x, y, w, rh); ctx.setLineWidth(1);
  var ps = rh - 12;
  icon(x + 6, y + 6, ps);
  var bw = Math.max(68, Math.floor(env.w * 0.12)), bh = Math.max(40, Math.min(rh - 12, barH()));
  var bx = x + w - 8 - (bw + GAP) * btns.length + GAP, tx = x + ps + 18, tw = bx - tx - 4;
  ctx.setColor('#000000'); ctx.setFont(FONT.body, 'bold');
  var small = rh < FONT.body + FONT.small * 2 + 20;
  ctx.fillText(truncateText(ctx, title, tw), tx, y + (small ? 4 : 10));
  ctx.setFont(FONT.small);
  ctx.fillText(truncateText(ctx, l1, tw), tx, y + (small ? 6 : 14) + FONT.body);
  if (l2 && !small) ctx.fillText(truncateText(ctx, l2, tw), tx, y + 16 + FONT.body + FONT.small);
  for (var i = 0; i < btns.length; i++)
    drawButton(ctx, env, btns[i].label, bx + i * (bw + GAP), y + (rh - bh) / 2, bw, bh, btns[i].id, { compact: true, ghost: !!btns[i].ghost });
}
function drawRecruitTab(ctx, env, s, y, F, den) {
  var W = env.w, list = recruitList(s);
  var away = !den && !heroHome(s), shown = away ? (s.garrison || []) : s.army;
  var foot = FONT.body + GAP * 2;
  var rh = Math.min(Math.max(84, FONT.body + FONT.small * 2 + 30), Math.floor((F.msgY - GAP - foot - y) / list.length) - GAP);
  rh = Math.max(56, rh);
  for (var i = 0; i < list.length; i++) {
    var it = list[i], C = CR[it.cid], avail = availOf(s, it.availKey, it.cid);
    (function (cid) {
      drawRow(ctx, env, PAD, y + i * (rh + GAP), W - PAD * 2, rh, function (x, yy, ps) { framedCreature(ctx, cid, x, yy, ps, null); },
        C.name, C.cost + 'g each   ' + avail + ' ready',
        'A' + C.att + ' D' + C.def + ' HP' + C.hp + ' Dmg' + C.min + '-' + C.max + (C.shots ? ' Ranged' : '') + (ABIL[it.cid] ? '. ' + ABIL[it.cid] : ''),
        [{ label: '+1', id: 'rec1:' + cid + ':' + it.availKey }, { label: 'Max', id: 'recmax:' + cid + ':' + it.availKey }]);
    })(it.cid);
  }
  var ay = y + list.length * (rh + GAP) + GAP;
  var parts = [];
  for (var q = 0; q < shown.length; q++) parts.push(shown[q].count + ' ' + CR[shown[q].cid].name);
  ctx.setColor('#000000'); ctx.setFont(FONT.small);
  ctx.fillText(truncateText(ctx, (away ? 'Garrison: ' : 'Army: ') + (parts.join(', ') || 'empty'), W - PAD * 2), PAD, ay);
}
function drawBuildTab(ctx, env, s, y, F) {
  var W = env.w, n = BUILDS.length;
  var rh = Math.max(56, Math.min(Math.max(84, FONT.body + FONT.small * 2 + 30), Math.floor((F.msgY - GAP * 2 - FONT.small - y) / n) - GAP));
  for (var i = 0; i < n; i++) {
    var B = BUILDS[i], done = !!s.built[B.id], locked = B.needs && !s.built[B.needs];
    var today = s.builtDay === s.day;
    (function (B) {
      drawRow(ctx, env, PAD, y + i * (rh + GAP), W - PAD * 2, rh, function (x, yy, ps) {
        ctx.setColor('#000000'); ctx.setLineWidth(2); ctx.strokeRect(x, yy, ps, ps); ctx.setLineWidth(1);
        if (B.cid != null) art.drawCreature(ctx, B.cid, x + ps / 2, yy + ps / 2, ps * 0.74, { style: STYLE });
        else art.drawCoins(ctx, x + ps / 2, yy + ps / 2, ps * 0.8);
      }, B.name, B.desc, done ? 'Built' : B.cost + ' gold',
        [done ? { label: 'Built', id: 'noop', ghost: true }
              : { label: 'Build', id: 'build:' + B.id, ghost: locked || today || s.gold < B.cost }]);
    })(B);
  }
  ctx.setColor('#000000'); ctx.setFont(FONT.small);
  ctx.fillText(s.builtDay === s.day ? 'Built today. One building a day.' : 'One building a day.', PAD, y + n * (rh + GAP) + GAP);
}
function drawHeroTab(ctx, env, s, y, F) {
  var W = env.w, h = s.hero;
  // hero chips: tap one to lead with it; hire while there is room
  var chips = [h].concat(s.heroes || []), cn = Math.min(MAX_HEROES, chips.length + (chips.length < MAX_HEROES ? 1 : 0));
  var cw = Math.floor((W - PAD * 2 - GAP * (cn - 1)) / cn), ch = Math.max(44, FONT.small + 26);
  for (var ci = 0; ci < cn; ci++) {
    var cx0 = PAD + ci * (cw + GAP);
    if (ci < chips.length) drawButton(ctx, env, chips[ci].name + ' Lv' + chips[ci].level, cx0, y, cw, ch, ci ? 'hsw:' + (ci - 1) : 'hsw_self', { filled: ci === 0, compact: true });
    else drawButton(ctx, env, 'Hire ' + HIRE_COST + 'g', cx0, y, cw, ch, 'hire', { ghost: s.gold < HIRE_COST, compact: true });
  }
  y += ch + GAP * 2;
  var hs = Math.max(64, FONT.body * 2 + FONT.small + 24);
  ctx.setColor('#000000'); ctx.setLineWidth(2); ctx.strokeRect(PAD, y, hs, hs); ctx.setLineWidth(1);
  art.drawHero(ctx, PAD + hs / 2, y + hs / 2, hs * 0.8);
  var hx = PAD + hs + 14;
  ctx.setFont(FONT.body, 'bold'); ctx.fillText(h.name + '  Lv ' + h.level, hx, y + 2);
  ctx.setFont(FONT.small);
  ctx.fillText('XP ' + h.xp + ' / ' + xpFor(h.level + 1) + '   Moves ' + heroMP(s) + '/day', hx, y + FONT.body + 8);
  ctx.fillText('Att +' + heroAtt(s) + '  Def +' + heroDef(s) + '  Mana ' + h.mana + '/' + manaMax(s), hx, y + FONT.body + FONT.small + 14);
  var xw = W - PAD - hx, xy = y + hs - 12, lo = xpFor(h.level), hi = xpFor(h.level + 1);
  var f = Math.max(0, Math.min(1, (h.xp - lo) / Math.max(1, hi - lo)));
  ctx.setLineWidth(2); ctx.strokeRect(hx, xy, xw, 12); ctx.setLineWidth(1); ctx.fillRect(hx, xy, Math.round(xw * f), 12);
  y += hs + GAP * 2;
  // artifacts: one slot per artifact in the world
  ctx.setFont(FONT.body, 'bold'); ctx.fillText('Gear', PAD, y); y += FONT.body + GAP;
  var n = ART_IDS.length, as = Math.min(Math.floor((W - PAD * 2 - GAP * (n - 1)) / n), 84);
  for (var i = 0; i < n; i++) {
    var id = ART_IDS[i], ax = PAD + i * (as + GAP), has = h.arts.indexOf(id) >= 0;
    ctx.setColor('#000000'); ctx.setLineWidth(has ? 2 : 1); ctx.strokeRect(ax, y, as, as); ctx.setLineWidth(1);
    if (has) art.drawArtifact(ctx, id, ax + as * 0.1, y + as * 0.1, as * 0.8);
    else { ctx.setFont(FONT.small); var qm = ctx.measureText('?'); ctx.fillText('?', ax + (as - qm.width) / 2, y + (as - qm.height) / 2); }
  }
  y += as + 4;
  ctx.setFont(FONT.small);
  var names = [];
  for (var j = 0; j < h.arts.length; j++) names.push(ARTS[h.arts[j]].name + ' (' + ARTS[h.arts[j]].desc + ')');
  var gl = wrapLines(ctx, names.length ? names.join(', ') : 'Find gear in chests and on far guardians.', W - PAD * 2, 1);
  for (var g = 0; g < gl.length; g++) ctx.fillText(gl[g], PAD, y + g * (FONT.small + 4));
  y += gl.length * (FONT.small + 4) + GAP * 2;
  // spells
  ctx.setFont(FONT.body, 'bold'); ctx.fillText('Spells', PAD, y); y += FONT.body + GAP;
  ctx.setFont(FONT.small);
  var sn = [];
  for (var k = 0; k < h.spells.length; k++) sn.push(SPELLS[h.spells[k]].name + ' ' + SPELLS[h.spells[k]].cost);
  ctx.fillText(truncateText(ctx, sn.join('  ·  '), W - PAD * 2), PAD, y);
  y += FONT.small + GAP;
  var kn = [];
  for (var kk = 0; kk < SKILL_IDS.length; kk++) if (sk(s, SKILL_IDS[kk])) kn.push(SKILLS[SKILL_IDS[kk]].name + ' ' + ROMAN[sk(s, SKILL_IDS[kk])]);
  ctx.fillText(truncateText(ctx, 'Skills: ' + (kn.join(' · ') || 'none yet (pick one each level)'), W - PAD * 2), PAD, y);
  y += FONT.small + GAP * 2;
  if (h.spells.indexOf('portal') >= 0 && !heroHome(s)) {
    var ok = h.mana >= SPELLS.portal.cost;
    drawButton(ctx, env, 'Town portal (' + SPELLS.portal.cost + ' mana): hero home', PAD, y, W - PAD * 2, barH(), 'portal', { ghost: !ok, size: FONT.body });
    y += barH() + GAP;
  }
  // army / garrison
  var away = !heroHome(s), shown = away ? (s.garrison || []) : s.army;
  ctx.setFont(FONT.body, 'bold'); ctx.fillText(away ? 'Garrison' : 'Army', PAD, y);
  if (away) { ctx.setFont(FONT.small); rightText(ctx, 'Hero away with ' + armyCount(s.army), y + 4, W - PAD); }
  y += FONT.body + GAP;
  var ts = Math.min(Math.floor((W - PAD * 2 - GAP * 5) / 6), F.msgY - y - GAP);
  if (!shown.length) { ctx.setFont(FONT.small); ctx.fillText('(empty)', PAD, y); }
  else if (ts >= 36) for (var a = 0; a < shown.length && a < 6; a++) framedCreature(ctx, shown[a].cid, PAD + a * (ts + GAP), y, ts, shown[a].count);
  else {
    var parts = [];
    for (var q = 0; q < shown.length; q++) parts.push(shown[q].count + ' ' + CR[shown[q].cid].name);
    ctx.setFont(FONT.small); ctx.fillText(truncateText(ctx, parts.join(', '), W - PAD * 2), PAD, y);
  }
}

function drawQuestTab(ctx, env, s, y, F) {
  var W = env.w, st = s.story || { title: 'Chapter 1', text: '' };
  ctx.setColor('#000000');
  art.drawScroll(ctx, PAD + 26, y + 26, 52);
  ctx.setFont(FONT.body, 'bold'); ctx.fillText(truncateText(ctx, st.title, W - PAD * 2 - 70), PAD + 64, y + 2);
  ctx.setFont(FONT.small);
  var tl = wrapLines(ctx, st.text, W - PAD * 2 - 64, 3);
  for (var i = 0; i < tl.length; i++) ctx.fillText(tl[i], PAD + 64, y + FONT.body + 8 + i * (FONT.small + 4));
  y += Math.max(60, FONT.body + 12 + tl.length * (FONT.small + 4)) + GAP * 2;
  ctx.fillRect(PAD, y, W - PAD * 2, RULE); y += GAP * 2;
  var qs = s.quests || [], groups = [['main', 'Main quests'], ['side', 'Village quests']];
  var box = Math.max(22, FONT.body + 4);
  for (var g = 0; g < groups.length; g++) {
    var list = qs.filter(function (q) { return q.kind === groups[g][0]; });
    ctx.setColor('#000000'); ctx.setFont(FONT.body, 'bold'); ctx.fillText(groups[g][1], PAD, y); y += FONT.body + GAP;
    if (!list.length) { ctx.setFont(FONT.small); ctx.fillText(g ? 'Visit a village (house with "!") to get one.' : 'All done.', PAD, y); y += FONT.small + GAP * 2; continue; }
    for (var k = 0; k < list.length && y < F.msgY - box; k++) {
      drawCheckbox(ctx, env, PAD, y, box, list[k].done);
      ctx.setColor('#000000'); ctx.setFont(FONT.small);
      var ql = wrapLines(ctx, list[k].title, W - PAD * 2 - box - GAP * 2, 2);
      for (var j = 0; j < ql.length; j++) ctx.fillText(ql[j], PAD + box + GAP * 2, y + 3 + j * (FONT.small + 4));
      y += Math.max(box, ql.length * (FONT.small + 4)) + GAP * 2;
    }
    y += GAP;
  }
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
  if (st.shield) { ctx.setColor(en ? '#FFFFFF' : '#000000'); strokeHexWH(ctx, tl.x + 3, tl.y + 3, w - 6, h - 6, 2); ctx.setColor('#000000'); }
  if (st.haste) { ctx.setColor(en ? '#FFFFFF' : '#000000'); art.drawStatIcon(ctx, 'moves', tl.x + w * 0.62, tl.y + h * 0.16, s * 0.2); ctx.setColor('#000000'); }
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

function drawBattleScreen(ctx, env, s, W, H, skipStacks) {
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
  // obstacles from the region's biome
  for (var ob = 0; b.obst && ob < b.obst.length; ob++) {
    var O = b.obst[ob], otl = topLeft(L, O.c, O.r);
    art.drawBiomeTerrain(ctx, b.biome || 'meadow', O.k, otl.x, otl.y, L.hexW, L.hexH, hexPtsWH(otl.x, otl.y, L.hexW, L.hexH), O.c, O.r);
    ctx.setColor('#000000'); strokeHexWH(ctx, otl.x, otl.y, L.hexW, L.hexH, 1);
  }
  // reachable markers for the active player stack
  if (cur && cur.side === 0 && !b.casting) {
    var dr = Math.max(3, Math.min(L.hexW, L.hexH) * 0.08), rmap = reachMap(b, cur);
    ctx.setColor('#000000');
    for (var r2 = 0; r2 < BROWS; r2++) for (var c2 = 0; c2 < BCOLS; c2++) {
      if (reachableEmpty(b, cur, c2, r2, rmap)) {
        var tl2 = topLeft(L, c2, r2);
        ctx.fillCircle(tl2.x + L.hexW / 2, tl2.y + L.hexH / 2, dr);
      }
    }
  }
  if (!skipStacks) for (var k = 0; k < b.stacks.length; k++) {
    var st = b.stacks[k];
    if (st.count > 0) drawStack(ctx, L, st, st === cur, k === b.sel);
  }
  if (!skipStacks) drawBattlePointer(ctx, cur, L);

  // log (2 lines)
  ctx.setColor('#000000'); ctx.setFont(FONT.small);
  var log = b.casting ? SPELLS[b.casting].name + ': tap ' + (SPELLS[b.casting].target === 'foe' ? 'an enemy stack' : 'one of your stacks') + '.' : b.log;
  var lines = wrapLines(ctx, log, W - PAD * 2, 2);
  for (var li = 0; li < lines.length; li++) ctx.fillText(lines[li], PAD, L.logY + li * (FONT.small + 4));

  var canCast = !b.castUsed && cur && cur.side === 0;
  var bw = Math.floor((W - PAD * 2 - GAP * 3) / 4);
  drawButton(ctx, env, 'Wait', PAD, L.barY, bw, barH(), 'b_wait', { size: FONT.body });
  drawButton(ctx, env, 'Defend', PAD + bw + GAP, L.barY, bw, barH(), 'b_defend', { size: FONT.body });
  drawButton(ctx, env, 'Auto', PAD + (bw + GAP) * 2, L.barY, bw, barH(), 'b_auto', { size: FONT.body });
  drawButton(ctx, env, b.casting ? 'Cancel' : 'Spells', PAD + (bw + GAP) * 3, L.barY, bw, barH(), 'b_cast',
             { filled: b.casting || canCast, ghost: !canCast && !b.casting, size: FONT.body });
  if (b.sheet && !skipStacks) drawSpellSheet(ctx, env, s, L);
  return L;
}

// Everything in a battle but the stacks and what sits over them.
function drawBattleField(ctx, env, s, W, H) {
  return drawBattleScreen(ctx, env, s, W, H, true);
}

// Over the stacks: the pointer above the active one, the spell sheet.
function drawBattleTop(ctx, env, s, cur, L) {
  drawBattlePointer(ctx, cur, L);
  if (s.battle.sheet) drawSpellSheet(ctx, env, s, L);
}

function drawBattlePointer(ctx, cur, L) {
  if (cur && cur.side === 0) { // pointer above the active stack
    var tlc = topLeft(L, cur.col, cur.row), ax = tlc.x + L.hexW / 2;
    ctx.setColor('#000000');
    ctx.fillPolygon([ax, tlc.y - 1, ax - 7, tlc.y - 11, ax + 7, tlc.y - 11]);
  }
}

// ── Retained map and battle screens ───────────────────────────────────
// With a layer engine the map and battle screens are trees: what does not
// move is one canvas (repainted each frame, as render() did), and each
// figure that moves -- the hero on the map, every stack in a battle -- is a
// card of its own. A figure that changes hex glides there on VSYNC (a stack
// that dies fades out); INK lands it in one frame. On the map the hero hangs
// under a body group that carries the camera and a live pan, so moving the
// camera moves the hero with the map instead of gliding it.
var PH_VIEW = 'root/ph/view', PH_BODY = 'root/ph/body';
var FIGURE_GLIDE = { duration: 240, ease: 'ease', enterScale: 1, exitScale: 1 };
var _phFrame = 0;

function phTreeMode(env, s) {
  return uiTreeMode(env) && (s.screen === 'map' || (s.screen === 'battle' && !!s.battle));
}

function phHeaderY(env) {
  return isEmbedded(env) ? PAD + FONT.body + GAP : uiHeaderHeight(env);
}

function phTree(env, s) {
  var frame = ++_phFrame;
  return s.screen === 'battle' ? battleTree(env, s, frame) : mapTree(env, s, frame);
}

function mapTree(env, s, frame) {
  var W = env.w, H = env.h;
  var L = prepareMap(env, s, phHeaderY(env));
  var hw = L.hexW, hh = L.hexH, pad = Math.round(Math.min(hw, hh) / 2);
  var pdx = _pan ? _pan.dx : 0, pdy = _pan ? _pan.dy : 0;
  var nodes = [];
  nodes.push(ui.canvas({
    key: 'ground', x: 0, y: 0, w: W, h: H, origin: 'widget', zones: true, deps: [frame], transition: _UI_CUT,
    draw: function (c) {
      statHeader(c, env, 'Paper Heroes', mapStats(s));
      c.clip(0, L.top, W, L.h);
      drawMapGround(c, env, s, W, L);
      c.unclip();
      drawMapBar(c, env, s, W, L);
    }
  }).enter({ opacity: 1, scale: 1 }));
  nodes.push(ui.group({ key: 'view', x: 0, y: L.top, w: W, h: L.h,
                        clip: { x: 0, y: 0, w: W, h: L.h }, transition: _UI_CUT }, [])
             .enter({ opacity: 1, scale: 1 }));
  // Body space is world space: cell (c, r) sits at c * hexW (+ the odd-row
  // half) and r * vrow, whatever the camera.
  nodes.push(ui.group({ key: 'body', parent: PH_VIEW, x: L.gx - s.cam.c * hw + pdx, y: L.gy - L.top - s.cam.r * L.vrow + pdy,
                        w: (WCOLS + 1) * hw, h: (WROWS + 1) * L.vrow + hh, transition: _UI_CUT }, [])
             .enter({ opacity: 1, scale: 1 }));
  var h = s.hero, plate = heroPlate(s);
  nodes.push(ui.canvas({
    key: 'hero:' + (h.name || ''), parent: PH_BODY, x: h.c * hw + ((h.r & 1) ? Math.floor(hw / 2) : 0) - pad, y: h.r * L.vrow - pad,
    w: hw + pad * 2, h: hh + pad * 2, deps: [hw, hh, plate], transition: FIGURE_GLIDE,
    draw: function (c) { drawHeroAt(c, s, pad, pad, L); }
  }).enter({ opacity: 1, scale: 1 }));
  nodes.push(ui.canvas({
    key: 'marks', x: 0, y: L.top, w: W, h: L.h, z: 1, origin: 'widget', zones: true, deps: [frame], transition: _UI_CUT,
    draw: function (c) {
      env.hitZone(0, L.top, W, L.h, 'mgrid');
      drawMapMarks(c, env, s, L);
    }
  }).enter({ opacity: 1, scale: 1 }));
  return ui.zstack({ key: 'ph' }, nodes);
}

function battleTree(env, s, frame) {
  var W = env.w, H = env.h, b = s.battle;
  var L = battleLayout(env, phHeaderY(env));
  var cur = curStack(b), pad = Math.round(Math.min(L.hexW, L.hexH) / 4);
  var nodes = [];
  nodes.push(ui.canvas({
    key: 'field', x: 0, y: 0, w: W, h: H, origin: 'widget', zones: true, deps: [frame], transition: _UI_CUT,
    draw: function (c) { drawBattleField(c, env, s, W, H); }
  }).enter({ opacity: 1, scale: 1 }));
  for (var k = 0; k < b.stacks.length; k++) {
    var st = b.stacks[k];
    if (st.count > 0) nodes.push(stackCard(L, st, k, st === cur, k === b.sel, pad));
  }
  nodes.push(ui.canvas({
    key: 'top', x: 0, y: 0, w: W, h: H, z: 1, origin: 'widget', zones: true, deps: [frame], transition: _UI_CUT,
    draw: function (c) { drawBattleTop(c, env, s, cur, L); }
  }).enter({ opacity: 1, scale: 1 }));
  return ui.zstack({ key: 'ph' }, nodes);
}

function stackCard(L, st, k, isCur, isSel, pad) {
  var tl = topLeft(L, st.col, st.row);
  return ui.canvas({
    key: 'st' + k, x: tl.x - pad, y: tl.y - pad, w: L.hexW + pad * 2, h: L.hexH + pad * 2, origin: 'widget',
    deps: [st.cid, st.count, st.side, !!st.shield, !!st.haste, !!st.defend, isCur, isSel, L.hexW, L.hexH, STYLE],
    transition: FIGURE_GLIDE,
    draw: function (c) { drawStack(c, L, st, isCur, isSel); }
  }).enter({ opacity: 1, scale: 1 });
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
  centerText(ctx, win ? (s.winWhy || 'The enemy keep is yours.') : 'Your hero has fallen.', ty, W);
  ty += FONT.body + GAP;
  ctx.setFont(FONT.small);
  centerText(ctx, 'Day ' + s.day + ' · Hero level ' + (s.hero ? s.hero.level : 1) + (s.hero ? ' · Score ' + score(s) : ''), ty, W);
  ty += FONT.small + GAP * 3;
  var bw = Math.min(W - PAD * 2, 260), bx = (W - bw) / 2;
  drawButton(ctx, env, 'New game', bx, ty, bw, barH(), 'newgame', { filled: true, size: FONT.body });
}

// ── Title + new-game setup ───────────────────────────────────────────────
var SETUP_ROWS = [
  { key: 'size', label: 'World', vals: ['small', 'medium', 'large'], names: ['Small', 'Medium', 'Large'] },
  { key: 'diff', label: 'Difficulty', vals: ['easy', 'normal', 'hard'], names: ['Easy', 'Normal', 'Hard'] },
  { key: 'rivals', label: 'Rivals', vals: [1, 2, 3], names: ['1', '2', '3'] },
  { key: 'win', label: 'Win by', vals: ['keep', 'towns', 'gold'], names: ['Keep', 'Towns', 'Gold'] }
];
var WIN_HELP = { keep: 'Take the enemy keep.', towns: 'Hold every town for ' + TOWN_HOLD + ' days (or take the keep).', gold: 'Amass ' + GOLD_WIN + ' gold (or take the keep).' };
function openSetup(s) {
  s.setup = s.setup || { size: 'medium', diff: 'normal', rivals: 1, win: 'keep' };
  if (!s.setup.seed) s.setup.seed = randomSeed();
  s.setupFrom = s.screen;
  s.screen = 'setup';
}
function drawSetupScreen(ctx, env, s, W, H) {
  var y = drawHeader(ctx, env, 'New game'), S = s.setup;
  var th = Math.max(44, FONT.body + 22);
  for (var i = 0; i < SETUP_ROWS.length; i++) {
    var R = SETUP_ROWS[i];
    ctx.setColor('#000000'); ctx.setFont(FONT.body, 'bold'); ctx.fillText(R.label, PAD, y);
    drawSegmented(ctx, env, R.names, PAD, y + FONT.body + 6, W - PAD * 2, th, R.vals.indexOf(S[R.key]), 'su_' + i + '_', { size: FONT.body });
    y += FONT.body + th + GAP * 3;
  }
  ctx.setFont(FONT.small); ctx.setColor('#000000');
  ctx.fillText(WIN_HELP[S.win], PAD, y); y += FONT.small + GAP * 3;
  ctx.setFont(FONT.body, 'bold'); ctx.fillText('Map number', PAD, y);
  ctx.setFont(FONT.small); ctx.fillText('same number = same world (type digits)', PAD, y + FONT.body + 4);
  var bw = Math.max(110, Math.floor(W * 0.22));
  ctx.setFont(FONT.title, 'bold'); rightText(ctx, String(S.seed), y, W - PAD - bw - GAP * 2);
  drawButton(ctx, env, 'Reroll', W - PAD - bw, y - 6, bw, Math.max(40, FONT.body + 16), 'su_reroll', { compact: true });
  var barY = H - uiFooterBottomPad(env) - barH();
  var b2 = Math.floor((W - PAD * 2 - GAP) / 2);
  drawButton(ctx, env, 'Cancel', PAD, barY, b2, barH(), 'su_cancel', { size: FONT.body });
  drawButton(ctx, env, 'Start', PAD + b2 + GAP, barY, b2, barH(), 'su_start', { filled: true, size: FONT.body });
}
function setupInput(env, s) {
  var hit = env.input.hit, key = env.input.key, S = s.setup;
  if (hit && hit.indexOf('su_') === 0 && /^su_\d_\d$/.test(hit)) {
    var R = SETUP_ROWS[+hit.charAt(3)]; S[R.key] = R.vals[+hit.charAt(5)]; return claimed();
  }
  if (hit === 'su_reroll') { S.seed = randomSeed(); return claimed(); }
  if (key && /^[0-9]$/.test(env.input.text || key)) { var d = env.input.text || key; S.seed = parseInt((String(S.seed).length >= 6 ? '' : String(S.seed)) + d, 10) || parseInt(d, 10) || 1; return claimed(); }
  if (key === 'Backspace') { S.seed = Math.floor(S.seed / 10) || 1; return claimed(); }
  if (hit === 'su_start' || key === 'Enter') {
    var seed = S.seed;
    newGameState(s, seed);
    S.seed = null;
    return claimed();
  }
  if (hit === 'su_cancel' || hit === 'back_btn' || key === 'Escape') {
    if (!s.hero) return hit === 'su_cancel' ? claimed() : false; // no game yet: Back leaves the app
    s.screen = s.setupFrom && s.setupFrom !== 'setup' ? s.setupFrom : 'title';
    return claimed();
  }
  return false;
}
function drawTitleScreen(ctx, env, s, W, H) {
  ctx.clear('#FFFFFF'); ctx.setColor('#000000');
  var top = drawHeader(ctx, env, 'Paper Heroes'); // Back leaves the game (unclaimed)
  var big = Math.min(W, H) * 0.42, cy = top + big / 2 + GAP * 2;
  art.drawKeep(ctx, W / 2 - big * 0.18, cy, big, false);
  art.drawHero(ctx, W / 2 + big * 0.36, cy + big * 0.18, big * 0.55);
  art.drawCreature(ctx, C_DRAGON, W / 2 - big * 0.92, cy + big * 0.12, big * 0.42, { style: STYLE });
  var ty = cy + big / 2 + GAP * 3;
  ctx.setFont(FONT.small);
  if (s.hero) {
    var zn = zoneAt(s, s.hero.c, s.hero.r), where = zn >= 0 && s.regions ? s.regions[zn].name : 'the wilds';
    centerText(ctx, 'Day ' + s.day + ' · Hero level ' + s.hero.level + ' · ' + where, ty, W);
  }
  ty += FONT.small + GAP * 4;
  var bw = Math.min(W - PAD * 2, 320), bx = (W - bw) / 2;
  if (s.hero && s.result == null) { drawButton(ctx, env, 'Continue', bx, ty, bw, barH(), 'ti_cont', { filled: true, size: FONT.body }); ty += barH() + GAP * 2; }
  drawButton(ctx, env, 'New game', bx, ty, bw, barH(), 'newgame', { size: FONT.body });
}
function titleInput(env, s) {
  var hit = env.input.hit, key = env.input.key;
  if ((hit === 'ti_cont' || key === 'Enter') && s.hero && s.result == null) { s.screen = s.resume || 'map'; return claimed(); }
  if (hit === 'newgame') { openSetup(s); return claimed(); }
  return false;
}
// Score for the end screen: faster, richer, higher level and harder = better.
function score(s) {
  var d = (s.setup && s.setup.diff) || 'normal', mult = d === 'hard' ? 1.5 : d === 'easy' ? 0.7 : 1;
  var towns = s.objs ? s.objs.filter(function (o) { return o.kind === 'town' && o.owner === 'you'; }).length : 0;
  var base = Math.floor(s.gold / 10) + s.hero.xp + towns * 500 + (s.result === 'win' ? Math.max(0, 3000 - s.day * 40) : 0);
  return Math.round(base * mult);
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
  if (s.pending) { // choice card is modal
    if (!s.pending.opts) { s.pending = null; return claimed(); } // stale pre-v5 chest
    if (hit && hit.indexOf('pc:') === 0) chooseOpt(s, parseInt(hit.slice(3), 10));
    return claimed();
  }
  var pan = panInput(env, s, ev);
  if (pan != null) return pan;
  if (hit === 'endday' || key === 'e') { endDay(s); return claimed(); }
  if (hit === 'entertown' || key === 'k') { openKeep(s); return claimed(); }
  if (hit === 'findhero' || key === 'h' || key === 'Tab') {
    if (s.heroes && s.heroes.length) switchHero(s, 0);
    centerCam(s, mapL(env, s), s.hero.c, s.hero.r); return claimed();
  }
  if (hit === 'world' || key === 'w') { s.screen = 'world'; return claimed(); }
  if (hit === 'mgrid') {
    var t = env.input.touch;
    var cell = hexAtPointMap(env, s, t.x, t.y);
    if (!cell) return claimed();
    var atKeep = cell.c === s.home.c && cell.r === s.home.r;
    var ohT = otherHeroAt(s, cell.c, cell.r);
    if (ohT >= 0 && !hAdjacent(s.hero.c, s.hero.r, cell.c, cell.r)) { switchHero(s, ohT); return claimed(); }
    // the keep opens from anywhere; from next door the hero walks in first
    if (atKeep && !heroHome(s) && !(hAdjacent(s.hero.c, s.hero.r, cell.c, cell.r) && s.hero.mp > 0)) { openKeep(s); return claimed(); }
    if (atKeep && heroHome(s)) { openKeep(s); return claimed(); }
    if (hAdjacent(s.hero.c, s.hero.r, cell.c, cell.r)) {
      s.route = null;
      tryMove(s, cell.c, cell.r);
      if (atKeep && s.screen === 'map') openKeep(s);
    } else if (!(cell.c === s.hero.c && cell.r === s.hero.r)) routeTap(s, cell.c, cell.r);
    return claimed();
  }
  var dc = 0, dr = 0;
  if (key === 'ArrowUp') dr = -1; else if (key === 'ArrowDown') dr = 1;
  else if (key === 'ArrowLeft') dc = -1; else if (key === 'ArrowRight') dc = 1;
  if (dc || dr) { var st = hexStep(s, dc, dr); s.route = null; if (st) tryMove(s, st[0], st[1]); return claimed(); }
  return false;
}

function worldInput(env, s) {
  var hit = env.input.hit, key = env.input.key;
  if (hit === 'newgame') { openSetup(s); return claimed(); }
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
  if (hit && hit.indexOf('ttab_') === 0) { s.townTab = TOWN_TABS[parseInt(hit.slice(5), 10)] || 'recruit'; s.msg = ''; return claimed(); }
  if (hit && hit.indexOf('build:') === 0) { build(s, hit.slice(6)); return claimed(); }
  if (hit === 'hire') { hireHero(s); return claimed(); }
  if (hit && hit.indexOf('hsw:') === 0) { switchHero(s, parseInt(hit.slice(4), 10)); return claimed(); }
  if (hit === 'portal') {
    if (s.hero.mana < SPELLS.portal.cost) { s.msg = 'Not enough mana.'; return claimed(); }
    s.hero.mana -= SPELLS.portal.cost; s.hero.c = s.home.c; s.hero.r = s.home.r; s.route = null; s.needFollow = true;
    var g = joinGarrison(s);
    s.msg = 'Whoosh! The hero is home.' + (g ? ' ' + g + ' troops joined.' : '');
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
function keyDecode(k) { return k === 'den' || k === 'town' ? k : parseInt(k, 10); }

function battleInput(env, s) {
  var b = s.battle;
  if (!b) return false;
  var hit = env.input.hit;
  var cur = curStack(b);
  if (!cur || cur.side !== 0) return false;

  if (hit === 'b_wait') { playerWait(s); return claimed(); }
  if (hit === 'b_auto' || env.input.key === 'a') { autoBattle(s); return claimed(); }
  if (hit === 'b_defend') { playerDefend(s); return claimed(); }
  if (env.input.key === 'Escape' && (b.sheet || b.casting)) { b.sheet = false; b.casting = false; return claimed(); }
  if (b.sheet) { // spellbook is modal
    if (hit && hit.indexOf('sp:') === 0) { b.casting = hit.slice(3); b.sheet = false; }
    else if (hit === 'sp_close' || hit === 'b_cast') b.sheet = false;
    return claimed();
  }
  if (hit === 'b_cast') {
    b.sel = -1;
    if (b.casting) { b.casting = false; b.log = 'Spell cancelled.'; }
    else if (!b.castUsed) b.sheet = true;
    else b.log = 'Already cast this round.';
    return claimed();
  }
  if (hit === 'bgrid') {
    var t = env.input.touch;
    var cellSel = hexAtPoint(env, s, t.x, t.y);
    if (!cellSel) return claimed();
    var c = cellSel.c, r = cellSel.r;
    var st = stackAt(b, c, r);
    if (b.casting) {
      if (st) castSpell(s, st);
      else b.log = 'Tap a stack to cast on.';
      return claimed();
    }
    if (st && st.side === 1) {
      var idx = b.stacks.indexOf(st);
      if (b.sel === idx) playerActAttack(s, st);
      else { b.sel = idx; b.log = previewText(s, cur, st); }
      return claimed();
    }
    b.sel = -1;
    if (st && st === cur) { b.log = CR[cur.cid].name + ': A' + attOf(s, cur) + ' D' + defOf(s, cur) + ' Spd ' + spdOf(cur) + ', ' + cur.count + ' left. ' + ABIL[cur.cid]; return claimed(); }
    if (obstAt(b, c, r)) { b.log = 'Blocked by terrain.' + (flies(cur) ? '' : ' Walk around it.'); return claimed(); }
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
    var s = env.state;
    migrate(s);
    if (!s.screen || s.ver !== VER) { s.hero = null; s.objs = null; openSetup(s); return; }
    applySize(s);
    // opening the app lands on the title (Continue / New game)
    if (s.screen === 'map' || s.screen === 'world' || s.screen === 'town') { s.resume = s.screen === 'town' ? 'map' : s.screen; s.screen = 'title'; }
  },

  onInput(events, env) {
    var s = env.state;
    applySize(s);
    return eachInputEvent(env, events, function (env, ev) {
      if (s.screen === 'setup') return setupInput(env, s);
      if (s.screen === 'title') return titleInput(env, s);
      if (s.screen === 'battle') return battleInput(env, s);
      if (s.screen === 'town') return townInput(env, s);
      if (s.screen === 'world') return worldInput(env, s);
      if (s.screen === 'over') {
        if (env.input.hit === 'newgame') { openSetup(s); return claimed(); }
        return false;
      }
      return mapInput(env, s, ev);
    });
  },

  layout(env) {
    var s = env.state;
    applySize(s);
    return phTreeMode(env, s) ? phTree(env, s) : null;
  },

  render(ctx, env) {
    var s = env.state;
    var W = env.w, H = env.h;
    applySize(s);
    ctx.clear('#FFFFFF');
    if (phTreeMode(env, s)) return;
    ctx.setColor('#000000');
    if (s.screen === 'setup') drawSetupScreen(ctx, env, s, W, H);
    else if (s.screen === 'title') drawTitleScreen(ctx, env, s, W, H);
    else if (s.screen === 'battle' && s.battle) drawBattleScreen(ctx, env, s, W, H);
    else if (s.screen === 'town') drawTownScreen(ctx, env, s, W, H);
    else if (s.screen === 'over') drawOverScreen(ctx, env, s, W, H);
    else if (s.screen === 'world') drawWorldScreen(ctx, env, s, W, H);
    else drawMapScreen(ctx, env, s, W, H);
  }
};

