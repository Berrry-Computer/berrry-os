// Transient dungeon state (not persisted)
var _map = null;
var _monsters = null;
var _items = null;
var _seed = 0;
var _mapLevel = -1;
var _layoutVersion = 0;
var _features = null;
var _theme = null;
var _fov = null;
var _explored = null;
var _msgTimer = 0;

// Dungeon dimensions
var DCOLS = 28;
var DROWS = 20;

// Tile types
var T_WALL   = 0;
var T_FLOOR  = 1;
var T_DOOR   = 2;
var T_STAIR  = 3;

// ---- LCG RNG ----
function rngNext() {
  _seed = (_seed * 1103515245 + 12345) & 0x7fffffff;
  return (_seed >>> 16) / 32768;
}
function rngInt(lo, hi) { // inclusive
  return lo + Math.floor(rngNext() * (hi - lo + 1));
}

// ---- Map helpers ----
function mapIdx(c, r) { return r * DCOLS + c; }
function mapGet(c, r) { if (c < 0 || c >= DCOLS || r < 0 || r >= DROWS) return T_WALL; return _map[mapIdx(c,r)]; }
function mapSet(c, r, t) { if (c >= 0 && c < DCOLS && r >= 0 && r < DROWS) _map[mapIdx(c,r)] = t; }

// ---- Dungeon generation ----
function carveRoom(x, y, w, h) {
  for (var r = y; r < y + h; r++) {
    for (var c = x; c < x + w; c++) {
      mapSet(c, r, T_FLOOR);
    }
  }
}

function carveCorridor(x1, y1, x2, y2) {
  var c = x1, r = y1;
  while (c !== x2) {
    mapSet(c, r, T_FLOOR);
    c += (x2 > x1) ? 1 : -1;
  }
  while (r !== y2) {
    mapSet(c, r, T_FLOOR);
    r += (y2 > y1) ? 1 : -1;
  }
}

function isFloor(c, r) { return mapGet(c, r) === T_FLOOR || mapGet(c, r) === T_DOOR || mapGet(c, r) === T_STAIR; }

function monsterAt(c, r) {
  for (var i = 0; i < _monsters.length; i++) {
    if (_monsters[i].alive && _monsters[i].c === c && _monsters[i].r === r) return _monsters[i];
  }
  return null;
}

function itemAt(c, r) {
  for (var i = 0; i < _items.length; i++) {
    if (!_items[i].taken && _items[i].c === c && _items[i].r === r) return _items[i];
  }
  return null;
}

var MONSTER_TYPES = [
  { glyph: 'r', name: 'rat',     hp: 4,  atk: 2,  def: 0,  xp: 2,  gold: 1 },
  { glyph: 'g', name: 'goblin',  hp: 8,  atk: 4,  def: 1,  xp: 5,  gold: 3 },
  { glyph: 'o', name: 'orc',     hp: 14, atk: 6,  def: 2,  xp: 10, gold: 5 },
  { glyph: 'T', name: 'troll',   hp: 22, atk: 9,  def: 3,  xp: 18, gold: 8 },
  { glyph: 'D', name: 'dragon',  hp: 35, atk: 14, def: 5,  xp: 30, gold: 15 }
];

var SKIRMISHER = { glyph: 's', name: 'skeleton', hp: 7, atk: 3, def: 1, xp: 4, gold: 2, range: 4 };
var HEXER = { glyph: 'h', name: 'hexer', hp: 13, atk: 5, def: 1, xp: 8, gold: 4, range: 4 };
var THEMES = [
  { name: 'Guardpost', details: [['=', 'Weapon rack'], ['^', 'Brazier'], ['&', 'Supply crates']] },
  { name: 'Flooded Vault', details: [['~', 'Shallow water'], ['%', 'Waterlogged barrels'], ['*', 'Salt crystals']] },
  { name: 'Catacombs', details: [[':', 'Scattered bones'], ['^', 'Votive candles'], ['&', 'Stone sarcophagus']] },
  { name: 'Fungal Grotto', details: [['*', 'Glowcaps'], ['~', 'Underground pool'], ['%', 'Mineral deposit']] }
];

function furnishRooms(rooms, level, playerSeed) {
  _theme = THEMES[(playerSeed + level - 1) % THEMES.length];
  _features = new Array(_map.length);
  for (var i = 0; i < rooms.length; i++) {
    var room = rooms[i];
    var feature = _theme.details[i % _theme.details.length];
    // Add a landmark near the center and scatter matching details at the edge.
    var centerC = room.x + Math.floor(room.w / 2);
    var centerR = room.y + Math.floor(room.h / 2);
    for (var offset of [-1, 1]) {
      var c = centerC + offset;
      if (mapGet(c, centerR) === T_FLOOR && !itemAt(c, centerR)) {
        _features[mapIdx(c, centerR)] = feature;
        break;
      }
    }
    var col = i % 2 === 0 ? room.x : room.x + room.w - 1;
    for (var row = room.y + 1; row < room.y + room.h - 1; row++) {
      if (mapGet(col, row) === T_FLOOR) _features[mapIdx(col, row)] = feature;
    }
  }
}

var ITEM_TYPES = [
  { glyph: '!', name: 'potion',  kind: 'potion',  val: 15 },
  { glyph: '/', name: 'sword',   kind: 'sword',   val: 3  },
  { glyph: ']', name: 'shield',  kind: 'shield',  val: 2  },
  { glyph: '$', name: 'gold',    kind: 'gold',    val: 0  }
];

function generateDungeon(level, playerSeed, layoutVersion) {
  _seed = playerSeed + level * 997;
  _map = new Array(DCOLS * DROWS);
  for (var i = 0; i < _map.length; i++) _map[i] = T_WALL;
  _monsters = [];
  _items = [];
  _fov = new Array(DCOLS * DROWS);
  _explored = new Array(DCOLS * DROWS);
  for (var i = 0; i < _fov.length; i++) { _fov[i] = false; _explored[i] = false; }

  // Generate rooms
  var rooms = [];
  var attempts = 40;
  for (var a = 0; a < attempts; a++) {
    var rw = rngInt(4, 9);
    var rh = rngInt(3, 7);
    var rx = rngInt(1, DCOLS - rw - 1);
    var ry = rngInt(1, DROWS - rh - 1);
    // Check overlap
    var ok = true;
    for (var j = 0; j < rooms.length; j++) {
      var ro = rooms[j];
      if (rx < ro.x + ro.w + 1 && rx + rw + 1 > ro.x &&
          ry < ro.y + ro.h + 1 && ry + rh + 1 > ro.y) { ok = false; break; }
    }
    if (ok) { carveRoom(rx, ry, rw, rh); rooms.push({x:rx,y:ry,w:rw,h:rh}); }
  }

  // Ensure at least 2 rooms
  if (rooms.length < 2) {
    carveRoom(2, 2, 6, 4); rooms.push({x:2,y:2,w:6,h:4});
    carveRoom(16, 12, 6, 4); rooms.push({x:16,y:12,w:6,h:4});
  }

  // Connect rooms with corridors
  for (var i = 1; i < rooms.length; i++) {
    var r1 = rooms[i-1], r2 = rooms[i];
    var cx1 = r1.x + Math.floor(r1.w/2);
    var cy1 = r1.y + Math.floor(r1.h/2);
    var cx2 = r2.x + Math.floor(r2.w/2);
    var cy2 = r2.y + Math.floor(r2.h/2);
    carveCorridor(cx1, cy1, cx2, cy2);
  }

  // Add alternate routes between rooms two links apart in the chain.
  if (layoutVersion) {
    for (var i = 2; i < rooms.length; i += 2) {
      var from = rooms[i];
      var to = rooms[i - 2];
      var x1 = from.x + Math.floor(from.w / 2), y1 = from.y + Math.floor(from.h / 2);
      var x2 = to.x + Math.floor(to.w / 2), y2 = to.y + Math.floor(to.h / 2);
      carveCorridor(x2, y2, x1, y1);
    }
  }

  // Place doors on room entrances (some)
  for (var ri = 0; ri < rooms.length; ri++) {
    var room = rooms[ri];
    if (rngInt(0,2) > 0) {
      // pick a wall cell adjacent to floor
      var edge = [];
      for (var c = room.x; c < room.x + room.w; c++) {
        if (room.y > 1 && mapGet(c, room.y-1) === T_FLOOR) edge.push([c, room.y]);
        if (room.y + room.h < DROWS-1 && mapGet(c, room.y+room.h) === T_FLOOR) edge.push([c, room.y+room.h-1]);
      }
      if (edge.length > 0) {
        var pick = edge[rngInt(0, edge.length-1)];
        mapSet(pick[0], pick[1], T_DOOR);
      }
    }
  }

  // Place stairs in last room
  var stairRoom = rooms[rooms.length - 1];
  var sc = stairRoom.x + Math.floor(stairRoom.w/2);
  var sr = stairRoom.y + Math.floor(stairRoom.h/2);
  mapSet(sc, sr, T_STAIR);

  // Place monsters
  var monCount = 3 + level * 2;
  for (var m = 0; m < monCount; m++) {
    for (var tries = 0; tries < 20; tries++) {
      var room = rooms[rngInt(1, rooms.length-1)];
      var mc = room.x + rngInt(0, room.w-1);
      var mr = room.y + rngInt(0, room.h-1);
      if (mapGet(mc, mr) === T_FLOOR && !monsterAt(mc, mr)) {
        var typeIdx = Math.min(rngInt(0, Math.floor(level/2)), MONSTER_TYPES.length-1);
        var mt = MONSTER_TYPES[typeIdx];
        if (layoutVersion && m % 4 === 1) mt = level < 3 ? SKIRMISHER : HEXER;
        if (layoutVersion && level === 1 && m % 4 === 3) mt = MONSTER_TYPES[1];
        var scale = 1 + level * 0.15;
        _monsters.push({
          c: mc, r: mr, alive: true,
          glyph: mt.glyph, name: mt.name,
          hp: Math.round(mt.hp * scale),
          maxHp: Math.round(mt.hp * scale),
          atk: Math.round(mt.atk * scale),
          range: mt.range || 1,
          def: Math.round(mt.def * scale),
          xp: mt.xp,
          gold: rngInt(mt.gold, mt.gold * 2)
        });
        break;
      }
    }
  }

  // Place items
  var itemCount = 4 + rngInt(0, 3);
  for (var it = 0; it < itemCount; it++) {
    for (var tries = 0; tries < 20; tries++) {
      var room = rooms[rngInt(0, rooms.length-1)];
      var ic = room.x + rngInt(0, room.w-1);
      var ir = room.y + rngInt(0, room.h-1);
      if (mapGet(ic, ir) === T_FLOOR && !itemAt(ic, ir)) {
        var itype;
        var roll = rngInt(0, 9);
        if (roll < 4) itype = ITEM_TYPES[0]; // potion most common
        else if (roll < 6) itype = ITEM_TYPES[1]; // sword
        else if (roll < 8) itype = ITEM_TYPES[2]; // shield
        else itype = ITEM_TYPES[3]; // gold
        var goldAmt = (itype.kind === 'gold') ? rngInt(3, 8 + level * 3) : 0;
        _items.push({
          c: ic, r: ir, taken: false,
          glyph: itype.glyph, name: itype.name,
          kind: itype.kind,
          val: (itype.kind === 'gold') ? goldAmt : itype.val
        });
        break;
      }
    }
  }

  furnishRooms(rooms, level, playerSeed);

  // Return player start (center of first room)
  return {
    pc: rooms[0].x + Math.floor(rooms[0].w/2),
    pr: rooms[0].y + Math.floor(rooms[0].h/2)
  };
}

function canSee(c, r, tc, tr) {
  var dc = tc - c, dr = tr - r;
  var steps = Math.max(Math.abs(dc), Math.abs(dr));
  var prevC = c, prevR = r;
  for (var step = 1; step <= steps; step++) {
    var nextC = Math.round(c + dc * step / steps);
    var nextR = Math.round(r + dr * step / steps);
    if (nextC !== prevC && nextR !== prevR &&
        mapGet(nextC, prevR) === T_WALL && mapGet(prevC, nextR) === T_WALL) return false;
    if (step < steps && mapGet(nextC, nextR) === T_WALL) return false;
    prevC = nextC;
    prevR = nextR;
  }
  return true;
}

// ---- FOV ----
function updateFov(pc, pr) {
  var radius = 5;
  _fov.fill(false);
  for (var dr = -radius; dr <= radius; dr++) {
    for (var dc = -radius; dc <= radius; dc++) {
      if (dc * dc + dr * dr > radius * radius) continue;
      var tc = pc + dc, tr = pr + dr;
      if (tc < 0 || tc >= DCOLS || tr < 0 || tr >= DROWS) continue;
      if (canSee(pc, pr, tc, tr)) {
        _fov[mapIdx(tc, tr)] = true;
        _explored[mapIdx(tc, tr)] = true;
      }
    }
  }
}

// ---- Monster AI ----
function moveMonsters(state) {
  var hits = 0;
  var damage = 0;
  var lastHit = '';
  for (var i = 0; i < _monsters.length; i++) {
    var mon = _monsters[i];
    if (!mon.alive) continue;
    var idx = mapIdx(mon.c, mon.r);
    if (!_explored[idx]) continue; // don't move if never seen
    var dc = state.pc - mon.c;
    var dr = state.pr - mon.r;
    var dist = Math.abs(dc) + Math.abs(dr);
    if (dist > 8) continue; // too far to chase

    var adjacent = Math.max(Math.abs(dc), Math.abs(dr)) === 1;
    var ranged = !adjacent && mon.range > 1 && dist <= mon.range;
    if ((adjacent || ranged) && canSee(state.pc, state.pr, mon.c, mon.r)) {
      if (rngInt(0, 19) !== 0) {
        // Armor reduces a fraction of the blow, so stacked shields never
        // make a surviving enemy harmless.
        var power = mon.atk + (adjacent ? 1 : 0);
        var dmg = Math.max(1, Math.round(power * 10 / (10 + state.def) + rngInt(-1, 1)));
        state.hp -= dmg;
        damage += dmg;
        hits++;
        lastHit = mon.name + (ranged ? ' shoots you for ' : ' hits you for ') + dmg + '!';
        if (state.hp <= 0) break;
      }
      continue;
    }

    // Move toward player
    var moves = [];
    var dirs = [[0,-1],[0,1],[-1,0],[1,0]];
    for (var d = 0; d < dirs.length; d++) {
      var nc = mon.c + dirs[d][0];
      var nr = mon.r + dirs[d][1];
      if (isFloor(nc, nr) && !monsterAt(nc, nr) && !(nc === state.pc && nr === state.pr)) {
        var ndist = Math.abs(nc - state.pc) + Math.abs(nr - state.pr);
        moves.push({c:nc, r:nr, dist:ndist});
      }
    }
    if (moves.length > 0) {
      moves.sort(function(a,b){return a.dist - b.dist;});
      mon.c = moves[0].c;
      mon.r = moves[0].r;
    }
  }
  if (hits) {
    state.msg = hits === 1 ? lastHit : hits + ' enemies hit you for ' + damage + '!';
    _msgTimer = 60;
  }
}

// ---- XP table ----
function xpForLevel(lvl) { return lvl * lvl * 10; }

function checkLevelUp(state) {
  var needed = xpForLevel(state.level + 1);
  while (state.xp >= needed) {
    state.level++;
    state.maxHp += 5;
    state.hp = Math.min(state.hp + 5, state.maxHp);
    state.atk++;
    if (state.level % 2 === 0) state.def++; // DEF grows every other level
    state.msg = 'Level up! Now level ' + state.level + '!';
    _msgTimer = 90;
    needed = xpForLevel(state.level + 1);
  }
}

// ---- Rendering helpers ----
var _cellW = 0;
var _cellH = 0;
var _mapOffX = 0;
var _mapOffY = 0;

// Camera: the first visible dungeon column/row. The viewport shows the whole
// 28x20 floor when cells that size are still legible; otherwise it shows a
// window that scrolls to keep the player CAM_MARGIN cells from its edge.
var _camC = 0;
var _camR = 0;
var _viewCols = DCOLS;
var _viewRows = DROWS;
var CAM_MARGIN = 3;

// Size cells to fill the given map area (leaving GAP for the frame), and pick a
// glyph font that fits a cell. Returns the fonts used for visible/remembered.
// Cells are kept square: stretching them to fill a tall panel (1084x2412) made
// the glyph font -- min(cellW, cellH) -- much smaller than the row pitch, so the
// dungeon read as sparse floating rows instead of a grid.
//
// Cells have a physical floor (~5mm). Fitting all 28 columns to the width gave
// ~3mm cells on every panel, so early floors -- a few explored tiles -- read as
// a speck in a big empty frame, worst on the Kindle. Past the floor the map
// becomes a scrolling window that follows the player.
function layoutMap(env, mapX, mapW, mapH, originY, pc, pr) {
  var innerW = mapW - GAP * 2, innerH = mapH - GAP * 2;
  var fit = Math.min(Math.floor(innerW / DCOLS), Math.floor(innerH / DROWS));
  // Never fewer than ~14 columns, so a narrow panel still shows a room or two.
  // On a big panel (Kindle, iPad) the 5mm floor alone gave 20-27 tiny columns
  // in a huge frame, so the cell also scales with the panel: about 18 columns
  // across, or 14 rows down when the panel is wide (landscape).
  var panel = Math.min(Math.floor(innerW / 18), Math.floor(innerH / 14));
  var cell = Math.max(fit, Math.min(Math.max(uiMm(env, 5), panel), Math.floor(innerW / 14)));
  // A tall phone (1084x2412) ran out of columns long before rows: 14 columns
  // across left all 20 rows in the top ~2/3 of the frame, tiny glyphs in a big
  // empty box. There, trade columns (down to 11, the camera follows) for a
  // bigger cell until the 20 rows fill the height.
  if (innerH > innerW * 1.6) cell = Math.max(cell, Math.min(Math.floor(innerH / DROWS), Math.floor(innerW / 11)));
  _cellW = cell;
  _cellH = cell;
  _viewCols = Math.min(DCOLS, Math.floor(innerW / cell));
  _viewRows = Math.min(DROWS, Math.floor(innerH / cell));
  _camC = followCam(pc, _camC, _viewCols, DCOLS);
  _camR = followCam(pr, _camR, _viewRows, DROWS);
  var visW = _viewCols * _cellW;
  var visH = _viewRows * _cellH;
  _mapOffX = mapX + Math.max(0, Math.floor((mapW - visW) / 2));
  _mapOffY = originY + Math.max(0, Math.floor((mapH - visH) / 2));
  var fov = Math.min(_cellW, _cellH);                       // visible-tile glyph
  return { visW: visW, visH: visH, fov: fov, dim: Math.max(FONT.small, Math.round(fov * 0.75)) };
}

// Camera along one axis. When the floor fits, it is fixed at 0. Otherwise it
// recenters on the player whenever they step into the outer quarter of the
// window (hysteresis: e-ink redraws the whole map on a scroll, so it should
// not scroll every step). It is NOT clamped to the floor's edges: clamping
// pinned the explored rooms to one side of a big empty frame whenever the
// player started near a wall. Off-floor cells are simply never explored.
function followCam(p, cam, view, size) {
  if (view >= size) return 0;
  var m = Math.max(CAM_MARGIN, Math.floor(view / 4));
  if (p - cam < m || p - cam > view - 1 - m) cam = p - Math.floor(view / 2);
  var lo = -Math.floor(view / 2), hi = size - 1 - Math.floor(view / 2);
  return Math.max(lo, Math.min(hi, cam));
}

function inView(c, r) {
  return c >= _camC && c < _camC + _viewCols && r >= _camR && r < _camR + _viewRows;
}
function cellX(c) { return _mapOffX + (c - _camC) * _cellW; }
function cellY(r) { return _mapOffY + (r - _camR) * _cellH; }

// ---- Floor persistence (close the re-enter-app grind exploit) ----
// The map is deterministic from (seed, level) so it regenerates for free; only
// the mutable bits — monster hp/pos/alive, item taken flags, explored fog —
// need saving. Stored under env.state keyed by the floor the globals belong to.
function packBools(arr) {
  var s = '';
  for (var i = 0; i < arr.length; i++) s += arr[i] ? '1' : '0';
  return s;
}
function unpackBools(str, len) {
  var a = new Array(len);
  for (var i = 0; i < len; i++) a[i] = (str && str.charCodeAt(i) === 49);
  return a;
}
function saveFloor(s) {
  s.floor = {
    level: _mapLevel,
    layoutVersion: _layoutVersion,
    monsters: _monsters,
    items: _items,
    explored: packBools(_explored)
  };
}

// ---- Player turn: move/attack one step by (dc,dr) ----
function attemptMove(s, dc, dr) {
  var nc = s.pc + dc, nr = s.pr + dr;
  var tile = mapGet(nc, nr);
  var mon = monsterAt(nc, nr);

  if (mon) {
    // Bump attack
    var dmg = Math.max(1, s.atk - mon.def + rngInt(-1,2));
    if (rngInt(0,9) === 0) dmg = dmg * 2; // crit
    mon.hp -= dmg;
    s.turns++;
    if (mon.hp <= 0) {
      mon.alive = false;
      s.xp += mon.xp;
      s.gold += mon.gold;
      s.score += mon.xp * s.dungeon;
      s.msg = 'You kill ' + mon.name + '! (' + mon.xp + 'xp, ' + mon.gold + 'g)';
      _msgTimer = 60;
      checkLevelUp(s);
    } else {
      s.msg = 'You hit ' + mon.name + ' for ' + dmg + '! (' + mon.hp + 'hp left)';
      _msgTimer = 60;
    }
    moveMonsters(s);
  } else if (tile === T_FLOOR || tile === T_DOOR || tile === T_STAIR) {
    s.pc = nc; s.pr = nr;
    s.turns++;

    // Pick up items
    var it = itemAt(nc, nr);
    if (it) {
      it.taken = true;
      if (it.kind === 'potion') {
        var heal = Math.min(it.val, s.maxHp - s.hp);
        s.hp = Math.min(s.maxHp, s.hp + heal);
        s.msg = heal ? 'You drink a potion. +' + heal + ' HP!' : 'You drink a potion at full health.';
      } else if (it.kind === 'sword') {
        s.atk += it.val;
        s.msg = 'You grab a sword. ATK +' + it.val + '!';
      } else if (it.kind === 'shield') {
        s.def += it.val;
        s.msg = 'You grab a shield. DEF +' + it.val + '!';
      } else if (it.kind === 'gold') {
        s.gold += it.val;
        s.msg = 'You pick up ' + it.val + ' gold!';
      }
      _msgTimer = 60;
    }

    var feature = _features[mapIdx(nc, nr)];
    if (!it && feature) {
      s.msg = feature[1];
      _msgTimer = 60;
    }

    // Stairs
    if (tile === T_STAIR) {
      s.dungeon++;
      s.score += s.dungeon * 20;
      s.msg = 'You descend to level ' + s.dungeon + '...';
      _msgTimer = 90;
      _map = null; // force regen
      return;
    }

    updateFov(s.pc, s.pr);
    moveMonsters(s);
  }

  // Death check
  if (s.hp <= 0) {
    s.hp = 0;
    s.dead = true;
    s.msg = 'You have died!';
  }
}

// ---- Retained tree ----
function rogueCard(key, x, y, w, h, deps, draw) {
  return ui.canvas({
    key: key, x: x, y: y, w: w, h: h, origin: 'widget', zones: true,
    deps: deps, transition: _UI_CUT,
    // Opaque paper under the old draw code, so glyph edges blend as they did
    // in the frame.
    draw: function(ctx) { ctx.setColor('#FFFFFF'); ctx.fillRect(x, y, w, h); ctx.setColor('#000000'); draw(ctx); }
  }).enter({ opacity: 1, scale: 1 });
}

module.exports = {
  name: 'app.roguelike',
  params: {},

  init(env) {
    initState(env, {
      pc: 0, pr: 0,        // player col/row on map
      hp: 20, maxHp: 20,
      atk: 4, def: 1,
      level: 1, xp: 0,
      gold: 0,
      dungeon: 1,          // current dungeon floor
      score: 0,
      dead: false,
      newgame: true,       // trigger generation on first render
      seed: Math.floor(Math.random() * 100000 + 12345),
      msg: 'Welcome to the dungeon!',
      turns: 0,
      won: false,
      floor: null          // saved mutable state of the current floor
    });
    _msgTimer = 90;
  },

  // Input lives here; render() is draw-only.
  //
  // Tap-to-move needs the map cell size, which only render can compute
  // (_cellW/_mapOffX). Those are module globals set on every render, and the
  // tap path is already guarded on _cellW > 0 -- the same arrangement as
  // before, where input was handled at the top of render using the previous
  // frame's values.
  onInput(events, env) {
    var self = this;
    return eachInputEvent(env, events, function (env) {
      if (handleBack(env)) return true;
      return self._handleInput(env);
    });
  },

  _handleInput(env) {
    var s = env.state;
    // The map has to exist before a move can be resolved against it. render
    // used to build it earlier in the same call; do the same here rather than
    // dropping the first input of a session.
    this._ensureMap(s);

    if (s.dead) {
      if (env.input.hit === 'newgame_btn') { this._resetGame(s); return true; }
      return false;
    }

    var key = env.input.key;
    // WASD matched on input.key, which the on-screen keyboard never sets for a
    // letter (it sets input.text). Arrows set key and worked; WASD was dead on
    // Kindle, where the soft keyboard is the only keyboard.
    var txt = env.input.text ? env.input.text.toLowerCase() : '';
    var moved = false;
    var dc = 0, dr = 0;
    if (key === 'ArrowUp'    || txt === 'w') { dr = -1; moved = true; }
    if (key === 'ArrowDown'  || txt === 's') { dr =  1; moved = true; }
    if (key === 'ArrowLeft'  || txt === 'a') { dc = -1; moved = true; }
    if (key === 'ArrowRight' || txt === 'd') { dc =  1; moved = true; }

    // Tap anywhere on the map to step one tile toward the tap (touch UI)
    if (!moved && env.input.hit === 'map_tap' && _cellW > 0) {
      var tc = Math.floor((env.input.touch.x - _mapOffX) / _cellW) + _camC;
      var tr = Math.floor((env.input.touch.y - _mapOffY) / _cellH) + _camR;
      var ddc = tc - s.pc, ddr = tr - s.pr;
      if (ddc !== 0 || ddr !== 0) {
        if (Math.abs(ddc) >= Math.abs(ddr)) dc = ddc > 0 ? 1 : -1;
        else dr = ddr > 0 ? 1 : -1;
        moved = true;
      }
    }

    if (moved) attemptMove(s, dc, dr);
    return moved;
  },

  _resetGame(s) {
    s.hp = 20; s.maxHp = 20; s.atk = 4; s.def = 1;
    s.level = 1; s.xp = 0; s.gold = 0;
    s.dungeon = 1; s.score = 0; s.dead = false;
    s.turns = 0;
    s.seed = Math.floor(Math.random() * 100000 + 12345);
    s.msg = 'Welcome to the dungeon!';
    _msgTimer = 90;
    s.floor = null;
    _map = null; _mapLevel = -1;
  },

  _ensureMap(s) {
    // --- New game init ---
    if (s.newgame) {
      s.newgame = false;
      _mapLevel = -1;
    }

    // --- Load/regen map if needed ---
    if (_map === null || _mapLevel !== s.dungeon) {
      _mapLevel = s.dungeon;
      var saved = s.floor && s.floor.level === s.dungeon && s.floor.monsters ? s.floor : null;
      _layoutVersion = saved ? (saved.layoutVersion || 0) : 1;
      var start = generateDungeon(s.dungeon, s.seed, _layoutVersion);
      if (saved) {
        // Returning to an in-progress floor: overlay saved mutable state and
        // keep the persisted player position (don't teleport to the entrance).
        _monsters = s.floor.monsters;
        _items = s.floor.items;
        _explored = unpackBools(s.floor.explored, DCOLS * DROWS);
      } else {
        // Fresh floor: spawn stays as generated, player starts at the entrance.
        s.pc = start.pc;
        s.pr = start.pr;
      }
      updateFov(s.pc, s.pr);
    }
  },

  // Retained tree (uiTreeMode): the death card, or the header card plus the
  // map, message and status cards, each repainted only when what it shows
  // changes. Without a layer engine render() paints the same tree.
  layout(env) { return uiTreeMode(env) ? this._tree(env) : null; },

  render(ctx, env) {
    ctx.clear('#FFFFFF');
    if (!uiTreeMode(env)) uiPaintTree(ctx, env, this._tree(env));
  },

  _tree(env) {
    var s = env.state;
    var W = env.w, H = env.h;

    this._ensureMap(s);

    // Message decay is a frame concern, not an input one -- it counts frames.
    if (!s.dead && _msgTimer > 0) _msgTimer--;

    if (s.dead) {
      var t = env.input && env.input.touch;  // lint-render-input: allow
      return ui.zstack({ key: 'rogue' }, [rogueCard('dead', 0, 0, W, H,
        [W, H, s.dungeon, s.level, s.gold, s.turns, s.score, t && t.down ? [t.downX, t.downY] : null],
        function(ctx) {
          // Death screen — centered tombstone panel
          // Panel sized off the type, not off 600x800 pixel literals.
          var padY = GAP * 2;
          var panelH = padY * 2 + FONT.hero + GAP * 2 + RULE
                     + FONT.body * 2 + GAP * 2 + FONT.title;
          var panelW = Math.min(W - PAD * 2, Math.round(FONT.body * 18));
          var panelX = (W - panelW) / 2;
          var panelY = Math.max(PAD * 2, Math.floor((H - panelH) / 2 - FONT.body * 3));
          ctx.setColor('#000000');
          ctx.setLineWidth(RULE);
          ctx.strokeRect(panelX, panelY, panelW, panelH);
          ctx.setLineWidth(1);

          var dy = panelY + padY;
          ctx.setColor('#000000');
          ctx.setFont(FONT.hero, 'bold');
          centerText(ctx, 'You died', dy, W);
          dy += FONT.hero + GAP;
          ctx.fillRect(panelX + PAD, dy, panelW - PAD * 2, RULE); // divider rule
          dy += RULE + GAP;
          ctx.setFont(FONT.body);
          centerText(ctx, 'Floor ' + s.dungeon + '   Level ' + s.level, dy, W);
          dy += FONT.body + GAP;
          centerText(ctx, 'Gold ' + s.gold + '   Turns ' + s.turns, dy, W);
          dy += FONT.body + GAP;
          ctx.setFont(FONT.title, 'bold');
          centerText(ctx, 'Score ' + s.score, dy, W);
          dy = panelY + panelH + GAP * 3;
          var nbW = uiTouchSize(env, 160, { min: 160, max: 320 });
          var nbH = uiTouchSize(env, 48, { min: 48, max: 84 });
          drawButton(ctx, env, 'New game', (W - nbW) / 2, dy, nbW, nbH, 'newgame_btn', {filled: true, size: FONT.body});
        })]);
    }

    // --- Map rendering ---
    // Status/message bands were fixed at 66/28px for the phone's 14px small
    // text. At the Kindle's ~26px the stat chips row ran off the bottom of the
    // panel entirely and the message line collided with the map frame.
    var barH = Math.max(16, Math.round(FONT.small * 1.15));
    var statusH = GAP * 3 + barH + FONT.small;
    var msgH = FONT.small + GAP + RULE;
    var hdr = ui.header(env, 'Floor ' + s.dungeon + ' \u00b7 ' + _theme.name);
    var headerH = uiHeaderHeight(env);
    var mapAreaH = H - headerH - msgH - statusH;
    // Inside the page margins like every other screen (the frame used to run
    // to the panel edges).
    var mapAreaW = W - PAD * 2;

    // Size cells to fill the area (and move the camera): once per frame, here.
    var lay = layoutMap(env, PAD, mapAreaW, mapAreaH, headerH, s.pc, s.pr);

    var mapDeps = [W, H, headerH, mapAreaH, _cellW, _camC, _camR, _viewCols, _viewRows, _mapOffX, _mapOffY,
                   s.seed, _mapLevel, _layoutVersion, s.pc, s.pr, packBools(_fov), packBools(_explored),
                   JSON.stringify(_monsters), JSON.stringify(_items)];
    // Text coordinates are floored in the cards below: the frame truncated
    // fractional ones, a layer texture (drawn under a transform) rounds them.
    var map = rogueCard('map', 0, headerH, W, mapAreaH, mapDeps, function(ctx) {
      // Size cells to fill the area; mono font keeps the grid aligned.
      ctx.setFont(lay.fov, 'mono'); var fovAdv = ctx.measureText('@').width;
      ctx.setFont(lay.dim, 'mono'); var dimAdv = ctx.measureText('@').width;

      // Draw a glyph centered in its cell at the given font.
      function glyph(c, r, ch, font, adv) {
        ctx.setFont(font, 'mono');
        ctx.fillText(ch, Math.floor(cellX(c) + (_cellW - adv) / 2), Math.floor(cellY(r) + (_cellH - font) / 2));
      }

      // Tap anywhere on the map to step toward the tap (touch movement)
      env.hitZone(0, headerH, W, mapAreaH, 'map_tap');

      // Frame the dungeon viewport so it reads as a distinct panel
      ctx.setColor('#000000');
      ctx.setLineWidth(RULE);
      ctx.strokeRect(_mapOffX - GAP, _mapOffY - GAP, lay.visW + GAP * 2, lay.visH + GAP * 2);
      ctx.setLineWidth(1);

      // Draw map tiles. In-FOV = full-size glyph; explored-but-not-visible = a
      // smaller glyph (no color) to read as "remembered, not seen".
      ctx.setColor('#000000');
      for (var r = 0; r < DROWS; r++) {
        for (var c = 0; c < DCOLS; c++) {
          var idx = mapIdx(c, r);
          if (!_explored[idx] || !inView(c, r)) continue;
          var inFov = _fov[idx];
          var tile = _map[idx];
          var ch = ' ';
          if (c === s.pc && r === s.pr) continue;
          if ((inFov && monsterAt(c, r)) || itemAt(c, r)) continue;
          if (tile === T_WALL)  ch = '#';
          else if (tile === T_FLOOR) ch = _features[idx] ? _features[idx][0] : '.';
          else if (tile === T_DOOR)  ch = '+';
          else if (tile === T_STAIR) ch = '>';
          glyph(c, r, ch, inFov ? lay.fov : lay.dim, inFov ? fovAdv : dimAdv);
        }
      }

      // Draw items
      ctx.setColor('#000000');
      for (var i = 0; i < _items.length; i++) {
        var it = _items[i];
        if (it.taken) continue;
        var idx = mapIdx(it.c, it.r);
        if (!_fov[idx] && !_explored[idx]) continue;
        if (!inView(it.c, it.r) || (it.c === s.pc && it.r === s.pr)) continue;
        if (_fov[idx] && monsterAt(it.c, it.r)) continue;
        var iv = _fov[idx];
        glyph(it.c, it.r, it.glyph, iv ? lay.fov : lay.dim, iv ? fovAdv : dimAdv);
      }

      // Draw monsters (only visible in FOV)
      for (var i = 0; i < _monsters.length; i++) {
        var mon = _monsters[i];
        if (!mon.alive) continue;
        var idx = mapIdx(mon.c, mon.r);
        if (!_fov[idx] || !inView(mon.c, mon.r)) continue;
        ctx.setColor('#000000');
        glyph(mon.c, mon.r, mon.glyph, lay.fov, fovAdv);

        // HP bar pinned to the top of the cell
        var inset = Math.max(2, Math.round(_cellW * 0.08));
        var bw = _cellW - inset * 2;
        var bh = Math.max(3, Math.round(_cellH * 0.09));
        var bx = cellX(mon.c) + inset;
        var by = cellY(mon.r) + 1;
        ctx.strokeRect(bx, by, bw, bh);
        var hpFrac = Math.max(0, mon.hp / mon.maxHp);
        ctx.fillRect(bx, by, Math.round(bw * hpFrac), bh);
      }

      // Draw player
      ctx.setColor('#000000');
      glyph(s.pc, s.pr, '@', lay.fov, fovAdv);
    });

    var msgY = headerH + mapAreaH;
    var feature = _features[mapIdx(s.pc, s.pr)];
    var hint = env.system && env.system.hardwareKeyboard === false ? 'Tap a tile to move' : 'Tap a tile or use WASD to move';
    var msgText = (_msgTimer > 0 && s.msg) ? s.msg : (feature ? feature[1] : hint);
    var msg = rogueCard('msg', 0, msgY, W, msgH, [W, msgY, msgH, msgText], function(ctx) {
      // Message bar — current message centered, falls back to a tap hint
      ctx.setColor('#000000');
      ctx.fillRect(PAD, msgY, W - PAD * 2, RULE);
      ctx.setFont(FONT.small);
      centerText(ctx, truncateText(ctx, msgText, W - PAD * 2), Math.floor(msgY + (msgH - FONT.small) / 2 + RULE), W);
    });

    var stY = H - statusH;
    var stat = rogueCard('status', 0, stY, W, statusH,
      [W, H, statusH, barH, s.hp, s.maxHp, s.atk, s.def, s.level, s.xp, s.gold, s.turns],
      function(ctx) {
        // Status bar — HP bar row + stat chips row
        ctx.setColor('#000000');
        ctx.fillRect(PAD, stY, W - PAD * 2, RULE);

        // Row 1: labelled HP bar with rounded track + fill, value to the right
        var row1Y = stY + GAP;
        ctx.setFont(FONT.small);
        ctx.setColor('#000000');
        ctx.fillText('HP', PAD, Math.floor(row1Y + (barH - FONT.small) / 2));
        // 'HP' label width and the track were hardcoded at 28/210px, so the bar
        // started underneath the label once the font grew.
        var barX = PAD + ctx.measureText('HP').width + GAP;
        var barW = Math.min(Math.round(W * 0.35), W - barX - PAD - ctx.measureText('00 / 00').width - GAP);
        var hpPct = Math.max(0, s.hp / s.maxHp);
        // Round 4: square track with a 2px edge, solid fill (no gray, no pills).
        ctx.setColor('#000000');
        ctx.setLineWidth(uiLine(env, 2));
        ctx.strokeRect(barX, row1Y, barW, barH);
        ctx.setLineWidth(1);
        if (hpPct > 0) ctx.fillRect(barX, row1Y, Math.max(2, Math.round(barW * hpPct)), barH);
        ctx.fillText(s.hp + ' / ' + s.maxHp, Math.floor(barX + barW + GAP), Math.floor(row1Y + (barH - FONT.small) / 2));

        // Row 2: stat chips, evenly spread across the width
        var row2Y = row1Y + barH + GAP;
        ctx.setFont(FONT.small);
        ctx.setColor('#000000');
        var chips = [
          'ATK ' + s.atk,
          'DEF ' + s.def,
          'LVL ' + s.level,
          'XP ' + s.xp + '/' + xpForLevel(s.level + 1),
          'G ' + s.gold,
          'T ' + s.turns
        ];
        var chipW = (W - PAD * 2) / chips.length;
        for (var ci = 0; ci < chips.length; ci++) {
          var cx = PAD + ci * chipW;
          var cm = ctx.measureText(chips[ci]);
          ctx.fillText(chips[ci], Math.floor(cx + (chipW - cm.width) / 2), row2Y);
        }
      });

    // Persist the current floor's mutable state so leaving + reopening the app
    // resumes it instead of regenerating a full, freshly-stocked floor.
    saveFloor(s);

    return ui.zstack({ key: 'rogue' }, [hdr, map, msg, stat]);
  },

  destroy(env) {
    _map = null;
    _monsters = null;
    _items = null;
    _features = null;
    _fov = null;
    _explored = null;
    _mapLevel = -1;
  }
};
