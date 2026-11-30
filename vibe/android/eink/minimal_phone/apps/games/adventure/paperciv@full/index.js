// PaperCiv — a small Civilization for e-ink
// Hex map, 1-3 rival civilizations, a tech tree, cities that work the best
// tiles of their land as they grow, goody huts, go-to orders, rush-buying,
// and three ways to win (conquest, learning, score at the end of time).

// ── Map constants ──
// PC_ART is the native size every per-cell drawing was authored at. CELL is the
// live on-screen cell size (responsive, see setMapLayout). All terrain/unit/city
// art is drawn in PC_ART space and scaled to CELL via scaleCtx() so it fills the
// cell instead of clinging to the top-left corner on larger e-ink layouts.
var PC_ART = 56;
// MCOLS/MROWS are per game (setup picks the world size); applyDims() loads
// them from state before any input or render touches the map.
var MCOLS = 40, MROWS = 30, CELL = 56;
var VIEW_COLS = 10, VIEW_ROWS = 10;
var MAP_X = 4, MAP_Y = 114;
// Hex layout: regular pointy-top hexes, CELL wide and CELL*HEX_K tall, centred
// on a CELL x CELL tile box (the box the art is drawn in), "odd-r" offset (odd
// map rows shoved right by half a cell). Rows pitch at 3/4 of the hex height so
// the slanted edges interlock. HROW is set in setMapLayout alongside CELL.
var HEX_K = 2 / Math.sqrt(3);
var HROW = Math.round(CELL * HEX_K * 0.75);
var MAP_PX_W = VIEW_COLS * CELL, MAP_PX_H = VIEW_ROWS * CELL;
var BTM_Y = MAP_Y + MAP_PX_H + 2;
var VER = 2;

// Map look. 'engraved' = detailed line art on a fine grid, 'wash' = grey
// water and fog with a bold coastline, 'atlas' = white sea, bold coast and a
// dotted grid. Kept per game (Menu > Map style).
var STYLES = ['engraved', 'wash', 'atlas'];
var STYLE_NAMES = { engraved: 'Engraved', wash: 'Ink wash', atlas: 'Atlas' };
var STYLE = 'engraved';

function applyDims(s) {
  MCOLS = s.mc || 40;
  MROWS = s.mr || 30;
  STYLE = s.style && STYLE_NAMES[s.style] ? s.style : 'engraved';
  ART = s.art && ART_NAMES[s.art] ? s.art : 'woodcut';
}

// Vertices of the regular pointy-top hexagon on the [sx,sx+sz] x [sy,sy+sz]
// tile box: sz wide, sz*HEX_K tall, so its tips poke hexOver(sz) above and
// below the box. Vertex order: 0 top, 1 upper-right, 2 lower-right, 3 bottom,
// 4 lower-left, 5 upper-left.
function hexOver(sz) { return sz * (HEX_K - 1) / 2; }
function hexPts(sx, sy, sz) {
  var hw = sz * 0.5, h = sz * HEX_K, q = h * 0.25, top = sy - hexOver(sz);
  return [ sx + hw, top,
           sx + sz, top + q,
           sx + sz, top + h - q,
           sx + hw, top + h,
           sx,      top + h - q,
           sx,      top + q ];
}

// Hex edge (as a vertex pair) facing each hexNeighbors() slot [W,E,NW,NE,SW,SE].
var NB_EDGE = [[4, 5], [1, 2], [5, 0], [0, 1], [3, 4], [2, 3]];

// Half-width of the hex at box-local row ly (for scanline fills clipped to
// the hex); ly runs from -hexOver(sz) to sz + hexOver(sz).
function hexHalfW(ly, sz) {
  var hw = sz * 0.5, h = sz * HEX_K, q = h * 0.25, y = ly + hexOver(sz);
  if (y < 0 || y > h) return 0;
  if (y < q) return hw * (y / q);
  if (y > h - q) return hw * ((h - y) / q);
  return hw;
}

// Is box-local point (lx,ly) inside the hex of a size-sz tile box?
function inHex(lx, ly, sz) {
  return Math.abs(lx - sz / 2) <= hexHalfW(ly, sz);
}

// Screen top-left of a tile's box. vc/vr are view-relative; mr is the absolute
// map row (its parity drives the odd-row half-cell shift).
function tileScreenX(vc, mr) { return MAP_X + vc * CELL + ((mr & 1) ? (CELL >> 1) : 0); }
function tileScreenY(vr) { return MAP_Y + Math.round(hexOver(CELL)) + vr * HROW; }

// Six hex neighbors of (r,c) in odd-r offset coordinates: [W,E,NW,NE,SW,SE].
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
function onMap(r, c) { return r >= 0 && r < MROWS && c >= 0 && c < MCOLS; }

// Offset (odd-r) -> cube coords, for true hex distance.
function offToCube(r, c) {
  var q = c - ((r - (r & 1)) >> 1);
  return [q, r, -q - r];
}
function hexDistance(r1, c1, r2, c2) {
  var a = offToCube(r1, c1), b = offToCube(r2, c2);
  return (Math.abs(a[0] - b[0]) + Math.abs(a[1] - b[1]) + Math.abs(a[2] - b[2])) / 2;
}

// Every on-map tile within `rad` hexes of (r,c), the centre first.
function hexesWithin(r, c, rad) {
  var out = [];
  for (var dr = -rad; dr <= rad; dr++) {
    for (var dc = -rad - 1; dc <= rad + 1; dc++) {
      var nr = r + dr, nc = c + dc;
      if (!onMap(nr, nc)) continue;
      if (hexDistance(r, c, nr, nc) <= rad) out.push([nr, nc]);
    }
  }
  out.sort(function (a, b) { return hexDistance(r, c, a[0], a[1]) - hexDistance(r, c, b[0], b[1]); });
  return out;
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

// Top of the map: right under the stdlib header rule (the year, gold and
// research live in the header row itself). render publishes the real value
// into s._hdrY; this is the fallback for input arriving before the first
// frame. Map taps resolve against MAP_Y, so the two must agree.
function pcHeaderY(env) {
  return uiHeaderTopInset(env) + (PAD - 4) + (FONT.back + 14) + GAP + uiPx(env, 2) + RULE;
}

// Bottom panel: a message line, then the unit card beside the action buttons.
function pcBottomH(env) {
  var smallLH = pcLineH(FONT.small);
  return smallLH + GAP + Math.max(pcButtonH(env), smallLH * 2 + 4) + GAP * 2;
}

// The map is a window onto a bigger world, so it runs edge to edge and fills
// every pixel between the header strip and the bottom panel. Hexes cut by the
// screen edges are drawn partly (VIEW_ROWS/VIEW_COLS count the whole ones the
// view logic scrolls by; one extra row and column are drawn into the margin).
function setMapLayout(env, y) {
  var W = env.w;
  var H = env.h;
  var bottomLimit = H - uiFooterBottomPad(env);
  var availH = Math.max(200, bottomLimit - y - pcBottomH(env));

  // As many columns as fit at the min cell, then the cell sized so they span
  // the full width exactly. Rows follow from that cell size.
  var minCell = pcMinCell(env);
  VIEW_COLS = clamp(Math.floor(W / minCell), 6, MCOLS);
  // Upper bound tracks minCell: a fixed 96px cap pinned the hexes to a third
  // of their intended physical size on a high-dpi panel.
  CELL = clamp(Math.floor(Math.min(W / VIEW_COLS, availH / 3.5)), 40,
               Math.max(96, Math.round(minCell * 1.6)));
  HROW = Math.round(CELL * HEX_K * 0.75);
  VIEW_ROWS = clamp(Math.floor((availH - CELL * HEX_K * 0.25) / HROW), 4, MROWS);
  MAP_PX_W = W;
  MAP_PX_H = availH;
  // Even rows start a quarter cell off the left edge and odd rows end a
  // quarter cell past the right one, so both edges are cut alike.
  MAP_X = Math.round((W - (VIEW_COLS + 0.5) * CELL) / 2);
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

// Word-wrap into lines no wider than maxW.
function wrapLines(ctx, text, maxW) {
  var words = String(text || '').split(' '), lines = [], cur = '';
  for (var i = 0; i < words.length; i++) {
    var next = cur ? cur + ' ' + words[i] : words[i];
    if (cur && ctx.measureText(next).width > maxW) { lines.push(cur); cur = words[i]; }
    else cur = next;
  }
  if (cur) lines.push(cur);
  return lines;
}

// ── Terrain ──
var T_OCEAN=0, T_COAST=1, T_PLAINS=2, T_GRASS=3, T_FOREST=4,
    T_HILLS=5, T_MOUNTAIN=6, T_DESERT=7, T_SWAMP=8;
var TERR_NAME = ['Ocean','Coast','Plains','Grassland','Forest','Hills','Mountain','Desert','Swamp'];
var TERR_MOVE = [99, 99, 1, 1, 2, 2, 99, 1, 3];
var TERR_DEF  = [0, 0, 0, 0, 1, 2, 0, 0, -1];
// Yields of one worked tile. Water feeds and trades a little so coastal
// cities are worth founding; mountains are impassable but can be mined.
var TERR_FOOD = [1, 2, 2, 3, 1, 1, 0, 0, 1];
var TERR_PROD = [0, 0, 1, 1, 2, 2, 1, 0, 0];
var TERR_GOLD = [1, 1, 1, 0, 0, 0, 0, 2, 0];
var TERR_SCI  = [0, 0, 0, 0, 1, 0, 0, 0, 1];

// Compact one-line stats for terrain index `t`: name + nonzero yields + defense.
// e.g. "Forest  F1 P2 S1  +1def" or "Ocean" (no yields). Used in the status bar.
function tileStatsLine(t) {
  var parts = [];
  if (TERR_FOOD[t]) parts.push('F' + TERR_FOOD[t]);
  if (TERR_PROD[t]) parts.push('P' + TERR_PROD[t]);
  if (TERR_GOLD[t]) parts.push('G' + TERR_GOLD[t]);
  if (TERR_SCI[t])  parts.push('S' + TERR_SCI[t]);
  var line = TERR_NAME[t];
  if (parts.length) line += ' ' + parts.join(' ');
  if (TERR_DEF[t]) line += ' ' + (TERR_DEF[t] > 0 ? '+' : '') + TERR_DEF[t] + 'def';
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
  {name:'Philosophy',    cost:90, era:3, prereq:18,  unlocks:'Learning victory'},
];
var T_PHILOSOPHY = 19;
// Real cost: later eras cost more per point. Philosophy also needs every
// other tech known first (techAvailable), so learning is a late-game win.
function techCost(t) { return Math.round(TECHS[t].cost * [2, 7, 16, 30][TECHS[t].era]); }
function techAvailable(s, o, t) {
  if (s.techs[o][t] || !hasTech(s, o, TECHS[t].prereq)) return false;
  if (t === T_PHILOSOPHY) {
    for (var k = 0; k < TECHS.length; k++) if (k !== t && !s.techs[o][k]) return false;
  }
  return true;
}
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
function unitCost(t) { return UNITS[t].cost * 3; }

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
var IMPR_HELP = { food: 'food', sci: 'science', def: 'defence', gold: 'gold', grow: 'growth' };
function imprCost(i) { return IMPR[i].cost; }

var CITY_GROW_FOOD = 10;
var POP_CAP = 6, POP_CAP_AQ = 12;     // a city needs an Aqueduct to grow past 6
var CITY_RADIUS = 2;                  // land a city claims (and can work)
var TURN_LIMIT = 250;

// ── Civilizations ──
var CIVS = [
  { name: 'Romans', adj: 'Roman', cities: ['Rome','Milan','Naples','Venice','Turin','Genoa','Florence','Pisa','Bologna','Verona','Palermo','Bari'] },
  { name: 'Egyptians', adj: 'Egyptian', cities: ['Thebes','Memphis','Giza','Luxor','Aswan','Cairo','Helios','Karnak','Abydos','Sais','Tanis','Edfu'] },
  { name: 'Greeks', adj: 'Greek', cities: ['Athens','Sparta','Corinth','Argos','Delphi','Eretria','Rhodes','Ephesus','Miletus','Megara','Olympia','Knossos'] },
  { name: 'Persians', adj: 'Persian', cities: ['Persepolis','Susa','Pasargadae','Ecbatana','Babylon','Tarsus','Gordion','Bactra','Hamadan','Shiraz','Isfahan','Nineveh'] },
];

var SIZES = { small: [32, 24], normal: [40, 30], large: [52, 40] };
var DIFF = {
  easy:   { aiProd: 0.75, aiSci: 0.8,  peace: 40, gold: 40, mult: 0.7 },
  normal: { aiProd: 1.0,  aiSci: 1.0,  peace: 25, gold: 20, mult: 1.0 },
  hard:   { aiProd: 1.35, aiSci: 1.25, peace: 12, gold: 10, mult: 1.5 },
};

// Calendar: 50-year turns early, slowing to 5-year turns near the end.
function yearOf(turn) {
  var y = -4000, t = 1;
  var steps = [[50, 50], [50, 25], [50, 20], [50, 10], [1e9, 5]];
  for (var i = 0; i < steps.length && t < turn; i++) {
    var n = Math.min(steps[i][0], turn - t);
    y += n * steps[i][1];
    t += n;
  }
  if (y === 0) y = 1;
  return y < 0 ? (-y) + ' BC' : y + ' AD';
}

// ── RNG ──
function rng(seed) {
  seed = (seed * 1103515245 + 12345) & 0x7fffffff;
  return seed;
}
function roll(s, n) { s.rseed = rng(s.rseed); return (s.rseed >> 8) % n; }
function randomSeed() { return 1000 + Math.floor(Math.random() * 899000); }

// ── Map generation — island-continent style ──
function landType(v) {
  if (v < 60) return T_PLAINS;
  if (v < 120) return T_GRASS;
  if (v < 170) return T_FOREST;
  if (v < 200) return T_HILLS;
  if (v < 220) return T_DESERT;
  if (v < 235) return T_SWAMP;
  return T_MOUNTAIN;
}

function generateMap(seed) {
  var map = [];
  var N = MROWS * MCOLS;
  for (var i = 0; i < N; i++) map[i] = T_OCEAN;

  // Continents from random walkers, added until about a third of the world
  // is land, so a large world isn't mostly sea and a small one isn't one blob.
  var area = MROWS * MCOLS, land = 0, target = Math.round(area * 0.36);
  for (var ci = 0; ci < 60 && land < target; ci++) {
    seed = rng(seed);
    var cr = 2 + ((seed >> 4) % (MROWS - 4));
    seed = rng(seed);
    var cc = 2 + ((seed >> 4) % (MCOLS - 4));
    var size = 50 + ((seed >> 8) % 90);
    var wr = cr, wc = cc;
    for (var s = 0; s < size; s++) {
      seed = rng(seed);
      var dir = (seed >> 4) % 4;
      if (dir === 0) wr--; else if (dir === 1) wr++;
      else if (dir === 2) wc--; else wc++;
      if (wr < 1) wr = 1; if (wr >= MROWS-1) wr = MROWS-2;
      if (wc < 1) wc = 1; if (wc >= MCOLS-1) wc = MCOLS-2;
      for (var sp = 0; sp < 3; sp++) {
        var sr = wr, sc = wc;
        if (sp > 0) {
          seed = rng(seed); sr = wr + ((seed >> 2) % 3) - 1;
          seed = rng(seed); sc = wc + ((seed >> 2) % 3) - 1;
        }
        if (sr >= 1 && sr < MROWS-1 && sc >= 1 && sc < MCOLS-1 && map[sr*MCOLS+sc] === T_OCEAN) {
          seed = rng(seed);
          map[sr*MCOLS+sc] = landType((seed >> 4) & 0xff);
          land++;
        }
      }
    }
  }

  // add coast tiles: ocean hexes that touch land on any of their 6 sides
  for (var r = 0; r < MROWS; r++) {
    for (var c = 0; c < MCOLS; c++) {
      if (map[r*MCOLS+c] !== T_OCEAN) continue;
      var nb = hexNeighbors(r, c), adj = false;
      for (var ni = 0; ni < nb.length; ni++) {
        var nr = nb[ni][0], nc = nb[ni][1];
        if (!onMap(nr, nc)) continue;
        if (map[nr*MCOLS+nc] > T_COAST) { adj = true; break; }
      }
      if (adj) map[r*MCOLS+c] = T_COAST;
    }
  }

  return {map: map, seed: seed};
}

// Start tiles: plains or grass on the biggest landmasses, each as far from
// the others as the map allows. Very small islands only as a last resort.
function pickStarts(map, n) {
  var N = MROWS * MCOLS, isl = [], sizes = [];
  for (var i = 0; i < N; i++) isl.push(-1);
  for (var i2 = 0; i2 < N; i2++) {
    if (isl[i2] >= 0 || !isLandPassable(map[i2])) continue;
    var id = sizes.length, q = [i2], cnt = 0;
    isl[i2] = id;
    while (q.length) {
      var cur = q.pop(); cnt++;
      var nb = hexNeighbors(Math.floor(cur / MCOLS), cur % MCOLS);
      for (var k = 0; k < 6; k++) {
        if (!onMap(nb[k][0], nb[k][1])) continue;
        var ni = nb[k][0]*MCOLS + nb[k][1];
        if (isl[ni] < 0 && isLandPassable(map[ni])) { isl[ni] = id; q.push(ni); }
      }
    }
    sizes.push(cnt);
  }
  var cand = [];
  for (var j = 0; j < N; j++) {
    var r = Math.floor(j / MCOLS), c = j % MCOLS;
    if (r < 4 || r >= MROWS - 4 || c < 4 || c >= MCOLS - 4) continue;
    if (map[j] !== T_PLAINS && map[j] !== T_GRASS) continue;
    cand.push({ r: r, c: c, size: sizes[isl[j]] });
  }
  var starts = [];
  for (var o = 0; o < n; o++) {
    var best = null, bs = -1e9;
    for (var m = 0; m < cand.length; m++) {
      var cd = cand[m], dmin = 99;
      for (var a = 0; a < starts.length; a++) dmin = Math.min(dmin, hexDistance(cd.r, cd.c, starts[a].r, starts[a].c));
      var sc = Math.min(cd.size, 60) * 2 + Math.min(dmin, 14) * 6;
      if (starts.length === 0) sc += (cd.r < MROWS / 2 ? 10 : 0) + (cd.c < MCOLS / 2 ? 10 : 0);
      if (sc > bs) { bs = sc; best = cd; }
    }
    starts.push(best || { r: 2 + o * 3, c: 2 + o * 3 });
  }
  return starts;
}

// ── Game state ──
function newGameState(s, opts) {
  opts = opts || {};
  var size = SIZES[opts.size] ? opts.size : 'normal';
  var diff = DIFF[opts.diff] ? opts.diff : 'normal';
  var rivals = clamp(opts.rivals || 1, 1, 3);
  var seed = opts.seed || randomSeed();
  s.ver = VER;
  s.size = size; s.diff = diff;
  s.mc = SIZES[size][0]; s.mr = SIZES[size][1];
  if (!s.style) s.style = 'engraved';
  applyDims(s);

  var gen = generateMap(seed * 7919 + 17);
  s.seed = seed;
  s.rseed = gen.seed;
  s.turn = 1;
  s.phase = 'play';
  s.result = null;
  s.screen = 'map';
  s.map = gen.map;
  s.nciv = rivals + 1;

  s.fog = [];
  for (var i = 0; i < MROWS*MCOLS; i++) s.fog[i] = 0;

  var starts = pickStarts(s.map, s.nciv);

  s.units = [];
  for (var o2 = 0; o2 < s.nciv; o2++) {
    var p = starts[o2];
    s.map[p.r*MCOLS+p.c] = T_GRASS;
    var nb = hexNeighbors(p.r, p.c), side = nb[1];
    if (!onMap(side[0], side[1])) side = nb[0];
    var st = s.map[side[0]*MCOLS+side[1]];
    if (st < T_PLAINS || st >= T_MOUNTAIN) s.map[side[0]*MCOLS+side[1]] = T_PLAINS;
    s.units.push({type:U_SETTLER, owner:o2, r:p.r, c:p.c, hp:1, moves:2, done:false});
    s.units.push({type:U_WARRIOR, owner:o2, r:side[0], c:side[1], hp:3, moves:1, done:false});
  }

  // Goody huts scattered over land, away from every start.
  s.huts = {};
  var want = Math.round(MROWS * MCOLS / 70), tries = 0;
  while (want > 0 && tries++ < 4000) {
    var hr = 1 + roll(s, MROWS - 2), hc = 1 + roll(s, MCOLS - 2), ht = s.map[hr*MCOLS+hc];
    if (ht < T_PLAINS || ht === T_MOUNTAIN || s.huts[hr*MCOLS+hc]) continue;
    var near = false;
    for (var a = 0; a < starts.length; a++) if (hexDistance(hr, hc, starts[a].r, starts[a].c) < 4) near = true;
    if (near) continue;
    s.huts[hr*MCOLS+hc] = 1;
    want--;
  }

  revealAround(s, starts[0].r, starts[0].c, 3);
  s.cities = [];
  s.nameIdx = []; s.gold = []; s.techs = []; s.researching = []; s.resProgress = []; s.alive = [];
  for (var o3 = 0; o3 < s.nciv; o3++) {
    s.nameIdx.push(0);
    s.gold.push(o3 === 0 ? DIFF[diff].gold : 20);
    var tk = [];
    for (var t = 0; t < TECHS.length; t++) tk.push(t === 0);
    s.techs.push(tk);
    s.researching.push(-1);
    s.resProgress.push(0);
    s.alive.push(true);
  }

  s.curUnit = 0;
  s.cursorR = starts[0].r;
  s.cursorC = starts[0].c;
  s.viewR = Math.max(0, starts[0].r - Math.floor(VIEW_ROWS/2));
  s.viewC = Math.max(0, starts[0].c - Math.floor(VIEW_COLS/2));
  clampView(s);
  s._layoutCols = 0;

  s.log = [];
  s.msg = 'Found your capital: Settler > Found.';
  s.techScroll = 0;
  s.cityIdx = 0;
  s.menu = null;
  s.pendGo = null;
  s.confirmNew = false;

  updateFog(s);
}

function clampView(s) {
  s.viewR = Math.max(0, Math.min(MROWS - VIEW_ROWS, s.viewR));
  s.viewC = Math.max(0, Math.min(MCOLS - VIEW_COLS, s.viewC));
}

function centerViewOn(s, r, c) {
  s.viewR = r - Math.floor(VIEW_ROWS / 2);
  s.viewC = c - Math.floor(VIEW_COLS / 2);
  clampView(s);
}

function centerViewOnFocus(s) {
  var u = s.units && s.units[s.curUnit];
  if (u && u.owner === 0) { s.cursorR = u.r; s.cursorC = u.c; }
  centerViewOn(s, s.cursorR, s.cursorC);
}

function scrollToCursor(s) {
  var margin = 2;
  if (s.cursorR < s.viewR + margin) s.viewR = s.cursorR - margin;
  if (s.cursorR >= s.viewR + VIEW_ROWS - margin) s.viewR = s.cursorR - VIEW_ROWS + margin + 1;
  if (s.cursorC < s.viewC + margin) s.viewC = s.cursorC - margin;
  if (s.cursorC >= s.viewC + VIEW_COLS - margin) s.viewC = s.cursorC - VIEW_COLS + margin + 1;
  clampView(s);
}

// Event log: everything that happened to you, newest last. s.msg mirrors the
// latest line for the strip under the map.
function note(s, text) {
  s.msg = text;
  if (!s.log) s.log = [];
  s.log.push({ t: s.turn, m: text });
  if (s.log.length > 60) s.log.splice(0, s.log.length - 60);
}

function updateFog(s) {
  for (var i = 0; i < MROWS*MCOLS; i++) {
    if (s.fog[i] === 2) s.fog[i] = 1;
  }
  for (var u = 0; u < s.units.length; u++) {
    if (s.units[u].owner !== 0) continue;
    revealAround(s, s.units[u].r, s.units[u].c, 2);
  }
  for (var i2 = 0; i2 < s.cities.length; i2++) {
    if (s.cities[i2].owner !== 0) continue;
    revealAround(s, s.cities[i2].r, s.cities[i2].c, 3);
  }
}

function revealAround(s, cr, cc, radius) {
  var t = hexesWithin(cr, cc, radius);
  for (var i = 0; i < t.length; i++) s.fog[t[i][0]*MCOLS+t[i][1]] = 2;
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
    if (!onMap(nr, nc)) continue;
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

function hasImpr(city, effect) {
  for (var i = 0; i < city.improvements.length; i++) if (IMPR[city.improvements[i]].effect === effect) return true;
  return false;
}

function unitLabel(u) {
  return (u.owner === 0 ? 'Your ' : CIVS[u.owner].adj + ' ') + UNITS[u.type].name;
}

// ── Territory ──
// Each city claims the land within CITY_RADIUS; a tile goes to the nearest
// city, the older one on a tie. Returns {own, city} arrays indexed by tile.
function computeTerritory(s) {
  var N = MROWS * MCOLS, own = [], cityOf = [], dist = [];
  for (var i = 0; i < N; i++) { own.push(-1); cityOf.push(-1); dist.push(99); }
  for (var ci = 0; ci < s.cities.length; ci++) {
    var city = s.cities[ci], t = hexesWithin(city.r, city.c, CITY_RADIUS);
    for (var k = 0; k < t.length; k++) {
      var idx = t[k][0]*MCOLS + t[k][1], d = hexDistance(city.r, city.c, t[k][0], t[k][1]);
      if (d < dist[idx]) { dist[idx] = d; own[idx] = city.owner; cityOf[idx] = ci; }
    }
  }
  return { own: own, city: cityOf };
}

// Yields of a city this turn. The centre tile always gives at least 2 food,
// 1 production and 1 gold; each citizen then works the best other tile of
// the city's own land. Every citizen eats 2 food.
function cityYield(s, ci, terr) {
  terr = terr || computeTerritory(s);
  var city = s.cities[ci];
  var ct = s.map[city.r*MCOLS+city.c];
  var food = Math.max(2, TERR_FOOD[ct]), prod = Math.max(1, TERR_PROD[ct]);
  var gold = TERR_GOLD[ct] + 1, sci = TERR_SCI[ct] + 2;
  var cand = [], t = hexesWithin(city.r, city.c, CITY_RADIUS);
  for (var k = 1; k < t.length; k++) {
    var idx = t[k][0]*MCOLS + t[k][1];
    if (terr.city[idx] !== ci) continue;
    var eu = unitAt(s, t[k][0], t[k][1], -1);
    if (eu >= 0 && s.units[eu].owner !== city.owner) continue;   // enemy standing on it
    var tt = s.map[idx];
    cand.push({ r: t[k][0], c: t[k][1], f: TERR_FOOD[tt], p: TERR_PROD[tt], g: TERR_GOLD[tt], x: TERR_SCI[tt] });
  }
  // Starving cities favour food; otherwise a balanced mix.
  cand.sort(function (a, b) {
    return (b.f * 4 + b.p * 3 + b.g * 2 + b.x * 2) - (a.f * 4 + a.p * 3 + a.g * 2 + a.x * 2);
  });
  var worked = [];
  for (var w = 0; w < cand.length && w < city.pop; w++) {
    var tl = cand[w];
    food += tl.f; prod += tl.p; gold += tl.g; sci += tl.x;
    worked.push([tl.r, tl.c]);
  }
  sci += Math.floor(city.pop / 2);
  var sciPct = 0;
  for (var j = 0; j < city.improvements.length; j++) {
    var im = IMPR[city.improvements[j]];
    if (im.effect === 'food') food += im.val;
    else if (im.effect === 'gold') gold += im.val;
    else if (im.effect === 'sci') sciPct += im.val;
  }
  // Library +50%, University +67% of the city's science.
  sci = Math.floor(sci * (1 + sciPct / 6));
  var eat = city.pop * 2;
  return { food: food, prod: prod, gold: gold, sci: sci, eat: eat, surplus: food - eat, worked: worked };
}

function growReq(city) {
  var req = CITY_GROW_FOOD * city.pop + 5;
  if (hasImpr(city, 'grow')) req = Math.floor(req * 0.7);
  return req;
}
function popCap(city) { return hasImpr(city, 'grow') ? POP_CAP_AQ : POP_CAP; }

function buildCost(city) {
  return city.prodType === 'unit' ? unitCost(city.prodIdx) : imprCost(city.prodIdx);
}
function buildName(city) {
  return city.prodType === 'unit' ? UNITS[city.prodIdx].name : IMPR[city.prodIdx].name;
}
// Gold to finish the current build now: 2 per missing shield, double if
// nothing has been put in yet.
function rushCost(city) {
  var left = Math.max(0, buildCost(city) - city.prodProgress);
  return left * 2 * (city.prodProgress > 0 ? 1 : 2);
}

// Army upkeep: three units per city are free, each one past that costs 1 gold.
function upkeep(s, owner) {
  var units = 0, cities = 0;
  for (var i = 0; i < s.units.length; i++) if (s.units[i].owner === owner && s.units[i].type !== U_SETTLER) units++;
  for (var j = 0; j < s.cities.length; j++) if (s.cities[j].owner === owner) cities++;
  return Math.max(0, units - Math.max(1, cities) * 3);
}

// Science and gold per turn for an owner (for the strip and the tech screen).
function empireRates(s, owner) {
  var terr = computeTerritory(s), sci = 0, gold = 0;
  for (var i = 0; i < s.cities.length; i++) {
    if (s.cities[i].owner !== owner) continue;
    var y = cityYield(s, i, terr);
    sci += y.sci; gold += y.gold;
  }
  return { sci: sci, gold: gold - upkeep(s, owner), upkeep: upkeep(s, owner) };
}

function foundCity(s, unitIdx) {
  var u = s.units[unitIdx];
  if (u.type !== U_SETTLER) return false;
  var t = s.map[u.r*MCOLS+u.c];
  if (t < T_PLAINS || t >= T_MOUNTAIN) { if (u.owner === 0) s.msg = 'Cannot found a city on ' + TERR_NAME[t] + '.'; return false; }
  for (var i = 0; i < s.cities.length; i++) {
    if (hexDistance(u.r, u.c, s.cities[i].r, s.cities[i].c) < 3) {
      if (u.owner === 0) s.msg = 'Too close to ' + s.cities[i].name + '.';
      return false;
    }
  }

  var names = CIVS[u.owner].cities;
  var idx = s.nameIdx[u.owner]++;
  var name = names[idx % names.length] + (idx >= names.length ? ' II' : '');

  s.cities.push({
    owner: u.owner, r: u.r, c: u.c, name: name,
    pop: 1, food: 0, prodProgress: 0,
    prodType: 'unit', prodIdx: U_WARRIOR,
    improvements: [], founded: s.turn
  });
  // A hut under the new city is simply taken.
  delete s.huts[u.r*MCOLS+u.c];
  s.units.splice(unitIdx, 1);
  if (s.curUnit >= s.units.length) s.curUnit = 0;
  if (u.owner === 0) { note(s, name + ' founded.'); updateFog(s); }
  else if (s.fog[u.r*MCOLS+u.c] > 0) note(s, 'The ' + CIVS[u.owner].name + ' found ' + name + '.');
  return true;
}

function isWater(t) { return t === T_OCEAN || t === T_COAST; }
function isLandPassable(t) { return t >= T_PLAINS && t !== T_MOUNTAIN; }
function shipFreeCap(u) { return (UNITS[u.type].cap || 0) - (u.cargo ? u.cargo.length : 0); }

// Land unit boards an adjacent friendly ship with free capacity. The unit
// leaves the map (stored in ship.cargo) and the ship becomes the selection.
function embark(s, landIdx, shipIdx) {
  var ship = s.units[shipIdx];
  if (shipFreeCap(ship) <= 0) { if (ship.owner === 0) s.msg = UNITS[ship.type].name + ' is full.'; return false; }
  var u = s.units[landIdx];
  if (!ship.cargo) ship.cargo = [];
  u.r = ship.r; u.c = ship.c; u.moves = 0; u.done = true; u.fort = false; u.go = null;
  ship.cargo.push(u);
  s.units.splice(landIdx, 1);
  if (u.owner === 0) {
    s.msg = UNITS[u.type].name + ' boards the ' + UNITS[ship.type].name + '.';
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
  if (ship.owner === 0) { s.msg = UNITS[u.type].name + ' lands ashore.'; updateFog(s); }
  popHut(s, u);
  return true;
}

// Can unit u step onto (nr,nc) as a plain move (no fight, no boarding)?
function canStep(s, u, nr, nc) {
  if (!onMap(nr, nc)) return false;
  var t = s.map[nr*MCOLS+nc];
  return UNITS[u.type].sea ? isWater(t) : isLandPassable(t);
}

// Goody hut: entered by any unit. You get one of five things; a rival just
// takes the gold.
function popHut(s, u) {
  var idx = u.r*MCOLS+u.c;
  if (!s.huts || !s.huts[idx]) return;
  delete s.huts[idx];
  if (u.owner !== 0) { s.gold[u.owner] += 25; return; }
  var r = roll(s, 100);
  if (r < 30) {
    var g = 25 + roll(s, 26);
    s.gold[0] += g;
    note(s, 'The village gives you ' + g + ' gold.');
  } else if (r < 50) {
    var opts = [];
    for (var t = 0; t < TECHS.length; t++) if (techAvailable(s, 0, t) && t !== T_PHILOSOPHY) opts.push(t);
    if (opts.length) {
      var tk = opts[roll(s, opts.length)];
      s.techs[0][tk] = true;
      if (s.researching[0] === tk) { s.researching[0] = -1; s.resProgress[0] = 0; }
      note(s, 'Village elders teach you ' + TECHS[tk].name + '.');
    } else { s.gold[0] += 40; note(s, 'The village gives you 40 gold.'); }
  } else if (r < 70) {
    var type = canBuild(s, 0, U_HORSEMAN) ? U_HORSEMAN : (canBuild(s, 0, U_ARCHER) ? U_ARCHER : U_WARRIOR);
    var nb = hexNeighbors(u.r, u.c);
    for (var k = 0; k < nb.length; k++) {
      var nr = nb[k][0], nc = nb[k][1];
      if (!onMap(nr, nc) || !isLandPassable(s.map[nr*MCOLS+nc]) || unitAt(s, nr, nc, -1) >= 0) continue;
      s.units.push({ type: type, owner: 0, r: nr, c: nc, hp: UNITS[type].hp, moves: 0, done: true });
      note(s, 'Mercenaries join you: a ' + UNITS[type].name + '.');
      return;
    }
    s.gold[0] += 30; note(s, 'The village gives you 30 gold.');
  } else if (r < 85) {
    var t2 = hexesWithin(u.r, u.c, 6);
    for (var m = 0; m < t2.length; m++) { var fi = t2[m][0]*MCOLS+t2[m][1]; if (!s.fog[fi]) s.fog[fi] = 1; }
    note(s, 'Scouts map the lands around the village.');
  } else {
    note(s, 'The village is abandoned.');
  }
}

function moveUnit(s, unitIdx, dr, dc) {
  var u = s.units[unitIdx];
  var nr = u.r+dr, nc = u.c+dc;
  if (!onMap(nr, nc)) return false;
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
    if (udata.str <= 0) return false;            // settlers don't fight
    combat(s, unitIdx, ei);
    return true;
  }

  // Non-combat units can't walk into a foreign city.
  var ci = cityAt(s, nr, nc);
  if (ci >= 0 && s.cities[ci].owner !== u.owner && udata.str <= 0) return false;

  u.r = nr; u.c = nc; u.fort = false;
  u.moves = Math.max(0, u.moves - cost);
  if (u.moves <= 0) u.done = true;

  if (ci >= 0 && s.cities[ci].owner !== u.owner) captureCity(s, ci, u.owner);
  popHut(s, u);
  if (u.owner === 0) updateFog(s);
  return true;
}

function captureCity(s, ci, owner) {
  var city = s.cities[ci], was = city.owner;
  city.owner = owner;
  city.pop = Math.max(1, city.pop - 1);
  city.food = 0; city.prodProgress = 0;
  city.prodType = 'unit'; city.prodIdx = U_WARRIOR;
  // Walls and castles don't survive a sack.
  city.improvements = city.improvements.filter(function (i) { return IMPR[i].effect !== 'def'; });
  if (owner === 0) note(s, 'You capture ' + city.name + '!');
  else if (was === 0) note(s, 'The ' + CIVS[owner].name + ' capture ' + city.name + '!');
  else if (s.fog[city.r*MCOLS+city.c] > 0) note(s, 'The ' + CIVS[owner].name + ' take ' + city.name + '.');
  checkVictory(s);
}

// Attack and defence strength for atk hitting def where def stands.
function combatStr(s, atk, def) {
  var a = UNITS[atk.type].str;
  var d = UNITS[def.type].str + TERR_DEF[s.map[def.r*MCOLS+def.c]] + (def.fort ? 1 : 0);
  var ci = cityAt(s, def.r, def.c);
  if (ci >= 0 && s.cities[ci].owner === def.owner) d += cityDefBonus(s, ci);
  return { a: Math.max(0.5, a), d: Math.max(0.5, d) };
}

// Exact odds of the melee: up to MELEE_ROUNDS rounds, each costing the
// defender 1 health with chance a/(a+d), else the attacker; it stops when
// either drops. Both standing at the end is a draw.
var MELEE_ROUNDS = 6;
function meleeOdds(s, atk, def) {
  var st = combatStr(s, atk, def), p = st.a / (st.a + st.d);
  var cur = {}; cur[atk.hp + ',' + def.hp] = 1;
  var win = 0, lose = 0;
  for (var round = 0; round < MELEE_ROUNDS; round++) {
    var next = {};
    for (var key in cur) {
      var pr = cur[key], parts = key.split(','), ah = +parts[0], dh = +parts[1];
      if (dh - 1 <= 0) win += pr * p; else { var k1 = ah + ',' + (dh - 1); next[k1] = (next[k1] || 0) + pr * p; }
      if (ah - 1 <= 0) lose += pr * (1 - p); else { var k2 = (ah - 1) + ',' + dh; next[k2] = (next[k2] || 0) + pr * (1 - p); }
    }
    cur = next;
  }
  return { win: win, lose: lose, draw: Math.max(0, 1 - win - lose) };
}

function combat(s, ai, di) {
  var atk = s.units[ai], def = s.units[di];
  var st = combatStr(s, atk, def);
  var p = st.a / (st.a + st.d);
  for (var i = 0; i < MELEE_ROUNDS; i++) {
    s.rseed = rng(s.rseed);
    if ((s.rseed & 0xff) / 255 < p) def.hp--;
    else atk.hp--;
    if (atk.hp <= 0 || def.hp <= 0) break;
  }
  atk.moves = 0; atk.done = true; atk.fort = false;
  var seen = atk.owner === 0 || def.owner === 0;

  if (def.hp <= 0) {
    if (seen) note(s, unitLabel(atk) + ' defeats ' + unitLabel(def).replace('Your ', 'your ') + '.');
    killUnit(s, di);
    var ai2 = s.units.indexOf(atk);
    // The winner advances into an emptied tile (taking a city that's left bare).
    if (unitAt(s, def.r, def.c, -1) < 0) {
      atk.r = def.r; atk.c = def.c;
      var cci = cityAt(s, atk.r, atk.c);
      if (cci >= 0 && s.cities[cci].owner !== atk.owner) captureCity(s, cci, atk.owner);
      popHut(s, atk);
    }
    if (atk.owner === 0) { s.curUnit = ai2; updateFog(s); }
    checkVictory(s);
  } else if (atk.hp <= 0) {
    if (seen) note(s, unitLabel(atk) + ' falls to ' + unitLabel(def).replace('Your ', 'your ') + '.');
    killUnit(s, ai);
    checkVictory(s);
  } else if (seen) {
    note(s, UNITS[atk.type].name + ' ' + atk.hp + '/' + UNITS[atk.type].hp + ' vs ' +
         UNITS[def.type].name + ' ' + def.hp + '/' + UNITS[def.type].hp + ': both hold.');
  }
}

function killUnit(s, idx) {
  var cur = s.units[s.curUnit];
  s.units.splice(idx, 1);
  var ni = cur ? s.units.indexOf(cur) : -1;
  s.curUnit = ni >= 0 ? ni : 0;
}

// Ranged damage ignores the unit's own health; cover (terrain, walls,
// fortifying) soaks some of it.
function rangedDamage(s, atk, def) {
  var soak = Math.max(0, TERR_DEF[s.map[def.r*MCOLS+def.c]]) + (def.fort ? 1 : 0);
  var ci = cityAt(s, def.r, def.c);
  if (ci >= 0 && s.cities[ci].owner === def.owner) soak += Math.floor(cityDefBonus(s, ci) / 2);
  return Math.max(1, Math.ceil(UNITS[atk.type].str / 2) - Math.floor(soak / 2));
}

function rangedAttack(s, ai, tr, tc) {
  var atk = s.units[ai];
  var range = UNITS[atk.type].range;
  if (range <= 0) return false;
  if (hexDistance(atk.r, atk.c, tr, tc) > range) return false;
  var ei = unitAt(s, tr, tc, ai);
  if (ei < 0 || s.units[ei].owner === atk.owner) return false;

  var def = s.units[ei];
  var dmg = rangedDamage(s, atk, def);
  def.hp -= dmg;
  atk.moves = 0; atk.done = true; atk.fort = false;
  var seen = atk.owner === 0 || def.owner === 0;

  if (def.hp <= 0) {
    if (seen) note(s, unitLabel(atk) + ' destroys ' + unitLabel(def).replace('Your ', 'your ') + '.');
    killUnit(s, ei);
    checkVictory(s);
  } else if (seen) {
    note(s, unitLabel(atk) + ' hits ' + unitLabel(def).replace('Your ', 'your ') + ' for ' + dmg + '.');
  }
  return true;
}

// ── Victory ──
function civScore(s, o) {
  var sc = 0;
  for (var i = 0; i < s.cities.length; i++) if (s.cities[i].owner === o) sc += 4 + s.cities[i].pop * 2 + s.cities[i].improvements.length;
  for (var t = 0; t < TECHS.length; t++) if (s.techs[o][t]) sc += 3;
  return sc;
}
function playerScore(s) {
  var base = civScore(s, 0) * 10;
  if (s.phase === 'won') base += Math.max(0, (TURN_LIMIT - s.turn) * 8);
  return Math.round(base * DIFF[s.diff || 'normal'].mult);
}

function checkVictory(s) {
  if (s.phase !== 'play' || !s.alive) return;
  for (var o = 0; o < s.nciv; o++) {
    if (!s.alive[o]) continue;
    var cities = 0, settlers = 0;
    for (var i = 0; i < s.cities.length; i++) if (s.cities[i].owner === o) cities++;
    for (var j = 0; j < s.units.length; j++) if (s.units[j].owner === o && s.units[j].type === U_SETTLER) settlers++;
    if (cities === 0 && settlers === 0) {
      s.alive[o] = false;
      for (var k = s.units.length - 1; k >= 0; k--) if (s.units[k].owner === o) killUnit(s, k);
      if (o === 0) { s.phase = 'lost'; s.result = 'fell'; note(s, 'Your civilization has fallen.'); return; }
      note(s, 'The ' + CIVS[o].name + ' are no more.');
    }
  }
  var rivalsLeft = 0;
  for (var o2 = 1; o2 < s.nciv; o2++) if (s.alive[o2]) rivalsLeft++;
  if (rivalsLeft === 0) { s.phase = 'won'; s.result = 'conquest'; note(s, 'Every rival has fallen. The world is yours!'); return; }
  for (var o3 = 0; o3 < s.nciv; o3++) {
    if (s.alive[o3] && s.techs[o3][T_PHILOSOPHY]) {
      if (o3 === 0) { s.phase = 'won'; s.result = 'learning'; note(s, 'Your philosophers usher in an age of reason!'); }
      else { s.phase = 'lost'; s.result = 'learning'; note(s, 'The ' + CIVS[o3].name + ' reach the age of reason first.'); }
      return;
    }
  }
  if (s.turn > TURN_LIMIT) {
    var best = 0;
    for (var o4 = 1; o4 < s.nciv; o4++) if (s.alive[o4] && civScore(s, o4) > civScore(s, best)) best = o4;
    s.phase = best === 0 ? 'won' : 'lost';
    s.result = 'time';
    note(s, best === 0 ? 'Time runs out with your empire the greatest.' : 'Time runs out. The ' + CIVS[best].name + ' are greatest.');
  }
}

// ── Turn flow ──
function nextUnit(s) {
  var n = s.units.length, start = s.curUnit;
  for (var i=1; i<=n; i++) {
    var idx = (start+i) % n;
    var u = s.units[idx];
    if (u.owner===0 && !u.done && !u.go) {
      s.curUnit = idx;
      s.cursorR = u.r;
      s.cursorC = u.c;
      scrollToCursor(s);
      return true;
    }
  }
  return false;
}

function anyUnitReady(s) {
  for (var i = 0; i < s.units.length; i++) {
    var u = s.units[i];
    if (u.owner === 0 && !u.done && !u.go) return true;
  }
  return false;
}

// Shortest walk (fewest steps) for u to (tr,tc) over tiles you have seen.
// The target may hold a foe (the last step is then an attack).
function findPath(s, u, tr, tc) {
  if (!onMap(tr, tc) || (u.r === tr && u.c === tc)) return null;
  var N = MROWS * MCOLS, prev = {}, start = u.r*MCOLS+u.c, goal = tr*MCOLS+tc;
  var q = [start]; prev[start] = -1;
  var sea = UNITS[u.type].sea;
  for (var h = 0; h < q.length; h++) {
    var cur = q[h];
    if (cur === goal) break;
    var r = Math.floor(cur / MCOLS), c = cur % MCOLS, nb = hexNeighbors(r, c);
    for (var k = 0; k < nb.length; k++) {
      var nr = nb[k][0], nc = nb[k][1];
      if (!onMap(nr, nc)) continue;
      var ni = nr*MCOLS+nc;
      if (prev[ni] !== undefined) continue;
      if (u.owner === 0 && !s.fog[ni]) continue;
      var t = s.map[ni];
      if (sea ? !isWater(t) : !isLandPassable(t)) continue;
      var oi = unitAt(s, nr, nc, -1);
      if (oi >= 0 && ni !== goal) continue;
      if (oi >= 0 && s.units[oi].owner === u.owner) continue;
      prev[ni] = cur;
      q.push(ni);
    }
  }
  if (prev[goal] === undefined) return null;
  var path = [], at = goal;
  while (at !== start) { path.unshift([Math.floor(at / MCOLS), at % MCOLS]); at = prev[at]; }
  return path;
}

function pathTurns(s, u, path) {
  var mov = UNITS[u.type].mov, left = u.moves, turns = 1;
  for (var i = 0; i < path.length; i++) {
    var cost = UNITS[u.type].sea ? 1 : TERR_MOVE[s.map[path[i][0]*MCOLS+path[i][1]]];
    if (cost > left && left < mov) { turns++; left = mov; }
    left = Math.max(0, left - cost);
    if (left <= 0 && i < path.length - 1) { turns++; left = mov; }
  }
  return turns;
}

// Walk a unit along its go-to order as far as its moves allow. Stops (and
// drops the order) when it arrives, is blocked, or meets a foe on the way.
function runGoto(s, i) {
  var u = s.units[i];
  for (var guard = 0; guard < 8 && u.go && u.moves > 0 && !u.done; guard++) {
    var path = findPath(s, u, u.go[0], u.go[1]);
    if (!path || !path.length) { u.go = null; break; }
    var step = path[0], oi = unitAt(s, step[0], step[1], -1);
    if (oi >= 0) { u.go = null; if (u.owner === 0) note(s, UNITS[u.type].name + ' stops: the way is blocked.'); break; }
    var before = u.moves;
    if (!moveUnit(s, s.units.indexOf(u), step[0] - u.r, step[1] - u.c)) { if (u.moves === before) break; }
    if (s.units.indexOf(u) < 0) return;
    if (u.r === u.go[0] && u.c === u.go[1]) { u.go = null; u.done = true; }
  }
}

function endTurn(s) {
  doAI(s);
  s.turn++;
  var terr = computeTerritory(s);

  for (var owner = 0; owner < s.nciv; owner++) {
    if (!s.alive[owner]) continue;
    var D = DIFF[s.diff || 'normal'];
    var sci = 0;
    for (var i=0;i<s.cities.length;i++) {
      var city = s.cities[i];
      if (city.owner !== owner) continue;
      var y = cityYield(s, i, terr);
      sci += y.sci;
      s.gold[owner] += y.gold;

      // growth (or starvation)
      city.food += y.surplus;
      if (city.food < 0) {
        if (city.pop > 1) { city.pop--; city.food = 0; if (owner === 0) note(s, city.name + ' starves.'); }
        else city.food = 0;
      } else if (city.food >= growReq(city)) {
        if (city.pop < popCap(city)) {
          city.food = 0; city.pop++;
          if (owner===0) note(s, city.name + ' grows to ' + city.pop + '.');
        } else {
          city.food = growReq(city);
          if (owner === 0 && !city.capNoted) { note(s, city.name + ' needs an Aqueduct to grow.'); city.capNoted = true; }
        }
      }

      // production
      var prod = owner === 0 ? y.prod : Math.max(1, Math.round(y.prod * D.aiProd));
      city.prodProgress += prod;
      if (city.prodProgress >= buildCost(city)) finishBuild(s, i);
    }

    // research
    s.gold[owner] = Math.max(0, s.gold[owner] - upkeep(s, owner));
    if (owner !== 0) sci = Math.round(sci * D.aiSci);
    if (s.researching[owner] >= 0) {
      s.resProgress[owner] += sci;
      var rt = s.researching[owner];
      if (s.resProgress[owner] >= techCost(rt)) {
        s.techs[owner][rt] = true;
        if (owner === 0) note(s, TECHS[rt].name + ' discovered. Unlocks ' + TECHS[rt].unlocks + '.');
        else if (TECHS[rt].era >= 3) note(s, 'The ' + CIVS[owner].name + ' learn ' + TECHS[rt].name + '.');
        s.resProgress[owner] = s.resProgress[owner] - techCost(rt);
        s.researching[owner] = -1;
      }
    }
    if (owner !== 0 && s.researching[owner] < 0) aiPickResearch(s, owner);
  }

  // refresh units: moves back, heal at home or when fortified
  for (var k=0;k<s.units.length;k++) {
    var u = s.units[k];
    u.moves = UNITS[u.type].mov;
    u.done = u.owner === 0 && !!u.fort;
    var maxHp = UNITS[u.type].hp;
    if (u.hp < maxHp) {
      var hc = cityAt(s, u.r, u.c);
      if (hc >= 0 && s.cities[hc].owner === u.owner) u.hp = Math.min(maxHp, u.hp + 2);
      else if (u.fort || terr.own[u.r*MCOLS+u.c] === u.owner) u.hp = Math.min(maxHp, u.hp + 1);
    }
  }
  // standing go-to orders walk on
  var movers = s.units.filter(function (u) { return u.owner === 0 && u.go; });
  for (var m = 0; m < movers.length; m++) { var mi = s.units.indexOf(movers[m]); if (mi >= 0) runGoto(s, mi); }

  s.curUnit = s.units.length ? s.units.length - 1 : 0;
  updateFog(s);
  if (!nextUnit(s)) s.curUnit = 0;
  checkVictory(s);
  // Research ran out: open the tech screen so the empire never idles.
  if (s.phase === 'play' && s.researching[0] < 0 && anyResearchable(s, 0)) {
    s.screen = 'tech';
  }
}

function anyResearchable(s, o) {
  for (var t = 0; t < TECHS.length; t++) if (techAvailable(s, o, t)) return true;
  return false;
}

function spawnUnit(s, city, type) {
  var udata = UNITS[type];
  var spots = [[city.r, city.c]].concat(hexNeighbors(city.r, city.c));
  for (var d = 0; d < spots.length; d++) {
    var nr = spots[d][0], nc = spots[d][1];
    if (!onMap(nr, nc)) continue;
    var tt = s.map[nr*MCOLS+nc];
    if (udata.sea ? !isWater(tt) : (d > 0 && !isLandPassable(tt))) continue;
    if (unitAt(s, nr, nc, -1) >= 0) continue;
    var u = { type: type, owner: city.owner, r: nr, c: nc, hp: udata.hp, moves: udata.mov, done: false };
    s.units.push(u);
    return u;
  }
  return null;
}

function finishBuild(s, ci) {
  var city = s.cities[ci], owner = city.owner;
  city.fresh = true;   // the AI re-plans after every finished build
  if (city.prodType === 'impr') {
    if (city.improvements.indexOf(city.prodIdx) < 0) city.improvements.push(city.prodIdx);
    if (owner === 0) note(s, city.name + ' builds a ' + IMPR[city.prodIdx].name + '.');
    city.prodProgress = 0;
    city.prodType = 'unit'; city.prodIdx = bestDefender(s, owner);
    if (owner === 0) s.msg = city.name + ': ' + IMPR[city.improvements[city.improvements.length - 1]].name + ' done. Now ' + UNITS[city.prodIdx].name + '.';
    return;
  }
  // Settlers cost a citizen; a size-1 city waits until it grows.
  if (city.prodIdx === U_SETTLER && city.pop < 2) {
    city.prodProgress = unitCost(U_SETTLER);
    if (owner === 0 && !city.settlerWait) { note(s, city.name + ' must grow to 2 for a Settler.'); city.settlerWait = true; }
    return;
  }
  var u = spawnUnit(s, city, city.prodIdx);
  if (!u) { city.prodProgress = buildCost(city); return; }
  city.settlerWait = false;
  if (city.prodIdx === U_SETTLER) city.pop--;
  city.prodProgress -= buildCost(city);
  if (owner === 0) { note(s, city.name + ' trains a ' + UNITS[city.prodIdx].name + '.'); u.done = false; }
}

function bestDefender(s, o) {
  var best = U_WARRIOR, bs = 0;
  for (var t = 0; t < UNITS.length; t++) {
    if (UNITS[t].sea || t === U_SETTLER || UNITS[t].range > 0 || !canBuild(s, o, t)) continue;
    var sc = UNITS[t].str + UNITS[t].hp * 0.5;
    if (sc > bs) { bs = sc; best = t; }
  }
  return best;
}

// ── AI ──
function aiPickResearch(s, o) {
  var best = -1;
  for (var t = 0; t < TECHS.length; t++) {
    if (!techAvailable(s, o, t)) continue;
    if (best < 0 || techCost(t) < techCost(best)) best = t;
  }
  s.researching[o] = best;
}

function siteScore(s, r, c) {
  if (!onMap(r, c) || !isLandPassable(s.map[r*MCOLS+c])) return -1;
  for (var i = 0; i < s.cities.length; i++) if (hexDistance(r, c, s.cities[i].r, s.cities[i].c) < 3) return -1;
  var sc = 0, t = hexesWithin(r, c, 1);
  for (var k = 0; k < t.length; k++) {
    var tt = s.map[t[k][0]*MCOLS+t[k][1]];
    sc += TERR_FOOD[tt] * 2 + TERR_PROD[tt] + TERR_GOLD[tt];
  }
  if (cityIsCoastal(s, { r: r, c: c })) sc += 2;
  return sc;
}

// One step toward (tr,tc), fighting whatever blocks the final hex.
function stepToward(s, u, tr, tc) {
  var path = findPath(s, u, tr, tc);
  var i = s.units.indexOf(u);
  if (path && path.length) return moveUnit(s, i, path[0][0] - u.r, path[0][1] - u.c);
  // No route: greedy neighbour that gets closer.
  var nb = hexNeighbors(u.r, u.c), best = null, bd = hexDistance(u.r, u.c, tr, tc);
  for (var k = 0; k < nb.length; k++) {
    if (!canStep(s, u, nb[k][0], nb[k][1]) || unitAt(s, nb[k][0], nb[k][1], -1) >= 0) continue;
    var d = hexDistance(nb[k][0], nb[k][1], tr, tc);
    if (d < bd) { bd = d; best = nb[k]; }
  }
  return best ? moveUnit(s, i, best[0] - u.r, best[1] - u.c) : false;
}

function aiTurn(s, o) {
  var D = DIFF[s.diff || 'normal'];
  var mine = s.units.filter(function (u) { return u.owner === o; });
  var myCities = [];
  for (var ci = 0; ci < s.cities.length; ci++) if (s.cities[ci].owner === o) myCities.push(s.cities[ci]);
  var hostile = s.turn >= D.peace;

  for (var ui = 0; ui < mine.length; ui++) {
    var u = mine[ui];
    if (s.units.indexOf(u) < 0) continue;
    var ud = UNITS[u.type];

    if (u.type === U_SETTLER) {
      for (var step = 0; step < 3 && s.units.indexOf(u) >= 0 && u.moves > 0; step++) {
        var here = siteScore(s, u.r, u.c);
        var best = null, bs = here >= 0 ? here + 3 : -1;
        var area = hexesWithin(u.r, u.c, 8);
        for (var a = 0; a < area.length; a++) {
          if (unitAt(s, area[a][0], area[a][1], s.units.indexOf(u)) >= 0) continue;
          var sc = siteScore(s, area[a][0], area[a][1]) - hexDistance(u.r, u.c, area[a][0], area[a][1]);
          if (sc > bs) { bs = sc; best = area[a]; }
        }
        if (!best) { if (here >= 0 || myCities.length === 0) foundCity(s, s.units.indexOf(u)); break; }
        if (!stepToward(s, u, best[0], best[1])) { if (here >= 0) foundCity(s, s.units.indexOf(u)); break; }
      }
      continue;
    }
    if (ud.sea) continue;

    // Garrison: a city with no one inside keeps the first unit that reaches it.
    var homeCi = cityAt(s, u.r, u.c);
    if (homeCi >= 0 && s.cities[homeCi].owner === o) {
      var others = 0;
      for (var g = 0; g < mine.length; g++) if (mine[g] !== u && mine[g].r === u.r && mine[g].c === u.c) others++;
      if (!u.guard) {
        var guarded = false;
        for (var g2 = 0; g2 < mine.length; g2++) if (mine[g2] !== u && mine[g2].guard === s.cities[homeCi].name && s.units.indexOf(mine[g2]) >= 0) guarded = true;
        if (!guarded) u.guard = s.cities[homeCi].name;
      }
      if (u.guard === s.cities[homeCi].name) {
        u.fort = true;
        // shoot from the walls
        if (ud.range > 0) aiShoot(s, u);
        continue;
      }
    }
    u.guard = null;

    if (ud.range > 0 && aiShoot(s, u)) continue;

    // Target: nearest foreign unit or city within reach (anywhere once at war).
    var tgt = null, td = hostile ? 99 : 5;
    for (var j = 0; j < s.units.length; j++) {
      var e = s.units[j];
      if (e.owner === o || UNITS[e.type].sea) continue;
      var d = hexDistance(u.r, u.c, e.r, e.c);
      if (d < td) { td = d; tgt = [e.r, e.c]; }
    }
    for (var c2 = 0; c2 < s.cities.length; c2++) {
      var cy = s.cities[c2];
      if (cy.owner === o) continue;
      var d2 = hexDistance(u.r, u.c, cy.r, cy.c) - 1;  // cities pull a little harder
      if (d2 < td) { td = d2; tgt = [cy.r, cy.c]; }
    }
    if (!tgt) {
      // Unguarded home city first, else drift.
      for (var hc = 0; hc < myCities.length; hc++) {
        var cityHere = myCities[hc];
        var occ = unitAt(s, cityHere.r, cityHere.c, -1);
        if (occ < 0) { tgt = [cityHere.r, cityHere.c]; break; }
      }
    }
    if (!tgt) {
      var nb = hexNeighbors(u.r, u.c), pick = nb[roll(s, 6)];
      if (canStep(s, u, pick[0], pick[1]) && unitAt(s, pick[0], pick[1], -1) < 0) moveUnit(s, s.units.indexOf(u), pick[0] - u.r, pick[1] - u.c);
      continue;
    }
    for (var mv = 0; mv < ud.mov + 1 && s.units.indexOf(u) >= 0 && u.moves > 0 && !u.done; mv++) {
      // Only swing when the odds are fair (or the target is an empty city).
      if (isHexNeighbor(u.r, u.c, tgt[0], tgt[1])) {
        var di = unitAt(s, tgt[0], tgt[1], -1);
        if (di >= 0) {
          var od = meleeOdds(s, u, s.units[di]);
          if (od.win < 0.4 && od.lose > 0.35) { u.fort = true; u.done = true; break; }
        }
      }
      if (!stepToward(s, u, tgt[0], tgt[1])) break;
    }
  }

  // City production
  var settlers = mine.filter(function (u) { return u.type === U_SETTLER && s.units.indexOf(u) >= 0; }).length;
  var target = Math.min(8, 2 + Math.floor(s.turn / 15));
  var army = mine.filter(function (u) { return u.type !== U_SETTLER && s.units.indexOf(u) >= 0; }).length;
  var armyCap = 2 + myCities.length * 2 + (s.turn >= D.peace ? myCities.length : 0);
  for (var k = 0; k < s.cities.length; k++) {
    var city = s.cities[k];
    if (city.owner !== o) continue;
    if (!city.fresh && city.prodProgress > 0 && !(city.prodType === 'unit' && city.prodIdx === U_SETTLER && city.pop < 2)) continue;
    city.fresh = false;
    var guard = unitAt(s, city.r, city.c, -1) >= 0;
    var choice = null;
    if (!guard) choice = ['unit', bestDefender(s, o)];
    else if (myCities.length + settlers < target && city.pop >= 2 && canBuild(s, o, U_SETTLER)) { choice = ['unit', U_SETTLER]; settlers++; }
    else if ((s.turn + k) % 3 !== 0 || army >= armyCap) {
      for (var im = 0; im < IMPR.length; im++) {
        if (hasTech(s, o, IMPR[im].tech) && city.improvements.indexOf(im) < 0) { choice = ['impr', im]; break; }
      }
    }
    if (!choice) {
      army++;
      var bt = U_WARRIOR, bsc = 0;
      for (var t = 0; t < UNITS.length; t++) {
        if (UNITS[t].sea || t === U_SETTLER || !canBuild(s, o, t)) continue;
        var sc2 = UNITS[t].str + (UNITS[t].mov > 1 ? 1 : 0);
        if (sc2 > bsc) { bsc = sc2; bt = t; }
      }
      choice = ['unit', bt];
    }
    city.prodType = choice[0]; city.prodIdx = choice[1];
    // Rich rivals buy.
    if (s.gold[o] > 80 && rushCost(city) <= s.gold[o] - 40) { s.gold[o] -= rushCost(city); city.prodProgress = buildCost(city); }
  }
}

function aiShoot(s, u) {
  var range = UNITS[u.type].range, best = -1, bh = 99;
  for (var j = 0; j < s.units.length; j++) {
    var e = s.units[j];
    if (e.owner === u.owner) continue;
    var d = hexDistance(u.r, u.c, e.r, e.c);
    if (d >= 1 && d <= range && e.hp < bh) { bh = e.hp; best = j; }
  }
  if (best < 0) return false;
  return rangedAttack(s, s.units.indexOf(u), s.units[best].r, s.units[best].c);
}

function doAI(s) {
  for (var o = 1; o < s.nciv; o++) {
    if (!s.alive[o]) continue;
    if (s.researching[o] < 0) aiPickResearch(s, o);
    aiTurn(s, o);
    if (s.phase !== 'play') return;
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
    setLineCap: function(c) { ctx.setLineCap(c); },
    setLineJoin: function(j) { ctx.setLineJoin(j); },
    strokePolyline: function(p, closed) {
      var q = [];
      for (var i = 0; i < p.length; i += 2) { q.push(tx(p[i])); q.push(ty(p[i + 1])); }
      ctx.strokePolyline(q, !!closed);
    },
    fillPolygon: function(p) {
      var q = [];
      for (var i = 0; i < p.length; i += 2) { q.push(tx(p[i])); q.push(ty(p[i + 1])); }
      ctx.fillPolygon(q);
    }
  };
}

// Fog of the unknown, clipped to the hex. The fill lines are aligned to the
// screen, not the tile, so neighbouring hexes join into one engraved sheet.
function drawFogHex(ctx, sx, sy) {
  var sz = CELL;
  if (STYLE === 'wash') {
    ctx.setColor('#8C8C8C');
    ctx.fillPolygon(hexPts(sx, sy, sz));
    return;
  }
  ctx.setColor('#FFFFFF');
  ctx.fillPolygon(hexPts(sx, sy, sz));
  ctx.setColor('#000000');
  var step = 6;
  var ov = hexOver(sz);
  var y0 = Math.ceil((sy - ov) / step) * step;
  for (var y = y0; y < sy + sz + ov; y += step) {
    var hw = hexHalfW(y - sy, sz);
    if (hw < 1) continue;
    var x0 = Math.ceil(sx + sz / 2 - hw), x1 = Math.floor(sx + sz / 2 + hw);
    if (STYLE === 'atlas') {
      // dotted rows, offset every other row: a quiet parchment texture
      var off = ((y / step) & 1) ? 3 : 0;
      for (var x = Math.ceil((x0 - off) / 6) * 6 + off; x < x1; x += 6) ctx.fillRect(x, y, 2, 2);
    } else {
      ctx.fillRect(x0, y, x1 - x0, 1);
    }
  }
}

function drawTerrainArt(ctx, terr, sx, sy, c) {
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

}

// ── Terrain art sets ──
// 'classic' is the original fine line art (drawTerrainArt). 'woodcut' redraws
// every terrain as a few bold shapes that read at a glance on e-ink; 'tone'
// is woodcut over a light grey tint per terrain (decoration only: the shapes
// alone still say what the land is). Chosen per game (Menu > Art).
var ARTS = ['woodcut', 'tone', 'classic'];
var ART_NAMES = { classic: 'Fine line', woodcut: 'Woodcut', tone: 'Woodcut + tone' };
var ART = 'woodcut';
var TONE = ['#A6A6A6', '#CFCFCF', '#FFFFFF', '#FFFFFF', '#E2E2E2', '#EDEDED', '#C4C4C4', '#F4F4F4', '#E6E6E6'];

// Points along an ellipse arc (radians, clockwise in screen space).
function arcPts(cx, cy, rx, ry, a0, a1, n) {
  var out = [];
  for (var i = 0; i <= n; i++) {
    var a = a0 + (a1 - a0) * i / n;
    out.push(cx + Math.cos(a) * rx, cy + Math.sin(a) * ry);
  }
  return out;
}

// A smooth swell (sine) from x0 to x1 at height y (art units); wavelength
// `len`, phase `ph` so neighbouring rows don't line up.
function waveRow(g, sx, sy, x0, x1, y, amp, w, len, ph) {
  var pts = [];
  len = len || 14; ph = ph || 0;
  for (var x = x0; x <= x1 + 0.01; x += 1.5) {
    pts.push(sx + x, sy + y + Math.sin((x / len + ph) * Math.PI * 2) * amp);
  }
  g.setLineWidth(w);
  g.strokePolyline(pts, false);
}

// Horizontal extent of the hex at art row y, inset by `pad`.
function hexSpan(y, pad) {
  var hw = hexHalfW(y, PC_ART) - pad;
  return [PC_ART / 2 - hw, PC_ART / 2 + hw];
}

function pine(g, sx, sy, cx, top, size, outline) {
  var s = size;
  var tiers = [[cx, top, s * 0.55, s * 0.5], [cx, top + s * 0.32, s * 0.72, s * 0.55]];
  if (outline) {
    g.setColor('#FFFFFF');
    g.fillPolygon([sx + cx, sy + top - 3, sx + cx - s * 0.72 - 3, sy + top + s * 0.9, sx + cx + s * 0.72 + 3, sy + top + s * 0.9]);
    g.setColor('#000000');
  }
  for (var i = 0; i < tiers.length; i++) {
    var t = tiers[i];
    g.fillPolygon([sx + t[0], sy + t[1], sx + t[0] - t[2], sy + t[1] + t[3], sx + t[0] + t[2], sy + t[1] + t[3]]);
  }
  g.fillRect(sx + cx - 1.5, sy + top + s * 0.86, 3, s * 0.22);
}

// A grass tuft: three tapering blades curving out from one root.
function tuft(g, sx, sy, bx, by, h) {
  var blades = [[-1, 0.8, -7], [0, 1.0, 1], [1, 0.75, 7]];
  for (var i = 0; i < blades.length; i++) {
    var dir = blades[i][0], len = h * blades[i][1], lean = blades[i][2];
    var pts = [];
    for (var t = 0; t <= 1.0001; t += 0.2) {
      pts.push(sx + bx + dir * 1.5 + lean * t * t, sy + by - len * t);
    }
    // tapering: draw thick at the root, thin at the tip
    g.setLineWidth(2.6);
    g.strokePolyline(pts.slice(0, 8), false);
    g.setLineWidth(1.6);
    g.strokePolyline(pts.slice(6), false);
  }
}

// Stable per-tile hash: the same hex always draws the same variant.
function tileHash(r, c) {
  var h = (Math.imul(r + 1, 73856093) ^ Math.imul(c + 1, 19349663)) >>> 0;
  h = Math.imul(h ^ (h >>> 13), 1274126177) >>> 0;
  return h ^ (h >>> 16);
}

// Mirror a (scaled) art context left-right about the tile box centre.
function mirrorCtx(g, sx) {
  var m = sx * 2 + PC_ART;
  function fx(x) { return m - x; }
  function pts(p) { var q = []; for (var i = 0; i < p.length; i += 2) q.push(fx(p[i]), p[i + 1]); return q; }
  var o = {};
  for (var key in g) o[key] = g[key];
  o.fillRect = function (x, y, w, h) { g.fillRect(m - x - w, y, w, h); };
  o.strokeRect = function (x, y, w, h) { g.strokeRect(m - x - w, y, w, h); };
  o.fillCircle = function (x, y, rr) { g.fillCircle(fx(x), y, rr); };
  o.drawCircle = function (x, y, rr) { g.drawCircle(fx(x), y, rr); };
  o.drawLine = function (x1, y1, x2, y2) { g.drawLine(fx(x1), y1, fx(x2), y2); };
  o.fillPolygon = function (p) { g.fillPolygon(pts(p)); };
  o.strokePolyline = function (p, closed) { g.strokePolyline(pts(p), closed); };
  return o;
}

// A round-crowned leafy tree.
function leafTree(g, sx, sy, cx, top, size) {
  var rr = size * 0.32;
  g.setColor('#FFFFFF');
  g.fillCircle(sx + cx, sy + top + rr, rr + 2.5);
  g.setColor('#000000');
  g.fillCircle(sx + cx, sy + top + rr, rr);
  g.fillCircle(sx + cx - rr * 0.7, sy + top + rr * 1.35, rr * 0.7);
  g.fillCircle(sx + cx + rr * 0.7, sy + top + rr * 1.35, rr * 0.7);
  g.setColor('#FFFFFF');
  g.setLineWidth(1.4);
  g.drawLine(sx + cx - rr * 0.35, sy + top + rr * 0.6, sx + cx - rr * 0.1, sy + top + rr * 0.35);
  g.setColor('#000000');
  g.fillRect(sx + cx - 1.6, sy + top + rr * 1.8, 3.2, size * 0.3);
}

function peak(g, sx, sy, cx, top, half, base, solid) {
  if (solid) {
    g.fillPolygon([sx + cx, sy + top, sx + cx - half, sy + base, sx + cx + half, sy + base]);
    var sc = (base - top) * 0.3;
    g.setColor('#FFFFFF');
    g.fillPolygon([sx + cx, sy + top, sx + cx - sc * 0.45, sy + top + sc, sx + cx - sc * 0.15, sy + top + sc * 0.8,
                   sx + cx, sy + top + sc * 1.1, sx + cx + sc * 0.2, sy + top + sc * 0.8, sx + cx + sc * 0.5, sy + top + sc]);
    g.setLineWidth(1.6);
    g.drawLine(sx + cx + half * 0.15, sy + top + (base - top) * 0.5, sx + cx + half * 0.5, sy + base - 3);
    g.setColor('#000000');
  } else {
    g.setColor('#FFFFFF');
    g.fillPolygon([sx + cx, sy + top, sx + cx - half, sy + base, sx + cx + half, sy + base]);
    g.setColor('#000000');
    g.setLineWidth(2.4);
    g.strokePolyline([sx + cx - half, sy + base, sx + cx, sy + top, sx + cx + half, sy + base], false);
  }
}

function drawTerrainWoodcut(g, terr, sx, sy, r, c, waterInk) {
  var h = tileHash(r, c);
  var v = (h >>> 3) % 4;                    // layout variant 0..3
  if (h & 1) g = mirrorCtx(g, sx);          // and a left/right flip
  g.setColor('#000000');
  g.setLineCap('round');
  g.setLineJoin('round');
  var odd = ((r + c) & 1) ? 7 : 0;
  if (terr === T_OCEAN) {
    // open sea: three full swells; now and then a fish or a whale's tail
    g.setColor(waterInk);
    var rows = [8, 24, 40];
    for (var wr = 0; wr < rows.length; wr++) {
      if (((h >>> 6) % 23) === 0 && wr === 1) continue;
      var sp = hexSpan(rows[wr], 3);
      waveRow(g, sx, sy, sp[0], sp[1], rows[wr], 2.6, 2.4, 14, wr * 0.33 + (h % 7) / 7);
    }
    var rare = (h >>> 6) % 23;
    if (rare === 0) {               // whale tail breaking the surface
      g.fillPolygon([sx + 28, sy + 30, sx + 25, sy + 20, sx + 17, sy + 15, sx + 24, sy + 17, sx + 28, sy + 21,
                     sx + 32, sy + 17, sx + 39, sy + 15, sx + 31, sy + 20]);
    } else if (rare === 1 || rare === 2) {  // a fish
      g.fillPolygon(arcPts(sx + 26, sy + 31, 6, 3, 0, Math.PI * 2, 12));
      g.fillPolygon([sx + 31, sy + 31, sx + 36, sy + 27, sx + 36, sy + 35]);
    }
  } else if (terr === T_COAST) {
    g.setColor(waterInk);
    var cs = hexSpan(22, 8);
    waveRow(g, sx, sy, cs[0], cs[1], 18 + v * 3, 1.8, 1.8, 18, (odd ? 0.5 : 0));
    for (var fi = 0; fi < 6; fi++) {
      var fh = tileHash(r * 7 + fi, c * 3 + fi);
      g.fillRect(sx + 11 + (fh % 32) - 2, sy + 33 + ((fh >>> 5) % 13), 4, 1.6);
    }
  } else if (terr === T_PLAINS) {
    g.setLineWidth(2.4);
    var n = v === 3 ? 3 : 4;
    for (var i = 0; i < n; i++) g.drawLine(sx + 9, sy + 26 + i * 7, sx + 44, sy + 21 + i * 7);
    if (v === 1) {
      // haystack
      g.fillPolygon(arcPts(sx + 38, sy + 20, 7, 10, Math.PI, Math.PI * 2, 10));
      g.fillRect(sx + 31, sy + 19, 14, 2);
      g.setColor('#FFFFFF');
      g.setLineWidth(1.2);
      g.drawLine(sx + 34, sy + 18, sx + 37, sy + 13);
      g.drawLine(sx + 39, sy + 18, sx + 41, sy + 14);
      g.setColor('#000000');
    } else {
      var shx = v === 2 ? 18 : 40;
      g.setLineWidth(2);
      g.drawLine(sx + shx, sy + 8, sx + shx, sy + 20);
      g.drawLine(sx + shx, sy + 20, sx + shx - 5, sy + 9);
      g.drawLine(sx + shx, sy + 20, sx + shx + 5, sy + 9);
      g.fillCircle(sx + shx, sy + 8, 2.2);
      g.fillCircle(sx + shx - 5, sy + 9, 2);
      g.fillCircle(sx + shx + 5, sy + 9, 2);
    }
  } else if (terr === T_GRASS) {
    var layouts = [
      [[15, 44, 16], [39, 40, 18], [27, 26, 13]],
      [[20, 40, 17], [38, 30, 14]],
      [[13, 34, 13], [29, 46, 17], [42, 28, 13]],
      [[24, 42, 18], [40, 44, 13], [17, 24, 11]]
    ];
    var L = layouts[v];
    for (var t = 0; t < L.length; t++) tuft(g, sx, sy, L[t][0], L[t][1], L[t][2]);
    if (v === 1) {
      // wild flowers
      var fl = [[30, 44], [36, 48], [24, 50]];
      for (var f = 0; f < fl.length; f++) {
        g.setLineWidth(1.4);
        g.drawLine(sx + fl[f][0], sy + fl[f][1], sx + fl[f][0], sy + fl[f][1] - 6);
        g.fillCircle(sx + fl[f][0], sy + fl[f][1] - 7, 2.4);
        g.setColor('#FFFFFF'); g.fillCircle(sx + fl[f][0], sy + fl[f][1] - 7, 0.9); g.setColor('#000000');
      }
    } else if (v === 3) {
      // a stone
      g.fillPolygon([sx + 29, sy + 30, sx + 31, sy + 24, sx + 36, sy + 21, sx + 41, sy + 23, sx + 44, sy + 29, sx + 40, sy + 31, sx + 33, sy + 31]);
      g.setColor('#FFFFFF');
      g.setLineWidth(1.4);
      g.drawLine(sx + 33, sy + 25, sx + 36, sy + 23.5);
      g.setColor('#000000');
    }
  } else if (terr === T_FOREST) {
    if (v === 0) {
      pine(g, sx, sy, 17, 6, 24, false);
      pine(g, sx, sy, 39, 4, 26, false);
      pine(g, sx, sy, 28, 18, 28, true);
    } else if (v === 1) {
      leafTree(g, sx, sy, 18, 8, 26);
      pine(g, sx, sy, 38, 4, 28, false);
      leafTree(g, sx, sy, 30, 22, 24);
    } else if (v === 2) {
      leafTree(g, sx, sy, 16, 12, 24);
      leafTree(g, sx, sy, 38, 8, 26);
      leafTree(g, sx, sy, 27, 22, 26);
    } else {
      pine(g, sx, sy, 12, 12, 20, false);
      pine(g, sx, sy, 26, 3, 22, false);
      pine(g, sx, sy, 41, 8, 22, false);
      pine(g, sx, sy, 20, 22, 22, true);
      pine(g, sx, sy, 35, 22, 24, true);
    }
  } else if (terr === T_HILLS) {
    var hillSets = [
      [[19, 36, 15, 14], [36, 44, 18, 17]],
      [[28, 44, 22, 20]],
      [[14, 40, 11, 12], [40, 36, 13, 14], [27, 46, 15, 13]],
      [[38, 34, 14, 13], [21, 45, 18, 17]]
    ];
    var HS = hillSets[v];
    for (var hi = 0; hi < HS.length; hi++) {
      var H = HS[hi];
      var outer = arcPts(sx + H[0], sy + H[1], H[2], H[3], Math.PI, Math.PI * 2, 18);
      var far = HS.length > 1 && hi === 0;
      g.setColor(far ? '#000000' : '#FFFFFF');
      g.fillPolygon(outer);
      g.setColor('#000000');
      g.setLineWidth(2.8);
      g.strokePolyline(outer, false);
      g.setLineWidth(1.6);
      g.setColor(far ? '#FFFFFF' : '#000000');
      for (var ci = 1; ci <= 2; ci++) {
        var fr = 1 - ci * 0.32;
        g.strokePolyline(arcPts(sx + H[0] + ci * 1.5, sy + H[1], H[2] * fr, H[3] * fr, Math.PI * 1.08, Math.PI * 1.92, 12), false);
      }
      g.setColor('#000000');
    }
    if (v === 1) { tuft(g, sx, sy, 44, 46, 9); tuft(g, sx, sy, 12, 46, 8); }
  } else if (terr === T_MOUNTAIN) {
    if (v === 0 || v === 2) {
      peak(g, sx, sy, 15, 14, 13, 46, false);
      peak(g, sx, sy, 32, 2, 21, 48, true);
    } else if (v === 1) {
      peak(g, sx, sy, 28, 0, 24, 48, true);
    } else {
      peak(g, sx, sy, 13, 18, 11, 46, false);
      peak(g, sx, sy, 43, 14, 12, 46, false);
      peak(g, sx, sy, 28, 4, 17, 48, true);
    }
  } else if (terr === T_DESERT) {
    g.setLineWidth(2.6);
    g.strokePolyline(arcPts(sx + 20, sy + 46, 17, 13, Math.PI, Math.PI * 1.95, 12), false);
    g.strokePolyline(arcPts(sx + 40, sy + 50, 14, 12, Math.PI * 1.05, Math.PI * 2, 12), false);
    var dots = [[10, 40], [16, 44], [24, 41], [30, 45], [36, 46], [44, 47]];
    for (var d = 0; d < dots.length; d++) g.fillCircle(sx + dots[d][0], sy + dots[d][1], 1.4);
    if (v === 0 || v === 2) {
      g.setLineWidth(2);
      g.drawCircle(sx + 40, sy + 13, 5);
      for (var a = 0; a < 8; a++) {
        var an = a * Math.PI / 4;
        g.drawLine(sx + 40 + Math.cos(an) * 8, sy + 13 + Math.sin(an) * 8, sx + 40 + Math.cos(an) * 11, sy + 13 + Math.sin(an) * 11);
      }
    } else if (v === 1) {
      // saguaro
      g.fillRect(sx + 34, sy + 10, 5, 26);
      g.fillRect(sx + 27, sy + 18, 4, 10);
      g.fillRect(sx + 27, sy + 26, 9, 4);
      g.fillRect(sx + 42, sy + 14, 4, 10);
      g.fillRect(sx + 37, sy + 22, 9, 4);
      g.fillCircle(sx + 36.5, sy + 10, 2.5);
    } else {
      // oasis: palm over a pool
      g.fillPolygon(arcPts(sx + 30, sy + 34, 10, 3, 0, Math.PI * 2, 14));
      g.setLineWidth(2.4);
      g.strokePolyline([sx + 30, sy + 33, sx + 31, sy + 24, sx + 33, sy + 14], false);
      var fronds = [[-10, 2], [-7, -5], [0, -8], [7, -5], [10, 2]];
      for (var fd = 0; fd < fronds.length; fd++) {
        g.strokePolyline([sx + 33, sy + 14, sx + 33 + fronds[fd][0] * 0.6, sy + 14 + fronds[fd][1] * 0.6 - 2, sx + 33 + fronds[fd][0], sy + 14 + fronds[fd][1]], false);
      }
    }
  } else if (terr === T_SWAMP) {
    g.setLineWidth(2.2);
    g.drawLine(sx + 6, sy + 40, sx + 22, sy + 40);
    g.drawLine(sx + 28, sy + 44, sx + 48, sy + 44);
    g.drawLine(sx + 14, sy + 49, sx + 32, sy + 49);
    var reedSets = [
      [[12, 14, 36], [21, 10, 38], [34, 16, 40], [43, 12, 38]],
      [[16, 12, 38], [26, 16, 40], [40, 10, 40]],
      [[10, 18, 36], [19, 12, 38], [28, 16, 38]]
    ];
    var RS = reedSets[v % 3];
    for (var k = 0; k < RS.length; k++) {
      var rx = RS[k][0];
      g.drawLine(sx + rx, sy + RS[k][1] + 4, sx + rx, sy + RS[k][2]);
      g.fillRect(sx + rx - 2, sy + RS[k][1], 4, 9);
    }
    if (v === 2 || v === 3) {
      // lily pads
      g.fillPolygon(arcPts(sx + 40, sy + 30, 6, 3, 0.4, Math.PI * 2 - 0.4, 12).concat([sx + 40, sy + 30]));
      g.fillPolygon(arcPts(sx + 44, sy + 22, 4, 2, 0.5, Math.PI * 2 - 0.5, 10).concat([sx + 44, sy + 22]));
    }
  }
  g.setLineCap('butt');
  g.setLineWidth(1);
}

// Sea in the two lighter looks: a couple of short swells, no stipple.
function drawSparseWaves(ctx, terr, sx, sy, r, c, color) {
  ctx.setColor(color);
  var rows = terr === T_OCEAN ? [16, 36] : [22];
  for (var w = 0; w < rows.length; w++) {
    var wo = ((r + c + w) & 1) ? 10 : 18;
    var wy = sy + rows[w];
    thickLine(ctx, sx + wo, wy + 4, sx + wo + 7, wy);
    thickLine(ctx, sx + wo + 7, wy, sx + wo + 14, wy + 4);
    thickLine(ctx, sx + wo + 14, wy + 4, sx + wo + 21, wy);
  }
}

// Goody hut: a little thatched roundhouse.
function drawHut(g, sx, sy) {
  var cx = sx + 28, by = sy + 44;
  g.setColor('#FFFFFF');
  g.fillRect(cx - 14, by - 22, 28, 24);
  g.setColor('#000000');
  fillTri(g, cx, by - 24, cx - 14, by - 10, cx + 14, by - 10);
  g.fillRect(cx - 10, by - 10, 20, 10);
  g.setColor('#FFFFFF');
  g.fillRect(cx - 3, by - 7, 6, 7);
  g.setColor('#000000');
}

function drawCell(ctx, r, c, s, sx, sy) {
  var idx = r*MCOLS+c;
  var fog = s.fog[idx];
  if (fog === 0) { drawFogHex(ctx, sx, sy); return; }
  var terr = s.map[idx];
  var dim = fog === 1;
  var water = isWater(terr);
  var g = scaleCtx(ctx, sx, sy, CELL / PC_ART);

  if (ART !== 'classic') {
    // Woodcut art: one base fill (white, a wash-grey sea, or the terrain's
    // tone), then the bold shapes. Water ink goes white on a dark fill.
    var base = '#FFFFFF';
    if (ART === 'tone') base = TONE[terr];
    if (STYLE === 'wash' && water) base = terr === T_OCEAN ? '#B0B0B0' : '#D4D4D4';
    ctx.setColor(base);
    ctx.fillPolygon(hexPts(sx, sy, CELL));
    var ink = (water && base !== '#FFFFFF' && (terr === T_OCEAN || STYLE === 'wash')) ? '#FFFFFF' : '#000000';
    drawTerrainWoodcut(g, terr, sx, sy, r, c, ink);
  } else if (STYLE === 'wash' && water) {
    ctx.setColor(terr === T_OCEAN ? '#B0B0B0' : '#D4D4D4');
    ctx.fillPolygon(hexPts(sx, sy, CELL));
    drawSparseWaves(g, terr, sx, sy, r, c, '#FFFFFF');
  } else {
    // White hexagon. Filling the hex (not the box) also wipes any art that
    // bled in from the row above, since their hexes never overlap.
    ctx.setColor('#FFFFFF');
    ctx.fillPolygon(hexPts(sx, sy, CELL));
    if (water && STYLE === 'atlas') {
      drawSparseWaves(g, terr, sx, sy, r, c, '#000000');
    } else {
      g.setColor('#000000');
      if (terr === T_OCEAN) {
        // Full stipple, masked to the hexagon so the texture doesn't square off.
        for (var oy = -4; oy < PC_ART + 5; oy += 2) {
          var ooff = (((oy % 4) + 4) % 4 === 0) ? 0 : 1;
          for (var ox = ooff; ox < PC_ART; ox += 2) {
            if (inHex(ox, oy, PC_ART)) g.fillRect(sx + ox, sy + oy, 1, 1);
          }
        }
      } else if (terr === T_COAST) {
        for (var py = -4; py < PC_ART + 5; py += 4) {
          for (var px = (((py % 8) + 8) % 8 === 0) ? 0 : 2; px < PC_ART; px += 4) {
            if (inHex(px, py, PC_ART)) g.fillRect(sx + px, sy + py, 1, 1);
          }
        }
      }
      drawTerrainArt(g, terr, sx, sy, c);
    }
  }

  if (s.huts && s.huts[idx] && cityAt(s, r, c) < 0) drawHut(g, sx, sy);

  // Dim cells (explored but out of sight): a stipple fades them
  if (dim && ART !== 'classic') {
    // every third screen row knocked out in white: reads as faded print
    ctx.setColor('#FFFFFF');
    var ov = hexOver(CELL);
    for (var yy = Math.ceil((sy - ov) / 3) * 3; yy < sy + CELL + ov; yy += 3) {
      var hw = hexHalfW(yy - sy, CELL);
      if (hw >= 1) ctx.fillRect(Math.ceil(sx + CELL / 2 - hw), yy, Math.floor(hw * 2), 1);
    }
  } else if (dim) {
    g.setColor('#FFFFFF');
    for (var dy = -4; dy < PC_ART + 5; dy += 2) {
      var doff = (((dy % 4) + 4) % 4 === 0) ? 0 : 1;
      for (var dx = doff; dx < PC_ART; dx += 2) {
        if (inHex(dx, dy, PC_ART)) g.fillRect(sx + dx, sy + dy, 1, 1);
      }
    }
  }

  // Grid: a fine line when engraved, dotted in the atlas, none in the wash.
  if (STYLE !== 'wash') {
    ctx.setColor('#000000');
    ctx.setLineWidth(1);
    if (STYLE === 'atlas') ctx.setLineDash([2, 4]);
    var hp = hexPts(sx, sy, CELL);
    for (var e = 0; e < 6; e++) {
      var a = e * 2, b = ((e + 1) % 6) * 2;
      ctx.drawLine(hp[a], hp[a + 1], hp[b], hp[b + 1]);
    }
    if (STYLE === 'atlas') ctx.setLineDash([]);
  }
}

// Draw one hex edge, pulled `inset` px toward the hex centre.
function hexEdge(ctx, sx, sy, a, b, inset) {
  var hp = hexPts(sx, sy, CELL), cx = sx + CELL / 2, cy = sy + CELL / 2;
  var t = inset / (CELL * HEX_K / 2);
  var x1 = hp[a*2] + (cx - hp[a*2]) * t, y1 = hp[a*2+1] + (cy - hp[a*2+1]) * t;
  var x2 = hp[b*2] + (cx - hp[b*2]) * t, y2 = hp[b*2+1] + (cy - hp[b*2+1]) * t;
  ctx.drawLine(x1, y1, x2, y2);
}

// Visit every tile in view: fn(r, c, sx, sy).
function eachViewTile(s, fn) {
  for (var vr = 0; vr <= VIEW_ROWS; vr++) {
    for (var vc = -1; vc <= VIEW_COLS; vc++) {
      var mr = s.viewR + vr, mc = s.viewC + vc;
      if (!onMap(mr, mc)) continue;
      fn(mr, mc, tileScreenX(vc, mr), tileScreenY(vr));
    }
  }
}

// Bold coastline wherever seen land meets water (all looks).
function drawCoastlines(ctx, s) {
  ctx.setColor('#000000');
  ctx.setLineWidth(STYLE === 'engraved' ? 2 : Math.max(3, Math.round(CELL * 0.05)));
  ctx.setLineCap('round');
  eachViewTile(s, function (r, c, sx, sy) {
    var idx = r*MCOLS+c;
    if (!s.fog[idx] || isWater(s.map[idx])) return;
    var nb = hexNeighbors(r, c);
    for (var k = 0; k < 6; k++) {
      var nr = nb[k][0], nc = nb[k][1];
      if (!onMap(nr, nc) || !isWater(s.map[nr*MCOLS+nc])) continue;
      hexEdge(ctx, sx, sy, NB_EDGE[k][0], NB_EDGE[k][1], 0);
    }
  });
  ctx.setLineCap('butt');
  ctx.setLineWidth(1);
}

// Borders: your land solid, rivals dashed, drawn just inside each edge.
function drawBorders(ctx, s, terr) {
  ctx.setColor('#000000');
  var wMine = Math.max(3, Math.round(CELL * 0.07)), wRival = Math.max(2, Math.round(CELL * 0.045));
  eachViewTile(s, function (r, c, sx, sy) {
    var idx = r*MCOLS+c, o = terr.own[idx];
    if (o < 0 || !s.fog[idx]) return;
    var nb = hexNeighbors(r, c);
    for (var k = 0; k < 6; k++) {
      var nr = nb[k][0], nc = nb[k][1];
      if (onMap(nr, nc) && terr.own[nr*MCOLS+nc] === o) continue;
      if (o === 0) { ctx.setLineWidth(wMine); ctx.setLineDash([]); }
      else { ctx.setLineWidth(wRival); ctx.setLineDash([Math.round(CELL * 0.12), Math.round(CELL * 0.08)]); }
      hexEdge(ctx, sx, sy, NB_EDGE[k][0], NB_EDGE[k][1], (o === 0 ? wMine : wRival) / 2 + 2);
    }
  });
  ctx.setLineDash([]);
  ctx.setLineWidth(1);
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


// Little civ tag (first letter) on a rival's unit or city.
function drawCivTag(ctx, owner, x, y, sz) {
  ctx.setColor('#000000');
  ctx.fillRect(x, y, sz, sz);
  ctx.setColor('#FFFFFF');
  ctx.setFont(Math.max(10, Math.round(sz * 0.72)), 'bold');
  var ch = CIVS[owner].name.charAt(0), m = ctx.measureText(ch);
  ctx.fillText(ch, x + (sz - m.width) / 2, y + (sz - m.height) / 2);
  ctx.setColor('#000000');
}

function drawUnitOnMap(ctx, u, s, selected, sx, sy) {
  if (s.fog[u.r*MCOLS+u.c]<2 && u.owner!==0) return;
  var isEnemy = u.owner!==0;
  var k = CELL / PC_ART;
  var cx = sx + Math.floor(CELL/2);
  var cy = sy + Math.floor(CELL/2);
  // A garrison sits small in the upper-left so its city stays readable.
  if (cityAt(s, u.r, u.c) >= 0) { k *= 0.62; cx = sx + Math.round(CELL * 0.3); cy = sy + Math.round(CELL * 0.34); }
  // Icon is drawn about the cell center in PC_ART space, scaled to CELL.
  var g = scaleCtx(ctx, cx, cy, k);
  // The figure inside the badge, drawn 30% larger than its authored size.
  var gi = scaleCtx(ctx, cx, cy, k * 1.3);

  if (selected) {
    // Selected: large black circle with white border (3px ring stays crisp)
    var R = Math.round(23 * k);
    ctx.setColor('#000000');
    ctx.fillCircle(cx, cy, R);
    ctx.setColor('#FFFFFF');
    ctx.drawCircle(cx, cy, R - 3);
    ctx.drawCircle(cx, cy, R - 4);
    drawUnitIcon(gi, u.type, cx, cy, 16, true);
  } else if (isEnemy) {
    // Enemy: white circle with thick black border
    var R2 = Math.round(20 * k);
    ctx.setColor('#FFFFFF');
    ctx.fillCircle(cx, cy, R2);
    ctx.setColor('#000000');
    ctx.drawCircle(cx, cy, R2);
    ctx.drawCircle(cx, cy, R2+1);
    ctx.drawCircle(cx, cy, R2+2);
    drawUnitIcon(gi, u.type, cx, cy, 14, false);
    var ts = Math.max(12, Math.round(CELL * 0.24));
    drawCivTag(ctx, u.owner, cx - R2 - 2, cy - R2 - 2, ts);
  } else {
    // Friendly: black circle badge
    var R3 = Math.round(20 * k);
    ctx.setColor('#000000');
    ctx.fillCircle(cx, cy, R3);
    drawUnitIcon(gi, u.type, cx, cy, 14, true);
  }

  // Fortified: a rampart bar under the badge
  if (u.fort) {
    ctx.setColor('#000000');
    var fw = Math.round(28 * k), fh = Math.max(3, Math.round(4 * k));
    ctx.fillRect(cx - fw / 2, cy + Math.round(20 * k) + 2, fw, fh);
    for (var m = 0; m < 3; m++) ctx.fillRect(cx - fw / 2 + m * (fw - fh) / 2, cy + Math.round(20 * k) + 2 - fh, fh, fh);
  }

  // HP bar — bottom of cell
  var maxHp = UNITS[u.type].hp;
  if (u.hp < maxHp) {
    var barW = Math.floor((CELL-10)*u.hp/maxHp);
    ctx.setColor('#FFFFFF');
    ctx.fillRect(sx+4, sy+CELL-10, CELL-8, 7);
    ctx.setColor('#000000');
    ctx.strokeRect(sx+4, sy+CELL-10, CELL-8, 7);
    ctx.fillRect(sx+5, sy+CELL-9, barW, 5);
  }

  // Done indicator — small open circle in top-right; go-to shows an arrow
  if (u.owner===0 && u.go) {
    ctx.setColor('#000000');
    var ax = sx + CELL - 12, ay = sy + 8;
    ctx.fillPolygon([ax - 6, ay - 4, ax + 2, ay - 4, ax + 2, ay - 8, ax + 9, ay, ax + 2, ay + 8, ax + 2, ay + 4, ax - 6, ay + 4]);
  } else if (u.owner===0 && u.done && !u.fort) {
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
  var real = ctx;
  // Draw the city in PC_ART space, scaled to fill the live CELL.
  ctx = scaleCtx(ctx, sx, sy, CELL / PC_ART);
  ctx.setColor('#FFFFFF');
  ctx.fillRect(sx+3, sy+3, PC_ART-6, PC_ART-14);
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

  // Rival cities: stipple over the wall body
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
  ctx.setFont(FONT.small,'bold');
  var popStr = ''+city.pop;
  var pm = ctx.measureText(popStr);
  ctx.fillText(popStr, sx+PC_ART-10-Math.floor(pm.width/2), sy+10-Math.floor(pm.height/2));

  // Name plate: yours black on white, rivals white on black.
  real.setFont(Math.max(11, Math.min(FONT.small, Math.round(CELL * 0.24))), 'bold');
  var pw = CELL + Math.round(CELL * 0.3);
  var label = fitText(real, city.name, pw - 6);
  var nm = real.measureText(label);
  var ph = Math.ceil(nm.height) + 4;
  var px = sx + CELL / 2 - pw / 2, py = sy + CELL - ph - 1;
  real.setColor(own ? '#FFFFFF' : '#000000');
  real.fillRect(px, py, pw, ph);
  real.setColor('#000000');
  real.strokeRect(px, py, pw, ph);
  real.setColor(own ? '#000000' : '#FFFFFF');
  real.fillText(label, sx + CELL / 2 - nm.width / 2, py + 2);
  real.setColor('#000000');
  if (!own) drawCivTag(real, city.owner, sx + 2, sy + 2, Math.max(12, Math.round(CELL * 0.24)));

  // Dim overlay if explored but not visible
  if (dim) {
    ctx.setColor('#FFFFFF');
    fillStipple(ctx, sx, sy, PC_ART, PC_ART - 14);
    ctx.setColor('#000000');
  }
}

function hexOutline(ctx, sx, sy, w) {
  ctx.setLineWidth(w);
  var hp = hexPts(sx, sy, CELL);
  for (var e = 0; e < 6; e++) {
    var a = e * 2, b = ((e + 1) % 6) * 2;
    ctx.drawLine(hp[a], hp[a + 1], hp[b], hp[b + 1]);
  }
  ctx.setLineWidth(1);
}

function drawCursor(ctx, s) {
  var vr = s.cursorR - s.viewR, vc = s.cursorC - s.viewC;
  if (vr < 0 || vr > VIEW_ROWS || vc < -1 || vc > VIEW_COLS) return;
  ctx.setColor('#000000');
  hexOutline(ctx, tileScreenX(vc, s.cursorR), tileScreenY(vr), Math.max(3, Math.floor(CELL * 0.06)));
}

// Small boxed label centred at the bottom of a hex (odds, damage, turns).
function hexTag(ctx, sx, sy, text, inverse) {
  ctx.setFont(Math.max(12, Math.min(FONT.small, Math.round(CELL * 0.26))), 'bold');
  var m = ctx.measureText(text), pw = Math.ceil(m.width) + 8, ph = Math.ceil(m.height) + 4;
  var px = Math.round(sx + CELL / 2 - pw / 2), py = Math.round(sy + CELL - ph - 2);
  ctx.setColor(inverse ? '#000000' : '#FFFFFF');
  ctx.fillRect(px, py, pw, ph);
  ctx.setColor('#000000');
  ctx.strokeRect(px, py, pw, ph);
  ctx.setColor(inverse ? '#FFFFFF' : '#000000');
  ctx.fillText(text, px + 4, py + 2);
  ctx.setColor('#000000');
}

function inView(s, r, c) {
  var vr = r - s.viewR, vc = c - s.viewC;
  return vr >= 0 && vr <= VIEW_ROWS && vc >= -1 && vc <= VIEW_COLS;
}

// Where the selected unit can go this tap, what a fight would cost, and the
// planned route of a go-to order awaiting confirmation.
function drawUnitHints(ctx, s, selUnit) {
  if (!selUnit || selUnit.owner !== 0) return;
  var ud = UNITS[selUnit.type];
  if (!selUnit.done && selUnit.moves > 0) {
    var nb = hexNeighbors(selUnit.r, selUnit.c);
    for (var di = 0; di < nb.length; di++) {
      var mr = nb[di][0], mc = nb[di][1];
      if (!onMap(mr, mc) || !inView(s, mr, mc)) continue;
      var mterr = s.map[mr*MCOLS+mc];
      var occ = unitAt(s, mr, mc, s.curUnit);
      var friendlyHere = occ >= 0 && s.units[occ].owner === selUnit.owner;
      var canMove = false;
      if (ud.sea) {
        if (isWater(mterr)) canMove = !friendlyHere;
        else if (selUnit.cargo && selUnit.cargo.length > 0 && isLandPassable(mterr) && occ < 0 && cityAt(s, mr, mc) < 0) canMove = true;
      } else if (isWater(mterr)) {
        canMove = friendlyHere && UNITS[s.units[occ].type].sea && shipFreeCap(s.units[occ]) > 0;
      } else if (mterr !== T_MOUNTAIN && !(TERR_MOVE[mterr] > selUnit.moves && selUnit.moves < ud.mov)) {
        canMove = !friendlyHere;
      }
      if (!canMove) continue;
      var mx = tileScreenX(mc - s.viewC, mr), my = tileScreenY(mr - s.viewR);
      var isEnemy = occ >= 0 && s.units[occ].owner !== selUnit.owner;
      if (isEnemy) {
        if (ud.str <= 0) continue;
        ctx.setColor('#000000');
        hexOutline(ctx, mx, my, Math.max(3, Math.floor(CELL * 0.05)));
        var od = meleeOdds(s, selUnit, s.units[occ]);
        hexTag(ctx, mx, my, Math.round(od.win * 100) + '%', od.win >= 0.5);
      } else {
        var dotR = Math.max(5, Math.floor(CELL * 0.08));
        ctx.setColor('#000000');
        ctx.fillCircle(mx + CELL / 2, my + CELL / 2, dotR);
        ctx.setColor('#FFFFFF');
        ctx.fillCircle(mx + CELL / 2, my + CELL / 2, Math.max(3, dotR - 3));
      }
    }
  }

  // Ranged target rings with the damage the shot would do.
  if (!selUnit.done && ud.range > 0) {
    for (var ui2 = 0; ui2 < s.units.length; ui2++) {
      var en = s.units[ui2];
      if (en.owner === selUnit.owner || s.fog[en.r*MCOLS+en.c] < 2) continue;
      var hd = hexDistance(selUnit.r, selUnit.c, en.r, en.c);
      if (hd < 1 || hd > ud.range || !inView(s, en.r, en.c)) continue;
      var ex = tileScreenX(en.c - s.viewC, en.r), ey = tileScreenY(en.r - s.viewR);
      var ecx = ex + CELL / 2, ecy = ey + CELL / 2, rr = Math.floor(CELL * 0.4);
      ctx.setColor('#000000');
      ctx.setLineWidth(Math.max(2, Math.floor(CELL * 0.045)));
      ctx.drawCircle(ecx, ecy, rr);
      ctx.setLineWidth(1);
      thickLine(ctx, ecx - rr - 3, ecy, ecx - rr + 6, ecy);
      thickLine(ctx, ecx + rr - 6, ecy, ecx + rr + 3, ecy);
      thickLine(ctx, ecx, ecy - rr - 3, ecx, ecy - rr + 6);
      var dmg = rangedDamage(s, selUnit, en);
      hexTag(ctx, ex, ey, dmg >= en.hp ? 'kill' : '-' + dmg, dmg >= en.hp);
    }
  }

  // Pending go-to: dots along the route, turns on the destination.
  if (s.pendGo && s.pendGo.path) {
    var path = s.pendGo.path;
    for (var p = 0; p < path.length; p++) {
      if (!inView(s, path[p][0], path[p][1])) continue;
      var px = tileScreenX(path[p][1] - s.viewC, path[p][0]), py = tileScreenY(path[p][0] - s.viewR);
      ctx.setColor('#000000');
      if (p === path.length - 1) {
        ctx.setLineDash([Math.round(CELL * 0.1), Math.round(CELL * 0.07)]);
        hexOutline(ctx, px, py, Math.max(3, Math.floor(CELL * 0.06)));
        ctx.setLineDash([]);
        hexTag(ctx, px, py, s.pendGo.turns + (s.pendGo.turns === 1 ? ' turn' : ' turns'), true);
      } else {
        ctx.fillCircle(px + CELL / 2, py + CELL / 2, Math.max(4, Math.floor(CELL * 0.07)));
      }
    }
  }
}

// ── Tech screen ──
// Back to map (don't use handleBack — it calls env.back(), which would leave
// the game entirely instead of closing the sub-screen).
function techInput(env, s) {
  if (backPressed(env) || pcChar(env) === 'q') { s.screen = 'map'; return claimed(); }
  var hit = env.input.hit;
  if (hit && hit.indexOf('tech:') === 0) {
    var ti = parseInt(hit.slice(5));
    if (s.researching[0] !== ti) {
      // Switching keeps half of what was put in.
      s.resProgress[0] = Math.floor(s.resProgress[0] / 2);
      s.researching[0] = ti;
    }
    s.msg = 'Researching ' + TECHS[ti].name + '.';
    s.screen = 'map';
    return claimed();
  }
  return pageListInput(env, { stateKey: 'techScroll' });
}

function turnsFor(left, rate) { return rate > 0 ? Math.max(1, Math.ceil(left / rate)) : 0; }

function drawTechScreen(ctx, env, s, W, H) {
  ctx.clear('#FFFFFF');
  ctx.setColor('#000000');
  var y = drawHeader(ctx, env, 'Technology');
  var rate = empireRates(s, 0).sci;

  if (s.researching[0] >= 0) {
    var rt = TECHS[s.researching[0]];
    var left = techCost(s.researching[0]) - s.resProgress[0];
    y = drawMeter(ctx, PAD, y, W - PAD * 2, rt.name, s.resProgress[0] + '/' + techCost(s.researching[0]) + (rate ? '  ' + turnsFor(left, rate) + 't' : ''), s.resProgress[0] / techCost(s.researching[0]));
  } else {
    ctx.setFont(FONT.body, 'bold');
    ctx.fillText('Choose what to research next', PAD, y);
    y += pcLineH(FONT.body) + 2;
  }
  ctx.setFont(FONT.small);
  ctx.fillText('Science +' + rate + ' a turn. Philosophy wins the game.', PAD, y);
  y += pcLineH(FONT.small) + GAP;

  var techSubFont = FONT.small;
  var techTop = 6;
  var rowH = Math.max(uiTouchSize(env, 64, { min: 64, max: 96 }),
                      techTop + pcLineH(FONT.body) + pcLineH(techSubFont) + techTop);
  pageList(ctx, env, {
    managed: true,
    items: TECHS.length,
    y: y,
    h: H - y - uiFooterBottomPad(env),
    rowH: rowH,
    stateKey: 'techScroll',
    renderItem: function(i, x, iy, w) {
      var ti = TECH_ORDER[i];
      var tech = TECHS[ti];
      var owned = s.techs[0][ti];
      var available = techAvailable(s, 0, ti);
      var isRes = s.researching[0] === ti;

      if (isRes) {
        ctx.setColor('#000000');
        ctx.fillRect(x, iy + 2, w, rowH - 4);
        ctx.setColor('#FFFFFF');
      } else if (owned) {
        ctx.setColor('#000000');
        fillStipple(ctx, x + w - 90, iy + 2, 90, rowH - 4);
      }
      if (!isRes) ctx.setColor('#000000');

      ctx.setFont(FONT.body, available || isRes ? 'bold' : undefined);
      ctx.fillText(tech.name, x + 8, iy + techTop);
      ctx.setFont(techSubFont);
      var era = ERA_NAMES[tech.era];
      var status = owned ? 'Known'
        : (available ? 'Cost ' + techCost(ti) + (rate ? ', ' + turnsFor(techCost(ti) - (isRes ? s.resProgress[0] : 0), rate) + ' turns' : '')
        : (ti === T_PHILOSOPHY && hasTech(s, 0, tech.prereq) ? 'Needs every other tech' : 'Needs ' + (tech.prereq >= 0 ? TECHS[tech.prereq].name : '?')));
      ctx.fillText(fitText(ctx, era + ' · ' + status + ' · ' + tech.unlocks, w - 16),
                   x + 8, iy + techTop + pcLineH(FONT.body));

      ctx.setColor('#000000');
      ctx.fillRect(x, iy + rowH - RULE, w, RULE);

      if (available && !isRes) env.hitZone(x, iy + 2, w, rowH - 4, 'tech:' + ti);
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
  if (kind === 'sci') {
    // open book
    ctx.fillPolygon([cx - 10, cy - 6, cx - 1, cy - 8, cx - 1, cy + 7, cx - 10, cy + 5]);
    ctx.fillPolygon([cx + 1, cy - 8, cx + 10, cy - 6, cx + 10, cy + 5, cx + 1, cy + 7]);
    ctx.setColor('#FFFFFF');
    for (var ln = 0; ln < 3; ln++) {
      ctx.fillRect(cx - 8, cy - 3 + ln * 3.5, 5, 1);
      ctx.fillRect(cx + 3, cy - 3 + ln * 3.5, 5, 1);
    }
    ctx.setColor('#000000');
    return;
  }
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
  if (myCities.length === 0) { s.screen = 'map'; return claimed(); }
  if (s.cityIdx >= myCities.length) s.cityIdx = 0;
  // claimed(): going back to the map is a screen change INSIDE the game. A
  // bare `true` leaves the Back unclaimed, so the nav stack pops too and the
  // whole game exits along with the city view.
  if (backPressed(env) || pcChar(env) === 'q') { s.screen = 'map'; return claimed(); }

  var hit = env.input.hit;
  var city = s.cities[myCities[s.cityIdx]];
  if (hit && hit.indexOf('pb:') === 0) {
    var parts = hit.split(':');
    if (city.prodType !== parts[1] || city.prodIdx !== parseInt(parts[2])) {
      // Shields carry over between units, or between buildings, but switching
      // kind loses half.
      if (city.prodType !== parts[1]) city.prodProgress = Math.floor(city.prodProgress / 2);
      city.prodType = parts[1];
      city.prodIdx = parseInt(parts[2]);
    }
    return claimed();
  }
  if (hit === 'buy') {
    var cost = rushCost(city);
    if (cost > 0 && s.gold[0] >= cost) {
      s.gold[0] -= cost;
      city.prodProgress = buildCost(city);
      note(s, 'Bought ' + buildName(city) + ' in ' + city.name + ' for ' + cost + ' gold.');
    }
    return claimed();
  }
  if (hit === 'city_map') { s.cursorR = city.r; s.cursorC = city.c; centerViewOn(s, city.r, city.c); s.screen = 'map'; return claimed(); }

  // City nav — pager halves, arrow keys, and horizontal swipes, clamped like
  // the home pager. (Vertical swipes fall through to the build list.)
  var sw = env.input.swipe;
  var goPrev = hit === '_page_prev' || env.input.key === 'ArrowLeft' || (sw && sw.active && sw.dir === 'right');
  var goNext = hit === '_page_next' || env.input.key === 'ArrowRight' || (sw && sw.active && sw.dir === 'left');
  if (goPrev && s.cityIdx > 0) { s.cityIdx--; return true; }
  if (goNext && s.cityIdx < myCities.length - 1) { s.cityIdx++; return true; }

  return pageListInput(env, { stateKey: 'cityBuildScroll' });
}

// A label/value line over a thin progress bar (city screen right column).
function slimMeter(ctx, x, y, w, label, value, frac) {
  ctx.setColor('#000000');
  ctx.setFont(FONT.small, 'bold');
  ctx.fillText(label, x, y);
  ctx.setFont(FONT.small);
  rightText(ctx, value, y, x + w);
  y += pcLineH(FONT.small) + 3;
  var bh = 10;
  ctx.setLineWidth(RULE);
  ctx.strokeRect(x, y, w, bh);
  ctx.setLineWidth(1);
  ctx.fillRect(x + 2, y + 2, Math.floor((w - 4) * clamp(frac, 0, 1)), bh - 4);
  return y + bh + GAP + 2;
}

// The land a city claims (radius CITY_RADIUS) drawn with the map's tile art,
// centred in a w-wide box at (x, y). Worked tiles get a bold inner ring and a
// dot; land that isn't this city's is faded. Returns the bottom y.
function drawCityLand(ctx, s, ci, yl, x, y, w) {
  var city = s.cities[ci];
  var terr = computeTerritory(s);
  var span = CITY_RADIUS * 2 + 1;
  var saveCell = CELL;
  CELL = Math.floor(w / span);
  var hrow = CELL * HEX_K * 0.75;
  var h = Math.ceil((span - 1) * hrow + CELL * HEX_K);
  var cx = x + w / 2, cy = y + h / 2;
  var worked = {};
  for (var i = 0; i < yl.worked.length; i++) worked[yl.worked[i][0] * MCOLS + yl.worked[i][1]] = 1;
  var tiles = hexesWithin(city.r, city.c, CITY_RADIUS);
  tiles.sort(function (a, b) { return a[0] - b[0] || a[1] - b[1]; });
  ctx.clip(x, y, w, h);
  var pos = [];
  for (var k = 0; k < tiles.length; k++) {
    var r = tiles[k][0], c = tiles[k][1];
    var dx = (c - city.c) + 0.5 * ((r & 1) - (city.r & 1));
    var sx = Math.round(cx + dx * CELL - CELL / 2), sy = Math.round(cy + (r - city.r) * hrow - CELL / 2);
    pos.push([r, c, sx, sy]);
    var fog = s.fog[r * MCOLS + c];
    if (fog === 1) s.fog[r * MCOLS + c] = 2;                 // draw remembered land plainly here
    drawCell(ctx, r, c, s, sx, sy);
    s.fog[r * MCOLS + c] = fog;
    if (terr.city[r * MCOLS + c] !== ci && fog) {
      ctx.setColor('#FFFFFF');
      for (var yy = Math.ceil(sy - hexOver(CELL)); yy < sy + CELL + hexOver(CELL); yy += 3) {
        var hw = hexHalfW(yy - sy, CELL);
        if (hw >= 1) ctx.fillRect(Math.ceil(sx + CELL / 2 - hw), yy, Math.floor(hw * 2), 2);
      }
    }
  }
  for (var m = 0; m < pos.length; m++) {
    var P = pos[m], idx = P[0] * MCOLS + P[1];
    if (P[0] === city.r && P[1] === city.c) { drawCityOnMap(ctx, city, s, P[2], P[3]); continue; }
    if (!worked[idx]) continue;
    ctx.setColor('#000000');
    ctx.setLineWidth(Math.max(3, Math.round(CELL * 0.07)));
    var hp = hexPts(P[2], P[3], CELL), ccx = P[2] + CELL / 2, ccy = P[3] + CELL / 2, t = 0.12;
    var q = [];
    for (var e = 0; e < 12; e += 2) q.push(hp[e] + (ccx - hp[e]) * t, hp[e + 1] + (ccy - hp[e + 1]) * t);
    ctx.strokePolyline(q, true);
    ctx.setLineWidth(1);
    // yield chip: food/prod/gold of the tile
    var tt = s.map[idx];
    var chip = TERR_FOOD[tt] + '·' + TERR_PROD[tt] + '·' + TERR_GOLD[tt];
    ctx.setFont(Math.max(11, Math.round(CELL * 0.22)), 'bold');
    var cm = ctx.measureText(chip), pw = Math.ceil(cm.width) + 6, ph = Math.ceil(cm.height) + 2;
    var px = Math.round(ccx - pw / 2), py = Math.round(P[3] + CELL - ph - 2);
    ctx.setColor('#000000');
    ctx.fillRect(px, py, pw, ph);
    ctx.setColor('#FFFFFF');
    ctx.fillText(chip, px + 3, py + 1);
  }
  ctx.unclip();
  CELL = saveCell;
  ctx.setColor('#000000');
  ctx.setFont(FONT.small);
  var leg = 'Worked: food·build·gold';
  ctx.fillText(fitText(ctx, leg, w), x + Math.max(0, (w - ctx.measureText(leg).width) / 2), y + h + 2);
  return y + h + pcLineH(FONT.small) + 2;
}

function drawCityScreen(ctx, env, s, W, H) {
  var myCities = myCityList(s);
  if (myCities.length === 0) { s.screen = 'map'; return; }
  if (s.cityIdx >= myCities.length) s.cityIdx = 0;
  var ci = myCities[s.cityIdx];
  var city = s.cities[ci];

  ctx.clear('#FFFFFF');
  ctx.setColor('#000000');
  var y = drawHeader(ctx, env, city.name, { action: { label: 'Map', id: 'city_map' } });
  var innerX = PAD, innerW = W - PAD * 2;
  var yl = cityYield(s, ci);

  // ── Left: the city's land, drawn with the map's own tiles ──
  var landW = Math.min(Math.round(innerW * 0.54), Math.round((H - y) * 0.5));
  var land = drawCityLand(ctx, s, ci, yl, innerX, y, landW);

  // ── Right: what the city makes, then growth and build progress ──
  var colX = innerX + landW + PAD, colW = innerX + innerW - colX;
  var gr = growReq(city), capped = city.pop >= popCap(city);
  var rowH = Math.max(28, pcLineH(FONT.body) + 6), gsz = rowH - 6;
  var stats = [
    { k: 'food', label: 'Food', val: (yl.surplus >= 0 ? '+' : '') + yl.surplus, sub: yl.food + ' grown, ' + yl.eat + ' eaten' },
    { k: 'prod', label: 'Build', val: '' + yl.prod },
    { k: 'gold', label: 'Gold', val: '+' + yl.gold },
    { k: 'sci', label: 'Science', val: '+' + yl.sci },
    { k: 'def', label: 'Defence', val: '' + cityDefBonus(s, ci) }
  ];
  var sy2 = y;
  for (var st = 0; st < stats.length; st++) {
    var S2 = stats[st];
    drawYieldGlyph(scaleCtx(ctx, colX + gsz / 2, sy2 + 1 + gsz / 2, gsz / 22), S2.k, colX, sy2 + 1, gsz);
    ctx.setColor('#000000');
    ctx.setFont(FONT.body);
    ctx.fillText(S2.label, colX + gsz + GAP, sy2 + (rowH - FONT.body) / 2 - 1);
    ctx.setFont(FONT.body, 'bold');
    rightText(ctx, S2.val, sy2 + (rowH - FONT.body) / 2 - 1, colX + colW);
    sy2 += rowH;
    if (S2.sub) {
      ctx.setFont(FONT.small);
      ctx.fillText(fitText(ctx, S2.sub, colW - gsz - GAP), colX + gsz + GAP, sy2 - 6);
      sy2 += pcLineH(FONT.small) - 2;
    }
  }
  sy2 += GAP;
  var gText = capped ? 'Size ' + city.pop + ' max: Aqueduct' :
    (yl.surplus > 0 ? 'Grows in ' + turnsFor(gr - city.food, yl.surplus) + 't' : yl.surplus < 0 ? 'Starving!' : 'Not growing');
  sy2 = slimMeter(ctx, colX, sy2, colW, 'Size ' + city.pop, gText, capped ? 1 : city.food / gr);
  var bc = buildCost(city);
  sy2 = slimMeter(ctx, colX, sy2, colW, fitText(ctx, buildName(city), colW * 0.6),
                  city.prodProgress >= bc ? 'next turn' : turnsFor(bc - city.prodProgress, yl.prod) + 't', city.prodProgress / bc);
  y = Math.max(land, sy2) + GAP;
  ctx.setColor('#000000');
  ctx.fillRect(innerX, y, innerW, RULE);
  y += RULE + GAP;

  // Buy: finish the current build now for gold (only while there's a gap).
  var rc = rushCost(city);
  if (rc > 0) {
    var bh = Math.max(44, FONT.body + 20);
    var can = s.gold[0] >= rc;
    var lbl = can ? 'Buy ' + buildName(city) + ' now · ' + rc + ' gold' : 'Buy needs ' + rc + ' gold (you have ' + s.gold[0] + ')';
    if (can) drawButton(ctx, env, lbl, innerX, y, innerW, bh, 'buy', { size: FONT.body });
    else {
      ctx.setColor('#000000');
      ctx.setFont(FONT.small);
      centerText(ctx, lbl, y + (bh - FONT.small) / 2, W);
    }
    y += bh + GAP;
  }

  // ── Buildable list ──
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

  var pagerH = uiCompactPagerHeight(env);
  var stripH = (myCities.length > 1) ? (RULE + pagerH) : 0;
  var listBottom = H - uiFooterBottomPad(env) - stripH;

  var buildSubFont = FONT.small;
  var buildTop = 8;
  var rowH = Math.max(uiTouchSize(env, 60, { min: 60, max: 96 }),
                      buildTop + pcLineH(FONT.body) + pcLineH(buildSubFont) + buildTop);
  pageList(ctx, env, {
    managed: true,
    items: builds.length,
    y: y,
    h: listBottom - y,
    rowH: rowH,
    stateKey: 'cityBuildScroll',
    renderItem: function(i, x, iy, w) {
      var b = builds[i];
      var isUnit = b.kind === 'unit';
      var sel = (city.prodType === b.kind) && (city.prodIdx === b.idx);
      var name = isUnit ? UNITS[b.idx].name : IMPR[b.idx].name;
      var cost = isUnit ? unitCost(b.idx) : imprCost(b.idx);
      var U = UNITS[b.idx];
      var sub = isUnit
        ? ('Str ' + U.str + ' · HP ' + U.hp + ' · Move ' + U.mov + (U.range ? ' · Range ' + U.range : '') + (b.idx === U_SETTLER ? ' · uses 1 pop' : ''))
        : (IMPR[b.idx].effect === 'sci' ? '+' + Math.round(IMPR[b.idx].val / 6 * 100) + '% science' : IMPR[b.idx].effect === 'grow' ? 'Faster growth, size to 12' : '+' + IMPR[b.idx].val + ' ' + IMPR_HELP[IMPR[b.idx].effect]);

      if (sel) { ctx.setColor('#000000'); ctx.fillRect(x, iy + 2, w, rowH - 4); }
      var fg = sel ? '#FFFFFF' : '#000000';

      var iconBox = rowH - 12;
      var icx = x + 8, icy = iy + 6;
      ctx.setColor(fg);
      ctx.setLineWidth(RULE);
      ctx.strokeRect(icx, icy, iconBox, iconBox);
      ctx.setLineWidth(1);
      var gcx = icx + iconBox / 2, gcy = icy + iconBox / 2;
      if (isUnit) {
        var g = scaleCtx(ctx, gcx, gcy, (iconBox * 0.44) / 14);
        drawUnitIcon(g, b.idx, gcx, gcy, 14, sel);
      } else {
        drawImprGlyph(ctx, b.idx, gcx, gcy, fg, sel ? '#000000' : '#FFFFFF');
      }

      var tx = icx + iconBox + 12;
      ctx.setColor(fg);
      ctx.setFont(FONT.body, 'bold');
      ctx.fillText(name, tx, iy + buildTop);
      ctx.setFont(buildSubFont);
      var cs = turnsFor(cost - (sel ? city.prodProgress : 0), yl.prod) + 't';
      ctx.setFont(FONT.body);
      var cm = ctx.measureText(cs);
      ctx.fillText(cs, x + w - cm.width - 12, iy + (rowH - cm.height) / 2);
      ctx.setFont(buildSubFont);
      ctx.fillText(fitText(ctx, sub, x + w - cm.width - 24 - tx), tx, iy + buildTop + pcLineH(FONT.body));

      ctx.setColor('#000000');
      ctx.fillRect(x, iy + rowH - RULE, w, RULE);
      env.hitZone(x, iy + 2, w, rowH - 4, 'pb:' + b.kind + ':' + b.idx);
    }
  });

  if (myCities.length > 1) {
    ctx.setColor('#000000');
    ctx.fillRect(PAD, listBottom, W - PAD * 2, RULE);
    drawPageIndicator(ctx, env, s.cityIdx, myCities.length, PAD, listBottom + RULE, W - PAD * 2, pagerH);
  }
}

// ── World screen: the whole map at a glance; tap to look there ──
function worldLayout(env, s, y) {
  var W = env.w, H = env.h;
  var availW = W - PAD * 2, availH = Math.max(120, Math.round((H - y - uiFooterBottomPad(env)) * 0.62));
  var cw = Math.max(3, Math.floor(Math.min(availW / (MCOLS + 0.5), availH / (MROWS * 0.866 + 0.2))));
  var rh = Math.max(2, Math.round(cw * 0.866));
  var mw = Math.round(cw * (MCOLS + 0.5)), mh = rh * MROWS + Math.round(cw * 0.2);
  return { x: Math.floor((W - mw) / 2), y: y, cw: cw, rh: rh, w: mw, h: mh };
}

function worldInput(env, s) {
  if (backPressed(env) || pcChar(env) === 'q') { s.screen = 'map'; return claimed(); }
  if (env.input.hit === 'world_map') {
    var L = worldLayout(env, s, s._worldY || 100);
    var r = clamp(Math.floor((env.input.touch.y - L.y) / L.rh), 0, MROWS - 1);
    var c = clamp(Math.floor((env.input.touch.x - L.x - ((r & 1) ? L.cw / 2 : 0)) / L.cw), 0, MCOLS - 1);
    s.cursorR = r; s.cursorC = c;
    centerViewOn(s, r, c);
    s.screen = 'map';
    return claimed();
  }
  return false;
}

function drawWorldScreen(ctx, env, s, W, H) {
  ctx.clear('#FFFFFF');
  ctx.setColor('#000000');
  var y = drawHeader(ctx, env, 'World');
  s._worldY = y;
  var L = worldLayout(env, s, y);
  var terr = computeTerritory(s);
  ctx.setColor('#7A7A7A');
  ctx.fillRect(L.x, L.y, L.w, L.h);
  for (var r = 0; r < MROWS; r++) {
    for (var c = 0; c < MCOLS; c++) {
      var idx = r*MCOLS+c, x = L.x + c * L.cw + ((r & 1) ? L.cw / 2 : 0), yy = L.y + r * L.rh;
      var f = s.fog[idx], t = s.map[idx];
      if (!f) { ctx.setColor('#7A7A7A'); ctx.fillRect(x, yy, L.cw, L.rh); continue; }
      if (isWater(t)) { ctx.setColor(t === T_OCEAN ? '#C4C4C4' : '#DDDDDD'); ctx.fillRect(x, yy, L.cw, L.rh); }
      else if (t === T_MOUNTAIN || t === T_HILLS || t === T_FOREST) {
        ctx.setColor('#000000');
        var d = Math.max(1, Math.floor(L.cw / 3));
        ctx.fillRect(x + L.cw / 2 - d / 2, yy + L.rh / 2 - d / 2, d, d);
      }
      if (terr.own[idx] === 0) {
        ctx.setColor('#000000');
        ctx.fillRect(x, yy + L.rh - 1, L.cw, 1);
      }
    }
  }
  // cities and your units on top
  for (var i = 0; i < s.cities.length; i++) {
    var ct = s.cities[i];
    if (!s.fog[ct.r*MCOLS+ct.c]) continue;
    var cx = L.x + ct.c * L.cw + ((ct.r & 1) ? L.cw / 2 : 0), cy = L.y + ct.r * L.rh;
    var cs = Math.max(6, L.cw + 3);
    ctx.setColor('#000000');
    ctx.fillRect(cx + L.cw / 2 - cs / 2, cy + L.rh / 2 - cs / 2, cs, cs);
    if (ct.owner !== 0) { ctx.setColor('#FFFFFF'); ctx.fillRect(cx + L.cw / 2 - cs / 2 + 2, cy + L.rh / 2 - cs / 2 + 2, cs - 4, cs - 4); ctx.setColor('#000000'); ctx.strokeRect(cx + L.cw / 2 - cs / 2, cy + L.rh / 2 - cs / 2, cs, cs); }
  }
  for (var j = 0; j < s.units.length; j++) {
    var u = s.units[j];
    if (u.owner !== 0) continue;
    var ux = L.x + u.c * L.cw + ((u.r & 1) ? L.cw / 2 : 0) + L.cw / 2, uy = L.y + u.r * L.rh + L.rh / 2;
    ctx.setColor('#000000');
    ctx.fillCircle(ux, uy, Math.max(2, Math.round(L.cw * 0.45)));
  }
  // viewport frame
  ctx.setColor('#000000');
  ctx.setLineWidth(RULE);
  ctx.strokeRect(L.x + s.viewC * L.cw, L.y + s.viewR * L.rh, (VIEW_COLS + 0.5) * L.cw, VIEW_ROWS * L.rh);
  ctx.strokeRect(L.x - 2, L.y - 2, L.w + 4, L.h + 4);
  ctx.setLineWidth(1);
  env.hitZone(L.x, L.y, L.w, L.h, 'world_map');

  // Legend + rivals
  y = L.y + L.h + GAP * 2;
  ctx.setFont(FONT.small);
  ctx.fillText('■ yours  □ rival city  ● your unit  · tap to look', PAD, y);
  y += pcLineH(FONT.small) + GAP;
  y = sectionLabel(ctx, env, 'Civilizations', y);
  for (var o = 0; o < s.nciv; o++) {
    var nc = 0, np = 0, nt = 0;
    for (var k = 0; k < s.cities.length; k++) if (s.cities[k].owner === o) { nc++; np += s.cities[k].pop; }
    for (var t2 = 0; t2 < TECHS.length; t2++) if (s.techs[o][t2]) nt++;
    ctx.setFont(FONT.body, o === 0 ? 'bold' : undefined);
    ctx.setColor('#000000');
    var line = CIVS[o].name + (o === 0 ? ' (you)' : '');
    ctx.fillText(line, PAD, y);
    ctx.setFont(FONT.small);
    rightText(ctx, s.alive[o] ? nc + (nc === 1 ? ' city · ' : ' cities · ') + np + ' pop · ' + nt + ' techs · ' + civScore(s, o) + ' pts' : 'fallen', y + 2, W - PAD);
    y += pcLineH(FONT.body) + GAP;
    if (y > H - uiFooterBottomPad(env) - FONT.body) break;
  }
}

// ── Chronicle (event log) ──
function logInput(env, s) {
  if (backPressed(env) || pcChar(env) === 'q') { s.screen = 'map'; return claimed(); }
  return pageListInput(env, { stateKey: 'logScroll' });
}

function drawLogScreen(ctx, env, s, W, H) {
  ctx.clear('#FFFFFF');
  ctx.setColor('#000000');
  var y = drawHeader(ctx, env, 'Chronicle');
  var log = (s.log || []).slice().reverse();
  if (!log.length) {
    drawEmptyState(ctx, env, y + PAD, { title: 'Nothing yet', body: 'Founding, battles, discoveries and growth are written here as they happen.' });
    return;
  }
  var lh = pcLineH(FONT.small);
  var rowH = GAP + lh * 3 + GAP;
  pageList(ctx, env, {
    managed: true, items: log.length, y: y, h: H - y - uiFooterBottomPad(env), rowH: rowH, stateKey: 'logScroll',
    renderItem: function (i, x, iy, w) {
      var e = log[i];
      ctx.setColor('#000000');
      ctx.setFont(FONT.small, 'bold');
      ctx.fillText(yearOf(e.t) + ' · turn ' + e.t, x + 4, iy + GAP);
      ctx.setFont(FONT.small);
      var lines = wrapLines(ctx, e.m, w - 8);
      for (var k = 0; k < Math.min(2, lines.length); k++) ctx.fillText(lines[k], x + 4, iy + GAP + lh * (k + 1));
      ctx.fillRect(x, iy + rowH - RULE, w, RULE);
    }
  });
}

// ── Help screen ──
var HELP_PAGES = [
  { title: 'Moving', lines: [
    'Tap one of your units to select it.',
    'Dots mark where it can step; tap one.',
    'Tap a far hex to plan a route, tap it',
    'again to go. The unit walks on each turn.',
    'Next skips to the next ready unit.',
    'End finishes the turn (it darkens',
    'when nobody is left to move).',
    'Swipe the map to look around.',
  ]},
  { title: 'Fighting', lines: [
    'Tap an enemy next to you to attack.',
    'The % on it is your chance to win.',
    'Archers and siege shoot from range:',
    'the tag shows damage, or "kill".',
    'Fortify: +1 defence, heals each turn.',
    'Hills, forests, walls help defenders.',
    'Empty cities fall to whoever walks in.',
  ]},
  { title: 'Cities', lines: [
    'Settler > Found starts a city (3+ hexes',
    'from any other). A city claims land',
    'two hexes around it; each citizen works',
    'its best tile. Citizens eat 2 food.',
    'Size 6 needs an Aqueduct to grow on.',
    'Settlers cost 1 pop (city size 2+).',
    'Tap your city to open it. Buy finishes',
    'the build for gold.',
  ]},
  { title: 'Winning', lines: [
    'Conquest: every rival loses its cities.',
    'Learning: know every tech, then',
    'research Philosophy first.',
    'Time: after turn ' + TURN_LIMIT + ' the biggest score wins.',
    'Huts: enter them for gold, techs,',
    'mercenaries or maps.',
    'Rivals stay calm early (less on Hard).',
    'Three units per city are free; each',
    'extra one costs 1 gold a turn.',
    'Menu > World shows the whole map.',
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
  var hit = env.input.hit;
  if (hit === '_page_next') s.helpPage++;
  if (hit === '_page_prev') s.helpPage--;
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
  var pg = HELP_PAGES[s.helpPage];
  y = sectionLabel(ctx, env, pg.title, y);
  ctx.setFont(FONT.body);
  var lineH = pcLineH(FONT.body) + 4;
  for (var i = 0; i < pg.lines.length; i++) {
    ctx.fillText(fitText(ctx, pg.lines[i], W - PAD * 2), PAD, y);
    y += lineH;
  }
  var pagerH = uiCompactPagerHeight(env);
  var py = H - uiFooterBottomPad(env) - pagerH;
  ctx.fillRect(PAD, py - RULE, W - PAD * 2, RULE);
  drawPageIndicator(ctx, env, s.helpPage, HELP_PAGES.length, PAD, py, W - PAD * 2, pagerH);
}

// ── Menu ──
function paperCivMenuItems(s) {
  return [
    { label: 'Technology', id: 'menu_tech' },
    { label: 'Cities', id: 'menu_city' },
    { label: 'World', id: 'menu_world' },
    { label: 'Chronicle', id: 'menu_log' },
    { label: 'Map: ' + STYLE_NAMES[STYLE], id: 'menu_style' },
    { label: 'Art: ' + ART_NAMES[ART], id: 'menu_art' },
    { label: 'How to play', id: 'menu_help' },
    { label: 'New game', id: 'menu_new' }
  ];
}

function drawPaperCivMenu(ctx, env, s, W, headerY) {
  var items = paperCivMenuItems(s);
  env.hitZone(0, headerY, W, env.h - headerY, 'menu_scrim');

  var rowH = uiTouchSize(env, 60, { min: 60, max: 84 });
  var pad = GAP;
  ctx.setFont(FONT.body);
  var menuW = uiTouchSize(env, 220, { min: 240, max: 340 });
  for (var i = 0; i < items.length; i++) menuW = Math.max(menuW, buttonWidth(ctx, items[i].label) + PAD * 2);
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

  for (var j = 0; j < items.length; j++) {
    var item = items[j];
    var ry = my + pad + j * rowH;
    var filled = pressing(env, mx, ry, menuW, rowH);
    if (filled) {
      ctx.fillRect(mx, ry, menuW, rowH);
      ctx.setColor('#FFFFFF');
    }
    ctx.setFont(FONT.body);
    ctx.fillText(item.label, mx + PAD, ry + Math.floor((rowH - FONT.body) / 2));
    if (filled) ctx.setColor('#000000');
    if (j < items.length - 1) ctx.fillRect(mx + PAD / 2, ry + rowH, menuW - PAD, 1);
    env.hitZone(mx, ry, menuW, rowH, item.id);
  }
}

// ── Empire info in the header row: year · gold · research ──
// Fills the title band between Back and Menu (drawHeader reserves the title
// slot without drawing it). Tapping the research part opens the tech screen.
function drawEmpireHeader(ctx, env, s, actionLabel) {
  var W = env.w;
  var rowY = uiHeaderTopInset(env) + PAD - 4, rowH = FONT.back + 14;
  ctx.setFont(FONT.back);
  var L = _backZone.x + _backZone.w + GAP;
  var R = W - PAD - (Math.ceil(ctx.measureText(actionLabel).width) + 24) - GAP;
  var f = FONT.body, cy = rowY + rowH / 2;
  function midY(t) { return Math.round(cy - ctx.measureText(t).height / 2); }
  var rates = empireRates(s, 0);
  ctx.setColor('#000000');

  ctx.setFont(f, 'bold');
  var yr = yearOf(s.turn);
  ctx.fillText(yr, L, midY(yr));
  var x = L + Math.ceil(ctx.measureText(yr).width) + GAP * 2;

  var cr = Math.round(f * 0.42);
  ctx.fillCircle(x + cr, cy, cr);
  ctx.setColor('#FFFFFF');
  ctx.drawCircle(x + cr, cy, Math.max(2, cr - 3));
  ctx.setColor('#000000');
  x += cr * 2 + 5;
  ctx.setFont(f);
  var gs = s.gold[0] + (rates.gold >= 0 ? ' +' : ' ') + rates.gold;
  ctx.fillText(gs, x, midY(gs));
  x += Math.ceil(ctx.measureText(gs).width) + GAP * 2;

  var rx = x, rw = R - rx;
  if (rw < 40) return;
  if (s.researching[0] >= 0) {
    var rt = TECHS[s.researching[0]];
    var bw = clamp(Math.round(rw * 0.3), 30, 70), bh = Math.max(10, Math.round(f * 0.6));
    ctx.setFont(FONT.small);
    var rn = fitText(ctx, rt.name, rw - bw - GAP);
    ctx.fillText(rn, rx, midY(rn));
    var bx = R - bw, by = Math.round(cy - bh / 2);
    ctx.setLineWidth(RULE);
    ctx.strokeRect(bx, by, bw, bh);
    ctx.setLineWidth(1);
    var fr = clamp(s.resProgress[0] / techCost(s.researching[0]), 0, 1);
    ctx.fillRect(bx + 2, by + 2, Math.floor((bw - 4) * fr), bh - 4);
  } else {
    ctx.setFont(FONT.small, 'bold');
    var lbl = anyResearchable(s, 0) ? 'Research ›' : 'All known';
    var lw = Math.ceil(ctx.measureText(lbl).width) + 12, lh = FONT.small + 8;
    var lx = Math.max(rx, R - lw);
    ctx.fillRect(lx, Math.round(cy - lh / 2), lw, lh);
    ctx.setColor('#FFFFFF');
    ctx.fillText(lbl, lx + 6, midY(lbl));
    ctx.setColor('#000000');
  }
  env.hitZone(rx, rowY, R - rx, rowH, 'strip_tech');
}

// HP as pips (or a fraction when there are many).
function hpText(u) {
  var max = UNITS[u.type].hp;
  if (max > 5) return 'HP ' + u.hp + '/' + max;
  var t = '';
  for (var i = 0; i < max; i++) t += i < u.hp ? '●' : '○';
  return t;
}

function unitActions(s, selUnit) {
  var a = [];
  if (selUnit && selUnit.owner === 0 && !selUnit.done) {
    if (selUnit.type === U_SETTLER) a.push({ label: 'Found', id: 'build' });
    else if (!UNITS[selUnit.type].sea) a.push({ label: 'Fortify', id: 'fortify' });
  } else if (selUnit && selUnit.owner === 0 && (selUnit.fort || selUnit.go)) {
    a.push({ label: 'Wake', id: 'wake' });
  }
  a.push({ label: 'Next', id: 'next' });
  a.push({ label: 'End', id: 'endturn', filled: !anyUnitReady(s) });
  return a;
}

function drawBottomPanel(ctx, env, s, selUnit) {
  var W = env.w;
  var footerInset = uiFooterHorizontalInset(env);
  ctx.setColor('#000000');
  ctx.fillRect(footerInset, BTM_Y, W - footerInset * 2, RULE);
  var smallLH = pcLineH(FONT.small);
  var y = BTM_Y + RULE + GAP / 2;

  // Message line — tap for the chronicle.
  ctx.setFont(FONT.small);
  var more = 'Log ›';
  var mw = ctx.measureText(more).width;
  ctx.fillText(fitText(ctx, s.msg || '', W - PAD * 2 - mw - GAP), PAD, y);
  ctx.setFont(FONT.small, 'bold');
  ctx.fillText(more, W - PAD - mw, y);
  env.hitZone(0, y - GAP / 2, W, smallLH + GAP, 'msg');
  y += smallLH + GAP / 2;

  // Buttons on the right
  var btnH = pcButtonH(env), btnGap = GAP;
  var minBtnW = uiTouchSize(env, 64, { min: 60, max: 110 });
  var actions = unitActions(s, selUnit);
  ctx.setFont(FONT.body);
  var bx = W - footerInset, actionLeft = bx;
  for (var ai = actions.length - 1; ai >= 0; ai--) {
    var bw = Math.max(minBtnW, buttonWidth(ctx, actions[ai].label));
    bx -= bw;
    drawButton(ctx, env, actions[ai].label, bx, y, bw, btnH, actions[ai].id, { filled: actions[ai].filled });
    actionLeft = bx;
    bx -= btnGap;
  }

  // Unit card on the left: portrait + two lines.
  var px = footerInset, ps = btnH;
  var textX = px + ps + GAP, textW = Math.max(60, actionLeft - GAP - textX);
  var cur = s.fog[s.cursorR*MCOLS+s.cursorC] > 0 ? s.map[s.cursorR*MCOLS+s.cursorC] : -1;
  var cci = cityAt(s, s.cursorR, s.cursorC);
  var l1 = '', l2 = '';
  ctx.setColor('#000000');
  if (selUnit && selUnit.owner === 0) {
    ctx.fillRect(px, y, ps, ps);
    var k = (ps * 0.4) / 14;
    drawUnitIcon(scaleCtx(ctx, px + ps / 2, y + ps / 2, k), selUnit.type, px + ps / 2, y + ps / 2, 14, true);
    l1 = UNITS[selUnit.type].name + '  ' + hpText(selUnit);
    var st = selUnit.go ? 'On the way' : selUnit.fort ? 'Fortified' : selUnit.done ? 'Done' : 'Moves ' + selUnit.moves + '/' + UNITS[selUnit.type].mov;
    if (selUnit.cargo && selUnit.cargo.length) st = 'Carrying ' + selUnit.cargo.length + '/' + UNITS[selUnit.type].cap;
    l2 = st + (cur >= 0 ? ' · ' + tileStatsLine(cur) : '');
  } else {
    ctx.setLineWidth(RULE);
    ctx.strokeRect(px, y, ps, ps);
    ctx.setLineWidth(1);
    l1 = cur >= 0 ? TERR_NAME[cur] : 'Unexplored';
    l2 = cur >= 0 ? tileStatsLine(cur) : 'No unit selected';
  }
  if (cci >= 0 && s.fog[s.cursorR*MCOLS+s.cursorC] > 0) {
    var city = s.cities[cci];
    l2 = city.owner === 0 ? city.name + ': ' + buildName(city) + ' ' + city.prodProgress + '/' + buildCost(city)
                          : city.name + ' (' + CIVS[city.owner].adj + ', size ' + city.pop + ')';
  }
  ctx.setColor('#000000');
  ctx.setFont(FONT.body, 'bold');
  var l1y = y + Math.max(0, Math.floor((ps - pcLineH(FONT.body) - smallLH) / 2));
  ctx.fillText(fitText(ctx, l1, textW), textX, l1y);
  ctx.setFont(FONT.small);
  ctx.fillText(fitText(ctx, l2, textW), textX, l1y + pcLineH(FONT.body));
}

// ── Map screen ──
function drawMapScreen(ctx, env, s, W, H) {
  ctx.clear('#FFFFFF');
  ctx.setColor('#000000');
  var hdrY = drawMapHeader(ctx, env, s);
  prepareMap(env, s, hdrY);
  ctx.clip(0, MAP_Y, MAP_PX_W, MAP_PX_H);
  drawMapBase(ctx, s);
  var selUnit = selectedUnit(s);
  for (var j = 0; j < s.units.length; j++) {
    var u = s.units[j];
    if (!inView(s, u.r, u.c)) continue;
    drawUnitOnMap(ctx, u, s, j === s.curUnit && u.owner === 0, tileScreenX(u.c - s.viewC, u.r), tileScreenY(u.r - s.viewR));
  }
  drawMapMarks(ctx, env, s, selUnit);
  ctx.unclip();
  drawMapChrome(ctx, env, s, W, H, hdrY, selUnit);
}

// The header row (title, Menu, year/gold/research). Returns the map's top.
function drawMapHeader(ctx, env, s) {
  var act = s.menu ? 'Close' : 'Menu';
  var hdrY = drawHeader(ctx, env, 'PaperCiv', {
    action: { label: act, id: 'btn_menu', filled: !!s.menu },
    titleReserveOnly: true
  });
  drawEmpireHeader(ctx, env, s, act);
  // Map starts right under the rule, not after drawHeader's body gap.
  return hdrY - GAP * 2;
}

// Map geometry for this frame from the map's top, and the view kept on it.
function prepareMap(env, s, hdrY) {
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
}

function selectedUnit(s) {
  return (s.curUnit >= 0 && s.curUnit < s.units.length) ? s.units[s.curUnit] : null;
}

// Terrain, coasts, borders and cities: everything on the map under the units.
function drawMapBase(ctx, s) {
  var terr = computeTerritory(s);
  // Top-to-bottom so each hex's white fill cleans bleed from the row above.
  eachViewTile(s, function (r, c, sx, sy) { drawCell(ctx, r, c, s, sx, sy); });
  drawCoastlines(ctx, s);
  drawBorders(ctx, s, terr);
  for (var i = 0; i < s.cities.length; i++) {
    var cy = s.cities[i];
    if (!inView(s, cy.r, cy.c)) continue;
    drawCityOnMap(ctx, cy, s, tileScreenX(cy.c - s.viewC, cy.r), tileScreenY(cy.r - s.viewR));
  }
}

// Over the units: move hints and the cursor, and the map's own tap zone.
function drawMapMarks(ctx, env, s, selUnit) {
  if (s.phase === 'play') drawUnitHints(ctx, s, selUnit);
  drawCursor(ctx, s);
  if (s.phase === 'play' && !s.menu) env.hitZone(0, MAP_Y, MAP_PX_W, MAP_PX_H, 'map');
}

// Below and over the map: the end card, or the bottom panel and the menu.
function drawMapChrome(ctx, env, s, W, H, hdrY, selUnit) {
  if (s.phase !== 'play') { drawEndCard(ctx, env, s, W, H); return; }
  drawBottomPanel(ctx, env, s, selUnit);
  if (s.menu === 'game') drawPaperCivMenu(ctx, env, s, W, hdrY);
}

// ── Retained map screen ──
// With a layer engine the map screen is a tree: the base map as one canvas,
// a card per unit, then hints/cursor, header, bottom panel and the menu or
// end card. Unit cards hang under a body group that carries the view offset,
// so scrolling the view moves them all at once (a cut) while a unit that
// walks to another hex glides there on VSYNC; INK lands it in one frame.
// The other screens stay painted by render().
var PC_VIEW = 'root/pc/view', PC_BODY = 'root/pc/body';
var UNIT_GLIDE = { duration: 240, ease: 'ease', enterScale: 1, exitScale: 1 };
var _pcFrame = 0;

function pcTreeMode(env, s) {
  return uiTreeMode(env) && !!s.map && s.screen === 'map';
}

// Units keep a stable id (saved with them) so each keeps its card.
function unitIds(s) {
  if (!s.nextUnitId) s.nextUnitId = 1;
  for (var i = 0; i < s.units.length; i++) if (!s.units[i].id) s.units[i].id = s.nextUnitId++;
}

function mapTree(env, s) {
  var W = env.w, H = env.h, frame = ++_pcFrame;
  var hdrY = isEmbedded(env) ? PAD - GAP * 2 : pcHeaderY(env);
  prepareMap(env, s, hdrY);
  unitIds(s);
  var selUnit = selectedUnit(s);
  var nodes = [];
  var MX = MAP_PX_W, MH = MAP_PX_H;
  nodes.push(ui.canvas({
    key: 'base', x: 0, y: MAP_Y, w: MX, h: MH, origin: 'widget', transition: _UI_CUT,
    deps: [STYLE, ART, CELL, HROW, MAP_X, MAP_Y, MX, MH, VIEW_COLS, VIEW_ROWS, s.viewR, s.viewC,
           s.fog.join(''), s.map.join(','), JSON.stringify(s.huts || null),
           s.cities.map(function (c) { return [c.r, c.c, c.name, c.owner, c.pop].join(':'); }).join('|')],
    draw: function (c) { drawMapBase(c, s); }
  }).enter({ opacity: 1, scale: 1 }));

  nodes.push(ui.group({ key: 'view', x: 0, y: MAP_Y, w: MX, h: MH,
                        clip: { x: 0, y: 0, w: MX, h: MH }, transition: _UI_CUT }, [])
             .enter({ opacity: 1, scale: 1 }));
  nodes.push(ui.group({ key: 'body', parent: PC_VIEW, x: -s.viewC * CELL, y: -s.viewR * HROW,
                        w: (MCOLS + 1) * CELL, h: (MROWS + 1) * HROW + CELL, transition: _UI_CUT }, [])
             .enter({ opacity: 1, scale: 1 }));
  var pad = Math.round(CELL / 2), over = Math.round(hexOver(CELL));
  for (var j = 0; j < s.units.length; j++) {
    var u = s.units[j];
    var vr = u.r - s.viewR, vc = u.c - s.viewC;
    if (vr < -2 || vr > VIEW_ROWS + 2 || vc < -3 || vc > VIEW_COLS + 2) continue;
    if (s.fog[u.r * MCOLS + u.c] < 2 && u.owner !== 0) continue;
    nodes.push(unitCard(s, u, j === s.curUnit && u.owner === 0, pad, over));
  }

  nodes.push(ui.canvas({
    key: 'marks', x: 0, y: MAP_Y, w: MX, h: MH, z: 1, origin: 'widget', zones: true,
    deps: [frame], transition: _UI_CUT,
    draw: function (c) { drawMapMarks(c, env, s, selUnit); }
  }).enter({ opacity: 1, scale: 1 }));
  nodes.push(ui.canvas({
    key: 'hdr', x: 0, y: 0, w: W, h: MAP_Y, z: 2, origin: 'widget', zones: true,
    deps: [frame], transition: _UI_CUT,
    draw: function (c) { drawMapHeader(c, env, s); }
  }).enter({ opacity: 1, scale: 1 }));
  var over2 = s.phase !== 'play' || s.menu === 'game';
  var by = over2 ? 0 : MAP_Y + MH;
  nodes.push(ui.canvas({
    key: over2 ? 'over' : 'panel', x: 0, y: by, w: W, h: H - by, z: 3, origin: 'widget', zones: true,
    deps: [frame], transition: _UI_CUT,
    draw: function (c) { drawMapChrome(c, env, s, W, H, hdrY, selUnit); }
  }).enter({ opacity: 1, scale: 1 }));
  return ui.zstack({ key: 'pc' }, nodes);
}

// One unit, drawn about its hex in its own card, placed in body (map) space.
function unitCard(s, u, selected, pad, over) {
  var x = MAP_X + u.c * CELL + ((u.r & 1) ? (CELL >> 1) : 0) - pad;
  var y = over + u.r * HROW - pad;
  return ui.canvas({
    key: 'u' + u.id, parent: PC_BODY, x: x, y: y, w: CELL + pad * 2, h: CELL + pad * 2,
    deps: [u.type, u.owner, u.hp, !!u.fort, !!u.go, !!u.done, u.cargo ? u.cargo.length : 0, selected,
           cityAt(s, u.r, u.c) >= 0, CELL],
    transition: UNIT_GLIDE,
    draw: function (c) { drawUnitOnMap(c, u, s, selected, pad, pad); }
  }).enter({ opacity: 1, scale: 1 });
}

function drawEndCard(ctx, env, s, W, H) {
  var lines = {
    conquest: 'Every rival has fallen.',
    learning: s.phase === 'won' ? 'Your philosophers lead the world.' : 'A rival reached the age of reason.',
    time: s.phase === 'won' ? 'Time ran out; yours is the greatest empire.' : 'Time ran out; a rival was greater.',
    fell: 'Your last city has fallen.'
  };
  var bh = uiTouchSize(env, 52, { min: 52, max: 76 });
  var vbH = PAD * 2 + FONT.heading + GAP * 2 + pcLineH(FONT.body) * 2 + GAP * 2 + bh;
  var vbY = Math.floor((H - vbH) / 2), vbX = PAD, vbW = W - PAD * 2;
  ctx.setColor('#FFFFFF');
  ctx.fillRect(vbX, vbY, vbW, vbH);
  ctx.setColor('#000000');
  ctx.setLineWidth(RULE * 2);
  ctx.strokeRect(vbX, vbY, vbW, vbH);
  ctx.setLineWidth(1);
  var y = vbY + PAD;
  ctx.setFont(FONT.heading, 'bold');
  centerText(ctx, s.phase === 'won' ? 'Victory' : 'Defeat', y, W);
  y += FONT.heading + GAP * 2;
  ctx.setFont(FONT.body);
  centerText(ctx, lines[s.result] || '', y, W);
  y += pcLineH(FONT.body);
  centerText(ctx, yearOf(s.turn) + ' · score ' + playerScore(s), y, W);
  y += pcLineH(FONT.body) + GAP * 2;
  var bw = Math.floor((vbW - PAD * 2 - GAP) / 2);
  drawButton(ctx, env, 'World', vbX + PAD, y, bw, bh, 'menu_world', { size: FONT.body });
  drawButton(ctx, env, 'New game', vbX + PAD + bw + GAP, y, bw, bh, 'newgame', { filled: true, size: FONT.body });
}

// ── Title + new-game setup ──
var SETUP_ROWS = [
  { key: 'size', label: 'World', vals: ['small', 'normal', 'large'], names: ['Small', 'Normal', 'Large'] },
  { key: 'rivals', label: 'Rivals', vals: [1, 2, 3], names: ['1', '2', '3'] },
  { key: 'diff', label: 'Difficulty', vals: ['easy', 'normal', 'hard'], names: ['Easy', 'Normal', 'Hard'] }
];

function openSetup(s) {
  s.setup = s.setup || { size: 'normal', rivals: 2, diff: 'normal' };
  if (!s.setup.seed) s.setup.seed = randomSeed();
  s.setupFrom = s.screen;
  s.screen = 'setup';
  s.menu = null;
}

function drawSetupScreen(ctx, env, s, W, H) {
  ctx.clear('#FFFFFF');
  ctx.setColor('#000000');
  var y = drawHeader(ctx, env, 'New game'), S = s.setup;
  var th = Math.max(48, FONT.body + 24);
  for (var i = 0; i < SETUP_ROWS.length; i++) {
    var R = SETUP_ROWS[i];
    ctx.setColor('#000000'); ctx.setFont(FONT.body, 'bold'); ctx.fillText(R.label, PAD, y);
    drawSegmented(ctx, env, R.names, PAD, y + FONT.body + 6, W - PAD * 2, th, R.vals.indexOf(S[R.key]), 'su_' + i + '_', { size: FONT.body });
    y += FONT.body + th + GAP * 3;
  }
  ctx.setFont(FONT.small); ctx.setColor('#000000');
  var sz = SIZES[S.size];
  var rivalNames = [];
  for (var r = 1; r <= S.rivals; r++) rivalNames.push(CIVS[r].name);
  ctx.fillText(fitText(ctx, sz[0] + '×' + sz[1] + ' hexes. You lead the Romans against the ' + rivalNames.join(', ') + '.', W - PAD * 2), PAD, y);
  y += pcLineH(FONT.small);
  ctx.fillText(S.diff === 'easy' ? 'Rivals build slowly and keep the peace ~40 turns.' : S.diff === 'hard' ? 'Rivals build fast and march by turn 12.' : 'Rivals turn hostile around turn 25.', PAD, y);
  y += pcLineH(FONT.small) + GAP * 3;
  ctx.setFont(FONT.body, 'bold'); ctx.fillText('Map number', PAD, y);
  ctx.setFont(FONT.small); ctx.fillText('same number = same world (type digits)', PAD, y + FONT.body + 4);
  var bw = Math.max(110, Math.floor(W * 0.22));
  ctx.setFont(FONT.title, 'bold'); rightText(ctx, String(S.seed), y, W - PAD - bw - GAP * 2);
  drawButton(ctx, env, 'Reroll', W - PAD - bw, y - 6, bw, Math.max(40, FONT.body + 16), 'su_reroll', { compact: true });
  var bh = pcButtonH(env);
  var barY = H - uiFooterBottomPad(env) - bh;
  var b2 = Math.floor((W - PAD * 2 - GAP) / 2);
  drawButton(ctx, env, 'Cancel', PAD, barY, b2, bh, 'su_cancel', { size: FONT.body });
  drawButton(ctx, env, 'Start', PAD + b2 + GAP, barY, b2, bh, 'su_start', { filled: true, size: FONT.body });
}

function setupInput(env, s) {
  var hit = env.input.hit, key = env.input.key, S = s.setup;
  if (hit && /^su_\d_\d$/.test(hit)) {
    var R = SETUP_ROWS[+hit.charAt(3)]; S[R.key] = R.vals[+hit.charAt(5)]; return claimed();
  }
  if (hit === 'su_reroll') { S.seed = randomSeed(); return claimed(); }
  var d = env.input.text || key;
  if (d && /^[0-9]$/.test(d)) { S.seed = parseInt((String(S.seed).length >= 6 ? '' : String(S.seed)) + d, 10) || parseInt(d, 10) || 1; return claimed(); }
  if (key === 'Backspace') { S.seed = Math.floor(S.seed / 10) || 1; return claimed(); }
  if (hit === 'su_start' || key === 'Enter') {
    newGameState(s, S);
    S.seed = null;
    return claimed();
  }
  if (hit === 'su_cancel' || backPressed(env)) {
    if (!s.map) return hit === 'su_cancel' ? claimed() : false;  // no game yet: Back leaves the app
    s.screen = s.setupFrom && s.setupFrom !== 'setup' ? s.setupFrom : 'title';
    return claimed();
  }
  return false;
}

function drawTitleScreen(ctx, env, s, W, H) {
  ctx.clear('#FFFFFF');
  ctx.setColor('#000000');
  // Standard header: its Back leaves the game for the home screen.
  var y = drawHeader(ctx, env, 'PaperCiv');
  var bannerH = clamp(Math.round(H * 0.3), 160, 520), bx = PAD, bw = W - PAD * 2;
  ctx.setLineWidth(RULE * 2);
  ctx.strokeRect(bx, y, bw, bannerH);
  ctx.setLineWidth(1);
  ctx.clip(bx + 3, y + 3, bw - 6, bannerH - 6);
  drawCityPanorama(ctx, bx + 3, y + 3, bw - 6, bannerH - 6, [T_MOUNTAIN, T_FOREST, T_HILLS, T_GRASS, T_COAST, T_OCEAN], 7);
  drawCitySkyline(ctx, bx + bw * 0.12, y + 3, bw * 0.76, bannerH - 6,
                  { r: 3, c: 9, name: 'Rome', pop: 6, improvements: [2, 1, 0, 5, 3] });
  ctx.unclip();
  y += bannerH + PAD;
  ctx.setFont(FONT.small);
  if (s.map && s.phase === 'play') {
    var nc = myCityList(s).length;
    centerText(ctx, yearOf(s.turn) + ' · turn ' + s.turn + ' · ' + nc + (nc === 1 ? ' city' : ' cities') + ' · ' + s.gold[0] + ' gold', y, W);
  } else {
    centerText(ctx, 'Found cities, learn, and outlast your rivals.', y, W);
  }
  y += pcLineH(FONT.small) + GAP * 4;
  var bh = pcButtonH(env);
  var w2 = Math.min(W - PAD * 2, 320), x2 = (W - w2) / 2;
  if (s.map && s.phase === 'play') {
    drawButton(ctx, env, 'Continue', x2, y, w2, bh, 'ti_cont', { filled: true, size: FONT.body });
    y += bh + GAP * 2;
  }
  drawButton(ctx, env, 'New game', x2, y, w2, bh, 'newgame', { size: FONT.body });
  y += bh + GAP * 2;
  drawButton(ctx, env, 'How to play', x2, y, w2, bh, 'menu_help', { ghost: true, size: FONT.body });
}

function titleInput(env, s) {
  var hit = env.input.hit, key = env.input.key;
  if ((hit === 'ti_cont' || key === 'Enter') && s.map && s.phase === 'play') { s.screen = 'map'; return claimed(); }
  if (hit === 'newgame') { openSetup(s); return claimed(); }
  if (hit === 'menu_help') { s.helpFrom = 'title'; s.screen = 'help'; return claimed(); }
  return false;
}

// ── Map input ──
// Runs before render, so it recomputes the map geometry itself -- taps
// resolve against MAP_X/MAP_Y/CELL, and if render were the only place those
// were set, the first tap of a session would resolve against nothing.
function selectUnit(s, ui) {
  var u = s.units[ui];
  s.curUnit = ui;
  s.cursorR = u.r; s.cursorC = u.c;
  s.pendGo = null;
}

function tapTile(env, s, tr, tc) {
  var selUnit = (s.curUnit >= 0 && s.curUnit < s.units.length) ? s.units[s.curUnit] : null;
  var mine = selUnit && selUnit.owner === 0;
  var canMoveUnit = mine && !selUnit.done && selUnit.moves > 0;
  var tgt = unitAt(s, tr, tc, -1);
  var tci = cityAt(s, tr, tc);
  var visible = s.fog[tr*MCOLS+tc] > 0;

  // Ranged units fire first: tap an in-range enemy to shoot it (no melee).
  if (mine && !selUnit.done && UNITS[selUnit.type].range > 0 && tgt >= 0 && s.units[tgt].owner !== 0 &&
      s.fog[tr*MCOLS+tc] === 2 && hexDistance(selUnit.r, selUnit.c, tr, tc) <= UNITS[selUnit.type].range) {
    rangedAttack(s, s.curUnit, tr, tc);
    s.pendGo = null;
    if (s.units[s.curUnit] && s.units[s.curUnit].done) nextUnit(s);
    return;
  }

  // Tapped the selected unit itself: on a city, open it.
  if (mine && selUnit.r === tr && selUnit.c === tc) {
    if (tci >= 0 && s.cities[tci].owner === 0) openCity(s, tci);
    else if (selUnit.fort || selUnit.go) { selUnit.fort = false; selUnit.go = null; selUnit.done = false; s.msg = UNITS[selUnit.type].name + ' awaits orders.'; }
    return;
  }

  // Another of your units: select it (waking it if fortified).
  if (tgt >= 0 && s.units[tgt].owner === 0) {
    var u = s.units[tgt];
    selectUnit(s, tgt);
    if (u.fort) { u.fort = false; u.done = u.moves <= 0; }
    s.msg = UNITS[u.type].name + (u.done ? ' has moved.' : ' ready.');
    return;
  }

  // Your city with nobody in it: open it.
  if (tci >= 0 && s.cities[tci].owner === 0 && tgt < 0 && !(canMoveUnit && isHexNeighbor(selUnit.r, selUnit.c, tr, tc))) {
    openCity(s, tci);
    return;
  }

  if (canMoveUnit && isHexNeighbor(selUnit.r, selUnit.c, tr, tc)) {
    s.pendGo = null;
    var before = s.units[s.curUnit];
    moveUnit(s, s.curUnit, tr - selUnit.r, tc - selUnit.c);
    var after = s.units.indexOf(before);
    if (after >= 0) { s.curUnit = after; s.cursorR = before.r; s.cursorC = before.c; if (before.done) nextUnit(s); }
    else nextUnit(s);
    return;
  }

  s.cursorR = tr; s.cursorC = tc;
  if (canMoveUnit && visible) {
    if (s.pendGo && s.pendGo.r === tr && s.pendGo.c === tc) {
      selUnit.go = [tr, tc];
      s.pendGo = null;
      runGoto(s, s.curUnit);
      var still = s.units.indexOf(selUnit);
      if (still >= 0) { s.cursorR = selUnit.r; s.cursorC = selUnit.c; }
      if (still < 0 || selUnit.done || selUnit.go || selUnit.moves <= 0) nextUnit(s);
      return;
    }
    var path = findPath(s, selUnit, tr, tc);
    if (path && tgt >= 0) path.pop();   // stop next to a foe
    if (path && path.length) {
      var turns = pathTurns(s, selUnit, path);
      s.pendGo = { r: tr, c: tc, path: path, turns: turns };
      s.msg = 'Route: ' + turns + (turns === 1 ? ' turn' : ' turns') + '. Tap the hex again to go.';
    } else {
      s.pendGo = null;
      s.msg = 'No known route there.';
    }
    return;
  }
  s.pendGo = null;
  if (!visible) s.msg = 'Unexplored.';
}

function openCity(s, ci) {
  var list = myCityList(s), at = list.indexOf(ci);
  if (at < 0) return;
  s.cityIdx = at;
  s.cityBuildScroll = 0;
  s.screen = 'city';
}

function mapInput(env, s) {
  var hit = env.input.hit;
  if (s.menu && backPressed(env)) { s.menu = null; return claimed(); }
  if (s.pendGo && backPressed(env)) { s.pendGo = null; s.msg = 'Route cancelled.'; return claimed(); }
  if (backPressed(env)) return false;   // leave the game: the runtime pops to home

  setMapLayout(env, s._hdrY || pcHeaderY(env));
  clampView(s);

  var selUnit = (s.curUnit>=0 && s.curUnit<s.units.length) ? s.units[s.curUnit] : null;
  var key = env.input.key;
  var ch = pcChar(env);

  if (s.phase !== 'play') {
    if (hit === 'newgame' || ch === 'n') { openSetup(s); return claimed(); }
    if (hit === 'menu_world') { s.screen = 'world'; return claimed(); }
    var sw0 = env.input.swipe;
    if (sw0 && sw0.active) return panView(s, sw0.dir);
    return false;
  }

  if (s.menu) {
    if (hit === 'btn_menu' || hit === 'menu_scrim') { s.menu = null; return true; }
    if (hit === 'menu_tech') { s.screen = 'tech'; s.menu = null; return true; }
    if (hit === 'menu_city') { if (myCityList(s).length) s.screen = 'city'; else s.msg = 'No cities yet.'; s.menu = null; return true; }
    if (hit === 'menu_world') { s.screen = 'world'; s.menu = null; return true; }
    if (hit === 'menu_log') { s.screen = 'log'; s.logScroll = 0; s.menu = null; return true; }
    if (hit === 'menu_help') { s.helpFrom = 'map'; s.screen = 'help'; s.menu = null; return true; }
    if (hit === 'menu_art') { s.art = ARTS[(ARTS.indexOf(ART) + 1) % ARTS.length]; applyDims(s); return true; }
    if (hit === 'menu_style') { s.style = STYLES[(STYLES.indexOf(STYLE) + 1) % STYLES.length]; applyDims(s); return true; }
    if (hit === 'menu_new') { openSetup(s); return true; }
    return false;
  }

  var canMoveUnit = selUnit && selUnit.owner===0 && !selUnit.done && selUnit.moves>0;

  // Keys: arrows/WASD move the unit (west/east, or the NW/SE diagonals for
  // up/down on the hex grid) or the cursor when nothing can move.
  var dir = null;
  if (key === 'ArrowUp' || ch === 'w') dir = 2;
  else if (key === 'ArrowDown' || ch === 's') dir = 5;
  else if (key === 'ArrowLeft' || ch === 'a') dir = 0;
  else if (key === 'ArrowRight' || ch === 'd') dir = 1;
  if (dir != null) {
    var from = canMoveUnit ? [selUnit.r, selUnit.c] : [s.cursorR, s.cursorC];
    var nb = hexNeighbors(from[0], from[1])[dir];
    if (onMap(nb[0], nb[1])) {
      if (canMoveUnit) tapTile(env, s, nb[0], nb[1]);
      else { s.cursorR = nb[0]; s.cursorC = nb[1]; }
      scrollToCursor(s);
    }
    return true;
  }
  if (key === 'Enter' || ch === ' ') { tapTile(env, s, s.cursorR, s.cursorC); return true; }

  if (hit === 'map') {
    // Nearest hex center to the touch point (Voronoi of centers == the hex grid).
    var tpx = env.input.touch.x, tpy = env.input.touch.y, tr = -1, tc = -1, bestD = 1e9;
    eachViewTile(s, function (r, c, sx, sy) {
      var ddx = tpx - (sx + CELL / 2), ddy = tpy - (sy + CELL / 2), dd = ddx * ddx + ddy * ddy;
      if (dd < bestD) { bestD = dd; tr = r; tc = c; }
    });
    if (tr >= 0) tapTile(env, s, tr, tc);
    return true;
  }

  var sw = env.input.swipe;
  if (sw && sw.active) return panView(s, sw.dir);

  if (hit === 'strip_tech' || ch === 't') { s.screen = 'tech'; return true; }
  if (hit === 'msg' || ch === 'l') { s.screen = 'log'; s.logScroll = 0; return true; }
  if (hit === 'btn_menu' || ch === 'm') { s.menu = 'game'; return true; }
  if (ch === 'c') { if (myCityList(s).length) s.screen = 'city'; return true; }
  if (ch === 'v') { s.screen = 'world'; return true; }
  if (hit === 'build' || ch === 'b') {
    if (selUnit && selUnit.owner === 0 && selUnit.type === U_SETTLER && !selUnit.done) {
      if (foundCity(s, s.curUnit)) { s.pendGo = null; if (!nextUnit(s)) s.msg = s.msg; }
    }
    return true;
  }
  if (hit === 'fortify' || ch === 'f') {
    if (selUnit && selUnit.owner === 0 && !selUnit.done) {
      selUnit.fort = true; selUnit.done = true; selUnit.go = null; s.pendGo = null;
      if (!nextUnit(s)) s.msg = 'Everyone has moved. Tap End.';
    }
    return true;
  }
  if (hit === 'wake') {
    if (selUnit && selUnit.owner === 0) { selUnit.fort = false; selUnit.go = null; selUnit.done = selUnit.moves <= 0; }
    return true;
  }
  if (hit === 'next' || ch === 'n') {
    s.pendGo = null;
    if (!nextUnit(s)) s.msg = 'Everyone has moved. Tap End.';
    return true;
  }
  if (hit === 'endturn' || ch === 'e') {
    s.pendGo = null;
    s.msg = '';
    var logBefore = s.log.length;
    endTurn(s);
    // Show the most important thing that happened (the first, usually).
    if (s.log.length > logBefore) {
      var fresh = s.log.slice(logBefore);
      s.msg = fresh.length > 1 ? fresh[0].m + ' (+' + (fresh.length - 1) + ' more)' : fresh[0].m;
    } else if (!s.msg) s.msg = yearOf(s.turn) + '.';
    if (s.units[s.curUnit] && s.units[s.curUnit].owner === 0) centerViewOnFocus(s);
    return true;
  }
  return false;
}

function panView(s, dir) {
  var step = Math.max(2, Math.floor(Math.min(VIEW_ROWS, VIEW_COLS) / 2));
  if (dir === 'up') s.viewR += step;
  if (dir === 'down') s.viewR -= step;
  if (dir === 'left') s.viewC += step;
  if (dir === 'right') s.viewC -= step;
  clampView(s);
  return true;
}

// ── Preview hook (dev pickers render the map look on a fixed game) ──
var _demo = null;
function demoState() {
  if (_demo) return _demo;
  var s = {};
  newGameState(s, { size: 'normal', rivals: 2, diff: 'normal', seed: 4242 });
  foundCity(s, 0);
  for (var t = 0; t < 18; t++) {
    var c0 = myCityList(s);
    if (c0.length && t === 2) s.cities[c0[0]].prodIdx = U_SETTLER;
    if (s.researching[0] < 0) aiPickResearch(s, 0);
    endTurn(s);
  }
  for (var i = 0; i < s.units.length; i++) if (s.units[i].owner === 0) { s.curUnit = i; break; }
  var cap = s.cities[myCityList(s)[0]] || s.units[s.curUnit];
  var around = hexesWithin(cap.r, cap.c, 7);
  for (var k = 0; k < around.length; k++) { var fi = around[k][0]*MCOLS+around[k][1]; if (!s.fog[fi]) s.fog[fi] = k < 40 ? 2 : 1; }
  s.screen = 'map'; s.phase = 'play'; s.menu = null;
  s.cursorR = s.units[s.curUnit].r; s.cursorC = s.units[s.curUnit].c;
  s._layoutCols = 0;
  _demo = s;
  return s;
}

// ── Main ──
module.exports = {
  name: 'app.paperciv',

  init(env) {
    initState(env, { screen: null });
    var s = env.state;
    if (!s.map || s.ver !== VER) {
      s.map = null; s.units = null; s.cities = null;
      s.screen = null;
      openSetup(s);
      return;
    }
    applyDims(s);
    if (s.screen !== 'setup') s.screen = 'title';
    s.menu = null;
  },

  onInput(events, env) {
    var s = env.state;
    if (s.map) applyDims(s);
    return eachInputEvent(env, events, function (env) {
      if (s.screen === 'setup') return setupInput(env, s);
      if (s.screen === 'title') return titleInput(env, s);
      if (s.screen === 'tech') return techInput(env, s);
      if (s.screen === 'city') return cityInput(env, s);
      if (s.screen === 'world') return worldInput(env, s);
      if (s.screen === 'log') return logInput(env, s);
      if (s.screen === 'help') {
        var r = helpInput(env, s);
        if (s.screen === 'map' && s.helpFrom === 'title') s.screen = 'title';
        return r;
      }
      return mapInput(env, s);
    });
  },

  layout(env) {
    var s = env.state;
    if (s.map) applyDims(s);
    return pcTreeMode(env, s) ? mapTree(env, s) : null;
  },

  render(ctx, env) {
    var W = env.w, H = env.h;
    var s = env.state;
    if (s.map) applyDims(s);
    if (pcTreeMode(env, s)) { ctx.clear('#FFFFFF'); return; }
    if (s.screen === 'setup' || !s.map) { if (!s.setup) openSetup(s); drawSetupScreen(ctx, env, s, W, H); return; }
    if (s.screen === 'title') { drawTitleScreen(ctx, env, s, W, H); return; }
    if (s.screen === 'tech') { drawTechScreen(ctx, env, s, W, H); return; }
    if (s.screen === 'city') { drawCityScreen(ctx, env, s, W, H); return; }
    if (s.screen === 'world') { drawWorldScreen(ctx, env, s, W, H); return; }
    if (s.screen === 'log') { drawLogScreen(ctx, env, s, W, H); return; }
    if (s.screen === 'help') { drawHelpScreen(ctx, env, s, W, H); return; }
    drawMapScreen(ctx, env, s, W, H);
  },

  // Renders the map screen of a fixed demo game in one look ('engraved',
  // 'wash', 'atlas'). Used by the dev look pickers; never touches env.state.
  preview(ctx, env, style, art) {
    var s = demoState();
    s.style = style;
    s.art = art || 'woodcut';
    applyDims(s);
    drawMapScreen(ctx, env, s, env.w, env.h);
  },

  destroy(env) { env.cancelTimers(); }
};
