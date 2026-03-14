// PaperCiv — Civilization for e-ink
// Large scrolling map, tech tree, 10 unit types, city improvements

// ── Map constants ──
var MCOLS = 40, MROWS = 30, CELL = 28;
var VIEW_COLS = 20, VIEW_ROWS = 14;
var MAP_X = 4, MAP_Y = 56;
var MAP_PX_W = VIEW_COLS * CELL, MAP_PX_H = VIEW_ROWS * CELL;
var BTM_Y = MAP_Y + MAP_PX_H + 2;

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
  {name:'Navigation',    cost:55, era:3, prereq:7,   unlocks:'Frigate'},
];
var ERA_NAMES = ['Ancient','Classical','Medieval','Renaissance'];

// ── Unit types ──
var U_WARRIOR=0, U_SETTLER=1, U_ARCHER=2, U_SPEARMAN=3, U_SWORDSMAN=4,
    U_HORSEMAN=5, U_CATAPULT=6, U_KNIGHT=7, U_CROSSBOW=8, U_MUSKETEER=9,
    U_CANNON=10, U_FRIGATE=11;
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
  {name:'Frigate',   ch:'F', str:4, hp:4, mov:4, cost:6, range:2, tech:15,  sea:true},
];

// ── City improvements ──
var IMPR = [
  {name:'Granary',   cost:8,  tech:3,  effect:'food',  val:3},
  {name:'Library',   cost:10, tech:4,  effect:'sci',   val:3},
  {name:'Walls',     cost:12, tech:5,  effect:'def',   val:3},
  {name:'Aqueduct',  cost:15, tech:9,  effect:'grow',  val:1},
  {name:'Castle',    cost:20, tech:12, effect:'def',   val:5},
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

  // add coast tiles adjacent to ocean next to land
  for (var r = 1; r < MROWS-1; r++) {
    for (var c = 1; c < MCOLS-1; c++) {
      if (map[r*MCOLS+c] !== T_OCEAN) continue;
      var adj = false;
      if (map[(r-1)*MCOLS+c] > T_COAST) adj = true;
      if (map[(r+1)*MCOLS+c] > T_COAST) adj = true;
      if (map[r*MCOLS+c-1] > T_COAST) adj = true;
      if (map[r*MCOLS+c+1] > T_COAST) adj = true;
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

function dist(r1,c1,r2,c2) {
  var dr=r1-r2, dc=c1-c2;
  return Math.sqrt(dr*dr+dc*dc);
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

  s.msg = 'A new world awaits! Build a city (B).';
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

  updateFog(s);
}

function clampView(s) {
  s.viewR = Math.max(0, Math.min(MROWS - VIEW_ROWS, s.viewR));
  s.viewC = Math.max(0, Math.min(MCOLS - VIEW_COLS, s.viewC));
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

function moveUnit(s, unitIdx, dr, dc) {
  var u = s.units[unitIdx];
  var nr = u.r+dr, nc = u.c+dc;
  if (nr<0||nr>=MROWS||nc<0||nc>=MCOLS) return false;
  var terr = s.map[nr*MCOLS+nc];
  var udata = UNITS[u.type];

  // water/land check
  if (udata.sea) {
    if (!isWater(terr)) return false;
  } else {
    if (terr === T_OCEAN) return false;
    if (terr === T_COAST) return false;
    if (terr === T_MOUNTAIN) return false;
  }

  var cost = TERR_MOVE[terr];
  if (cost > u.moves && u.moves < udata.mov) return false;

  var ei = unitAt(s, nr, nc, unitIdx);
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
    s.msg = UNITS[atk.type].name + '(' + atk.hp + ') vs ' + UNITS[def.type].name + '(' + def.hp + ')';
  }
  if (s.units[0] && s.units[0].owner === 0) updateFog(s);
}

function rangedAttack(s, ai, tr, tc) {
  var atk = s.units[ai];
  var range = UNITS[atk.type].range;
  if (range <= 0) return false;
  if (dist(atk.r, atk.c, tr, tc) > range) return false;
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
    s.msg = UNITS[atk.type].name + ' hits ' + UNITS[def.type].name + ' (' + def.hp + 'hp)';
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
      // surrounding tiles
      for (var dr=-1;dr<=1;dr++) for (var dc=-1;dc<=1;dc++) {
        var nr=city.r+dr, nc=city.c+dc;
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
      for (var dr=-1;dr<=1;dr++) for (var dc=-1;dc<=1;dc++) {
        var nr=city.r+dr,nc=city.c+dc;
        if (nr<0||nr>=MROWS||nc<0||nc>=MCOLS) continue;
        var t=s.map[nr*MCOLS+nc];
        food+=TERR_FOOD[t]; prod+=TERR_PROD[t]; gold+=TERR_GOLD[t];
      }
      // granary bonus
      if (city.improvements) {
        for (var j=0;j<city.improvements.length;j++) {
          if (IMPR[city.improvements[j]].effect==='food') food += IMPR[city.improvements[j]].val;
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
          if (dist(u.r,u.c,s.cities[j].r,s.cities[j].c)<5) { nearCity=true; break; }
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
        var d=dist(u.r,u.c,s.units[j].r,s.units[j].c);
        if (d<bestD) { bestD=d; bestR=s.units[j].r; bestC=s.units[j].c; }
      }
    }
    for (var j=0;j<s.cities.length;j++) {
      if (s.cities[j].owner===0) {
        var d=dist(u.r,u.c,s.cities[j].r,s.cities[j].c);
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
      if (ut===U_SETTLER || ut===U_FRIGATE) continue;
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
function drawCell(ctx, r, c, s, sx, sy) {
  var idx = r*MCOLS+c;
  var fog = s.fog[idx];
  if (fog===0) {
    ctx.setColor('#888888');
    ctx.fillRect(sx, sy, CELL, CELL);
    return;
  }
  var terr = s.map[idx];
  var dim = fog===1;

  // background
  switch(terr) {
    case T_OCEAN:  ctx.setColor(dim?'#BBBBBB':'#AAAAAA'); break;
    case T_COAST:  ctx.setColor(dim?'#CCCCCC':'#BBBBBB'); break;
    case T_DESERT: ctx.setColor(dim?'#E8E8E8':'#F0F0F0'); break;
    default:       ctx.setColor(dim?'#E8E8E8':'#FFFFFF'); break;
  }
  ctx.fillRect(sx, sy, CELL, CELL);

  // terrain details
  ctx.setColor(dim?'#AAAAAA':'#000000');
  if (terr===T_OCEAN||terr===T_COAST) {
    ctx.setColor(dim?'#999999':'#777777');
    ctx.drawLine(sx+3, sy+14, sx+10, sy+10);
    ctx.drawLine(sx+10, sy+10, sx+18, sy+14);
    if (terr===T_OCEAN) { ctx.drawLine(sx+6, sy+20, sx+14, sy+16); ctx.drawLine(sx+14,sy+16,sx+22,sy+20); }
  } else if (terr===T_FOREST) {
    ctx.fillCircle(sx+14, sy+10, 5);
    ctx.fillRect(sx+12, sy+15, 4, 7);
  } else if (terr===T_HILLS) {
    ctx.drawLine(sx+3,sy+20,sx+12,sy+8);
    ctx.drawLine(sx+12,sy+8,sx+21,sy+20);
  } else if (terr===T_MOUNTAIN) {
    ctx.drawLine(sx+6,sy+22,sx+14,sy+4);
    ctx.drawLine(sx+14,sy+4,sx+22,sy+22);
    ctx.drawLine(sx+6,sy+22,sx+22,sy+22);
  } else if (terr===T_DESERT) {
    ctx.setColor(dim?'#CCCCCC':'#AAAAAA');
    ctx.fillCircle(sx+8,sy+18,2);
    ctx.fillCircle(sx+18,sy+14,2);
  } else if (terr===T_SWAMP) {
    ctx.setColor(dim?'#BBBBBB':'#888888');
    ctx.drawLine(sx+6,sy+18,sx+6,sy+10);
    ctx.drawLine(sx+14,sy+20,sx+14,sy+12);
    ctx.drawLine(sx+20,sy+18,sx+20,sy+8);
  } else if (terr===T_GRASS) {
    ctx.setColor(dim?'#CCCCCC':'#AAAAAA');
    ctx.drawLine(sx+8,sy+20,sx+10,sy+14);
    ctx.drawLine(sx+18,sy+22,sx+20,sy+16);
  }

  ctx.setColor('#DDDDDD');
  ctx.strokeRect(sx, sy, CELL, CELL);
}

function drawUnitOnMap(ctx, u, s, selected, sx, sy) {
  if (s.fog[u.r*MCOLS+u.c]<2 && u.owner!==0) return;
  var isEnemy = u.owner===1;
  if (selected) {
    ctx.setColor('#000000');
    ctx.fillRect(sx+1,sy+1,CELL-2,CELL-2);
    ctx.setColor('#FFFFFF');
  } else if (isEnemy) {
    ctx.setColor('#000000');
    ctx.fillRect(sx+3,sy+3,CELL-6,CELL-6);
    ctx.setColor('#FFFFFF');
  } else {
    ctx.setColor('#000000');
  }
  ctx.setFont(12,'mono');
  ctx.fillText(UNITS[u.type].ch, sx+8, sy+18);

  // hp bar
  var maxHp = UNITS[u.type].hp;
  if (u.hp < maxHp) {
    var barW = (CELL-6)*u.hp/maxHp;
    ctx.setColor(isEnemy?'#FFFFFF':'#000000');
    ctx.fillRect(sx+3,sy+CELL-4,barW,2);
  }
  if (u.owner===0 && u.done) {
    ctx.setColor('#AAAAAA');
    ctx.fillCircle(sx+CELL-5,sy+5,2);
  }
}

function drawCityOnMap(ctx, city, s, sx, sy) {
  if (s.fog[city.r*MCOLS+city.c]<1) return;
  var dim = s.fog[city.r*MCOLS+city.c]===1;
  ctx.setColor(dim?'#AAAAAA':(city.owner===0?'#000000':'#444444'));
  ctx.fillRect(sx+2,sy+2,CELL-4,CELL-4);
  ctx.setColor('#FFFFFF');
  ctx.setFont(11,'mono');
  ctx.fillText(''+city.pop, sx+9, sy+17);
  // name
  ctx.setColor(dim?'#AAAAAA':'#000000');
  ctx.setFont(9);
  var nm = ctx.measureText(city.name);
  ctx.fillText(city.name, sx+(CELL-nm.width)/2, sy+CELL+8);
}

function drawCursor(ctx, s) {
  var sx = MAP_X + (s.cursorC - s.viewC)*CELL;
  var sy = MAP_Y + (s.cursorR - s.viewR)*CELL;
  if (sx<MAP_X||sy<MAP_Y||sx>=MAP_X+MAP_PX_W||sy>=MAP_Y+MAP_PX_H) return;
  ctx.setColor('#000000');
  var L=7;
  ctx.fillRect(sx,sy,L,2); ctx.fillRect(sx,sy,2,L);
  ctx.fillRect(sx+CELL-L,sy,L,2); ctx.fillRect(sx+CELL-2,sy,2,L);
  ctx.fillRect(sx,sy+CELL-2,L,2); ctx.fillRect(sx,sy+CELL-L,2,L);
  ctx.fillRect(sx+CELL-L,sy+CELL-2,L,2); ctx.fillRect(sx+CELL-2,sy+CELL-L,2,L);
}

// ── Tech screen ──
function drawTechScreen(ctx, env, s, W, H) {
  ctx.clear('#FFFFFF');
  ctx.setColor('#000000');
  ctx.setFont(FONT.title);
  ctx.fillText('TECHNOLOGY', PAD, 28);
  ctx.setFont(FONT.small);
  rightText(ctx, 'Sci/turn: ' + s.science[0], 28, W);
  ctx.fillRect(0, 38, W, 2);

  // current research
  var y = 48;
  ctx.setFont(FONT.body);
  if (s.researching[0] >= 0) {
    var rt = TECHS[s.researching[0]];
    ctx.fillText('Researching: ' + rt.name + ' (' + s.resProgress[0] + '/' + rt.cost + ')', PAD, y);
  } else {
    ctx.fillText('Select a technology to research:', PAD, y);
  }
  y += 24;

  // list techs
  var rowH = 40;
  var visible = Math.floor((H - y - 40) / rowH);
  var scroll = s.techScroll || 0;

  for (var i = 0; i < TECHS.length && i - scroll < visible; i++) {
    if (i < scroll) continue;
    var ty = y + (i - scroll) * rowH;
    var tech = TECHS[i];
    var owned = s.techs[0][i];
    var available = !owned && hasTech(s, 0, tech.prereq);
    var isRes = s.researching[0] === i;

    if (isRes) {
      ctx.setColor('#000000');
      ctx.fillRect(PAD, ty - 2, W - PAD*2, rowH - 4);
      ctx.setColor('#FFFFFF');
    } else if (owned) {
      ctx.setColor('#CCCCCC');
      ctx.fillRect(PAD, ty - 2, W - PAD*2, rowH - 4);
      ctx.setColor('#000000');
    } else {
      ctx.setColor('#000000');
    }

    ctx.setFont(FONT.body);
    var eraTag = '[' + ERA_NAMES[tech.era] + '] ';
    ctx.fillText(eraTag + tech.name, PAD + 4, ty + 16);
    ctx.setFont(FONT.small);
    var status = owned ? 'DONE' : (available ? 'Cost:' + tech.cost : 'Needs:' + (tech.prereq>=0?TECHS[tech.prereq].name:'?'));
    ctx.fillText(status + '  Unlocks: ' + tech.unlocks, PAD + 4, ty + 32);

    if (available && !isRes) {
      env.hitZone(PAD, ty - 2, W - PAD*2, rowH - 4, 'tech:' + i);
    }
  }

  // scroll
  if (env.input.key === 'ArrowDown') s.techScroll = Math.min(TECHS.length - visible, (s.techScroll||0) + 1);
  if (env.input.key === 'ArrowUp') s.techScroll = Math.max(0, (s.techScroll||0) - 1);

  // handle tech selection
  if (env.input.hit && env.input.hit.startsWith('tech:')) {
    var ti = parseInt(env.input.hit.slice(5));
    s.researching[0] = ti;
    s.resProgress[0] = 0;
    s.msg = 'Researching ' + TECHS[ti].name;
    s.screen = 'map';
  }

  // back button
  drawButton(ctx, env, 'Back', PAD, H - 40, 80, 32, 'back_tech');
  if (env.input.hit === 'back_tech' || env.input.key === 'Escape' || env.input.key === 'q') {
    s.screen = 'map';
  }
}

// ── City screen ──
function drawCityScreen(ctx, env, s, W, H) {
  var myCities = [];
  for (var i = 0; i < s.cities.length; i++) {
    if (s.cities[i].owner === 0) myCities.push(i);
  }
  if (myCities.length === 0) { s.screen = 'map'; return; }
  if (s.cityIdx >= myCities.length) s.cityIdx = 0;
  var ci = myCities[s.cityIdx];
  var city = s.cities[ci];

  ctx.clear('#FFFFFF');
  ctx.setColor('#000000');
  ctx.setFont(FONT.title);
  ctx.fillText(city.name, PAD, 28);
  ctx.setFont(FONT.small);
  rightText(ctx, 'Pop ' + city.pop, 28, W);
  ctx.fillRect(0, 38, W, 2);

  var y = 50;
  ctx.setFont(FONT.body);

  // yields
  var food=0,prod=0,gold=0;
  for (var dr=-1;dr<=1;dr++) for (var dc=-1;dc<=1;dc++) {
    var nr=city.r+dr,nc=city.c+dc;
    if (nr<0||nr>=MROWS||nc<0||nc>=MCOLS) continue;
    var t=s.map[nr*MCOLS+nc];
    food+=TERR_FOOD[t]; prod+=TERR_PROD[t]; gold+=TERR_GOLD[t];
  }
  ctx.fillText('Food:'+food+' Prod:'+prod+' Gold:'+gold, PAD, y);
  y += 22;
  var growReq = CITY_GROW_FOOD * city.pop;
  ctx.setFont(FONT.small);
  ctx.fillText('Growth: '+city.food+'/'+growReq+'  Gold: '+s.gold[0], PAD, y);
  y += 20;

  // improvements
  ctx.setFont(FONT.body);
  ctx.fillText('Improvements:', PAD, y);
  y += 20;
  ctx.setFont(FONT.small);
  if (city.improvements.length === 0) {
    ctx.fillText('None', PAD+8, y);
    y += 18;
  } else {
    for (var i = 0; i < city.improvements.length; i++) {
      ctx.fillText(IMPR[city.improvements[i]].name, PAD+8, y);
      y += 18;
    }
  }

  // producing
  y += 8;
  ctx.setFont(FONT.body);
  var prodName = city.prodType==='unit' ? UNITS[city.prodIdx].name : IMPR[city.prodIdx].name;
  var prodCost = city.prodType==='unit' ? UNITS[city.prodIdx].cost*3 : IMPR[city.prodIdx].cost;
  ctx.fillText('Building: '+prodName+' ('+city.prodProgress+'/'+prodCost+')', PAD, y);
  y += 26;

  // production options — units
  ctx.setFont(FONT.small);
  ctx.fillText('Units:', PAD, y);
  y += 18;
  var bx = PAD, btnH = 26, btnGap = 4;
  for (var ut = 0; ut < UNITS.length; ut++) {
    if (!canBuild(s, 0, ut)) continue;
    if (UNITS[ut].sea) continue; // skip ships for now unless coastal
    var label = UNITS[ut].ch + UNITS[ut].cost;
    var isSel = city.prodType==='unit' && city.prodIdx===ut;
    var bw = ctx.measureText(label).width + 16;
    if (bx + bw > W - PAD) { bx = PAD; y += btnH + btnGap; }
    drawButton(ctx, env, label, bx, y, bw, btnH, 'pu:'+ut, {filled: isSel});
    bx += bw + btnGap;
  }
  y += btnH + 10;

  // improvements to build
  ctx.setFont(FONT.small);
  ctx.fillText('Buildings:', PAD, y);
  y += 18;
  bx = PAD;
  for (var im = 0; im < IMPR.length; im++) {
    if (!hasTech(s, 0, IMPR[im].tech)) continue;
    if (city.improvements.indexOf(im) >= 0) continue; // already built
    var label = IMPR[im].name.slice(0,4) + IMPR[im].cost;
    var isSel = city.prodType==='impr' && city.prodIdx===im;
    var bw = ctx.measureText(label).width + 16;
    if (bx + bw > W - PAD) { bx = PAD; y += btnH + btnGap; }
    drawButton(ctx, env, label, bx, y, bw, btnH, 'pi:'+im, {filled: isSel});
    bx += bw + btnGap;
  }

  // handle production changes
  if (env.input.hit && env.input.hit.startsWith('pu:')) {
    city.prodType = 'unit'; city.prodIdx = parseInt(env.input.hit.slice(3));
    city.prodProgress = 0;
  }
  if (env.input.hit && env.input.hit.startsWith('pi:')) {
    city.prodType = 'impr'; city.prodIdx = parseInt(env.input.hit.slice(3));
    city.prodProgress = 0;
  }

  // nav between cities
  y = H - 44;
  drawButton(ctx, env, 'Prev', PAD, y, 70, 32, 'cprev');
  drawButton(ctx, env, 'Next', PAD+78, y, 70, 32, 'cnext');
  drawButton(ctx, env, 'Back', W-PAD-80, y, 80, 32, 'cback');

  ctx.setFont(FONT.small);
  centerText(ctx, (s.cityIdx+1)+'/'+myCities.length, y+20, W);

  if (env.input.hit==='cprev' || env.input.key==='ArrowLeft') s.cityIdx = (s.cityIdx-1+myCities.length)%myCities.length;
  if (env.input.hit==='cnext' || env.input.key==='ArrowRight') s.cityIdx = (s.cityIdx+1)%myCities.length;
  if (env.input.hit==='cback' || env.input.key==='Escape' || env.input.key==='q') s.screen='map';
}

// ── Main ──
export default {
  name: 'app.paperciv',

  init(env) {
    initState(env, { phase: null });
    if (!env.state.phase) newGame(env);
  },

  render(ctx, env) {
    var W = env.w, H = env.h;
    var s = env.state;

    if (s.screen === 'tech') { drawTechScreen(ctx, env, s, W, H); return; }
    if (s.screen === 'city') { drawCityScreen(ctx, env, s, W, H); return; }

    if (handleBack(env)) return;

    ctx.clear('#FFFFFF');
    ctx.setColor('#000000');

    // ── Header ──
    ctx.setFont(FONT.title);
    ctx.fillText('PAPERCIV', PAD, 24);
    ctx.setFont(FONT.small);
    var p0c=0,p0u=0;
    for (var i=0;i<s.cities.length;i++) if(s.cities[i].owner===0) p0c++;
    for (var i=0;i<s.units.length;i++) if(s.units[i].owner===0) p0u++;

    // status line
    var stLine = 'T'+s.turn+' G:'+s.gold[0]+' C:'+p0c+' U:'+p0u;
    if (s.researching[0]>=0) stLine += ' R:'+TECHS[s.researching[0]].name.slice(0,6);
    rightText(ctx, stLine, 24, W);

    // minimap-style position indicator
    ctx.setFont(10);
    ctx.fillText('['+s.cursorC+','+s.cursorR+']', PAD, 42);

    // top buttons
    var tbx = 100;
    drawButton(ctx, env, 'Tech(T)', tbx, 30, 70, 22, 'btn_tech');
    tbx += 76;
    drawButton(ctx, env, 'City(C)', tbx, 30, 70, 22, 'btn_city');
    tbx += 76;

    ctx.fillRect(0, MAP_Y-4, W, 2);

    // ── Map with clipping ──
    ctx.clip(MAP_X, MAP_Y, MAP_PX_W, MAP_PX_H);

    for (var vr = 0; vr < VIEW_ROWS; vr++) {
      for (var vc = 0; vc < VIEW_COLS; vc++) {
        var mr = s.viewR + vr, mc = s.viewC + vc;
        if (mr<0||mr>=MROWS||mc<0||mc>=MCOLS) continue;
        drawCell(ctx, mr, mc, s, MAP_X+vc*CELL, MAP_Y+vr*CELL);
      }
    }

    // cities in view
    for (var i=0;i<s.cities.length;i++) {
      var c=s.cities[i];
      var vr=c.r-s.viewR, vc=c.c-s.viewC;
      if (vr<0||vr>=VIEW_ROWS||vc<0||vc>=VIEW_COLS) continue;
      drawCityOnMap(ctx, c, s, MAP_X+vc*CELL, MAP_Y+vr*CELL);
    }

    // units in view
    var selUnit = (s.curUnit>=0 && s.curUnit<s.units.length) ? s.units[s.curUnit] : null;
    for (var i=0;i<s.units.length;i++) {
      var u=s.units[i];
      var vr=u.r-s.viewR, vc=u.c-s.viewC;
      if (vr<0||vr>=VIEW_ROWS||vc<0||vc>=VIEW_COLS) continue;
      drawUnitOnMap(ctx, u, s, i===s.curUnit&&u.owner===0, MAP_X+vc*CELL, MAP_Y+vr*CELL);
    }

    drawCursor(ctx, s);
    ctx.unclip();

    // ── Minimap (right side) ──
    var mmX = MAP_X + MAP_PX_W + 4, mmY = MAP_Y;
    var mmW = W - mmX - 4, mmH = Math.floor(mmW * MROWS / MCOLS);
    if (mmW > 10) {
      ctx.setColor('#CCCCCC');
      ctx.fillRect(mmX, mmY, mmW, mmH);
      // draw land blobs
      var sx = mmW / MCOLS, sy = mmH / MROWS;
      for (var r=0;r<MROWS;r++) {
        for (var c=0;c<MCOLS;c++) {
          if (s.fog[r*MCOLS+c]===0) continue;
          var t = s.map[r*MCOLS+c];
          if (t >= T_PLAINS) {
            ctx.setColor('#888888');
            ctx.fillRect(mmX+Math.floor(c*sx), mmY+Math.floor(r*sy), Math.max(1,Math.ceil(sx)), Math.max(1,Math.ceil(sy)));
          }
        }
      }
      // cities on minimap
      for (var i=0;i<s.cities.length;i++) {
        var c=s.cities[i];
        if (s.fog[c.r*MCOLS+c.c]<1) continue;
        ctx.setColor(c.owner===0?'#000000':'#555555');
        ctx.fillRect(mmX+Math.floor(c.c*sx), mmY+Math.floor(c.r*sy), Math.max(2,Math.ceil(sx)), Math.max(2,Math.ceil(sy)));
      }
      // viewport rect
      ctx.setColor('#000000');
      ctx.strokeRect(mmX+Math.floor(s.viewC*sx), mmY+Math.floor(s.viewR*sy),
        Math.ceil(VIEW_COLS*sx), Math.ceil(VIEW_ROWS*sy));
    }

    // ── Bottom Panel ──
    ctx.fillRect(0, BTM_Y, W, 2);
    var by = BTM_Y + 4;

    if (s.phase==='won'||s.phase==='lost') {
      ctx.setFont(FONT.heading);
      centerText(ctx, s.phase==='won'?'VICTORY!':'DEFEAT', by+28, W);
      ctx.setFont(FONT.body);
      centerText(ctx, 'Turn '+s.turn, by+52, W);
      drawButton(ctx, env, 'New Game', W/2-60, by+64, 120, 32, 'newgame');
      if (env.input.hit==='newgame'||env.input.key==='n') newGame(env);
      return;
    }

    // unit info
    if (selUnit && selUnit.owner===0) {
      ctx.setFont(FONT.body);
      ctx.setColor('#000000');
      ctx.fillText(UNITS[selUnit.type].name+'  HP:'+selUnit.hp+'/'+UNITS[selUnit.type].hp+'  Mv:'+selUnit.moves, PAD, by+14);
      var ti = s.map[s.cursorR*MCOLS+s.cursorC];
      ctx.setFont(FONT.small);
      if (s.fog[s.cursorR*MCOLS+s.cursorC]>0) {
        ctx.fillText(TERR_NAME[ti]+(TERR_DEF[ti]?' +'+TERR_DEF[ti]+'def':''), PAD, by+30);
      }
    } else {
      ctx.setFont(FONT.small);
      ctx.setColor('#000000');
      if (s.fog[s.cursorR*MCOLS+s.cursorC]>0) {
        var ti = s.map[s.cursorR*MCOLS+s.cursorC];
        ctx.fillText(TERR_NAME[ti], PAD, by+14);
      }
    }

    // message
    ctx.setFont(FONT.small);
    ctx.setColor('#000000');
    centerText(ctx, s.msg, by+46, W);

    // action buttons
    var btnY = by+56, btnW=60, btnH=28, btnGap=4;
    var bx = PAD;

    if (selUnit && selUnit.owner===0 && selUnit.type===U_SETTLER && !selUnit.done) {
      drawButton(ctx,env,'Bld(B)',bx,btnY,btnW+6,btnH,'build'); bx+=btnW+10+btnGap;
    }
    if (selUnit && UNITS[selUnit.type].range>0 && !selUnit.done) {
      drawButton(ctx,env,'Shot(R)',bx,btnY,btnW+10,btnH,'shoot'); bx+=btnW+14+btnGap;
    }
    drawButton(ctx,env,'Nxt(N)',bx,btnY,btnW+4,btnH,'next'); bx+=btnW+8+btnGap;
    drawButton(ctx,env,'Wait(F)',bx,btnY,btnW+8,btnH,'wait'); bx+=btnW+12+btnGap;
    drawButton(ctx,env,'End(E)',bx,btnY,btnW+4,btnH,'endturn');

    // city quick-panel if cursor on own city
    var cci = cityAt(s, s.cursorR, s.cursorC);
    if (cci >= 0 && s.cities[cci].owner === 0) {
      var city = s.cities[cci];
      var cpY = btnY + btnH + 6;
      ctx.setFont(FONT.small);
      ctx.setColor('#000000');
      var pn = city.prodType==='unit' ? UNITS[city.prodIdx].name : IMPR[city.prodIdx].name;
      ctx.fillText(city.name+' building: '+pn, PAD, cpY+12);
    }

    // map hit zone
    env.hitZone(MAP_X, MAP_Y, MAP_PX_W, MAP_PX_H, 'map');

    // ── Input ──
    var key = env.input.key;

    // cursor + scroll
    if (key==='ArrowUp'||key==='w') { s.cursorR=Math.max(0,s.cursorR-1); scrollToCursor(s); }
    if (key==='ArrowDown'||key==='s') { s.cursorR=Math.min(MROWS-1,s.cursorR+1); scrollToCursor(s); }
    if (key==='ArrowLeft'||key==='a') { s.cursorC=Math.max(0,s.cursorC-1); scrollToCursor(s); }
    if (key==='ArrowRight'||key==='d') { s.cursorC=Math.min(MCOLS-1,s.cursorC+1); scrollToCursor(s); }

    // move unit
    if (key==='Enter'||key===' ') {
      if (selUnit && selUnit.owner===0 && !selUnit.done) {
        var dr=s.cursorR>selUnit.r?1:(s.cursorR<selUnit.r?-1:0);
        var dc=s.cursorC>selUnit.c?1:(s.cursorC<selUnit.c?-1:0);
        if (dr!==0||dc!==0) {
          if (Math.abs(s.cursorR-selUnit.r)>=Math.abs(s.cursorC-selUnit.c)) {
            if (!moveUnit(s,s.curUnit,dr,0)) moveUnit(s,s.curUnit,0,dc);
          } else {
            if (!moveUnit(s,s.curUnit,0,dc)) moveUnit(s,s.curUnit,dr,0);
          }
        } else {
          var ui=unitAt(s,s.cursorR,s.cursorC,-1);
          if (ui>=0&&s.units[ui].owner===0) s.curUnit=ui;
        }
      } else {
        var ui=unitAt(s,s.cursorR,s.cursorC,-1);
        if (ui>=0&&s.units[ui].owner===0) s.curUnit=ui;
      }
    }

    // map tap
    if (env.input.hit==='map') {
      var tc=Math.floor((env.input.touch.x-MAP_X)/CELL)+s.viewC;
      var tr=Math.floor((env.input.touch.y-MAP_Y)/CELL)+s.viewR;
      if (tc>=0&&tc<MCOLS&&tr>=0&&tr<MROWS) {
        s.cursorR=tr; s.cursorC=tc;
        if (selUnit&&selUnit.owner===0&&!selUnit.done) {
          var dr=tr>selUnit.r?1:(tr<selUnit.r?-1:0);
          var dc=tc>selUnit.c?1:(tc<selUnit.c?-1:0);
          if (dr!==0||dc!==0) {
            if (Math.abs(tr-selUnit.r)>=Math.abs(tc-selUnit.c)) {
              if (!moveUnit(s,s.curUnit,dr,0)) moveUnit(s,s.curUnit,0,dc);
            } else {
              if (!moveUnit(s,s.curUnit,0,dc)) moveUnit(s,s.curUnit,dr,0);
            }
          } else {
            var ui=unitAt(s,tr,tc,-1);
            if (ui>=0&&s.units[ui].owner===0) s.curUnit=ui;
          }
        } else {
          var ui=unitAt(s,tr,tc,-1);
          if (ui>=0&&s.units[ui].owner===0) s.curUnit=ui;
        }
      }
    }

    // swipe to scroll
    if (env.input.swipe && env.input.swipe.active) {
      if (env.input.swipe.dir==='up') s.viewR=Math.min(MROWS-VIEW_ROWS,s.viewR+3);
      if (env.input.swipe.dir==='down') s.viewR=Math.max(0,s.viewR-3);
      if (env.input.swipe.dir==='left') s.viewC=Math.min(MCOLS-VIEW_COLS,s.viewC+3);
      if (env.input.swipe.dir==='right') s.viewC=Math.max(0,s.viewC-3);
    }

    // button actions
    if (env.input.hit==='build'||key==='b') {
      if (selUnit&&selUnit.type===U_SETTLER&&!selUnit.done) foundCity(s,s.curUnit);
    }
    if (env.input.hit==='shoot'||key==='r') {
      if (selUnit&&UNITS[selUnit.type].range>0&&!selUnit.done) rangedAttack(s,s.curUnit,s.cursorR,s.cursorC);
    }
    if (env.input.hit==='next'||key==='n') {
      if (!nextUnit(s)) s.msg='All units done. End turn (E).';
    }
    if (env.input.hit==='wait'||key==='f') {
      if (selUnit&&selUnit.owner===0) { selUnit.done=true;selUnit.moves=0; if(!nextUnit(s))s.msg='All done. End turn (E).'; }
    }
    if (env.input.hit==='endturn'||key==='e') endTurn(s);
    if (env.input.hit==='btn_tech'||key==='t') s.screen='tech';
    if (env.input.hit==='btn_city'||key==='c') s.screen='city';
    if (env.input.hit==='newgame') newGame(env);
  },

  destroy(env) { env.cancelTimers(); }
};
