// PaperCiv — Civilization for e-ink
// Large scrolling map, tech tree, 10 unit types, city improvements

// ── Map constants ──
// PC_ART is the native size every per-cell drawing was authored at. CELL is the
// live on-screen cell size (responsive, see setMapLayout). All terrain/unit/city
// art is drawn in PC_ART space and scaled to CELL via scaleCtx() so it fills the
// cell instead of clinging to the top-left corner on larger e-ink layouts.
var PC_ART = 56;
var MCOLS = 40, MROWS = 30, CELL = 56;
var VIEW_COLS = 10, VIEW_ROWS = 10;
var MAP_X = 4, MAP_Y = 114;
// Hex layout: pointy-top hexes inscribed in a CELL x CELL box, "odd-r" offset
// (odd map rows shoved right by half a cell). Rows pitch at 3/4 of the box so
// the slanted edges interlock. HROW is set in setMapLayout alongside CELL.
var HROW = Math.round(CELL * 0.75);
var MAP_PX_W = VIEW_COLS * CELL, MAP_PX_H = VIEW_ROWS * CELL;
var BTM_Y = MAP_Y + MAP_PX_H + 2;

// Vertices of a pointy-top hexagon inscribed in the [sx,sx+sz] x [sy,sy+sz] box.
function hexPts(sx, sy, sz) {
  var hw = sz * 0.5, q = sz * 0.25;
  return [ sx + hw, sy,
           sx + sz, sy + q,
           sx + sz, sy + sz - q,
           sx + hw, sy + sz,
           sx,      sy + sz - q,
           sx,      sy + q ];
}

// Is local point (lx,ly) inside the inscribed hexagon of a size-sz box?
function inHex(lx, ly, sz) {
  var hw = sz * 0.5, q = sz * 0.25, sl = q / hw;
  if (lx < 0 || lx > sz || ly < 0 || ly > sz) return false;
  if (lx < hw) {
    if (ly < q - sl * lx) return false;
    if (ly > sz - q + sl * lx) return false;
  } else {
    if (ly < sl * (lx - hw)) return false;
    if (ly > sz - sl * (lx - hw)) return false;
  }
  return true;
}

// Screen top-left of a tile's box. vc/vr are view-relative; mr is the absolute
// map row (its parity drives the odd-row half-cell shift).
function tileScreenX(vc, mr) { return MAP_X + vc * CELL + ((mr & 1) ? (CELL >> 1) : 0); }
function tileScreenY(vr) { return MAP_Y + vr * HROW; }

// Six hex neighbors of (r,c) in odd-r offset coordinates.
function hexNeighbors(r, c) {
  var odd = (r & 1) === 1;
  return odd
    ? [[r, c - 1], [r, c + 1], [r - 1, c], [r - 1, c + 1], [r + 1, c], [r + 1, c + 1]]
    : [[r, c - 1], [r, c + 1], [r - 1, c - 1], [r - 1, c], [r + 1, c - 1], [r + 1, c]];
}
function isHexNeighbor(r1, c1, r2, c2) {
  var n = hexNeighbors(r1, c1);
  for (var i = 0; i < n.length; i++) if (n[i][0] === r2 && n[i][1] === c2) return true;
  return false;
}

// Offset (odd-r) -> cube coords, for true hex distance.
function offToCube(r, c) {
  var q = c - ((r - (r & 1)) >> 1);
  return [q, r, -q - r];
}
function hexDistance(r1, c1, r2, c2) {
  var a = offToCube(r1, c1), b = offToCube(r2, c2);
  return (Math.abs(a[0] - b[0]) + Math.abs(a[1] - b[1]) + Math.abs(a[2] - b[2])) / 2;
}

// The tiles a city works: its own hex + the 6 ring neighbors (7 total),
// replacing the old 3x3 (9-tile) square footprint.
function cityWorkTiles(r, c) {
  var t = [[r, c]], n = hexNeighbors(r, c);
  for (var i = 0; i < n.length; i++) t.push(n[i]);
  return t;
}

function pcLineH(size) { return Math.ceil(size * 1.16); }

function pcButtonH(env) {
  return uiTouchSize(env, 48, { min: 56, max: 76 });
}

// Smallest cell we allow. ~52px is still a comfortable tap target on the e-ink
// touchscreen while letting far more of the map show than the old 72px cells.
function pcMinCell(env) {
  // The 64px ceiling was a phone-era pixel constant: on a 300dpi Kindle it is
  // ~5mm, so the map came out as a field of tiny hexes with the art unreadable.
  // Let uiTouchSize scale it with the panel (it only ever grows past 64 on a
  // denser/wider screen, so 600x800 still lands on 52).
  return uiTouchSize(env, 52, { min: 44, max: 156 });
}

// The on-screen keyboard sets input.text for letters, digits and space and
// leaves input.key unset; only named keys (Enter, arrows, Backspace, Escape)
// set key. Every letter shortcut here was gated on key alone, so on a device
// without a physical keyboard none of them fired.
function pcChar(env) {
  var t = env.input.text;
  if (t && t.length === 1) return t.toLowerCase();
  var k = env.input.key;
  if (k && k.length === 1) return k.toLowerCase();
  return '';
}

// Height of the stdlib header band. render publishes what drawHeader actually
// returned into s._hdrY; this is the fallback for input arriving before the
// first frame. Map taps resolve against MAP_Y, so the two must agree.
function pcHeaderY(env) {
  return uiHeaderTopInset(env) + (PAD - 4) + (FONT.back + 14) + GAP + uiPx(env, 2) +
         RULE + GAP * 2 + pcLineH(FONT.small) * 2 + GAP;
}

function setMapLayout(env, y) {
  var W = env.w;
  var H = env.h;
  var bottomPad = uiFooterBottomPad(env);
  var bottomLimit = H - bottomPad;
  var btnH = pcButtonH(env);
  var smallLH = pcLineH(FONT.small);
  // Bottom bar is a single button row beside up to 3 status lines (action
  // buttons share the row; Build/Ranged are mutually exclusive so 3 fit).
  var bottomPanelH = Math.max(btnH, smallLH * 3) + GAP * 2;
  var availW = Math.max(240, W - PAD * 2);
  var availH = Math.max(200, bottomLimit - y - bottomPanelH);

  // Pack as many columns as fit at the min cell, then size the (square) cell to
  // fill the width exactly so the map spans edge-to-edge with no dead gutters.
  // Rows follow from that cell size; keep at least 4 rows visible.
  var minCell = pcMinCell(env);
  VIEW_COLS = clamp(Math.floor(availW / minCell), 6, MCOLS);
  // Upper bound tracks minCell for the same reason: a fixed 96px cap pinned the
  // hexes to a third of their intended physical size on a high-dpi panel.
  CELL = clamp(Math.floor(Math.min(availW / VIEW_COLS, availH / 3)), 40,
               Math.max(96, Math.round(minCell * 1.6)));
  // Hex rows pitch at 3/4 CELL, so more rows fit than a square grid would allow.
  HROW = Math.round(CELL * 0.75);
  VIEW_ROWS = clamp(Math.floor((availH - CELL * 0.25) / HROW), 4, MROWS);
  // Odd rows shove right by half a cell — widen the band by that half so their
  // right column isn't clipped away.
  MAP_PX_W = VIEW_COLS * CELL + (CELL >> 1);
  MAP_PX_H = (VIEW_ROWS - 1) * HROW + CELL;
  MAP_X = Math.floor((W - MAP_PX_W) / 2);
  MAP_Y = y;
  BTM_Y = MAP_Y + MAP_PX_H + 2;
}

function fitText(ctx, text, maxW) {
  var str = String(text == null ? '' : text);
  if (ctx.measureText(str).width <= maxW) return str;
  var words = str.split(' ');
  var out = '';
  for (var i = 0; i < words.length; i++) {
    var next = out ? out + ' ' + words[i] : words[i];
    if (ctx.measureText(next).width > maxW) break;
    out = next;
  }
  if (out) return out;
  while (str.length > 0 && ctx.measureText(str).width > maxW) {
    str = str.slice(0, -1);
  }
  return str;
}

// ── Terrain ──
var T_OCEAN=0, T_COAST=1, T_PLAINS=2, T_GRASS=3, T_FOREST=4,
    T_HILLS=5, T_MOUNTAIN=6, T_DESERT=7, T_SWAMP=8;
var TERR_NAME = ['Ocean','Coast','Plains','Grassland','Forest','Hills','Mountain','Desert','Swamp'];
var TERR_MOVE = [99, 99, 1, 1, 2, 2, 99, 1, 3];
var TERR_DEF  = [0, 0, 0, 0, 1, 2, 0, 0, -1];
var TERR_FOOD = [0, 1, 2, 3, 1, 1, 0, 0, 1];
var TERR_PROD = [0, 0, 1, 1, 2, 2, 0, 0, 0];
var TERR_GOLD = [0, 1, 1, 0, 0, 0, 0, 2, 0];
var TERR_SCI  = [0, 0, 0, 0, 1, 0, 0, 0, 0];

// Compact one-line stats for terrain index `t`: name + nonzero yields + defense.
// e.g. "Forest  F1 P2 S1  +1def" or "Ocean" (no yields). Used in the status bar.
function tileStatsLine(t) {
  var parts = [];
  if (TERR_FOOD[t]) parts.push('F' + TERR_FOOD[t]);
  if (TERR_PROD[t]) parts.push('P' + TERR_PROD[t]);
  if (TERR_GOLD[t]) parts.push('G' + TERR_GOLD[t]);
  if (TERR_SCI[t])  parts.push('S' + TERR_SCI[t]);
  var line = TERR_NAME[t];
  if (parts.length) line += '  ' + parts.join(' ');
  if (TERR_DEF[t]) line += '  ' + (TERR_DEF[t] > 0 ? '+' : '') + TERR_DEF[t] + 'def';
  return line;
}

// ── Tech tree ──
// Each tech: {name, cost, era, prereq (index or -1), unlocks}
var TECHS = [
  {name:'Agriculture',   cost:10, era:0, prereq:-1,  unlocks:'Settler'},
  {name:'Bronze Working', cost:15, era:0, prereq:-1,  unlocks:'Spearman'},
  {name:'Archery',       cost:15, era:0, prereq:-1,  unlocks:'Archer'},
  {name:'Pottery',       cost:12, era:0, prereq:0,   unlocks:'Granary'},
  {name:'Writing',       cost:20, era:0, prereq:3,   unlocks:'Library'},
  {name:'Masonry',       cost:20, era:1, prereq:1,   unlocks:'Walls'},
  {name:'Iron Working',  cost:30, era:1, prereq:1,   unlocks:'Swordsman'},
  {name:'Horseback',     cost:25, era:1, prereq:2,   unlocks:'Horseman'},
  {name:'Mathematics',   cost:30, era:1, prereq:4,   unlocks:'Catapult'},
  {name:'Construction',  cost:35, era:1, prereq:5,   unlocks:'Aqueduct'},
  {name:'Feudalism',     cost:45, era:2, prereq:6,   unlocks:'Knight'},
  {name:'Machinery',     cost:45, era:2, prereq:8,   unlocks:'Crossbow'},
  {name:'Engineering',   cost:50, era:2, prereq:9,   unlocks:'Castle'},
  {name:'Gunpowder',     cost:60, era:3, prereq:10,  unlocks:'Musketeer'},
  {name:'Metallurgy',    cost:60, era:3, prereq:11,  unlocks:'Cannon'},
  {name:'Navigation',    cost:55, era:3, prereq:16,  unlocks:'Frigate'},
  // Appended (indices 16+) so existing unit/impr/prereq indices stay valid.
  // The tech screen sorts by era for display, so position here is cosmetic.
  {name:'Sailing',       cost:14, era:0, prereq:3,   unlocks:'Galley'},
  {name:'Currency',      cost:22, era:1, prereq:3,   unlocks:'Marketplace'},
  {name:'Education',     cost:40, era:2, prereq:4,   unlocks:'University'},
];
var ERA_NAMES = ['Ancient','Classical','Medieval','Renaissance'];

// Display order for the tech screen: group by era then cost (techs are appended
// to TECHS out of era order to keep indices stable, so sort for presentation).
var TECH_ORDER = (function () {
  var idx = [];
  for (var i = 0; i < TECHS.length; i++) idx.push(i);
  idx.sort(function (a, b) {
    if (TECHS[a].era !== TECHS[b].era) return TECHS[a].era - TECHS[b].era;
    if (TECHS[a].cost !== TECHS[b].cost) return TECHS[a].cost - TECHS[b].cost;
    return a - b;
  });
  return idx;
})();

// ── Unit types ──
var U_WARRIOR=0, U_SETTLER=1, U_ARCHER=2, U_SPEARMAN=3, U_SWORDSMAN=4,
    U_HORSEMAN=5, U_CATAPULT=6, U_KNIGHT=7, U_CROSSBOW=8, U_MUSKETEER=9,
    U_CANNON=10, U_FRIGATE=11, U_GALLEY=12;
var UNITS = [
  {name:'Warrior',   ch:'W', str:2, hp:3, mov:1, cost:2, range:0, tech:-1,  sea:false},
  {name:'Settler',   ch:'S', str:0, hp:1, mov:2, cost:4, range:0, tech:0,   sea:false},
  {name:'Archer',    ch:'A', str:1, hp:2, mov:1, cost:3, range:2, tech:2,   sea:false},
  {name:'Spearman',  ch:'P', str:3, hp:3, mov:1, cost:3, range:0, tech:1,   sea:false},
  {name:'Swordsman', ch:'D', str:4, hp:4, mov:1, cost:4, range:0, tech:6,   sea:false},
  {name:'Horseman',  ch:'H', str:3, hp:3, mov:3, cost:4, range:0, tech:7,   sea:false},
  {name:'Catapult',  ch:'C', str:5, hp:2, mov:1, cost:5, range:3, tech:8,   sea:false},
  {name:'Knight',    ch:'K', str:5, hp:4, mov:2, cost:6, range:0, tech:10,  sea:false},
  {name:'Crossbow',  ch:'X', str:3, hp:3, mov:1, cost:4, range:3, tech:11,  sea:false},
  {name:'Musketeer', ch:'M', str:6, hp:5, mov:1, cost:6, range:0, tech:13,  sea:false},
  {name:'Cannon',    ch:'O', str:8, hp:3, mov:1, cost:7, range:4, tech:14,  sea:false},
  {name:'Frigate',   ch:'F', str:4, hp:4, mov:4, cost:6, range:2, tech:15,  sea:true, cap:2},
  {name:'Galley',    ch:'G', str:2, hp:3, mov:3, cost:4, range:0, tech:16,  sea:true, cap:3},
];

// ── City improvements ──
var IMPR = [
  {name:'Granary',   cost:8,  tech:3,  effect:'food',  val:3},
  {name:'Library',   cost:10, tech:4,  effect:'sci',   val:3},
  {name:'Walls',     cost:12, tech:5,  effect:'def',   val:3},
  {name:'Aqueduct',  cost:15, tech:9,  effect:'grow',  val:1},
  {name:'Castle',    cost:20, tech:12, effect:'def',   val:5},
  {name:'Marketplace', cost:12, tech:17, effect:'gold', val:3},
  {name:'University',  cost:16, tech:18, effect:'sci',  val:4},
];

var CITY_GROW_FOOD = 10;

// ── RNG ──
function rng(seed) {
  seed = (seed * 1103515245 + 12345) & 0x7fffffff;
  return seed;
}

// ── Map generation — island-continent style ──
function generateMap(seed) {
  var map = [];
  var N = MROWS * MCOLS;
  for (var i = 0; i < N; i++) map[i] = T_OCEAN;

  // place 4-6 continents using random walkers
  seed = rng(seed);
  var numCont = 4 + ((seed >> 8) % 3);
  for (var ci = 0; ci < numCont; ci++) {
    seed = rng(seed);
    var cr = 4 + ((seed >> 4) % (MROWS - 8));
    seed = rng(seed);
    var cc = 4 + ((seed >> 4) % (MCOLS - 8));
    // random walk to create land mass
    var size = 60 + ((seed >> 8) % 80);
    var wr = cr, wc = cc;
    for (var s = 0; s < size; s++) {
      seed = rng(seed);
      var dir = (seed >> 4) % 4;
      if (dir === 0) wr--; else if (dir === 1) wr++;
      else if (dir === 2) wc--; else wc++;
      if (wr < 1) wr = 1; if (wr >= MROWS-1) wr = MROWS-2;
      if (wc < 1) wc = 1; if (wc >= MCOLS-1) wc = MCOLS-2;
      if (map[wr*MCOLS+wc] === T_OCEAN) {
        // assign terrain type based on position + randomness
        seed = rng(seed);
        var v = (seed >> 4) & 0xff;
        if (v < 60) map[wr*MCOLS+wc] = T_PLAINS;
        else if (v < 120) map[wr*MCOLS+wc] = T_GRASS;
        else if (v < 170) map[wr*MCOLS+wc] = T_FOREST;
        else if (v < 200) map[wr*MCOLS+wc] = T_HILLS;
        else if (v < 220) map[wr*MCOLS+wc] = T_DESERT;
        else if (v < 235) map[wr*MCOLS+wc] = T_SWAMP;
        else map[wr*MCOLS+wc] = T_MOUNTAIN;
      }
      // spread outward too
      for (var sp = 0; sp < 2; sp++) {
        seed = rng(seed);
        var sr = wr + ((seed >> 2) % 3) - 1;
        seed = rng(seed);
        var sc = wc + ((seed >> 2) % 3) - 1;
        if (sr >= 1 && sr < MROWS-1 && sc >= 1 && sc < MCOLS-1 && map[sr*MCOLS+sc] === T_OCEAN) {
          seed = rng(seed);
          var v2 = (seed >> 4) & 0xff;
          if (v2 < 60) map[sr*MCOLS+sc] = T_PLAINS;
          else if (v2 < 120) map[sr*MCOLS+sc] = T_GRASS;
          else if (v2 < 170) map[sr*MCOLS+sc] = T_FOREST;
          else if (v2 < 200) map[sr*MCOLS+sc] = T_HILLS;
          else if (v2 < 220) map[sr*MCOLS+sc] = T_DESERT;
          else if (v2 < 235) map[sr*MCOLS+sc] = T_SWAMP;
          else map[sr*MCOLS+sc] = T_MOUNTAIN;
        }
      }
    }
  }

  // add coast tiles: ocean hexes that touch land on any of their 6 sides
  for (var r = 1; r < MROWS-1; r++) {
    for (var c = 1; c < MCOLS-1; c++) {
      if (map[r*MCOLS+c] !== T_OCEAN) continue;
      var nb = hexNeighbors(r, c), adj = false;
      for (var ni = 0; ni < nb.length; ni++) {
        var nr = nb[ni][0], nc = nb[ni][1];
        if (nr<0||nr>=MROWS||nc<0||nc>=MCOLS) continue;
        if (map[nr*MCOLS+nc] > T_COAST) { adj = true; break; }
      }
      if (adj) map[r*MCOLS+c] = T_COAST;
    }
  }

  return {map: map, seed: seed};
}

// find a valid land tile near target area
function findLand(map, startR, startC, seed) {
  for (var rad = 0; rad < 15; rad++) {
    for (var dr = -rad; dr <= rad; dr++) {
      for (var dc = -rad; dc <= rad; dc++) {
        var r = startR+dr, c = startC+dc;
        if (r<1||r>=MROWS-1||c<1||c>=MCOLS-1) continue;
        var t = map[r*MCOLS+c];
        if (t >= T_PLAINS && t <= T_GRASS) return {r:r, c:c};
      }
    }
  }
  return {r: startR, c: startC};
}

// ── Game state ──
function newGame(env) {
  var s = env.state;
  var seed = Date.now() & 0x7fffffff;
  var gen = generateMap(seed);
  s.seed = seed;
  s.rseed = gen.seed;
  s.turn = 1;
  s.phase = 'play';
  s.screen = 'map'; // map, tech, city
  s.map = gen.map;

  s.fog = [];
  for (var i = 0; i < MROWS*MCOLS; i++) s.fog[i] = 0;

  // find start positions on different continents/areas
  var p0 = findLand(s.map, 6, 6, seed);
  var p1 = findLand(s.map, MROWS-7, MCOLS-7, seed);

  s.units = [
    {type:U_WARRIOR, owner:0, r:p0.r, c:p0.c, hp:3, moves:1, done:false},
    {type:U_SETTLER, owner:0, r:p0.r, c:p0.c+1 < MCOLS ? p0.c+1 : p0.c-1, hp:1, moves:2, done:false},
    {type:U_WARRIOR, owner:1, r:p1.r, c:p1.c, hp:3, moves:1, done:false},
    {type:U_SETTLER, owner:1, r:p1.r, c:p1.c+1 < MCOLS ? p1.c+1 : p1.c-1, hp:1, moves:2, done:false},
  ];
  // ensure settler tiles are land
  for (var i = 0; i < s.units.length; i++) {
    var u = s.units[i];
    if (s.map[u.r*MCOLS+u.c] < T_PLAINS || s.map[u.r*MCOLS+u.c] >= T_MOUNTAIN) {
      s.map[u.r*MCOLS+u.c] = T_PLAINS;
    }
  }

  s.cities = [];
  s.cityNames0 = ['Rome','Milan','Naples','Venice','Turin','Genoa','Florence','Pisa','Bologna','Verona','Palermo','Bari'];
  s.cityNames1 = ['Thebes','Memphis','Giza','Luxor','Aswan','Cairo','Helios','Karnak','Abydos','Sais','Tanis','Edfu'];
  s.nameIdx = [0, 0];

  s.curUnit = 0;
  s.cursorR = p0.r;
  s.cursorC = p0.c;
  // viewport
  s.viewR = Math.max(0, p0.r - Math.floor(VIEW_ROWS/2));
  s.viewC = Math.max(0, p0.c - Math.floor(VIEW_COLS/2));
  clampView(s);

  s.msg = 'Tap highlighted tile.';
  s.gold = [10, 10];
  s.science = [0, 0];

  // tech: array of booleans per player
  s.techs = [[], []];
  for (var i = 0; i < TECHS.length; i++) { s.techs[0][i] = false; s.techs[1][i] = false; }
  // both start with agriculture
  s.techs[0][0] = true; s.techs[1][0] = true;
  s.researching = [-1, -1]; // tech index being researched
  s.resProgress = [0, 0];

  s.techScroll = 0;
  s.cityIdx = 0; // for city screen
  s.menu = null;

  updateFog(s);
}

function clampView(s) {
  s.viewR = Math.max(0, Math.min(MROWS - VIEW_ROWS, s.viewR));
  s.viewC = Math.max(0, Math.min(MCOLS - VIEW_COLS, s.viewC));
}

function centerViewOnCursor(s) {
  s.viewR = s.cursorR - Math.floor(VIEW_ROWS / 2);
  s.viewC = s.cursorC - Math.floor(VIEW_COLS / 2);
  clampView(s);
}

function centerViewOnFocus(s) {
  var u = s.units && s.units[s.curUnit];
  if (u && u.owner === 0) {
    s.cursorR = u.r;
    s.cursorC = u.c;
  }
  centerViewOnCursor(s);
}

function normalizeTouchHints(s) {
  if (s.msg === 'WASD moves units. B=build city. N=next unit.' ||
      s.msg === 'WASD moves units....' ||
      s.msg === 'Tap unit, then tap adjacent highlighted tile.') {
    s.msg = 'Tap highlighted tile.';
  }
}

function scrollToCursor(s) {
  var margin = 3;
  if (s.cursorR < s.viewR + margin) s.viewR = s.cursorR - margin;
  if (s.cursorR >= s.viewR + VIEW_ROWS - margin) s.viewR = s.cursorR - VIEW_ROWS + margin + 1;
  if (s.cursorC < s.viewC + margin) s.viewC = s.cursorC - margin;
  if (s.cursorC >= s.viewC + VIEW_COLS - margin) s.viewC = s.cursorC - VIEW_COLS + margin + 1;
  clampView(s);
}

function updateFog(s) {
  for (var i = 0; i < MROWS*MCOLS; i++) {
    if (s.fog[i] === 2) s.fog[i] = 1;
  }
  for (var u = 0; u < s.units.length; u++) {
    if (s.units[u].owner !== 0) continue;
    revealAround(s, s.units[u].r, s.units[u].c, 3);
  }
  for (var i = 0; i < s.cities.length; i++) {
    if (s.cities[i].owner !== 0) continue;
    revealAround(s, s.cities[i].r, s.cities[i].c, 4);
  }
}

function revealAround(s, cr, cc, radius) {
  for (var dr = -radius; dr <= radius; dr++) {
    for (var dc = -radius; dc <= radius; dc++) {
      if (dr*dr+dc*dc > radius*radius+1) continue;
      var nr = cr+dr, nc = cc+dc;
      if (nr<0||nr>=MROWS||nc<0||nc>=MCOLS) continue;
      s.fog[nr*MCOLS+nc] = 2;
    }
  }
}

function unitAt(s, r, c, ex) {
  for (var i = 0; i < s.units.length; i++) {
    if (i===ex) continue;
    if (s.units[i].r===r && s.units[i].c===c) return i;
  }
  return -1;
}

function cityAt(s, r, c) {
  for (var i = 0; i < s.cities.length; i++) {
    if (s.cities[i].r===r && s.cities[i].c===c) return i;
  }
  return -1;
}

function cityIsCoastal(s, city) {
  var nb = hexNeighbors(city.r, city.c);
  for (var i=0;i<nb.length;i++) {
    var nr=nb[i][0], nc=nb[i][1];
    if (nr<0||nr>=MROWS||nc<0||nc>=MCOLS) continue;
    if (isWater(s.map[nr*MCOLS+nc])) return true;
  }
  return false;
}

function hasTech(s, owner, techIdx) {
  return techIdx < 0 || s.techs[owner][techIdx];
}

function canBuild(s, owner, unitType) {
  return hasTech(s, owner, UNITS[unitType].tech);
}

function cityDefBonus(s, ci) {
  var city = s.cities[ci];
  var bonus = 1;
  if (city.improvements) {
    for (var i = 0; i < city.improvements.length; i++) {
      if (IMPR[city.improvements[i]].effect === 'def') bonus += IMPR[city.improvements[i]].val;
    }
  }
  return bonus;
}

function foundCity(s, unitIdx) {
  var u = s.units[unitIdx];
  if (u.type !== U_SETTLER) return;
  var t = s.map[u.r*MCOLS+u.c];
  if (t < T_PLAINS || t >= T_MOUNTAIN) return;
  if (cityAt(s, u.r, u.c) >= 0) return;

  var names = u.owner === 0 ? s.cityNames0 : s.cityNames1;
  var idx = s.nameIdx[u.owner];
  var name = names[idx % names.length];
  s.nameIdx[u.owner]++;

  s.cities.push({
    owner: u.owner, r: u.r, c: u.c, name: name,
    pop: 1, food: 0, producing: U_WARRIOR, prodProgress: 0,
    prodType: 'unit', // 'unit' or 'impr'
    prodIdx: U_WARRIOR,
    improvements: []
  });
  s.units.splice(unitIdx, 1);
  if (s.curUnit >= s.units.length) s.curUnit = 0;
  s.msg = name + ' founded!';
  updateFog(s);
}

function isWater(t) { return t === T_OCEAN || t === T_COAST; }
function isLandPassable(t) { return t >= T_PLAINS && t < T_MOUNTAIN; }
function shipFreeCap(u) { return (UNITS[u.type].cap || 0) - (u.cargo ? u.cargo.length : 0); }

// Land unit boards an adjacent friendly ship with free capacity. The unit
// leaves the map (stored in ship.cargo) and the ship becomes the selection.
function embark(s, landIdx, shipIdx) {
  var ship = s.units[shipIdx];
  if (shipFreeCap(ship) <= 0) { s.msg = UNITS[ship.type].name + ' is full.'; return false; }
  var u = s.units[landIdx];
  if (!ship.cargo) ship.cargo = [];
  u.r = ship.r; u.c = ship.c; u.moves = 0; u.done = true;
  ship.cargo.push(u);
  s.units.splice(landIdx, 1);
  s.msg = UNITS[u.type].name + ' boards ' + UNITS[ship.type].name;
  if (u.owner === 0) {
    s.curUnit = s.units.indexOf(ship);
    if (s.curUnit < 0 || s.curUnit >= s.units.length) s.curUnit = 0;
    s.cursorR = ship.r; s.cursorC = ship.c;
    updateFog(s);
  }
  return true;
}

// Loaded ship drops one carried unit onto an adjacent empty land tile. The
// ship keeps its move so it can unload its whole cargo in one turn.
function disembark(s, shipIdx, nr, nc) {
  var ship = s.units[shipIdx];
  if (!ship.cargo || ship.cargo.length === 0) return false;
  var u = ship.cargo.shift();
  u.r = nr; u.c = nc; u.moves = 0; u.done = true;
  s.units.push(u);
  s.msg = UNITS[u.type].name + ' lands ashore.';
  if (ship.owner === 0) updateFog(s);
  return true;
}

function moveUnit(s, unitIdx, dr, dc) {
  var u = s.units[unitIdx];
  var nr = u.r+dr, nc = u.c+dc;
  if (nr<0||nr>=MROWS||nc<0||nc>=MCOLS) return false;
  var terr = s.map[nr*MCOLS+nc];
  var udata = UNITS[u.type];
  var ei = unitAt(s, nr, nc, unitIdx);

  // water/land check + amphibious embark/disembark
  if (udata.sea) {
    if (!isWater(terr)) {
      // Ship nudged toward shore: unload a carried unit there if it's clear land.
      if (u.cargo && u.cargo.length > 0 && isLandPassable(terr) && ei < 0 && cityAt(s,nr,nc) < 0) {
        return disembark(s, unitIdx, nr, nc);
      }
      return false;
    }
  } else {
    if (isWater(terr)) {
      // Land unit steps onto an adjacent friendly transport.
      if (ei >= 0 && s.units[ei].owner === u.owner && UNITS[s.units[ei].type].sea) {
        return embark(s, unitIdx, ei);
      }
      return false;
    }
    if (terr === T_MOUNTAIN) return false;
  }

  var cost = TERR_MOVE[terr];
  if (cost > u.moves && u.moves < udata.mov) return false;

  if (ei >= 0) {
    var enemy = s.units[ei];
    if (enemy.owner === u.owner) return false;
    combat(s, unitIdx, ei);
    u.moves = 0; u.done = true;
    return true;
  }

  u.r = nr; u.c = nc;
  u.moves = Math.max(0, u.moves - cost);
  if (u.moves <= 0) u.done = true;

  var ci = cityAt(s, nr, nc);
  if (ci >= 0 && s.cities[ci].owner !== u.owner) {
    s.cities[ci].owner = u.owner;
    s.msg = s.cities[ci].name + ' captured!';
    checkVictory(s);
  }
  if (u.owner === 0) updateFog(s);
  return true;
}

function combat(s, ai, di) {
  var atk = s.units[ai], def = s.units[di];
  var aStr = UNITS[atk.type].str;
  var dStr = UNITS[def.type].str + TERR_DEF[s.map[def.r*MCOLS+def.c]];
  // city defense bonus
  var ci = cityAt(s, def.r, def.c);
  if (ci >= 0 && s.cities[ci].owner === def.owner) dStr += cityDefBonus(s, ci);

  var rounds = 4;
  for (var i = 0; i < rounds; i++) {
    s.rseed = rng(s.rseed);
    var roll = (s.rseed & 0xff) / 255;
    if (roll < aStr / (aStr + dStr + 1)) def.hp--;
    else atk.hp--;
    if (atk.hp <= 0 || def.hp <= 0) break;
  }

  if (def.hp <= 0) {
    s.msg = UNITS[atk.type].name + ' defeats ' + UNITS[def.type].name + '!';
    atk.r = def.r; atk.c = def.c;
    s.units.splice(di, 1);
    if (ai > di) ai--;
    if (s.curUnit > di) s.curUnit--;
    if (s.curUnit >= s.units.length) s.curUnit = 0;
    var cci = cityAt(s, atk.r, atk.c);
    if (cci >= 0 && s.cities[cci].owner !== atk.owner) {
      s.cities[cci].owner = atk.owner;
      s.msg += ' ' + s.cities[cci].name + ' captured!';
    }
    checkVictory(s);
  } else if (atk.hp <= 0) {
    s.msg = UNITS[atk.type].name + ' falls to ' + UNITS[def.type].name + '!';
    s.units.splice(ai, 1);
    if (s.curUnit >= s.units.length) s.curUnit = 0;
  } else {
    s.msg = UNITS[atk.type].name + ' health ' + atk.hp + ' vs ' + UNITS[def.type].name + ' health ' + def.hp;
  }
  if (s.units[0] && s.units[0].owner === 0) updateFog(s);
}

function rangedAttack(s, ai, tr, tc) {
  var atk = s.units[ai];
  var range = UNITS[atk.type].range;
  if (range <= 0) return false;
  if (hexDistance(atk.r, atk.c, tr, tc) > range) return false;
  var ei = unitAt(s, tr, tc, ai);
  if (ei < 0 || s.units[ei].owner === atk.owner) return false;

  var def = s.units[ei];
  var dmg = Math.max(1, UNITS[atk.type].str);
  def.hp -= dmg;
  atk.moves = 0; atk.done = true;

  if (def.hp <= 0) {
    s.msg = UNITS[atk.type].name + ' destroys ' + UNITS[def.type].name + '!';
    s.units.splice(ei, 1);
    if (s.curUnit >= s.units.length) s.curUnit = 0;
    checkVictory(s);
  } else {
    s.msg = UNITS[atk.type].name + ' hits ' + UNITS[def.type].name + ' (health ' + def.hp + ')';
  }
  return true;
}

function checkVictory(s) {
  var c0=0,c1=0,u0=0,u1=0;
  for (var i=0;i<s.cities.length;i++) { if(s.cities[i].owner===0) c0++; else c1++; }
  for (var i=0;i<s.units.length;i++) { if(s.units[i].owner===0) u0++; else u1++; }
  if (c1===0 && u1===0 && (c0>0||s.turn===1)) { s.phase='won'; s.msg='VICTORY! You conquered the world!'; }
  if (c0===0 && u0===0 && s.turn>1) { s.phase='lost'; s.msg='DEFEAT! Your civilization fell.'; }
}

function nextUnit(s) {
  var start = s.curUnit;
  for (var i=1; i<=s.units.length; i++) {
    var idx = (start+i) % s.units.length;
    if (s.units[idx].owner===0 && !s.units[idx].done) {
      s.curUnit = idx;
      s.cursorR = s.units[idx].r;
      s.cursorC = s.units[idx].c;
      scrollToCursor(s);
      return true;
    }
  }
  return false;
}

function endTurn(s) {
  doAI(s);
  s.turn++;

  // process both players
  for (var owner = 0; owner < 2; owner++) {
    // science
    var sci = 0;
    for (var i=0;i<s.cities.length;i++) {
      if (s.cities[i].owner !== owner) continue;
      var city = s.cities[i];
      sci += city.pop;
      // library bonus
      if (city.improvements) {
        for (var j=0;j<city.improvements.length;j++) {
          if (IMPR[city.improvements[j]].effect==='sci') sci += IMPR[city.improvements[j]].val;
        }
      }
      // worked tiles (city hex + 6 neighbors)
      var wtSci = cityWorkTiles(city.r, city.c);
      for (var wi=0;wi<wtSci.length;wi++) {
        var nr=wtSci[wi][0], nc=wtSci[wi][1];
        if (nr>=0&&nr<MROWS&&nc>=0&&nc<MCOLS) sci += TERR_SCI[s.map[nr*MCOLS+nc]];
      }
    }
    s.science[owner] += sci;

    // research
    if (s.researching[owner] >= 0) {
      s.resProgress[owner] += sci;
      if (s.resProgress[owner] >= TECHS[s.researching[owner]].cost) {
        s.techs[owner][s.researching[owner]] = true;
        if (owner === 0) s.msg = TECHS[s.researching[owner]].name + ' discovered! Unlocks ' + TECHS[s.researching[owner]].unlocks;
        s.researching[owner] = -1;
        s.resProgress[owner] = 0;
      }
    }
    // AI auto-pick research
    if (owner === 1 && s.researching[1] < 0) {
      for (var t = 0; t < TECHS.length; t++) {
        if (!s.techs[1][t] && hasTech(s, 1, TECHS[t].prereq)) {
          s.researching[1] = t; break;
        }
      }
    }

    // cities
    for (var i=0;i<s.cities.length;i++) {
      var city = s.cities[i];
      if (city.owner !== owner) continue;
      var food=0, prod=0, gold=0;
      var wt=cityWorkTiles(city.r,city.c);
      for (var wi=0;wi<wt.length;wi++) {
        var nr=wt[wi][0],nc=wt[wi][1];
        if (nr<0||nr>=MROWS||nc<0||nc>=MCOLS) continue;
        var t=s.map[nr*MCOLS+nc];
        food+=TERR_FOOD[t]; prod+=TERR_PROD[t]; gold+=TERR_GOLD[t];
      }
      // building yield bonuses — granary (food), marketplace (gold)
      if (city.improvements) {
        for (var j=0;j<city.improvements.length;j++) {
          var eff = IMPR[city.improvements[j]].effect;
          if (eff==='food') food += IMPR[city.improvements[j]].val;
          else if (eff==='gold') gold += IMPR[city.improvements[j]].val;
        }
      }
      city.food += food;
      s.gold[owner] += gold + city.pop;

      // growth
      var growReq = CITY_GROW_FOOD * city.pop;
      // aqueduct makes growth easier
      if (city.improvements) {
        for (var j=0;j<city.improvements.length;j++) {
          if (IMPR[city.improvements[j]].effect==='grow') growReq = Math.floor(growReq * 0.7);
        }
      }
      if (city.food >= growReq) {
        city.food = 0; city.pop++;
        if (owner===0) s.msg = city.name + ' grows to ' + city.pop + '!';
      }

      // production
      city.prodProgress += prod;
      var buildCost;
      if (city.prodType === 'unit') {
        buildCost = UNITS[city.prodIdx].cost * 3;
      } else {
        buildCost = IMPR[city.prodIdx].cost;
      }
      if (city.prodProgress >= buildCost) {
        city.prodProgress = 0;
        if (city.prodType === 'impr') {
          // add improvement
          if (city.improvements.indexOf(city.prodIdx) < 0) {
            city.improvements.push(city.prodIdx);
            if (owner===0) s.msg = city.name + ' builds ' + IMPR[city.prodIdx].name + '!';
          }
          city.prodType = 'unit'; city.prodIdx = U_WARRIOR;
        } else {
          // spawn unit
          var dirs = [[0,1],[1,0],[0,-1],[-1,0],[1,1],[-1,1],[1,-1],[-1,-1]];
          for (var d=0;d<dirs.length;d++) {
            var nr=city.r+dirs[d][0], nc=city.c+dirs[d][1];
            if (nr<0||nr>=MROWS||nc<0||nc>=MCOLS) continue;
            var tt=s.map[nr*MCOLS+nc];
            var udata = UNITS[city.prodIdx];
            if (udata.sea && !isWater(tt)) continue;
            if (!udata.sea && (tt<T_PLAINS||tt>=T_MOUNTAIN)) continue;
            if (unitAt(s,nr,nc,-1)>=0) continue;
            s.units.push({
              type:city.prodIdx, owner:owner, r:nr, c:nc,
              hp:udata.hp, moves:udata.mov, done:true
            });
            if (owner===0) s.msg = city.name + ' produces ' + udata.name + '!';
            break;
          }
        }
      }
    }
  }

  // refresh units
  for (var i=0;i<s.units.length;i++) {
    var u = s.units[i];
    u.moves = UNITS[u.type].mov; u.done = false;
    if (u.hp < UNITS[u.type].hp) {
      var ci = cityAt(s, u.r, u.c);
      if (ci >= 0 && s.cities[ci].owner === u.owner) u.hp = Math.min(UNITS[u.type].hp, u.hp+1);
    }
  }
  s.curUnit = 0;
  updateFog(s);
  nextUnit(s);
  checkVictory(s);
}

// ── AI ──
function doAI(s) {
  for (var i=0;i<s.units.length;i++) {
    var u=s.units[i];
    if (u.owner!==1) continue;

    if (u.type===U_SETTLER) {
      // walk a bit then settle
      if (cityAt(s,u.r,u.c)<0) {
        var t=s.map[u.r*MCOLS+u.c];
        // count nearby cities
        var nearCity = false;
        for (var j=0;j<s.cities.length;j++) {
          if (hexDistance(u.r,u.c,s.cities[j].r,s.cities[j].c)<5) { nearCity=true; break; }
        }
        if (!nearCity && t>=T_PLAINS && t<T_MOUNTAIN) {
          foundCity(s,i); i--; continue;
        }
      }
      // wander
      s.rseed = rng(s.rseed);
      var dir = (s.rseed>>4)%4;
      var drs=[0,0,-1,1], dcs=[-1,1,0,0];
      moveUnit(s,i,drs[dir],dcs[dir]);
      continue;
    }

    // combat units — find targets
    var bestR=-1,bestC=-1,bestD=999;
    for (var j=0;j<s.units.length;j++) {
      if (s.units[j].owner===0) {
        var d=hexDistance(u.r,u.c,s.units[j].r,s.units[j].c);
        if (d<bestD) { bestD=d; bestR=s.units[j].r; bestC=s.units[j].c; }
      }
    }
    for (var j=0;j<s.cities.length;j++) {
      if (s.cities[j].owner===0) {
        var d=hexDistance(u.r,u.c,s.cities[j].r,s.cities[j].c);
        if (d<bestD) { bestD=d; bestR=s.cities[j].r; bestC=s.cities[j].c; }
      }
    }
    if (bestR>=0) {
      var maxM = UNITS[u.type].mov;
      for (var m=0;m<maxM;m++) {
        var dr=bestR>u.r?1:(bestR<u.r?-1:0);
        var dc=bestC>u.c?1:(bestC<u.c?-1:0);
        if (dr!==0 && !moveUnit(s,i,dr,0)) {
          if (dc!==0) moveUnit(s,i,0,dc);
        } else if (dr===0&&dc!==0) moveUnit(s,i,0,dc);
        if (i>=s.units.length||s.units[i].owner!==1) break;
      }
    }
  }

  // AI city production
  for (var i=0;i<s.cities.length;i++) {
    if (s.cities[i].owner!==1) continue;
    var city = s.cities[i];
    // build best available unit
    var best = U_WARRIOR;
    for (var ut=0; ut<UNITS.length; ut++) {
      if (ut===U_SETTLER || ut===U_FRIGATE || ut===U_GALLEY) continue;
      if (canBuild(s,1,ut)) best = ut;
    }
    // occasionally build settlers if few cities
    var aiCities=0;
    for (var j=0;j<s.cities.length;j++) if (s.cities[j].owner===1) aiCities++;
    if (aiCities < 4 && canBuild(s,1,U_SETTLER) && s.turn%8===0) best = U_SETTLER;
    city.prodType = 'unit'; city.prodIdx = best;
  }
}

// ── Drawing ──

// Thick line helper — draws a 2px wide line for e-ink visibility
function thickLine(ctx, x1, y1, x2, y2) {
  ctx.drawLine(x1, y1, x2, y2);
  ctx.drawLine(x1+1, y1, x2+1, y2);
}

// Filled triangle helper — uses horizontal line fill
function fillTri(ctx, x1, y1, x2, y2, x3, y3) {
  // Sort vertices by y
  var pts = [{x:x1,y:y1},{x:x2,y:y2},{x:x3,y:y3}];
  pts.sort(function(a,b){return a.y-b.y;});
  var a=pts[0], b=pts[1], c=pts[2];
  var yMin=Math.floor(a.y), yMax=Math.floor(c.y);
  for (var y=yMin; y<=yMax; y++) {
    var xL, xR;
    if (y < b.y) {
      var t1 = (b.y===a.y)?1:(y-a.y)/(b.y-a.y);
      var t2 = (c.y===a.y)?1:(y-a.y)/(c.y-a.y);
      xL = a.x + t1*(b.x-a.x);
      xR = a.x + t2*(c.x-a.x);
    } else {
      var t1 = (c.y===b.y)?1:(y-b.y)/(c.y-b.y);
      var t2 = (c.y===a.y)?1:(y-a.y)/(c.y-a.y);
      xL = b.x + t1*(c.x-b.x);
      xR = a.x + t2*(c.x-a.x);
    }
    if (xL > xR) { var tmp=xL; xL=xR; xR=tmp; }
    ctx.fillRect(Math.floor(xL), y, Math.ceil(xR-xL)+1, 1);
  }
}

// Wrap a real ctx so callers can draw in PC_ART (base 56) space; every coordinate
// is scaled by k about the origin (ox,oy) and lengths/radii/fonts scale with it.
// measureText reports in base units (real width / k) so text positioned in base
// coordinates centers correctly once scaled. Lets the detailed art (authored for
// a 56px cell) fill any CELL size unchanged.
function scaleCtx(ctx, ox, oy, k) {
  function tx(x) { return ox + (x - ox) * k; }
  function ty(y) { return oy + (y - oy) * k; }
  return {
    setColor: function(c) { ctx.setColor(c); },
    setAlpha: function(a) { ctx.setAlpha(a); },
    setLineWidth: function(w) { ctx.setLineWidth(Math.max(1, w * k)); },
    setFont: function(sz, f) { ctx.setFont(sz * k, f); },
    measureText: function(t) {
      var m = ctx.measureText(t);
      return { width: m.width / k, height: m.height / k };
    },
    fillRect: function(x, y, w, h) { ctx.fillRect(tx(x), ty(y), w * k, h * k); },
    strokeRect: function(x, y, w, h) { ctx.strokeRect(tx(x), ty(y), w * k, h * k); },
    fillRoundRect: function(x, y, w, h, r) { ctx.fillRoundRect(tx(x), ty(y), w * k, h * k, r * k); },
    fillCircle: function(x, y, r) { ctx.fillCircle(tx(x), ty(y), r * k); },
    drawCircle: function(x, y, r) { ctx.drawCircle(tx(x), ty(y), r * k); },
    drawLine: function(x1, y1, x2, y2) { ctx.drawLine(tx(x1), ty(y1), tx(x2), ty(y2)); },
    fillText: function(t, x, y) { ctx.fillText(t, tx(x), ty(y)); },
    fillPolygon: function(p) {
      var q = [];
      for (var i = 0; i < p.length; i += 2) { q.push(tx(p[i])); q.push(ty(p[i + 1])); }
      ctx.fillPolygon(q);
    }
  };
}

function drawCell(ctx, r, c, s, sx, sy) {
  var idx = r*MCOLS+c;
  var fog = s.fog[idx];
  if (fog===0) return;
  var terr = s.map[idx];
  var dim = fog===1;

  // Draw all cell art in PC_ART space, scaled to fill the live CELL.
  ctx = scaleCtx(ctx, sx, sy, CELL / PC_ART);

  // Background fill — white hexagon. Filling the hex (not the box) also wipes any
  // art that bled in from the row above, since their hexes never overlap.
  ctx.setColor('#FFFFFF');
  ctx.fillPolygon(hexPts(sx, sy, PC_ART));
  ctx.setColor('#000000');
  if (terr === T_OCEAN) {
    // Full stipple, masked to the hexagon so the texture doesn't square off.
    for (var oy = 0; oy < PC_ART; oy += 2) {
      var ooff = (oy % 4 === 0) ? 0 : 1;
      for (var ox = ooff; ox < PC_ART; ox += 2) {
        if (inHex(ox, oy, PC_ART)) ctx.fillRect(sx + ox, sy + oy, 1, 1);
      }
    }
  } else if (terr === T_COAST) {
    // Sparser stipple — every 4th pixel, masked to the hexagon
    for (var py = 0; py < PC_ART; py += 4) {
      for (var px = (py % 8 === 0) ? 0 : 2; px < PC_ART; px += 4) {
        if (inHex(px, py, PC_ART)) ctx.fillRect(sx + px, sy + py, 1, 1);
      }
    }
  }

  // Terrain details — 56px cells with rich detail
  ctx.setColor('#000000');
  if (terr===T_OCEAN) {
    // Four rows of waves across the cell
    for (var w=0; w<4; w++) {
      var wy = sy + 6 + w*13;
      var wo = ((c+w)&1)*10;
      thickLine(ctx, sx+wo, wy+5, sx+wo+10, wy);
      thickLine(ctx, sx+wo+10, wy, sx+wo+20, wy+5);
      thickLine(ctx, sx+wo+20, wy+5, sx+wo+30, wy);
      if (wo+30 < PC_ART) thickLine(ctx, sx+wo+30, wy, sx+wo+40, wy+5);
    }
  } else if (terr===T_COAST) {
    // Gentle waves in upper half
    thickLine(ctx, sx+2, sy+16, sx+14, sy+11);
    thickLine(ctx, sx+14, sy+11, sx+28, sy+16);
    thickLine(ctx, sx+28, sy+16, sx+42, sy+11);
    thickLine(ctx, sx+42, sy+11, sx+54, sy+16);
    // Sand dots along bottom (beach)
    for (var d=0; d<6; d++) {
      ctx.fillCircle(sx+6+d*8, sy+38+((d%3)*4), 2);
    }
  } else if (terr===T_PLAINS) {
    // Wheat stubble
    ctx.fillRect(sx+10, sy+22, 10, 2);
    ctx.fillRect(sx+30, sy+18, 8, 2);
    ctx.fillRect(sx+18, sy+34, 12, 2);
    ctx.fillRect(sx+40, sy+30, 8, 2);
    ctx.fillRect(sx+8, sy+42, 6, 2);
  } else if (terr===T_GRASS) {
    // 4 grass tufts — clear black blades
    thickLine(ctx, sx+10, sy+48, sx+6, sy+28);
    thickLine(ctx, sx+10, sy+48, sx+14, sy+30);
    thickLine(ctx, sx+10, sy+48, sx+10, sy+26);
    thickLine(ctx, sx+26, sy+50, sx+22, sy+28);
    thickLine(ctx, sx+26, sy+50, sx+30, sy+30);
    thickLine(ctx, sx+26, sy+50, sx+26, sy+26);
    thickLine(ctx, sx+42, sy+46, sx+38, sy+26);
    thickLine(ctx, sx+42, sy+46, sx+46, sy+28);
    thickLine(ctx, sx+42, sy+46, sx+42, sy+24);
    // Small tuft
    thickLine(ctx, sx+18, sy+40, sx+15, sy+30);
    thickLine(ctx, sx+18, sy+40, sx+21, sy+32);
  } else if (terr===T_FOREST) {
    // Tree 1 — left, medium
    fillTri(ctx, sx+14, sy+6, sx+4, sy+30, sx+24, sy+30);
    ctx.fillRect(sx+12, sy+30, 4, 12);
    // Tree 2 — center-right, tall
    fillTri(ctx, sx+36, sy+2, sx+24, sy+30, sx+48, sy+30);
    ctx.fillRect(sx+34, sy+30, 4, 14);
    // Tree 3 — small understory
    fillTri(ctx, sx+24, sy+18, sx+18, sy+34, sx+30, sy+34);
    ctx.fillRect(sx+23, sy+34, 3, 8);
    // Ground line
    ctx.fillRect(sx+2, sy+44, 52, 2);
  } else if (terr===T_HILLS) {
    // Three overlapping hills
    fillTri(ctx, sx+16, sy+14, sx+2, sy+44, sx+30, sy+44);
    ctx.setColor('#FFFFFF');
    fillTri(ctx, sx+34, sy+10, sx+18, sy+44, sx+50, sy+44);
    ctx.setColor('#000000');
    // Outlines for all hills
    thickLine(ctx, sx+2, sy+44, sx+16, sy+14);
    thickLine(ctx, sx+16, sy+14, sx+30, sy+44);
    thickLine(ctx, sx+18, sy+44, sx+34, sy+10);
    thickLine(ctx, sx+34, sy+10, sx+50, sy+44);
    // Hatching on front hill for depth
    for (var h=0; h<3; h++) {
      var hy = sy+24+h*7;
      var hw = 6+h*4;
      ctx.fillRect(sx+16-hw/2, hy, hw, 1);
    }
    ctx.fillRect(sx+2, sy+44, 50, 2);
  } else if (terr===T_MOUNTAIN) {
    // Large peak — filled
    fillTri(ctx, sx+28, sy+2, sx+6, sy+48, sx+50, sy+48);
    // Secondary ridge
    fillTri(ctx, sx+14, sy+18, sx+2, sy+48, sx+26, sy+48);
    // Snow cap — white
    ctx.setColor('#FFFFFF');
    fillTri(ctx, sx+28, sy+2, sx+22, sy+16, sx+34, sy+16);
    // Ridge detail
    fillTri(ctx, sx+14, sy+18, sx+10, sy+28, sx+18, sy+28);
    // Outlines
    ctx.setColor('#000000');
    thickLine(ctx, sx+6, sy+48, sx+28, sy+2);
    thickLine(ctx, sx+28, sy+2, sx+50, sy+48);
    thickLine(ctx, sx+2, sy+48, sx+14, sy+18);
    thickLine(ctx, sx+14, sy+18, sx+26, sy+48);
    ctx.fillRect(sx+4, sy+48, 48, 2);
    // Snow line
    thickLine(ctx, sx+22, sy+16, sx+34, sy+16);
    // Rock texture lines
    thickLine(ctx, sx+20, sy+28, sx+28, sy+24);
    thickLine(ctx, sx+32, sy+30, sx+38, sy+28);
  } else if (terr===T_DESERT) {
    // Dune curves
    // Large dune
    thickLine(ctx, sx+2, sy+38, sx+20, sy+26);
    thickLine(ctx, sx+20, sy+26, sx+40, sy+38);
    // Smaller dune
    thickLine(ctx, sx+22, sy+46, sx+36, sy+34);
    thickLine(ctx, sx+36, sy+34, sx+54, sy+42);
    // Cactus
    ctx.fillRect(sx+12, sy+8, 3, 20);
    ctx.fillRect(sx+8, sy+12, 4, 3);
    ctx.fillRect(sx+15, sy+16, 4, 3);
    // Stipple dots
    ctx.fillCircle(sx+36, sy+14, 2);
    ctx.fillCircle(sx+46, sy+20, 2);
    ctx.fillCircle(sx+28, sy+10, 2);
  } else if (terr===T_SWAMP) {
    // Water ripples
    ctx.fillRect(sx+4, sy+40, 16, 2);
    ctx.fillRect(sx+26, sy+44, 18, 2);
    ctx.fillRect(sx+10, sy+48, 14, 2);
    ctx.fillRect(sx+34, sy+38, 12, 2);
    // Reeds
    ctx.fillRect(sx+10, sy+10, 2, 28);
    ctx.fillCircle(sx+11, sy+9, 4);
    ctx.fillRect(sx+11, sy+6, 2, 6);
    ctx.fillRect(sx+26, sy+12, 2, 26);
    ctx.fillCircle(sx+27, sy+11, 4);
    ctx.fillRect(sx+27, sy+8, 2, 6);
    ctx.fillRect(sx+42, sy+16, 2, 22);
    ctx.fillCircle(sx+43, sy+15, 4);
    ctx.fillRect(sx+43, sy+12, 2, 6);
    // Small reed
    ctx.fillRect(sx+18, sy+20, 2, 18);
    ctx.fillCircle(sx+19, sy+19, 3);
  }

  // Dim cells (explored but out of sight): overlay a stipple to fade them
  if (dim) {
    ctx.setColor('#FFFFFF');
    for (var dy = 0; dy < PC_ART; dy += 2) {
      var doff = (dy % 4 === 0) ? 0 : 1;
      for (var dx = doff; dx < PC_ART; dx += 2) {
        if (inHex(dx, dy, PC_ART)) ctx.fillRect(sx + dx, sy + dy, 1, 1);
      }
    }
  }

  // Hex outline
  ctx.setColor('#000000');
  ctx.setLineWidth(1);
  var hp = hexPts(sx, sy, PC_ART);
  for (var e = 0; e < 6; e++) {
    var a = e * 2, b = ((e + 1) % 6) * 2;
    ctx.drawLine(hp[a], hp[a + 1], hp[b], hp[b + 1]);
  }
}

// Draw unit as a detailed warrior figure inside badge
function drawUnitIcon(ctx, type, cx, cy, r, light) {
  var col = light ? '#FFFFFF' : '#000000';
  var alt = light ? '#000000' : '#FFFFFF';
  ctx.setColor(col);
  switch(type) {
    case U_WARRIOR: // Standing warrior with sword + round shield
      // Head
      ctx.fillCircle(cx, cy-9, 4);
      // Body
      ctx.fillRect(cx-2, cy-5, 4, 10);
      // Legs apart
      thickLine(ctx, cx-1, cy+5, cx-5, cy+12);
      thickLine(ctx, cx+1, cy+5, cx+5, cy+12);
      // Shield (left arm) — small round shield
      ctx.fillCircle(cx-7, cy-1, 5);
      ctx.setColor(alt);
      ctx.drawCircle(cx-7, cy-1, 3);
      ctx.setColor(col);
      // Sword (right arm) — raised
      ctx.fillRect(cx+5, cy-10, 2, 12);
      ctx.fillRect(cx+3, cy+0, 6, 2); // crossguard
      break;
    case U_SETTLER: // Person with bundle/pack on back
      // Head
      ctx.fillCircle(cx-2, cy-8, 4);
      // Body leaning forward
      ctx.fillRect(cx-4, cy-4, 4, 9);
      // Legs walking
      thickLine(ctx, cx-3, cy+5, cx-7, cy+12);
      thickLine(ctx, cx-1, cy+5, cx+3, cy+12);
      // Big pack on back
      ctx.fillRect(cx+0, cy-7, 9, 11);
      ctx.setColor(alt);
      ctx.drawLine(cx+3, cy-4, cx+3, cy+2);
      ctx.drawLine(cx+6, cy-4, cx+6, cy+2);
      ctx.setColor(col);
      // Walking stick
      thickLine(ctx, cx-8, cy-4, cx-5, cy+12);
      break;
    case U_ARCHER: // Figure drawing a bow
      // Head
      ctx.fillCircle(cx-2, cy-9, 4);
      // Body
      ctx.fillRect(cx-4, cy-5, 4, 10);
      // Legs
      thickLine(ctx, cx-3, cy+5, cx-5, cy+12);
      thickLine(ctx, cx-1, cy+5, cx+2, cy+12);
      // Bow (right side) — curved arc
      ctx.drawCircle(cx+6, cy-1, 9);
      ctx.drawCircle(cx+6, cy-1, 10);
      // Bowstring
      ctx.drawLine(cx+5, cy-10, cx+5, cy+8);
      // Arrow
      ctx.fillRect(cx-5, cy-2, 12, 2);
      fillTri(ctx, cx+8, cy-4, cx+8, cy+2, cx+12, cy-1);
      // Left arm pulling string
      thickLine(ctx, cx-4, cy-3, cx+0, cy-1);
      break;
    case U_SPEARMAN: // Figure holding long spear upright + small shield
      // Head
      ctx.fillCircle(cx-1, cy-8, 4);
      // Body
      ctx.fillRect(cx-3, cy-4, 4, 10);
      // Legs
      thickLine(ctx, cx-2, cy+6, cx-5, cy+12);
      thickLine(ctx, cx, cy+6, cx+3, cy+12);
      // Spear (tall vertical shaft + leaf blade)
      ctx.fillRect(cx+5, cy-14, 2, 26);
      fillTri(ctx, cx+6, cy-16, cx+3, cy-12, cx+9, cy-12);
      // Small round shield on left
      ctx.fillCircle(cx-6, cy+0, 4);
      ctx.setColor(alt);
      ctx.fillCircle(cx-6, cy+0, 2);
      break;
    case U_SWORDSMAN: // Armored warrior with big sword
      // Helmet (bigger head with flat top)
      ctx.fillRect(cx-5, cy-13, 10, 3);
      ctx.fillCircle(cx, cy-8, 5);
      // Body (wider = armored)
      ctx.fillRect(cx-4, cy-3, 8, 10);
      // Legs
      thickLine(ctx, cx-2, cy+7, cx-5, cy+13);
      thickLine(ctx, cx+2, cy+7, cx+5, cy+13);
      // Big sword right — diagonal slash pose
      thickLine(ctx, cx+4, cy-2, cx+10, cy-10);
      thickLine(ctx, cx+5, cy-2, cx+11, cy-10);
      ctx.fillRect(cx+2, cy-2, 6, 2); // crossguard
      // Shield left
      ctx.fillRect(cx-10, cy-4, 6, 10);
      ctx.setColor(alt);
      ctx.fillRect(cx-9, cy-2, 4, 6);
      break;
    case U_HORSEMAN: // Rider on horse
      // Horse body
      ctx.setColor(col);
      ctx.fillRect(cx-10, cy+1, 18, 7);
      // Horse legs
      thickLine(ctx, cx-8, cy+8, cx-9, cy+13);
      thickLine(ctx, cx-4, cy+8, cx-5, cy+13);
      thickLine(ctx, cx+4, cy+8, cx+3, cy+13);
      thickLine(ctx, cx+7, cy+8, cx+6, cy+13);
      // Horse head + neck
      thickLine(ctx, cx+8, cy+2, cx+11, cy-4);
      thickLine(ctx, cx+9, cy+2, cx+12, cy-4);
      ctx.fillCircle(cx+12, cy-5, 3);
      // Horse tail
      thickLine(ctx, cx-10, cy+2, cx-13, cy-2);
      // Rider body
      ctx.fillRect(cx-2, cy-3, 5, 6);
      // Rider head
      ctx.fillCircle(cx+0, cy-7, 3);
      // Rider spear
      ctx.fillRect(cx+3, cy-13, 2, 14);
      fillTri(ctx, cx+4, cy-15, cx+2, cy-12, cx+6, cy-12);
      break;
    case U_CATAPULT: // Siege engine with arm
      ctx.setColor(col);
      // Base frame
      ctx.fillRect(cx-10, cy+5, 20, 4);
      // Wheels
      ctx.fillCircle(cx-7, cy+11, 4);
      ctx.fillCircle(cx+7, cy+11, 4);
      ctx.setColor(alt);
      ctx.fillCircle(cx-7, cy+11, 2);
      ctx.fillCircle(cx+7, cy+11, 2);
      ctx.setColor(col);
      // Upright supports
      ctx.fillRect(cx-3, cy-2, 3, 9);
      ctx.fillRect(cx+2, cy-2, 3, 9);
      // Throwing arm
      thickLine(ctx, cx-8, cy-1, cx+8, cy-8);
      thickLine(ctx, cx-7, cy-1, cx+9, cy-8);
      // Bucket/sling at end
      ctx.fillCircle(cx-8, cy-1, 3);
      // Boulder
      ctx.fillCircle(cx+9, cy-9, 3);
      break;
    case U_KNIGHT: // Mounted armored knight with lance
      // Horse body
      ctx.setColor(col);
      ctx.fillRect(cx-10, cy+2, 18, 6);
      // Horse legs
      thickLine(ctx, cx-8, cy+8, cx-9, cy+13);
      thickLine(ctx, cx-4, cy+8, cx-5, cy+13);
      thickLine(ctx, cx+4, cy+8, cx+3, cy+13);
      thickLine(ctx, cx+7, cy+8, cx+6, cy+13);
      // Horse head
      thickLine(ctx, cx+8, cy+3, cx+11, cy-3);
      thickLine(ctx, cx+9, cy+3, cx+12, cy-3);
      ctx.fillCircle(cx+12, cy-4, 3);
      // Horse tail
      thickLine(ctx, cx-10, cy+3, cx-13, cy-1);
      // Rider (armored — wider)
      ctx.fillRect(cx-4, cy-3, 7, 7);
      // Helmet with visor
      ctx.fillRect(cx-4, cy-10, 8, 4);
      ctx.fillCircle(cx, cy-7, 4);
      ctx.setColor(alt);
      ctx.fillRect(cx-2, cy-8, 4, 2); // visor slit
      ctx.setColor(col);
      // Plume on helmet
      fillTri(ctx, cx, cy-14, cx-3, cy-10, cx+3, cy-10);
      // Lance — long horizontal
      ctx.fillRect(cx+3, cy-5, 12, 2);
      fillTri(ctx, cx+15, cy-6, cx+15, cy-2, cx+18, cy-4);
      break;
    case U_CROSSBOW: // Figure with crossbow weapon
      // Head
      ctx.fillCircle(cx-1, cy-9, 4);
      // Body
      ctx.fillRect(cx-3, cy-5, 4, 10);
      // Legs
      thickLine(ctx, cx-2, cy+5, cx-5, cy+12);
      thickLine(ctx, cx, cy+5, cx+3, cy+12);
      // Crossbow — horizontal bow on stock
      ctx.fillRect(cx+1, cy-2, 10, 2); // stock
      ctx.fillRect(cx-2, cy-6, 2, 10); // bow vertical
      // Bow arms angled
      thickLine(ctx, cx-1, cy-6, cx+3, cy-9);
      thickLine(ctx, cx-1, cy+3, cx+3, cy+6);
      // Bolt
      ctx.fillRect(cx+3, cy-2, 8, 1);
      fillTri(ctx, cx+11, cy-3, cx+11, cy+0, cx+14, cy-1);
      break;
    case U_MUSKETEER: // Soldier with musket + hat
      // Big hat
      ctx.fillRect(cx-7, cy-13, 14, 3);
      ctx.fillCircle(cx, cy-9, 4);
      // Body (coat)
      ctx.fillRect(cx-3, cy-5, 6, 10);
      // Belt
      ctx.setColor(alt);
      ctx.fillRect(cx-3, cy+1, 6, 2);
      ctx.setColor(col);
      // Legs
      thickLine(ctx, cx-2, cy+5, cx-4, cy+13);
      thickLine(ctx, cx+2, cy+5, cx+4, cy+13);
      // Musket — held diagonally
      thickLine(ctx, cx+4, cy-3, cx+11, cy-11);
      thickLine(ctx, cx+5, cy-3, cx+12, cy-11);
      ctx.fillRect(cx+4, cy-3, 3, 6); // stock
      // Bayonet tip
      fillTri(ctx, cx+11, cy-13, cx+10, cy-11, cx+13, cy-11);
      break;
    case U_CANNON: // Cannon on wheels
      ctx.setColor(col);
      // Barrel
      ctx.fillRect(cx-10, cy-3, 18, 5);
      // Muzzle flare
      fillTri(ctx, cx+8, cy-5, cx+8, cy+3, cx+14, cy-1);
      // Carriage
      ctx.fillRect(cx-12, cy+2, 22, 3);
      // Wheels
      ctx.fillCircle(cx-8, cy+8, 4);
      ctx.fillCircle(cx+6, cy+8, 4);
      ctx.setColor(alt);
      ctx.fillCircle(cx-8, cy+8, 2);
      ctx.fillCircle(cx+6, cy+8, 2);
      ctx.setColor(col);
      // Trail/handle
      thickLine(ctx, cx-12, cy+3, cx-16, cy+8);
      // Cannonballs stacked
      ctx.fillCircle(cx-4, cy+10, 2);
      ctx.fillCircle(cx+0, cy+10, 2);
      ctx.fillCircle(cx-2, cy+8, 2);
      break;
    case U_FRIGATE: // Sailing ship with mast + sails
      ctx.setColor(col);
      // Hull
      fillTri(ctx, cx-12, cy+4, cx+12, cy+4, cx, cy+10);
      ctx.fillRect(cx-12, cy+2, 24, 4);
      // Mast
      ctx.fillRect(cx-1, cy-12, 3, 16);
      // Main sail — filled triangle
      fillTri(ctx, cx+2, cy-10, cx+2, cy+2, cx+12, cy-2);
      // Rear sail
      fillTri(ctx, cx-1, cy-8, cx-1, cy+0, cx-8, cy-2);
      // Flag at top
      ctx.fillRect(cx+2, cy-13, 6, 3);
      // Waves underneath
      ctx.setColor(alt);
      thickLine(ctx, cx-10, cy+6, cx-4, cy+4);
      thickLine(ctx, cx-4, cy+4, cx+4, cy+6);
      break;
    case U_GALLEY: // Small oared boat with a single square sail
      ctx.setColor(col);
      // Hull
      fillTri(ctx, cx-11, cy+3, cx+11, cy+3, cx, cy+9);
      ctx.fillRect(cx-11, cy+1, 22, 3);
      // Short mast + square sail
      ctx.fillRect(cx-1, cy-9, 2, 11);
      ctx.fillRect(cx-6, cy-9, 12, 7);
      ctx.setColor(alt);
      ctx.fillRect(cx-4, cy-7, 8, 3);
      ctx.setColor(col);
      // Oars dipping into the water
      thickLine(ctx, cx-9, cy+3, cx-12, cy+8);
      thickLine(ctx, cx-3, cy+3, cx-6, cy+8);
      thickLine(ctx, cx+3, cy+3, cx+6, cy+8);
      thickLine(ctx, cx+9, cy+3, cx+12, cy+8);
      break;
  }
}

function drawUnitOnMap(ctx, u, s, selected, sx, sy) {
  if (s.fog[u.r*MCOLS+u.c]<2 && u.owner!==0) return;
  var isEnemy = u.owner===1;
  var k = CELL / PC_ART;
  var cx = sx + Math.floor(CELL/2);
  var cy = sy + Math.floor(CELL/2);
  // Icon is drawn about the cell center in PC_ART space, scaled to CELL.
  var g = scaleCtx(ctx, cx, cy, k);

  if (selected) {
    // Selected: large black circle with white border (3px ring stays crisp)
    var R = Math.round(22 * k);
    ctx.setColor('#000000');
    ctx.fillCircle(cx, cy, R);
    ctx.setColor('#FFFFFF');
    ctx.drawCircle(cx, cy, R);
    ctx.drawCircle(cx, cy, R+1);
    ctx.drawCircle(cx, cy, R+2);
    drawUnitIcon(g, u.type, cx, cy, 16, true);
  } else if (isEnemy) {
    // Enemy: white circle with thick black border
    var R = Math.round(18 * k);
    ctx.setColor('#FFFFFF');
    ctx.fillCircle(cx, cy, R);
    ctx.setColor('#000000');
    ctx.drawCircle(cx, cy, R);
    ctx.drawCircle(cx, cy, R+1);
    ctx.drawCircle(cx, cy, R+2);
    drawUnitIcon(g, u.type, cx, cy, 14, false);
  } else {
    // Friendly: black circle badge
    var R = Math.round(18 * k);
    ctx.setColor('#000000');
    ctx.fillCircle(cx, cy, R);
    drawUnitIcon(g, u.type, cx, cy, 14, true);
  }

  // HP bar — bottom of cell
  var maxHp = UNITS[u.type].hp;
  if (u.hp < maxHp) {
    var barW = Math.floor((CELL-10)*u.hp/maxHp);
    ctx.setColor('#FFFFFF');
    ctx.fillRect(sx+4, sy+CELL-8, CELL-8, 6);
    ctx.setColor('#000000');
    ctx.fillRect(sx+5, sy+CELL-7, barW, 4);
  }

  // Done indicator — small open circle in top-right
  if (u.owner===0 && u.done) {
    ctx.setColor('#000000');
    ctx.drawCircle(sx+CELL-8, sy+7, 4);
  }

  // Cargo badge — number of carried units, top-left
  if (u.cargo && u.cargo.length > 0) {
    var cb = Math.max(FONT.small + 4, Math.floor(CELL * 0.28));
    ctx.setColor('#000000');
    ctx.fillRect(sx+3, sy+3, cb, cb);
    ctx.setColor('#FFFFFF');
    ctx.setFont(Math.max(FONT.small, Math.floor(cb * 0.7)), 'mono');
    var cs = '' + u.cargo.length;
    var cm = ctx.measureText(cs);
    ctx.fillText(cs, sx+3+Math.floor((cb-cm.width)/2), sy+3+Math.floor((cb-cm.height)/2));
  }
}

function drawCityOnMap(ctx, city, s, sx, sy) {
  if (s.fog[city.r*MCOLS+city.c]<1) return;
  var dim = s.fog[city.r*MCOLS+city.c]===1;
  var own = city.owner===0;
  // Draw the city in PC_ART space, scaled to fill the live CELL.
  ctx = scaleCtx(ctx, sx, sy, CELL / PC_ART);
  // Owner distinction: own = solid black, enemy = stippled (texture)
  ctx.setColor('#000000');
  // Outer wall
  ctx.fillRect(sx+4, sy+10, PC_ART-8, 3);
  ctx.fillRect(sx+4, sy+10, 3, 32);
  ctx.fillRect(sx+PC_ART-7, sy+10, 3, 32);
  ctx.fillRect(sx+4, sy+40, PC_ART-8, 3);
  // Battlements — 6 merlons
  for (var b=0; b<6; b++) {
    ctx.fillRect(sx+6+b*8, sy+5, 4, 7);
  }
  // Buildings inside walls
  ctx.fillRect(sx+10, sy+20, 10, 18);
  ctx.fillRect(sx+24, sy+16, 8, 22);
  ctx.fillRect(sx+36, sy+24, 10, 14);
  // Tower/spire
  fillTri(ctx, sx+28, sy+10, sx+24, sy+18, sx+32, sy+18);
  // Windows — white
  ctx.setColor('#FFFFFF');
  ctx.fillRect(sx+12, sy+24, 4, 4);
  ctx.fillRect(sx+26, sy+20, 4, 4);
  ctx.fillRect(sx+38, sy+28, 4, 4);
  ctx.fillRect(sx+12, sy+32, 4, 4);
  ctx.setColor('#000000');
  // Gate
  ctx.fillRect(sx+Math.floor(PC_ART/2)-4, sy+34, 8, 9);

  // Enemy cities: stipple over wall body to distinguish ownership
  if (!own) {
    ctx.setColor('#FFFFFF');
    fillStipple(ctx, sx+5, sy+13, PC_ART-10, 27);
    ctx.setColor('#000000');
  }

  // Population badge — circle in top-right
  ctx.setColor('#FFFFFF');
  ctx.fillCircle(sx+PC_ART-10, sy+10, 9);
  ctx.setColor('#000000');
  ctx.drawCircle(sx+PC_ART-10, sy+10, 9);
  ctx.drawCircle(sx+PC_ART-10, sy+10, 10);
  ctx.setFont(FONT.small,'mono');
  var popStr = ''+city.pop;
  var pm = ctx.measureText(popStr);
  ctx.fillText(popStr, sx+PC_ART-10-Math.floor(pm.width/2), sy+10-Math.floor(pm.height/2));

  // City name stays inside the tile so it cannot spill into the next map row.
  ctx.setColor('#000000');
  ctx.setFont(FONT.small);
  var label = fitText(ctx, city.name, PC_ART - 4);
  var nm = ctx.measureText(label);
  var labelY = sy + PC_ART - nm.height - 2;
  ctx.setColor('#FFFFFF');
  ctx.fillRect(sx + 2, labelY - 1, PC_ART - 4, nm.height + 2);
  ctx.setColor('#000000');
  ctx.fillText(label, sx+Math.floor((PC_ART-nm.width)/2), labelY);

  // Dim overlay if explored but not visible
  if (dim) {
    ctx.setColor('#FFFFFF');
    fillStipple(ctx, sx, sy, PC_ART, PC_ART);
  }
}

function drawCursor(ctx, s) {
  var sx = tileScreenX(s.cursorC - s.viewC, s.cursorR);
  var sy = tileScreenY(s.cursorR - s.viewR);
  if (sx < MAP_X - CELL || sy < MAP_Y - CELL || sx >= MAP_X + MAP_PX_W || sy >= MAP_Y + MAP_PX_H) return;
  ctx.setColor('#000000');
  // Bold hexagon outline, drawn twice (inset) for an e-ink-readable double ring.
  ctx.setLineWidth(Math.max(3, Math.floor(CELL * 0.06)));
  var hp = hexPts(sx, sy, CELL);
  for (var e = 0; e < 6; e++) {
    var a = e * 2, b = ((e + 1) % 6) * 2;
    ctx.drawLine(hp[a], hp[a + 1], hp[b], hp[b + 1]);
  }
  ctx.setLineWidth(1);
}

// ── Tech screen ──
// Back to map (don't use handleBack — it calls env.back(), which would leave
// the game entirely instead of closing the sub-screen).
function techInput(env, s) {
  if (backPressed(env) || pcChar(env) === 'q') { s.screen = 'map'; return claimed(); }
  var hit = env.input.hit;
  if (hit && hit.indexOf('tech:') === 0) {
    var ti = parseInt(hit.slice(5));
    s.researching[0] = ti;
    s.resProgress[0] = 0;
    s.msg = 'Researching ' + TECHS[ti].name;
    s.screen = 'map';
    return true;
  }
  return pageListInput(env, { stateKey: 'techScroll' });
}

function drawTechScreen(ctx, env, s, W, H) {
  ctx.clear('#FFFFFF');
  ctx.setColor('#000000');
  var y = drawHeader(ctx, env, 'Technology');

  // Current research status
  ctx.setFont(FONT.body);
  if (s.researching[0] >= 0) {
    var rt = TECHS[s.researching[0]];
    ctx.fillText('Researching: ' + rt.name + ' (' + s.resProgress[0] + '/' + rt.cost + ')', PAD, y);
  } else {
    ctx.fillText('Select a tech to research:', PAD, y);
  }
  y += pcLineH(FONT.body) + 2;
  var sciFont = FONT.small;
  ctx.setFont(sciFont);
  ctx.fillText('Science/turn: ' + s.science[0], PAD, y);
  y += pcLineH(sciFont) + GAP;

  // Two text lines per row, so the row has to be tall enough for both at the
  // current font scale — 64px fixed put the second line through the separator.
  var techSubFont = FONT.small;
  var techTop = 6;
  var rowH = Math.max(uiTouchSize(env, 64, { min: 64, max: 96 }),
                      techTop + pcLineH(FONT.body) + pcLineH(techSubFont) + techTop);
  pageList(ctx, env, {
    managed: true,
    items: TECHS.length,
    y: y,
    h: H - y,
    rowH: rowH,
    stateKey: 'techScroll',
    renderItem: function(i, x, iy, w) {
      var ti = TECH_ORDER[i];
      var tech = TECHS[ti];
      var owned = s.techs[0][ti];
      var available = !owned && hasTech(s, 0, tech.prereq);
      var isRes = s.researching[0] === ti;

      if (isRes) {
        ctx.setColor('#000000');
        ctx.fillRect(x, iy + 2, w, rowH - 4);
        ctx.setColor('#FFFFFF');
      } else if (owned) {
        ctx.setColor('#000000');
        fillStipple(ctx, x, iy + 2, w, rowH - 4);
      } else {
        ctx.setColor('#000000');
      }

      ctx.setFont(FONT.body);
      ctx.fillText('[' + ERA_NAMES[tech.era] + '] ' + tech.name, x + 8, iy + techTop);
      ctx.setFont(techSubFont);
      var status = owned ? 'Done' : (available ? 'Cost: ' + tech.cost : 'Needs: ' + (tech.prereq >= 0 ? TECHS[tech.prereq].name : '?'));
      ctx.fillText(fitText(ctx, status + '  Unlocks: ' + tech.unlocks, w - 16),
                   x + 8, iy + techTop + pcLineH(FONT.body));

      if (isRes || owned) ctx.setColor('#000000');
      ctx.fillRect(x, iy + rowH - RULE, w, RULE);

      if (available && !isRes) {
        env.hitZone(x, iy + 2, w, rowH - 4, 'tech:' + ti);
      }
    }
  });
}

// ── City screen art helpers ──

// Collect the city's 6 hex neighbours in a left-to-right panoramic sweep
// (NW, W, SW, NE, E, SE). hexNeighbors returns [W,E,NW,NE,SW,SE]; reorder to
// left-column then right-column for the horizon. Off-map tiles fall back to plains.
function cityAdjTerrain(s, city) {
  var nb = hexNeighbors(city.r, city.c);   // [W,E,NW,NE,SW,SE]
  var order = [nb[2], nb[0], nb[4], nb[3], nb[1], nb[5]];
  var out = [];
  for (var i = 0; i < order.length; i++) {
    var nr = order[i][0], nc = order[i][1];
    if (nr < 0 || nr >= MROWS || nc < 0 || nc >= MCOLS) { out.push(T_PLAINS); continue; }
    out.push(s.map[nr * MCOLS + nc]);
  }
  return out;
}

// Thin-line motif for one terrain type, drawn within a horizontal slice
// [sx, sx+sw] above the horizon. Used to paint the panorama backdrop.
function drawTerrainSlice(ctx, t, sx, sw, top, groundY, sd) {
  ctx.setColor('#000000');
  var cx = sx + sw / 2;
  if (t === T_OCEAN || t === T_COAST) {
    for (var r = 0; r < 2; r++) {
      var wy = groundY - 13 + r * 6;
      for (var wx = sx + 3; wx < sx + sw - 3; wx += 13) ctx.drawLine(wx, wy, wx + 7, wy);
    }
  } else if (t === T_MOUNTAIN) {
    var range = Math.max(1, Math.floor((groundY - top) * 0.32));
    var ptop = top + 4 + (sd % range);
    ctx.drawLine(sx + 1, groundY, cx, ptop);
    ctx.drawLine(cx, ptop, sx + sw - 1, groundY);
    ctx.drawLine(cx - 4, ptop + 7, cx + 4, ptop + 7); // snow line
  } else if (t === T_HILLS) {
    var hy = groundY - 16 - (sd % 8);
    ctx.drawLine(sx + 1, groundY, cx, hy);
    ctx.drawLine(cx, hy, sx + sw - 1, groundY);
  } else if (t === T_FOREST) {
    var ty = groundY - 16 - (sd % 6);
    for (var k = 0; k < 2; k++) {
      var fx = sx + sw * (0.32 + 0.36 * k);
      ctx.drawLine(fx, ty, fx - 5, ty + 13);
      ctx.drawLine(fx, ty, fx + 5, ty + 13);
      ctx.drawLine(fx - 5, ty + 13, fx + 5, ty + 13);
    }
  } else if (t === T_DESERT) {
    var dy = groundY - 8;
    ctx.drawLine(sx + 1, dy + 6, cx, dy);
    ctx.drawLine(cx, dy, sx + sw - 1, dy + 6);
  } else if (t === T_SWAMP) {
    for (var k2 = 0; k2 < 3; k2++) {
      var rx = sx + 6 + k2 * (sw / 3);
      ctx.drawLine(rx, groundY - 13, rx, groundY - 2);
      ctx.drawCircle(rx, groundY - 14, 1);
    }
  } else if (t === T_GRASS) {
    for (var k3 = 0; k3 < 3; k3++) {
      var gx = sx + sw * (0.28 + 0.22 * k3);
      ctx.drawLine(gx, groundY - 2, gx - 2, groundY - 10);
      ctx.drawLine(gx, groundY - 2, gx + 2, groundY - 10);
    }
  } else { // plains — a faint furrow
    ctx.drawLine(sx + sw * 0.3, groundY - 5, sx + sw * 0.62, groundY - 5);
  }
}

// Panorama backdrop assembled from the city's ACTUAL adjacent tiles: each
// neighbour terrain paints one slice across the banner. Drawn before the
// buildings so only the sky/gaps show it. A sun sits in an open slot.
function drawCityPanorama(ctx, x, y, w, h, tiles, seed) {
  ctx.setColor('#000000');
  ctx.setLineWidth(1);
  var groundY = y + h - 5;
  var n = tiles.length;
  var segW = w / n;
  var sd = (seed ^ 0x5bd1e995) & 0x7fffffff;

  // Sun in the first non-mountain slice so it isn't buried behind a peak.
  var sunSeg = 0;
  for (var q = 0; q < n; q++) { if (tiles[q] !== T_MOUNTAIN) { sunSeg = q; break; } }
  var sunX = x + Math.floor((sunSeg + 0.5) * segW);
  var sunR = 8;
  ctx.drawCircle(sunX, y + 15, sunR);
  for (var a = 0; a < 8; a++) {
    var ang = a * Math.PI / 4;
    ctx.drawLine(sunX + Math.cos(ang) * (sunR + 2), y + 15 + Math.sin(ang) * (sunR + 2),
                 sunX + Math.cos(ang) * (sunR + 6), y + 15 + Math.sin(ang) * (sunR + 6));
  }

  for (var i = 0; i < n; i++) {
    sd = rng(sd);
    drawTerrainSlice(ctx, tiles[i], x + i * segW, segW, y, groundY, sd);
  }

  // Full-width horizon so the ground spans corner to corner behind the badges.
  ctx.setColor('#000000');
  ctx.fillRect(x, groundY, w, 3);
}

// One skyline building. roof selects a distinctive rooftop so a structure reads
// as a specific landmark (battlement = walls/castle, dome = library/university,
// silo = granary, awning = marketplace, arch = aqueduct, flat = plain house).
function drawSkylineBldg(ctx, bx, groundY, bw, bh, roof) {
  ctx.setColor('#000000');
  if (roof === 'arch') {
    // aqueduct — low arched structure, no windows
    var ah = Math.max(14, Math.floor(bh * 0.62));
    var ay = groundY - ah;
    ctx.fillRect(bx, ay, bw, ah);
    ctx.setColor('#FFFFFF');
    for (var a = bx + 3; a < bx + bw - 4; a += 7) ctx.fillRect(a, ay + 4, 3, ah - 8);
    ctx.setColor('#000000');
    ctx.fillRect(bx, ay, bw, 3);
    return;
  }
  var by = groundY - bh;
  if (roof === 'silo') {
    ctx.fillRect(bx, by, bw, bh);
    ctx.fillCircle(bx + bw / 2, by, Math.floor(bw / 2)); // domed top
  } else {
    ctx.fillRect(bx, by, bw, bh);
  }
  // rooftop toppers
  if (roof === 'battlement') {
    for (var m = bx; m < bx + bw - 2; m += 6) ctx.fillRect(m, by - 5, 4, 6);
  } else if (roof === 'dome') {
    ctx.fillCircle(bx + bw / 2, by, Math.min(Math.floor(bw / 2), 8));
    ctx.fillRect(bx + bw / 2 - 1, by - 12, 2, 8);       // spire
  } else if (roof === 'awning') {
    fillTri(ctx, bx + bw / 2, by - 11, bx - 1, by, bx + bw + 1, by); // peaked roof
    ctx.fillRect(bx + bw / 2 - 1, by - 19, 2, 9);       // flag pole
    fillTri(ctx, bx + bw / 2 + 1, by - 19, bx + bw / 2 + 1, by - 13, bx + bw / 2 + 9, by - 16);
  }
  // white window grid
  ctx.setColor('#FFFFFF');
  for (var wy = by + 6; wy < groundY - 6; wy += 10) {
    for (var wx = bx + 4; wx < bx + bw - 4; wx += 8) ctx.fillRect(wx, wy, 3, 4);
  }
  ctx.setColor('#000000');
}

function imprRoof(eff) {
  return eff === 'def' ? 'battlement'
       : eff === 'sci' ? 'dome'
       : eff === 'food' ? 'silo'
       : eff === 'gold' ? 'awning'
       : 'arch';
}

// City panorama: a silhouette built from the city's ACTUAL contents — one house
// per population point, with the built-improvement landmarks spread across the
// row (so they read as distinct buildings, not all clumped on the end).
// Returns { landmarks: [{cx, name}] } so the caller can tag each one below.
function drawCitySkyline(ctx, x, y, w, h, city) {
  ctx.setColor('#000000');
  var groundY = y + h - 5;
  ctx.fillRect(x, groundY, w, 3);

  var popHouses = Math.max(1, Math.min(7, city.pop));
  var slots = [];
  for (var i = 0; i < popHouses; i++) slots.push({ roof: 'flat' });
  var nL = city.improvements.length;
  for (var j = 0; j < nL; j++) {
    var im = city.improvements[j];
    var pos = Math.round((j + 1) * (slots.length + 1) / (nL + 1));
    pos = Math.max(0, Math.min(slots.length, pos));
    slots.splice(pos, 0, { roof: imprRoof(IMPR[im].effect), name: IMPR[im].name });
  }

  var n = slots.length;
  var gap = 6;
  var baseBw = Math.max(14, Math.min(34, Math.floor((w - 8 - (n - 1) * gap) / n)));

  // Per-city seed from map position + name, so two same-size cities still get
  // distinct silhouettes (varied building widths, heights and alignment).
  var sd = (((city.r + 1) * 73856093) ^ ((city.c + 1) * 19349663)) & 0x7fffffff;
  for (var ni = 0; ni < city.name.length; ni++) {
    sd = (sd ^ (city.name.charCodeAt(ni) * (ni + 7))) & 0x7fffffff;
  }
  sd = rng(sd);

  // Pass 1: pick each building's width + height, then centre the whole row.
  var widths = [], heights = [], totalW = 0;
  for (var k = 0; k < n; k++) {
    sd = rng(sd);
    var ww, hf;
    if (slots[k].roof === 'flat') {
      ww = baseBw - 5 + ((sd >> 5) % 11);                  // width ±5
      hf = 0.40 + ((sd >> 11) % 100) / 100 * 0.48;         // height 0.40..0.88
    } else {
      ww = baseBw + 2 + ((sd >> 5) % 5);                   // landmarks a touch wider
      hf = 0.74 + ((sd >> 11) % 100) / 100 * 0.16;         // 0.74..0.90 (stay tall)
    }
    ww = Math.max(12, Math.min(36, ww));
    widths.push(ww);
    heights.push(Math.floor((h - 18) * hf));
    totalW += ww;
  }
  totalW += (n - 1) * gap;
  var bx = x + Math.max(2, Math.floor((w - totalW) / 2));

  // Pass 2: draw left-to-right, recording landmark centres for the tag row.
  var landmarks = [];
  for (var k2 = 0; k2 < n; k2++) {
    if (slots[k2].roof !== 'flat') {
      landmarks.push({ cx: bx + Math.floor(widths[k2] / 2), name: slots[k2].name });
    }
    drawSkylineBldg(ctx, bx, groundY, widths[k2], heights[k2], slots[k2].roof);
    bx += widths[k2] + gap;
  }
  return { landmarks: landmarks };
}

// Small monochrome glyph for a yield kind. (x,y) is the box top-left, sz the box.
function drawYieldGlyph(ctx, kind, x, y, sz) {
  ctx.setColor('#000000');
  var cx = x + sz / 2, cy = y + sz / 2;
  if (kind === 'food') {
    // wheat sheaf — three fanning stalks with grain ticks
    var stalks = [[-6, 8], [0, -2], [6, 8]];
    for (var i = 0; i < 3; i++) {
      var ang = stalks[i][0];
      thickLine(ctx, cx, cy + 9, cx + ang, cy - 9);
      for (var g = 0; g < 3; g++) {
        var t = g / 3;
        var gx = cx + ang * (0.2 + t * 0.7);
        var gy = cy + 9 - (18 * (0.2 + t * 0.7));
        ctx.fillRect(gx - 3, gy, 3, 2);
        ctx.fillRect(gx + 1, gy, 3, 2);
      }
    }
  } else if (kind === 'prod') {
    // hammer
    ctx.fillRect(cx - 8, cy - 8, 16, 6);          // head
    ctx.fillRect(cx - 2, cy - 2, 4, 12);          // handle
  } else if (kind === 'gold') {
    // coin
    ctx.fillCircle(cx, cy, 9);
    ctx.setColor('#FFFFFF');
    ctx.drawCircle(cx, cy, 5);
    ctx.fillRect(cx - 1, cy - 5, 2, 10);          // dollar bar
  } else if (kind === 'def') {
    // shield
    ctx.fillPolygon([cx, cy - 9, cx + 8, cy - 5, cx + 8, cy + 2, cx, cy + 10, cx - 8, cy + 2, cx - 8, cy - 5]);
    ctx.setColor('#FFFFFF');
    thickLine(ctx, cx, cy - 5, cx, cy + 5);
    thickLine(ctx, cx - 4, cy - 1, cx + 4, cy - 1);
  }
}

// Glyph for a city improvement, switched on its effect. 40px-ish box.
// fg/bg let it invert when drawn on a filled (selected) row.
function drawImprGlyph(ctx, im, cx, cy, fg, bg) {
  fg = fg || '#000000'; bg = bg || '#FFFFFF';
  ctx.setColor(fg);
  var eff = IMPR[im].effect;
  if (eff === 'def') {
    // castle tower with battlements
    ctx.fillRect(cx - 9, cy - 6, 18, 16);
    for (var m = 0; m < 3; m++) ctx.fillRect(cx - 9 + m * 7, cy - 11, 5, 6);
    ctx.setColor(bg);
    ctx.fillRect(cx - 2, cy + 2, 4, 8);           // door
  } else if (eff === 'sci') {
    // open book
    ctx.fillPolygon([cx - 11, cy - 6, cx - 1, cy - 8, cx - 1, cy + 8, cx - 11, cy + 6]);
    ctx.fillPolygon([cx + 1, cy - 8, cx + 11, cy - 6, cx + 11, cy + 6, cx + 1, cy + 8]);
    ctx.setColor(bg);
    for (var ln = 0; ln < 3; ln++) {
      ctx.fillRect(cx - 9, cy - 3 + ln * 4, 7, 1);
      ctx.fillRect(cx + 3, cy - 3 + ln * 4, 7, 1);
    }
  } else if (eff === 'food') {
    // granary silo — domed
    ctx.fillCircle(cx, cy - 4, 9);
    ctx.fillRect(cx - 9, cy - 4, 18, 13);
    ctx.setColor(bg);
    ctx.fillRect(cx - 6, cy + 1, 12, 2);
  } else if (eff === 'gold') {
    // coin stack
    for (var k = 0; k < 3; k++) {
      ctx.setColor(fg);
      ctx.fillCircle(cx, cy + 6 - k * 6, 8);
      ctx.setColor(bg);
      ctx.drawCircle(cx, cy + 6 - k * 6, 8);
    }
  } else { // grow — aqueduct arches
    ctx.fillRect(cx - 11, cy - 8, 22, 4);
    ctx.fillRect(cx - 11, cy + 6, 22, 4);
    for (var a = -8; a <= 8; a += 8) ctx.fillRect(cx + a - 1, cy - 4, 3, 10);
  }
}

// Labelled progress meter: [label]  [====   ]  value.  Solid-black fill, text outside.
function drawMeter(ctx, x, y, w, label, valStr, frac) {
  ctx.setColor('#000000');
  ctx.setFont(FONT.small);
  var lh = pcLineH(FONT.small);
  var lw = ctx.measureText(label).width;
  ctx.fillText(label, x, y);
  var vw = ctx.measureText(valStr).width;
  ctx.fillText(valStr, x + w - vw, y);   // flush to the right edge
  var barX = x + lw + GAP;
  var barW = w - lw - GAP - vw - GAP;
  var barH = lh - 2;
  var barY = y + 1;
  if (barW < 24) { barW = 24; }
  ctx.setLineWidth(RULE);
  ctx.strokeRect(barX, barY, barW, barH);
  ctx.setLineWidth(1);
  var f = Math.max(0, Math.min(1, frac));
  var fw = Math.floor((barW - 4) * f);
  if (fw > 0) ctx.fillRect(barX + 2, barY + 2, fw, barH - 4);
  return y + lh + 4;
}

// ── City screen ──
function myCityList(s) {
  var out = [];
  for (var i = 0; i < s.cities.length; i++) if (s.cities[i].owner === 0) out.push(i);
  return out;
}

function cityInput(env, s) {
  var myCities = myCityList(s);
  if (myCities.length === 0) { s.screen = 'map'; return true; }
  if (s.cityIdx >= myCities.length) s.cityIdx = 0;
  // claimed(): going back to the map is a screen change INSIDE the game. A
  // bare `true` leaves the Back unclaimed, so the nav stack pops too and the
  // whole game exits along with the city view.
  if (backPressed(env) || pcChar(env) === 'q') { s.screen = 'map'; return claimed(); }

  var hit = env.input.hit;
  if (hit && hit.indexOf('pb:') === 0) {
    var city = s.cities[myCities[s.cityIdx]];
    var parts = hit.split(':');
    city.prodType = parts[1];
    city.prodIdx = parseInt(parts[2]);
    city.prodProgress = 0;
    return true;
  }

  // City nav — pager halves, arrow keys, and horizontal swipes, clamped like
  // the home pager. (Vertical swipes fall through to the build list.)
  var sw = env.input.swipe;
  var goPrev = hit === '_page_prev' || env.input.key === 'ArrowLeft' || (sw && sw.active && sw.dir === 'right');
  var goNext = hit === '_page_next' || env.input.key === 'ArrowRight' || (sw && sw.active && sw.dir === 'left');
  if (goPrev && s.cityIdx > 0) { s.cityIdx--; return true; }
  if (goNext && s.cityIdx < myCities.length - 1) { s.cityIdx++; return true; }

  return pageListInput(env, { stateKey: 'cityBuildScroll' });
}

function drawCityScreen(ctx, env, s, W, H) {
  var myCities = myCityList(s);
  if (myCities.length === 0) { s.screen = 'map'; return; }
  if (s.cityIdx >= myCities.length) s.cityIdx = 0;
  var ci = myCities[s.cityIdx];
  var city = s.cities[ci];

  ctx.clear('#FFFFFF');
  ctx.setColor('#000000');
  var y = drawHeader(ctx, env, city.name);

  var innerX = PAD, innerW = W - PAD * 2;

  // ── City panorama banner ──
  // The banner is a picture, not a text row: keep it a fixed fraction of the
  // screen height so it stays a readable landscape instead of collapsing to a
  // wide 84px sliver on a tall panel.
  var bannerH = clamp(Math.round(H * 0.11), 84, 220);
  var bannerTop = y;
  ctx.setColor('#000000');
  ctx.setLineWidth(RULE);
  ctx.strokeRect(innerX, y, innerW, bannerH);
  ctx.setLineWidth(1);
  // Backdrop landscape fills the whole frame (corners covered later by badges);
  // the skyline is inset so buildings never run under those badges.
  // Floor sized so the FONT.small "Pop"/"Def" caption fits under its number.
  var badgeR = clamp(Math.round(bannerH * 0.24), Math.round(FONT.small * 1.5),
                     Math.max(44, Math.round(FONT.small * 2.6)));
  var skyInset = badgeR * 2 + GAP;
  ctx.clip(innerX + 2, y + 2, innerW - 4, bannerH - 4);
  drawCityPanorama(ctx, innerX + 2, y + 2, innerW - 4, bannerH - 4, cityAdjTerrain(s, city), city.r * 131 + city.c * 17);
  var sky = drawCitySkyline(ctx, innerX + skyInset, y + 2, innerW - skyInset * 2, bannerH - 4, city);
  ctx.unclip();

  // Pop + defence badges in the reserved corners (white-backed, number over label).
  var defBonus = cityDefBonus(s, ci);
  function badge(bx, by, big, small) {
    var R = badgeR;
    var bigF = Math.max(FONT.small, Math.round(R * 0.8));
    var smallF = Math.max(FONT.small, Math.round(R * 0.5));
    var gp = 2;
    ctx.setColor('#FFFFFF');
    ctx.fillCircle(bx, by, R);
    ctx.setColor('#000000');
    ctx.setLineWidth(RULE);
    ctx.drawCircle(bx, by, R);
    ctx.setLineWidth(1);
    var topY = by - Math.floor((bigF + gp + smallF) / 2);
    ctx.setFont(bigF, 'bold');
    var bm = ctx.measureText(big);
    ctx.fillText(big, bx - bm.width / 2, topY);
    ctx.setFont(smallF);
    var sm = ctx.measureText(small);
    ctx.fillText(small, bx - sm.width / 2, topY + bigF + gp);
  }
  var badgeCy = y + Math.floor(bannerH / 2);
  badge(innerX + badgeR + 4, badgeCy, '' + city.pop, 'Pop');
  badge(innerX + innerW - badgeR - 4, badgeCy, '' + defBonus, 'Def');

  y += bannerH;

  // ── Building tags under the skyline ──
  // One small caption per landmark, centred under its building (clamped to the
  // banner), with a short connector tick up to the silhouette.
  var lm = sky.landmarks;
  if (lm.length > 0) {
    var tagFont = FONT.small;
    var tagH = pcLineH(tagFont) + 6;
    ctx.setFont(tagFont);
    ctx.setColor('#000000');
    var prevR = innerX;
    for (var ti = 0; ti < lm.length; ti++) {
      var nm = lm[ti].name;
      var tw = ctx.measureText(nm).width;
      var tcx = lm[ti].cx;
      var tx = Math.round(tcx - tw / 2);
      if (tx < prevR + 4) tx = prevR + 4;                 // avoid overlap with previous
      if (tx + tw > innerX + innerW) tx = innerX + innerW - tw;
      // connector tick from building down into the tag strip
      ctx.fillRect(tcx - 1, y + 1, 2, 5);
      ctx.fillText(nm, tx, y + 7);
      prevR = tx + tw;
    }
    y += tagH;
  }
  y += GAP;

  // ── Yield stat cards ──
  var food = 0, prod = 0, gold = 0;
  var wt = cityWorkTiles(city.r, city.c);
  for (var wi = 0; wi < wt.length; wi++) {
    var nr = wt[wi][0], nc = wt[wi][1];
    if (nr < 0 || nr >= MROWS || nc < 0 || nc >= MCOLS) continue;
    var t = s.map[nr * MCOLS + nc];
    food += TERR_FOOD[t]; prod += TERR_PROD[t]; gold += TERR_GOLD[t];
  }
  // building yield bonuses (mirror endTurn)
  for (var bi = 0; bi < city.improvements.length; bi++) {
    var be = IMPR[city.improvements[bi]].effect, bv = IMPR[city.improvements[bi]].val;
    if (be === 'food') food += bv; else if (be === 'gold') gold += bv;
  }
  var cards = [
    { kind: 'food', val: food },
    { kind: 'prod', val: prod },
    { kind: 'gold', val: gold }
  ];
  var cardW = Math.floor((innerW - GAP * 2) / 3);
  var cardH = Math.max(56, pcLineH(FONT.title) + GAP * 2);
  var glyphSz = Math.round(cardH * 0.5);
  ctx.setLineWidth(RULE);
  for (var c2 = 0; c2 < cards.length; c2++) {
    var cxp = innerX + c2 * (cardW + GAP);
    ctx.setColor('#000000');
    ctx.strokeRect(cxp, y, cardW, cardH);
    drawYieldGlyph(ctx, cards[c2].kind, cxp + 8, y + (cardH - glyphSz) / 2, glyphSz);
    ctx.setColor('#000000');
    ctx.setFont(FONT.title, 'bold');
    var vs = '+' + cards[c2].val;
    var vm = ctx.measureText(vs);
    ctx.fillText(vs, cxp + cardW - vm.width - 10, y + (cardH - vm.height) / 2);
  }
  ctx.setLineWidth(1);
  y += cardH + GAP;

  // ── Growth + production meters ──
  var growReq = CITY_GROW_FOOD * city.pop;
  for (var gi = 0; gi < city.improvements.length; gi++) {
    if (IMPR[city.improvements[gi]].effect === 'grow') growReq = Math.floor(growReq * 0.7);
  }
  y = drawMeter(ctx, innerX, y, innerW, 'Growth', city.food + '/' + growReq, city.food / growReq);

  var prodName = city.prodType === 'unit' ? UNITS[city.prodIdx].name : IMPR[city.prodIdx].name;
  var prodCost = city.prodType === 'unit' ? UNITS[city.prodIdx].cost * 3 : IMPR[city.prodIdx].cost;
  y = drawMeter(ctx, innerX, y, innerW, 'Build', city.prodProgress + '/' + prodCost, city.prodProgress / prodCost);
  ctx.setFont(FONT.small);
  ctx.setColor('#000000');
  ctx.fillText('Now building: ' + prodName, innerX, y);
  y += pcLineH(FONT.small) + 2;

  // ── Buildable list (scrollable) ──
  ctx.setColor('#000000');
  drawCaps(ctx, env, 'Choose production', innerX, y);
  y += FONT.label + GAP;

  var coastal = cityIsCoastal(s, city);
  var builds = [];
  for (var ut = 0; ut < UNITS.length; ut++) {
    if (!canBuild(s, 0, ut)) continue;
    if (UNITS[ut].sea && !coastal) continue;
    builds.push({ kind: 'unit', idx: ut });
  }
  for (var im = 0; im < IMPR.length; im++) {
    if (!hasTech(s, 0, IMPR[im].tech)) continue;
    if (city.improvements.indexOf(im) >= 0) continue;
    builds.push({ kind: 'impr', idx: im });
  }

  // Bottom pager strip (standard control, like home/terminal) when >1 city.
  var pagerH = uiCompactPagerHeight(env);
  var stripH = (myCities.length > 1) ? (RULE + pagerH) : 0;
  var listBottom = H - uiFooterBottomPad(env) - stripH;

  // Same two-line row as the tech list: the name and its stat line both have
  // to fit, so the row grows with the font rather than staying at 60px.
  var buildSubFont = FONT.small;
  var buildTop = 8;
  var rowH = Math.max(uiTouchSize(env, 60, { min: 60, max: 96 }),
                      buildTop + pcLineH(FONT.body) + pcLineH(buildSubFont) + buildTop);
  var listH = listBottom - y;
  pageList(ctx, env, {
    managed: true,
    items: builds.length,
    y: y,
    h: listH,
    rowH: rowH,
    stateKey: 'cityBuildScroll',
    renderItem: function(i, x, iy, w) {
      var b = builds[i];
      var isUnit = b.kind === 'unit';
      var sel = (city.prodType === b.kind) && (city.prodIdx === b.idx);
      var name = isUnit ? UNITS[b.idx].name : IMPR[b.idx].name;
      var cost = isUnit ? UNITS[b.idx].cost * 3 : IMPR[b.idx].cost;
      var sub = isUnit
        ? ('STR ' + UNITS[b.idx].str + '  HP ' + UNITS[b.idx].hp + '  MOV ' + UNITS[b.idx].mov)
        : (IMPR[b.idx].effect.charAt(0).toUpperCase() + IMPR[b.idx].effect.slice(1) + ' +' + IMPR[b.idx].val);

      // selected row: filled black card, white content
      if (sel) { ctx.setColor('#000000'); ctx.fillRect(x, iy + 2, w, rowH - 4); }
      var fg = sel ? '#FFFFFF' : '#000000';

      // icon tile on the left
      var iconBox = rowH - 12;
      var icx = x + 8, icy = iy + 6;
      ctx.setColor(fg);
      ctx.setLineWidth(RULE);
      ctx.strokeRect(icx, icy, iconBox, iconBox);
      ctx.setLineWidth(1);
      var gcx = icx + iconBox / 2, gcy = icy + iconBox / 2;
      if (isUnit) {
        // drawUnitIcon draws at radius 14; scale it to whatever the icon tile
        // ended up being instead of leaving a small glyph in a big box.
        var g = scaleCtx(ctx, gcx, gcy, (iconBox * 0.44) / 14);
        drawUnitIcon(g, b.idx, gcx, gcy, 14, sel);
      } else {
        drawImprGlyph(ctx, b.idx, gcx, gcy, fg, sel ? '#000000' : '#FFFFFF');
      }

      // text block
      var tx = icx + iconBox + 12;
      ctx.setColor(fg);
      ctx.setFont(FONT.body);
      ctx.fillText(name, tx, iy + buildTop);
      ctx.setFont(buildSubFont);
      ctx.fillText(sub, tx, iy + buildTop + pcLineH(FONT.body));

      // cost / hammer on the right
      ctx.setColor(fg);
      ctx.setFont(FONT.body);
      var cs = isUnit ? (cost + 'p') : (cost + 'p');
      var cm = ctx.measureText(cs);
      ctx.fillText(cs, x + w - cm.width - 12, iy + (rowH - cm.height) / 2);

      // separator
      ctx.setColor('#000000');
      ctx.fillRect(x, iy + rowH - RULE, w, RULE);

      env.hitZone(x, iy + 2, w, rowH - 4, 'pb:' + b.kind + ':' + b.idx);
    }
  });

  // Bottom pager strip — shared control (chevrons + dots), like home/terminal.
  if (myCities.length > 1) {
    var stripY = listBottom;
    ctx.setColor('#000000');
    ctx.fillRect(PAD, stripY, W - PAD * 2, RULE);
    drawPageIndicator(ctx, env, s.cityIdx, myCities.length, PAD, stripY + RULE, W - PAD * 2, pagerH);
  }
}

// ── Help screen ──
var HELP_PAGES = [
  { title: 'Controls', lines: [
    'Tap your unit to select it.',
    'Tap an adjacent highlighted tile to move.',
    'Tap an enemy tile to attack.',
    'Tap Build with a Settler to found a city.',
    'Tap Next to cycle units.',
    'Tap End to finish the turn.',
    'Open Menu for Tech, City, Help, New.',
    'Swipe the map to scroll.',
    'Keyboard shortcuts still work.',
  ]},
  { title: 'Gameplay', lines: [
    'Found cities with Settlers using Build.',
    'Cities produce units and buildings.',
    'Research techs to unlock new units.',
    'Move units into enemies to attack.',
    'Build ships in a coastal city.',
    'Move a unit onto a ship to board it.',
    'Move a loaded ship onto shore to unload.',
    'Capture all enemy cities to win!',
  ]},
  { title: 'Units', lines: [
    'Warrior — basic melee fighter',
    'Settler — founds new cities',
    'Archer — ranged attack (2 tiles)',
    'Spearman — strong defense',
    'Swordsman — heavy melee',
    'Horseman — fast (3 moves)',
    'Knight — armored cavalry',
    'Catapult — siege (range 3)',
    'Crossbow — improved ranged',
    'Musketeer — powerful infantry',
    'Cannon — heavy siege (range 4)',
    'Galley — early ship (needs Sailing)',
    'Frigate — warship (needs Navigation)',
  ]},
  { title: 'Terrain', lines: [
    'Plains/Grass — easy to cross',
    'Forest — slow, +1 defense',
    'Hills — slow, +2 defense',
    'Mountain/Ocean — impassable',
    'Desert — fast, no food',
    'Swamp — very slow, -1 defense',
  ]},
];

function helpInput(env, s) {
  var c = pcChar(env);
  if (backPressed(env) || c === 'i' || c === 'q') { s.screen = 'map'; return claimed(); }
  if (s.helpPage == null) s.helpPage = 0;
  var before = s.helpPage;
  var sw = env.input.swipe;
  if (sw && sw.active) {
    if (sw.dir === 'left') s.helpPage++;
    if (sw.dir === 'right') s.helpPage--;
  }
  var k = env.input.key;
  if (k === 'ArrowRight' || k === 'ArrowDown') s.helpPage++;
  if (k === 'ArrowLeft' || k === 'ArrowUp') s.helpPage--;
  s.helpPage = clamp(s.helpPage, 0, HELP_PAGES.length - 1);
  return s.helpPage !== before;
}

function drawHelpScreen(ctx, env, s, W, H) {
  ctx.clear('#FFFFFF');
  ctx.setColor('#000000');
  var y = drawHeader(ctx, env, 'How to play');


  if (s.helpPage == null) s.helpPage = 0;
  s.helpPage = clamp(s.helpPage, 0, HELP_PAGES.length - 1);
  var pages = HELP_PAGES;
  var pg = pages[s.helpPage];

  // Page title: a section label (round 4: no second rule under the header)
  y = sectionLabel(ctx, env, pg.title, y);

  // Page content
  ctx.setFont(FONT.small);
  var lineH = pcLineH(FONT.small) + 2;
  for (var i = 0; i < pg.lines.length; i++) {
    ctx.fillText(pg.lines[i], PAD + 8, y);
    y += lineH;
  }

  // Page indicator at bottom
  var dotY = H - uiFooterBottomPad(env) - 28;
  var dotR = 5, dotGap = 16;
  var dotsW = pages.length * dotGap;
  var dotX = Math.floor((W - dotsW) / 2);
  for (var i = 0; i < pages.length; i++) {
    var cx = dotX + i * dotGap + dotR;
    if (i === s.helpPage) {
      ctx.fillCircle(cx, dotY, dotR);
    } else {
      ctx.drawCircle(cx, dotY, dotR);
    }
  }
  ctx.setFont(FONT.small);
  centerText(ctx, 'Swipe to change page', dotY + 12, W);
}

function paperCivMenuItems(s, selectedUnit) {
  return [
    { label: 'Tech', id: 'menu_tech' },
    { label: 'City', id: 'menu_city' },
    { label: 'Help', id: 'menu_help' },
    { label: s.confirmNew ? 'Sure New' : 'New', id: 'menu_new', filled: s.confirmNew }
  ];
}

function drawPaperCivMenu(ctx, env, s, W, headerY, selectedUnit) {
  var items = paperCivMenuItems(s, selectedUnit);
  env.hitZone(0, headerY, W, env.h - headerY, 'menu_scrim');

  var rowH = uiTouchSize(env, 64, { min: 68, max: 84 });
  var pad = GAP;
  ctx.setFont(FONT.body);
  var menuW = uiTouchSize(env, 220, { min: 240, max: 340 });
  for (var i = 0; i < items.length; i++) {
    menuW = Math.max(menuW, buttonWidth(ctx, items[i].label) + PAD * 2);
  }
  menuW = Math.min(W - PAD * 2, menuW);
  var menuH = items.length * rowH + pad * 2;
  var mx = W - PAD - menuW;
  var my = headerY;

  ctx.setColor('#FFFFFF');
  ctx.fillRect(mx, my, menuW, menuH);
  ctx.setColor('#000000');
  ctx.setLineWidth(RULE);
  ctx.strokeRect(mx, my, menuW, menuH);
  ctx.setLineWidth(1);

  for (var i = 0; i < items.length; i++) {
    var item = items[i];
    var ry = my + pad + i * rowH;
    var pressed = pressing(env, mx, ry, menuW, rowH);
    var filled = item.filled ? !pressed : pressed;
    if (filled) {
      ctx.fillRect(mx, ry, menuW, rowH);
      ctx.setColor('#FFFFFF');
    }
    ctx.setFont(FONT.body);
    ctx.fillText(item.label, mx + PAD, ry + Math.floor((rowH - FONT.body) / 2));
    if (filled) ctx.setColor('#000000');
    if (i < items.length - 1) ctx.fillRect(mx, ry + rowH, menuW, RULE);
    env.hitZone(mx, ry, menuW, rowH, item.id);
  }
}

// Standard header (Back + "PaperCiv" as on the launcher tile + Menu), with
// the empire stats as FONT.small rows under the rule. They used to be squeezed
// beside Back in a ~12px font.
function drawPaperCivHeader(ctx, env, s, cityCount, unitCount) {
  var y = drawHeader(ctx, env, 'PaperCiv', {
    action: { label: s.menu ? 'Close' : 'Menu', id: 'btn_menu', filled: !!s.menu }
  });

  var W = env.w;
  var statW = W - PAD * 2;
  var lh = pcLineH(FONT.small);
  ctx.setFont(FONT.small);
  ctx.setColor('#000000');
  var line1 = 'Turn ' + s.turn + '   Gold ' + s.gold[0] +
              '   Cities ' + cityCount + '   Units ' + unitCount;
  var line2 = 'Research ' + (s.researching[0] >= 0 ? TECHS[s.researching[0]].name : 'none');
  // One row when it fits (wide screens), two otherwise. The fallback
  // pcHeaderY() assumes two, so the map never starts above the stats.
  var one = line1 + '   ' + line2;
  if (ctx.measureText(one).width <= statW) {
    ctx.fillText(one, PAD, y);
    return y + lh + GAP;
  }
  ctx.fillText(fitText(ctx, line1, statW), PAD, y);
  ctx.fillText(fitText(ctx, line2, statW), PAD, y + lh);
  return y + lh * 2 + GAP;
}

// All map-screen input. Runs before render, so it recomputes the map geometry
// itself -- cellAtScreen resolves taps against MAP_X/MAP_Y/CELL, and if render
// were the only place those were set, the first tap of a session would resolve
// against nothing.
function mapInput(env, s) {
  if (s.menu && backPressed(env)) { s.menu = null; s.confirmNew = false; return claimed(); }
  if (handleBack(env)) return true;

  setMapLayout(env, s._hdrY || pcHeaderY(env));
  clampView(s);

  var selUnit = (s.curUnit>=0 && s.curUnit<s.units.length) ? s.units[s.curUnit] : null;
  var key = env.input.key;
  var ch = pcChar(env);

  if (s.phase==='won'||s.phase==='lost') {
    if (env.input.hit==='newgame'||ch==='n') { newGame(env); return true; }
    return false;
  }

  var canMoveUnit = selUnit && selUnit.owner===0 && !selUnit.done && selUnit.moves>0;

  // WASD/Arrows: directly move unit if one is selected and active, else move cursor
  if (key==='ArrowUp'||ch==='w') {
    if (canMoveUnit) {
      moveUnit(s,s.curUnit,-1,0);
      s.cursorR=s.units[s.curUnit].r; s.cursorC=s.units[s.curUnit].c; scrollToCursor(s);
    } else { s.cursorR=Math.max(0,s.cursorR-1); scrollToCursor(s); }
  }
  if (key==='ArrowDown'||ch==='s') {
    if (canMoveUnit) {
      moveUnit(s,s.curUnit,1,0);
      s.cursorR=s.units[s.curUnit].r; s.cursorC=s.units[s.curUnit].c; scrollToCursor(s);
    } else { s.cursorR=Math.min(MROWS-1,s.cursorR+1); scrollToCursor(s); }
  }
  if (key==='ArrowLeft'||ch==='a') {
    if (canMoveUnit) {
      moveUnit(s,s.curUnit,0,-1);
      s.cursorR=s.units[s.curUnit].r; s.cursorC=s.units[s.curUnit].c; scrollToCursor(s);
    } else { s.cursorC=Math.max(0,s.cursorC-1); scrollToCursor(s); }
  }
  if (key==='ArrowRight'||ch==='d') {
    if (canMoveUnit) {
      moveUnit(s,s.curUnit,0,1);
      s.cursorR=s.units[s.curUnit].r; s.cursorC=s.units[s.curUnit].c; scrollToCursor(s);
    } else { s.cursorC=Math.min(MCOLS-1,s.cursorC+1); scrollToCursor(s); }
  }

  // Enter/Space: select unit under cursor, or confirm action
  if (key==='Enter'||ch===' ') {
    var ui=unitAt(s,s.cursorR,s.cursorC,-1);
    if (ui>=0&&s.units[ui].owner===0) {
      s.curUnit=ui;
      s.msg='Tap highlighted tile.';
    }
  }

  // map tap — tap adjacent cell to move, tap unit to select, tap far to pan cursor
  if (!s.menu && env.input.hit==='map') {
    // Nearest hex center to the touch point (Voronoi of centers == the hex grid).
    var tpx = env.input.touch.x, tpy = env.input.touch.y, tr = -1, tc = -1, bestD = 1e9;
    for (var pvr = 0; pvr < VIEW_ROWS; pvr++) {
      for (var pvc = 0; pvc <= VIEW_COLS; pvc++) {
        var pmr = s.viewR + pvr, pmc = s.viewC + pvc;
        if (pmr<0||pmr>=MROWS||pmc<0||pmc>=MCOLS) continue;
        var ccx = tileScreenX(pvc, pmr) + CELL/2, ccy = tileScreenY(pvr) + CELL/2;
        var ddx = tpx-ccx, ddy = tpy-ccy, dd = ddx*ddx+ddy*ddy;
        if (dd < bestD) { bestD = dd; tr = pmr; tc = pmc; }
      }
    }
    if (tc>=0&&tc<MCOLS&&tr>=0&&tr<MROWS) {
      // Ranged units fire first: tap an in-range enemy to shoot it (no melee).
      var rangedReady = selUnit && selUnit.owner===0 && !selUnit.done && UNITS[selUnit.type].range>0;
      var tgtUnit = unitAt(s, tr, tc, -1);
      var enemyInRange = rangedReady && tgtUnit>=0 && s.units[tgtUnit].owner!==0
        && hexDistance(selUnit.r, selUnit.c, tr, tc) <= UNITS[selUnit.type].range;
      if (enemyInRange) {
        rangedAttack(s, s.curUnit, tr, tc);
        s.cursorR=tr; s.cursorC=tc;
      } else if (canMoveUnit) {
        var dr=tr-selUnit.r, dc=tc-selUnit.c;
        // Adjacent hex — move directly there
        if (isHexNeighbor(selUnit.r, selUnit.c, tr, tc)) {
          moveUnit(s,s.curUnit,dr,dc);
          s.cursorR=s.units[s.curUnit].r; s.cursorC=s.units[s.curUnit].c;
        } else if (dr===0&&dc===0) {
          // Tapped on self — do nothing
        } else {
          // Tapped far away — check if it's a unit to select
          var ui=unitAt(s,tr,tc,-1);
          if (ui>=0&&s.units[ui].owner===0) { s.curUnit=ui; s.cursorR=tr; s.cursorC=tc; }
          else { s.cursorR=tr; s.cursorC=tc; }
        }
      } else {
        s.cursorR=tr; s.cursorC=tc;
        var ui=unitAt(s,tr,tc,-1);
        if (ui>=0&&s.units[ui].owner===0) {
          s.curUnit=ui;
          s.msg='Tap highlighted tile.';
        }
      }
    }
  }

  // swipe to scroll
  if (!s.menu && env.input.swipe && env.input.swipe.active) {
    if (env.input.swipe.dir==='up') s.viewR=Math.min(MROWS-VIEW_ROWS,s.viewR+3);
    if (env.input.swipe.dir==='down') s.viewR=Math.max(0,s.viewR-3);
    if (env.input.swipe.dir==='left') s.viewC=Math.min(MCOLS-VIEW_COLS,s.viewC+3);
    if (env.input.swipe.dir==='right') s.viewC=Math.max(0,s.viewC-3);
  }

  // button actions
  if (env.input.hit==='build'||ch==='b') {
    if (selUnit&&selUnit.type===U_SETTLER&&!selUnit.done) foundCity(s,s.curUnit);
  }
  if (env.input.hit==='shoot'||ch==='r') {
    if (selUnit&&UNITS[selUnit.type].range>0&&!selUnit.done) rangedAttack(s,s.curUnit,s.cursorR,s.cursorC);
  }
  if (env.input.hit==='next'||ch==='n') {
    if (!nextUnit(s)) s.msg='All units done. Tap End.';
  }
  if (env.input.hit==='wait'||ch==='f') {
    if (selUnit&&selUnit.owner===0) { selUnit.done=true;selUnit.moves=0; if(!nextUnit(s))s.msg='All done. Tap End.'; }
    s.menu = null;
  }
  if (env.input.hit==='endturn'||ch==='e') endTurn(s);
  if (env.input.hit==='btn_menu') { s.menu = s.menu === 'game' ? null : 'game'; s.confirmNew=false; }
  if (env.input.hit==='menu_scrim') { s.menu=null; s.confirmNew=false; }
  if (env.input.hit==='menu_tech'||ch==='t') { s.screen='tech'; s.menu=null; s.confirmNew=false; }
  if (env.input.hit==='menu_city'||ch==='c') { s.screen='city'; s.menu=null; s.confirmNew=false; }
  if (env.input.hit==='menu_help'||ch==='i') { s.screen='help'; s.menu=null; s.helpScroll=0; s.confirmNew=false; }
  // New game with confirmation
  if (env.input.hit==='menu_new'||ch==='g') {
    if (s.confirmNew) { newGame(env); }
    else { s.confirmNew=true; s.menu='game'; s.msg='Tap New again to start a new game.'; }
  } else if (env.input.hit||key||ch) {
    s.confirmNew=false;
  }
  return true;
}

// ── Main ──
module.exports = {
  name: 'app.paperciv',

  init(env) {
    initState(env, { phase: null });
    if (!env.state.phase) newGame(env);
  },

  onInput(events, env) {
    var s = env.state;
    normalizeTouchHints(s);
    return eachInputEvent(env, events, function (env) {
      if (s.screen === 'tech') return techInput(env, s);
      if (s.screen === 'city') return cityInput(env, s);
      if (s.screen === 'help') return helpInput(env, s);
      return mapInput(env, s);
    });
  },

  render(ctx, env) {
    var W = env.w, H = env.h;
    var s = env.state;
    normalizeTouchHints(s);

    if (s.screen === 'tech') { drawTechScreen(ctx, env, s, W, H); return; }
    if (s.screen === 'city') { drawCityScreen(ctx, env, s, W, H); return; }
    if (s.screen === 'help') { drawHelpScreen(ctx, env, s, W, H); return; }

    ctx.clear('#FFFFFF');
    ctx.setColor('#000000');

    ctx.setFont(FONT.small);
    var p0c=0,p0u=0;
    for (var i=0;i<s.cities.length;i++) if(s.cities[i].owner===0) p0c++;
    for (var i=0;i<s.units.length;i++) if(s.units[i].owner===0) p0u++;

    // Header is the stats/control strip: Back + full-word stats + Menu.
    var hdrY = drawPaperCivHeader(ctx, env, s, p0c, p0u);
    // Publish the header height mapInput sizes the map against.
    s._hdrY = hdrY;
    setMapLayout(env, hdrY);
    if (s._layoutCols !== VIEW_COLS || s._layoutRows !== VIEW_ROWS || s._layoutCell !== CELL) {
      centerViewOnFocus(s);
      s._layoutCols = VIEW_COLS;
      s._layoutRows = VIEW_ROWS;
      s._layoutCell = CELL;
    } else {
      clampView(s);
    }
    var focusUnit = s.units && s.units[s.curUnit];
    if (focusUnit && focusUnit.owner === 0 && s.fog[s.cursorR * MCOLS + s.cursorC] === 0) {
      centerViewOnFocus(s);
    }

    ctx.setColor('#000000');

    // ── Map with clipping ──
    ctx.clip(MAP_X, MAP_Y, MAP_PX_W, MAP_PX_H);

    // Render top-to-bottom so each hex's white fill cleans bleed from the row above.
    // One extra column covers the half-cell offset of odd rows.
    for (var vr = 0; vr < VIEW_ROWS; vr++) {
      for (var vc = 0; vc <= VIEW_COLS; vc++) {
        var mr = s.viewR + vr, mc = s.viewC + vc;
        if (mr<0||mr>=MROWS||mc<0||mc>=MCOLS) continue;
        drawCell(ctx, mr, mc, s, tileScreenX(vc, mr), tileScreenY(vr));
      }
    }

    // cities in view
    for (var i=0;i<s.cities.length;i++) {
      var c=s.cities[i];
      var vr=c.r-s.viewR, vc=c.c-s.viewC;
      if (vr<0||vr>=VIEW_ROWS||vc<0||vc>VIEW_COLS) continue;
      drawCityOnMap(ctx, c, s, tileScreenX(vc, c.r), tileScreenY(vr));
    }

    // units in view
    var selUnit = (s.curUnit>=0 && s.curUnit<s.units.length) ? s.units[s.curUnit] : null;
    for (var i=0;i<s.units.length;i++) {
      var u=s.units[i];
      var vr=u.r-s.viewR, vc=u.c-s.viewC;
      if (vr<0||vr>=VIEW_ROWS||vc<0||vc>VIEW_COLS) continue;
      drawUnitOnMap(ctx, u, s, i===s.curUnit&&u.owner===0, tileScreenX(vc, u.r), tileScreenY(vr));
    }

    // Movement indicators — show valid moves around selected unit
    if (selUnit && selUnit.owner===0 && !selUnit.done && selUnit.moves>0) {
      var hexDirs = hexNeighbors(selUnit.r, selUnit.c);
      for (var di=0; di<hexDirs.length; di++) {
        var mr = hexDirs[di][0], mc = hexDirs[di][1];
        if (mr<0||mr>=MROWS||mc<0||mc>=MCOLS) continue;
        var vr2 = mr-s.viewR, vc2 = mc-s.viewC;
        if (vr2<0||vr2>=VIEW_ROWS||vc2<0||vc2>VIEW_COLS) continue;
        var mterr = s.map[mr*MCOLS+mc];
        var udata2 = UNITS[selUnit.type];
        var occ = unitAt(s, mr, mc, s.curUnit);
        var friendlyHere = occ>=0 && s.units[occ].owner===selUnit.owner;
        // Decide whether the tile is a valid destination, including amphibious
        // embark (land->friendly ship) and disembark (loaded ship->empty land).
        var canMove = false;
        if (udata2.sea) {
          if (isWater(mterr)) canMove = !friendlyHere;
          else if (selUnit.cargo && selUnit.cargo.length>0 && isLandPassable(mterr) && occ<0 && cityAt(s,mr,mc)<0) canMove = true;
        } else {
          if (isWater(mterr)) {
            canMove = friendlyHere && UNITS[s.units[occ].type].sea && shipFreeCap(s.units[occ])>0;
          } else if (mterr!==T_MOUNTAIN && !(TERR_MOVE[mterr]>selUnit.moves && selUnit.moves<udata2.mov)) {
            canMove = !friendlyHere;
          }
        }
        if (!canMove) continue;
        var mx = tileScreenX(vc2, mr), my = tileScreenY(vr2);
        // Draw move dot indicator
        var isEnemy = occ>=0 && s.units[occ].owner!==selUnit.owner;
        if (isEnemy) {
          // Attack indicator — X marks
          ctx.setColor('#000000');
          var acx=mx+CELL/2, acy=my+CELL/2;
          var mark = Math.max(7, Math.floor(CELL * 0.12));
          thickLine(ctx, acx-mark, acy-mark, acx+mark, acy+mark);
          thickLine(ctx, acx-mark, acy+mark, acx+mark, acy-mark);
          // Outline the hex
          ctx.setLineWidth(Math.max(3, Math.floor(CELL * 0.05)));
          var ehp = hexPts(mx, my, CELL);
          for (var ee = 0; ee < 6; ee++) {
            var ea = ee*2, eb = ((ee+1)%6)*2;
            ctx.drawLine(ehp[ea], ehp[ea+1], ehp[eb], ehp[eb+1]);
          }
          ctx.setLineWidth(1);
        } else {
          // Move indicator — dot in center
          var dotR = Math.max(5, Math.floor(CELL * 0.08));
          ctx.setColor('#000000');
          ctx.fillCircle(mx+CELL/2, my+CELL/2, dotR);
          ctx.setColor('#FFFFFF');
          ctx.fillCircle(mx+CELL/2, my+CELL/2, Math.max(3, dotR - 3));
        }
      }
    }

    // Ranged target rings — enemy units a selected ranged unit can shoot.
    if (selUnit && selUnit.owner===0 && !selUnit.done && UNITS[selUnit.type].range>0) {
      var rng = UNITS[selUnit.type].range;
      for (var ui2=0; ui2<s.units.length; ui2++) {
        var en = s.units[ui2];
        if (en.owner===selUnit.owner) continue;
        if (s.fog[en.r*MCOLS+en.c]===0) continue;
        var hd = hexDistance(selUnit.r, selUnit.c, en.r, en.c);
        if (hd<1 || hd>rng) continue;
        var evr = en.r-s.viewR, evc = en.c-s.viewC;
        if (evr<0||evr>=VIEW_ROWS||evc<0||evc>VIEW_COLS) continue;
        var ecx = tileScreenX(evc, en.r)+CELL/2, ecy = tileScreenY(evr)+CELL/2;
        var rr = Math.floor(CELL*0.34);
        ctx.setColor('#000000');
        ctx.setLineWidth(Math.max(2, Math.floor(CELL*0.045)));
        ctx.drawCircle(ecx, ecy, rr);
        ctx.drawCircle(ecx, ecy, Math.floor(rr*0.5));
        // crosshair ticks
        thickLine(ctx, ecx-rr-3, ecy, ecx-rr+5, ecy);
        thickLine(ctx, ecx+rr-5, ecy, ecx+rr+3, ecy);
        thickLine(ctx, ecx, ecy-rr-3, ecx, ecy-rr+5);
        thickLine(ctx, ecx, ecy+rr-5, ecx, ecy+rr+3);
        ctx.setLineWidth(1);
      }
    }

    drawCursor(ctx, s);
    ctx.unclip();

    // ── Bottom Panel ──
    var footerInset = uiFooterHorizontalInset(env);
    ctx.fillRect(footerInset, BTM_Y, W - footerInset * 2, 2);
    var by = BTM_Y + GAP;

    if (s.phase==='won'||s.phase==='lost') {
      // Centered modal box — independent of the (now compact) bottom panel.
      var vbH = 188, vbY = Math.floor((H - vbH) / 2), vbX = PAD, vbW = W - PAD * 2;
      ctx.setColor('#FFFFFF');
      ctx.fillRect(vbX, vbY, vbW, vbH);
      ctx.setColor('#000000');
      ctx.setLineWidth(RULE);
      ctx.strokeRect(vbX, vbY, vbW, vbH);
      ctx.setLineWidth(1);
      ctx.setFont(FONT.heading, 'bold');
      centerText(ctx, s.phase==='won'?'Victory!':'Defeat', vbY+34, W);
      ctx.setFont(FONT.body);
      centerText(ctx, 'Turn '+s.turn, vbY+82, W);
      var ngW = buttonWidth(ctx, 'New game');
      drawButton(ctx, env, 'New game', Math.floor((W - ngW) / 2), vbY+112, ngW, 52, 'newgame', { filled: true });
      return;
    }

    // Bottom bar: a single row of content-sized action buttons packed against
    // the right edge, with status text filling the space to their left.
    // Build/Ranged are mutually exclusive, so there are at most 3 buttons.
    var actions = [];
    if (selUnit && selUnit.owner===0 && selUnit.type===U_SETTLER && !selUnit.done) {
      actions.push({ label: 'Build', id: 'build' });
    }
    if (selUnit && UNITS[selUnit.type].range>0 && !selUnit.done) {
      actions.push({ label: 'Ranged', id: 'shoot' });
    }
    actions.push({ label: 'Next', id: 'next' });
    actions.push({ label: 'End', id: 'endturn' });

    var btnH = pcButtonH(env), btnGap = GAP;
    var minBtnW = uiTouchSize(env, 72, { min: 64, max: 110 });
    ctx.setFont(FONT.body);
    var bx = W - footerInset;
    var actionLeft = bx;
    for (var ai = actions.length - 1; ai >= 0; ai--) {
      var bw = Math.max(minBtnW, buttonWidth(ctx, actions[ai].label));
      bx -= bw;
      drawButton(ctx, env, actions[ai].label, bx, by, bw, btnH, actions[ai].id);
      actionLeft = bx;
      bx -= btnGap;
    }

    // Status text — one descriptive line, one message line, optional city line.
    var statusX = PAD;
    var statusW = Math.max(120, actionLeft - GAP - statusX);
    var smallLH = pcLineH(FONT.small);
    var unitLine = '';
    var terrainLine = '';
    if (selUnit && selUnit.owner===0) {
      var cap = UNITS[selUnit.type].cap || 0;
      var mvLabel;
      if (cap > 0 && selUnit.cargo && selUnit.cargo.length > 0) {
        mvLabel = 'Carrying ' + selUnit.cargo.length + '/' + cap + ' - tap shore';
      } else {
        mvLabel = selUnit.done ? 'Done' : (selUnit.moves>0 ? 'Moves '+selUnit.moves+' - tap tile' : 'Moves 0');
      }
      unitLine = UNITS[selUnit.type].name+'  HP '+selUnit.hp+'/'+UNITS[selUnit.type].hp+'  '+mvLabel;
      if (s.fog[s.cursorR*MCOLS+s.cursorC]>0) {
        terrainLine = tileStatsLine(s.map[s.cursorR*MCOLS+s.cursorC]);
      }
    } else {
      unitLine = 'No unit selected';
      if (s.fog[s.cursorR*MCOLS+s.cursorC]>0) {
        terrainLine = tileStatsLine(s.map[s.cursorR*MCOLS+s.cursorC]);
      }
    }
    // With a unit selected, lead with the unit; otherwise lead with the tile
    // stats so they're never the part fitText() truncates away.
    var line1;
    if (selUnit && selUnit.owner===0) {
      line1 = terrainLine ? unitLine + '   ' + terrainLine : unitLine;
    } else {
      line1 = terrainLine ? terrainLine + '   ' + unitLine : unitLine;
    }
    ctx.setFont(FONT.small);
    ctx.setColor('#000000');
    ctx.fillText(fitText(ctx, line1, statusW), statusX, by);
    ctx.fillText(fitText(ctx, s.msg, statusW), statusX, by + smallLH);

    // city quick-panel if cursor on own city
    var cci = cityAt(s, s.cursorR, s.cursorC);
    if (cci >= 0 && s.cities[cci].owner === 0) {
      var city = s.cities[cci];
      var pn = city.prodType==='unit' ? UNITS[city.prodIdx].name : IMPR[city.prodIdx].name;
      ctx.fillText(fitText(ctx, city.name+' building: '+pn, statusW), statusX, by + smallLH * 2);
    }

    // map hit zone
    if (!s.menu) env.hitZone(MAP_X, MAP_Y, MAP_PX_W, MAP_PX_H, 'map');
    if (s.menu === 'game') drawPaperCivMenu(ctx, env, s, W, hdrY, selUnit);

  },

  destroy(env) { env.cancelTimers(); }
};
