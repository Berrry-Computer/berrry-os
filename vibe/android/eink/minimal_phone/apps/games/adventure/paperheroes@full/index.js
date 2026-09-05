// Heroes of Might and Paper — a Heroes-of-Might-and-Magic-lite for e-ink.
// A paper-craft world: roam the adventure map, grab gold, recruit paper
// creatures at your keep, and fight tactical stack battles on a grid.
// Beat the enemy keep to win. Pure ctx drawing, portable (no android APIs).

// ── Creatures ──────────────────────────────────────────────────────────
// att/def, min/max melee damage, hp, spd (battle move range in cells),
// shots (0 = melee only), tier, cost (gold), grow (weekly refill), ch glyph.
var CR = [
  {name:'Papercut',   att:3,  def:2,  min:1,  max:2,  hp:3,   spd:4, shots:0, tier:1, cost:60,   grow:14, ch:'p'},
  {name:'Paper Archer',att:4, def:3,  min:2,  max:3,  hp:5,   spd:4, shots:8, tier:1, cost:110,  grow:9,  ch:'a'},
  {name:'Card Golem', att:6,  def:9,  min:3,  max:5,  hp:18,  spd:3, shots:0, tier:2, cost:250,  grow:7,  ch:'g'},
  {name:'Paper Wolf', att:7,  def:4,  min:3,  max:5,  hp:10,  spd:7, shots:0, tier:2, cost:200,  grow:7,  ch:'w'},
  {name:'Ink Mage',   att:9,  def:6,  min:6,  max:9,  hp:20,  spd:5, shots:6, tier:3, cost:500,  grow:4,  ch:'m'},
  {name:'Paper Dragon',att:16,def:14, min:18, max:28, hp:120, spd:9, shots:0, tier:4, cost:2200, grow:1,  ch:'D'}
];
var C_CUT=0, C_ARCH=1, C_GOLEM=2, C_WOLF=3, C_MAGE=4, C_DRAGON=5;

// ── Map ────────────────────────────────────────────────────────────────
var MCOLS = 12, MROWS = 10;
// terrain: 0 grass (walk), 1 tree, 2 rock, 3 water  (1-3 block movement)
var TREE=1, ROCK=2, WATER=3;
var BLOCKERS = [[2,5],[6,2],[9,7],[4,9],[7,8],[10,4],[5,8],[5,9],[1,3],[11,6]];
var BLOCK_KIND = {'2,5':TREE,'6,2':ROCK,'9,7':TREE,'4,9':TREE,'7,8':ROCK,'10,4':TREE,'5,8':WATER,'5,9':WATER,'1,3':ROCK,'11,6':TREE};

var HERO_MP = 8;

// ── Battle grid ──
var BCOLS = 11, BROWS = 7;

// ── RNG ──
function rng(seed) { return (seed * 1103515245 + 12345) & 0x7fffffff; }
function rnd(s) { s.rseed = rng(s.rseed); return s.rseed; }
function randInt(s, a, b) { return a + (rnd(s) % (b - a + 1)); }

function cellDist(c1, r1, c2, r2) { return Math.max(Math.abs(c1 - c2), Math.abs(r1 - r2)); }

// ── Army helpers (garrison = [{cid,count}], count>0) ─────────────────────
function armyAdd(army, cid, n) {
  for (var i = 0; i < army.length; i++) if (army[i].cid === cid) { army[i].count += n; return; }
  army.push({ cid: cid, count: n });
}
function armyCount(army) { var t = 0; for (var i = 0; i < army.length; i++) t += army[i].count; return t; }
function armyClone(a) { var o = []; for (var i = 0; i < a.length; i++) o.push({ cid: a[i].cid, count: a[i].count }); return o; }

// ── New game ─────────────────────────────────────────────────────────────
function newGame(env) {
  var s = env.state;
  s.rseed = (Date.now() & 0x7fffffff) || 12345;
  s.screen = 'map';
  s.day = 1;
  s.gold = 2500;
  s.msg = 'Tap an adjacent tile to march.';

  // terrain grid
  s.map = [];
  for (var i = 0; i < MCOLS * MROWS; i++) s.map[i] = 0;
  for (var b = 0; b < BLOCKERS.length; b++) {
    var bc = BLOCKERS[b][0], br = BLOCKERS[b][1];
    s.map[br * MCOLS + bc] = BLOCK_KIND[bc + ',' + br] || TREE;
  }

  s.hero = { c: 2, r: 8, mp: HERO_MP, spow: 3, maxMana: 12 };
  s.army = [{ cid: C_CUT, count: 20 }, { cid: C_ARCH, count: 12 }];

  s.home = { c: 1, r: 8 };
  s.townAvail = {}; s.townAvail[C_CUT] = 14; s.townAvail[C_ARCH] = 9; s.townAvail[C_GOLEM] = 7;
  s.denAvail = 8; // paper wolves at the den

  // adventure objects: {kind, c, r, ...}
  s.objs = [
    { kind: 'gold',  c: 4, r: 7, amt: 700 },
    { kind: 'gold',  c: 7, r: 2, amt: 700 },
    { kind: 'chest', c: 3, r: 3, amt: 1500 },
    { kind: 'den',   c: 6, r: 6 },
    { kind: 'mon', c: 5, r: 4, army: [{ cid: C_CUT, count: 16 }], reward: { gold: 500 } },
    { kind: 'mon', c: 9, r: 2, army: [{ cid: C_WOLF, count: 8 }], reward: { gold: 800 } },
    { kind: 'mon', c: 8, r: 5, army: [{ cid: C_GOLEM, count: 6 }], reward: { gold: 1000, chest: 1 } },
    { kind: 'enemy', c: 10, r: 1,
      army: [{ cid: C_ARCH, count: 10 }, { cid: C_WOLF, count: 9 }, { cid: C_GOLEM, count: 6 }, { cid: C_MAGE, count: 3 }] }
  ];

  s.battle = null;
  s.recruitAt = null;
  s.result = null;
}

function objAt(s, c, r) {
  for (var i = 0; i < s.objs.length; i++) if (s.objs[i].c === c && s.objs[i].r === r) return i;
  return -1;
}
function terrainBlocked(s, c, r) {
  if (c < 0 || c >= MCOLS || r < 0 || r >= MROWS) return true;
  return s.map[r * MCOLS + c] !== 0;
}

// ── Map interaction ──────────────────────────────────────────────────────
function tryMove(s, c, r) {
  var h = s.hero;
  if (cellDist(h.c, h.r, c, r) !== 1) return false;         // must be adjacent
  if (terrainBlocked(s, c, r)) { s.msg = 'Blocked terrain.'; return true; }
  if (h.mp <= 0) { s.msg = 'Out of moves — End Day.'; return true; }

  var oi = objAt(s, c, r);
  if (oi >= 0) {
    var o = s.objs[oi];
    if (o.kind === 'mon' || o.kind === 'enemy') {
      startBattle(s, o.army, {
        moveTo: { c: c, r: r }, removeObj: oi,
        reward: o.reward || null, winGame: o.kind === 'enemy'
      });
      return true;
    }
  }
  // free step
  h.c = c; h.r = r; h.mp--;
  resolveTile(s, c, r);
  return true;
}

function resolveTile(s, c, r) {
  var oi = objAt(s, c, r);
  if (oi < 0) { s.msg = 'Marching. (' + s.hero.mp + ' moves left)'; return; }
  var o = s.objs[oi];
  if (o.kind === 'gold') { s.gold += o.amt; s.msg = 'Found ' + o.amt + ' gold!'; s.objs.splice(oi, 1); }
  else if (o.kind === 'chest') { s.gold += o.amt; s.msg = 'Treasure chest: +' + o.amt + ' gold!'; s.objs.splice(oi, 1); }
  else if (o.kind === 'den') { s.recruitAt = 'den'; s.screen = 'town'; s.msg = "Wolf Den — recruit here."; }
}

function endDay(s) {
  s.hero.mp = HERO_MP;
  s.day++;
  if (s.day % 7 === 1) {
    // weekly growth at your keep + den
    s.townAvail[C_CUT] = (s.townAvail[C_CUT] || 0) + CR[C_CUT].grow;
    s.townAvail[C_ARCH] = (s.townAvail[C_ARCH] || 0) + CR[C_ARCH].grow;
    s.townAvail[C_GOLEM] = (s.townAvail[C_GOLEM] || 0) + CR[C_GOLEM].grow;
    s.denAvail += CR[C_WOLF].grow;
    s.msg = 'Week ' + (Math.floor((s.day - 1) / 7) + 1) + ': creatures replenished!';
  } else {
    s.msg = 'Day ' + s.day + '. ' + s.hero.mp + ' moves.';
  }
}

// ── Recruiting ─────────────────────────────────────────────────────────
function recruitList(s) {
  if (s.recruitAt === 'den') return [{ cid: C_WOLF, availKey: 'den' }];
  return [{ cid: C_CUT, availKey: C_CUT }, { cid: C_ARCH, availKey: C_ARCH }, { cid: C_GOLEM, availKey: C_GOLEM }];
}
function availOf(s, key) { return key === 'den' ? s.denAvail : (s.townAvail[key] || 0); }
function setAvail(s, key, v) { if (key === 'den') s.denAvail = v; else s.townAvail[key] = v; }

function recruit(s, cid, key, want) {
  var avail = availOf(s, key);
  var canAfford = Math.floor(s.gold / CR[cid].cost);
  var n = Math.min(want, avail, canAfford);
  if (n <= 0) { s.msg = (avail <= 0 ? 'None available.' : 'Not enough gold.'); return; }
  s.gold -= n * CR[cid].cost;
  setAvail(s, key, avail - n);
  armyAdd(s.army, cid, n);
  s.msg = 'Recruited ' + n + ' ' + CR[cid].name + '.';
}

// ── Battle setup ─────────────────────────────────────────────────────────
function placeSide(arr, side) {
  var stacks = [];
  var live = [];
  for (var i = 0; i < arr.length; i++) if (arr[i].count > 0) live.push(arr[i]);
  var n = live.length;
  var start = Math.floor((BROWS - n) / 2);
  var col = side === 0 ? 0 : BCOLS - 1;
  for (var i = 0; i < n; i++) {
    var cid = live[i].cid;
    stacks.push({
      cid: cid, count: live[i].count, hp: CR[cid].hp,
      col: col, row: start + i, side: side,
      shots: CR[cid].shots, ret: false, defend: false, waited: false
    });
  }
  return stacks;
}

function startBattle(s, enemyArmy, onWin) {
  if (armyCount(s.army) <= 0) { s.msg = 'No army! Recruit at your keep.'; return; }
  var pStacks = placeSide(s.army, 0);
  var eStacks = placeSide(enemyArmy, 1);
  s.battle = {
    stacks: pStacks.concat(eStacks),
    round: 1, queue: [], castUsed: false, casting: false,
    mana: s.hero.maxMana, onWin: onWin, log: 'Battle begins!'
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
function buildQueue(b) {
  var live = aliveStacks(b, null);
  live.sort(function (a, c) {
    if (CR[c.cid].spd !== CR[a.cid].spd) return CR[c.cid].spd - CR[a.cid].spd;
    if (a.side !== c.side) return a.side - c.side;
    return a.row - c.row;
  });
  b.queue = live;
}
function stackAt(b, c, r) {
  for (var i = 0; i < b.stacks.length; i++) {
    var st = b.stacks[i];
    if (st.count > 0 && st.col === c && st.row === r) return st;
  }
  return null;
}
function curStack(b) { return b.queue.length ? b.queue[0] : null; }

function battleOver(b) {
  return aliveStacks(b, 0).length === 0 || aliveStacks(b, 1).length === 0;
}

// Advance through dead/enemy turns until a living player stack is active,
// or the battle ends. Enemy stacks act instantly (no e-ink animation).
function advanceBattle(s) {
  var b = s.battle;
  var guard = 0;
  while (guard++ < 500) {
    if (battleOver(b)) { finishBattle(s); return; }
    // drop dead / stale from front
    while (b.queue.length && b.queue[0].count <= 0) b.queue.shift();
    if (b.queue.length === 0) { newRound(b); if (b.queue.length === 0) { finishBattle(s); return; } }
    var cur = b.queue[0];
    if (cur.side === 1) { aiAct(s, cur); b.queue.shift(); continue; }
    return; // player's turn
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
function computeDamage(s, atk, def) {
  var A = CR[atk.cid], D = CR[def.cid];
  var per = randInt(s, A.min, A.max);
  var base = atk.count * per;
  var a = A.att, d = D.def + (def.defend ? 4 : 0);
  var mult = a >= d ? (1 + 0.05 * (a - d)) : (1 / (1 + 0.05 * (d - a)));
  if (mult > 4) mult = 4; if (mult < 0.1) mult = 0.1;
  return Math.max(1, Math.round(base * mult));
}
// Apply raw damage to a stack; returns kills.
function applyDamage(def, dmg) {
  var D = CR[def.cid];
  var before = (def.count - 1) * D.hp + def.hp;
  var after = before - dmg;
  if (after <= 0) { var k = def.count; def.count = 0; def.hp = 0; return k; }
  var newCount = Math.ceil(after / D.hp);
  var newTop = after - (newCount - 1) * D.hp;
  var kills = def.count - newCount;
  def.count = newCount; def.hp = newTop;
  return kills;
}
function meleeStrike(s, atk, def) {
  var dmg = computeDamage(s, atk, def);
  var kills = applyDamage(def, dmg);
  var msg = CR[atk.cid].name + ' hits ' + CR[def.cid].name + ' (-' + dmg + (kills ? ', ' + kills + ' slain' : '') + ')';
  // retaliation
  if (def.count > 0 && !def.ret) {
    def.ret = true;
    var rdmg = computeDamage(s, def, atk);
    var rk = applyDamage(atk, rdmg);
    msg += '  |  ' + CR[def.cid].name + ' retaliates (-' + rdmg + (rk ? ', ' + rk + ' slain' : '') + ')';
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
  for (var dc = -1; dc <= 1; dc++) for (var dr = -1; dr <= 1; dr++) {
    if (!dc && !dr) continue;
    var o = stackAt(b, st.col + dc, st.row + dr);
    if (o && o.side !== st.side) return true;
  }
  return false;
}

// ── Player battle actions ──────────────────────────────────────────────
function reachableEmpty(b, st, c, r) {
  if (c < 0 || c >= BCOLS || r < 0 || r >= BROWS) return false;
  if (stackAt(b, c, r)) return false;
  return cellDist(st.col, st.row, c, r) <= CR[st.cid].spd;
}
// Best empty cell adjacent to target reachable by st; null if none.
function stepToAdjacent(b, st, target) {
  if (cellDist(st.col, st.row, target.col, target.row) === 1) return { c: st.col, r: st.row };
  var best = null, bestD = 1e9;
  for (var dc = -1; dc <= 1; dc++) for (var dr = -1; dr <= 1; dr++) {
    if (!dc && !dr) continue;
    var c = target.col + dc, r = target.row + dr;
    if (!reachableEmpty(b, st, c, r)) continue;
    var d = cellDist(st.col, st.row, c, r);
    if (d < bestD) { bestD = d; best = { c: c, r: r }; }
  }
  return best;
}
function playerActMove(s, c, r) {
  var b = s.battle, cur = curStack(b);
  cur.col = c; cur.row = r;
  b.queue.shift();
  advanceBattle(s);
}
function playerActAttack(s, target) {
  var b = s.battle, cur = curStack(b);
  var ranged = CR[cur.cid].shots > 0 && cur.shots > 0 && !hasAdjacentEnemy(b, cur);
  if (ranged) {
    shootStrike(s, cur, target);
    b.queue.shift(); advanceBattle(s); return true;
  }
  var spot = stepToAdjacent(b, cur, target);
  if (!spot) { s.battle.log = 'Out of reach.'; return true; }
  cur.col = spot.c; cur.row = spot.r;
  meleeStrike(s, cur, target);
  b.queue.shift(); advanceBattle(s); return true;
}
function playerWait(s) {
  var b = s.battle, cur = curStack(b);
  if (cur.waited) { s.battle.log = 'Already waited.'; return; }
  cur.waited = true;
  b.queue.shift(); b.queue.push(cur);
  advanceBattle(s);
}
function playerDefend(s) {
  var b = s.battle, cur = curStack(b);
  cur.defend = true;
  s.battle.log = CR[cur.cid].name + ' braces (+def).';
  b.queue.shift(); advanceBattle(s);
}
function castLightning(s, target) {
  var b = s.battle;
  var dmg = 30 + s.hero.spow * 20;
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
  // ranged: shoot nearest if not pinned
  if (CR[cur.cid].shots > 0 && cur.shots > 0 && !hasAdjacentEnemy(b, cur)) {
    var t = nearestFoe(cur, foes);
    shootStrike(s, cur, t); return;
  }
  var target = nearestFoe(cur, foes);
  var spot = stepToAdjacent(b, cur, target);
  if (spot) { cur.col = spot.c; cur.row = spot.r; meleeStrike(s, cur, target); return; }
  // can't reach — step as close as possible
  var best = null, bestD = 1e9;
  for (var dc = -1; dc <= 1; dc++) for (var dr = -1; dr <= 1; dr++) {
    if (!dc && !dr) continue;
    var c = cur.col + dc, r = cur.row + dr;
    if (!reachableEmpty(b, cur, c, r)) continue;
    var d = cellDist(c, r, target.col, target.row);
    if (d < bestD) { bestD = d; best = { c: c, r: r }; }
  }
  // allow multi-step toward target within spd
  if (best) {
    // greedily move up to spd cells toward target
    var steps = CR[cur.cid].spd, pc = cur.col, pr = cur.row;
    for (var st2 = 0; st2 < steps; st2++) {
      var stepC = pc + Math.sign(target.col - pc);
      var stepR = pr + Math.sign(target.row - pr);
      if (stackAt(b, stepC, stepR)) break;
      if (stepC < 0 || stepC >= BCOLS || stepR < 0 || stepR >= BROWS) break;
      pc = stepC; pr = stepR;
      if (cellDist(pc, pr, target.col, target.row) === 1) break;
    }
    cur.col = pc; cur.row = pr;
    if (cellDist(pc, pr, target.col, target.row) === 1) meleeStrike(s, cur, target);
    else b.log = CR[cur.cid].name + ' advances.';
  }
}
function nearestFoe(st, foes) {
  var best = foes[0], bd = 1e9;
  for (var i = 0; i < foes.length; i++) {
    var d = cellDist(st.col, st.row, foes[i].col, foes[i].row);
    if (d < bd) { bd = d; best = foes[i]; }
  }
  return best;
}

// ── Battle resolution ──────────────────────────────────────────────────
function finishBattle(s) {
  var b = s.battle;
  var won = aliveStacks(b, 1).length === 0 && aliveStacks(b, 0).length > 0;
  if (won) {
    // write survivors back to garrison
    var newArmy = [];
    for (var i = 0; i < b.stacks.length; i++) {
      var st = b.stacks[i];
      if (st.side === 0 && st.count > 0) armyAdd(newArmy, st.cid, st.count);
    }
    s.army = newArmy;
    var w = b.onWin || {};
    if (w.moveTo) { s.hero.c = w.moveTo.c; s.hero.r = w.moveTo.r; s.hero.mp = Math.max(0, s.hero.mp - 1); }
    if (w.removeObj != null && w.removeObj >= 0 && w.removeObj < s.objs.length) s.objs.splice(w.removeObj, 1);
    if (w.reward) {
      if (w.reward.gold) s.gold += w.reward.gold;
      if (w.reward.chest) s.gold += 1000;
    }
    s.battle = null;
    if (w.winGame) { s.screen = 'over'; s.result = 'win'; }
    else { s.screen = 'map'; s.msg = 'Victory! ' + (w.reward && w.reward.gold ? '+' + w.reward.gold + ' gold.' : 'The path is clear.'); }
  } else {
    s.battle = null;
    s.screen = 'over'; s.result = 'lose';
  }
}

// ═══════════════════════ DRAWING ═══════════════════════════════════════

function drawGlyphToken(ctx, cx, cy, rad, ch, count, active) {
  ctx.setColor('#FFFFFF');
  ctx.fillRoundRect(cx - rad, cy - rad, rad * 2, rad * 2, Math.floor(rad * 0.35));
  ctx.setColor('#000000');
  ctx.setLineWidth(active ? 3 : 2);
  ctx.strokeRect(cx - rad, cy - rad, rad * 2, rad * 2);
  ctx.setLineWidth(1);
  ctx.setFont(Math.max(14, Math.floor(rad * 1.1)));
  var m = ctx.measureText(ch);
  ctx.fillText(ch, cx - m.width / 2, cy - rad + Math.floor((rad * 1.2 - m.height) / 2));
  if (count != null) {
    ctx.setFont(FONT.small);
    var cs = String(count);
    var cm = ctx.measureText(cs);
    // count badge, black bar bottom
    ctx.setColor('#000000');
    ctx.fillRect(cx - rad, cy + rad - FONT.small - 4, rad * 2, FONT.small + 4);
    ctx.setColor('#FFFFFF');
    ctx.fillText(cs, cx - cm.width / 2, cy + rad - FONT.small - 2);
    ctx.setColor('#000000');
  }
}

function drawMapScreen(ctx, env, s, W, H) {
  var y = drawHeader(ctx, env, 'Might & Paper');
  ctx.setColor('#000000');
  // info strip
  ctx.setFont(FONT.small);
  var info = 'Day ' + s.day + '   Moves ' + s.hero.mp + '   Gold ' + s.gold + '   Army ' + armyCount(s.army);
  ctx.fillText(info, PAD, y + 2);
  var mapTop = y + FONT.small + GAP;

  // bottom bar reserved
  var barH = 56, barY = H - uiFooterBottomPad(env) - barH;
  var msgY = barY - FONT.small - 6;

  var availH = msgY - mapTop - GAP;
  var cell = Math.floor(Math.min((W - PAD * 2) / MCOLS, availH / MROWS));
  if (cell < 20) cell = 20;
  var gw = cell * MCOLS, gh = cell * MROWS;
  var gx = Math.floor((W - gw) / 2), gy = mapTop;

  // grid + terrain
  for (var r = 0; r < MROWS; r++) {
    for (var c = 0; c < MCOLS; c++) {
      var x = gx + c * cell, ty = gy + r * cell;
      ctx.setColor('#000000');
      ctx.setLineWidth(1);
      ctx.strokeRect(x, ty, cell, cell);
      var t = s.map[r * MCOLS + c];
      var mx = x + cell / 2, my = ty + cell / 2;
      if (t === TREE) { // triangle tree
        ctx.fillPolygon([mx, ty + cell * 0.2, x + cell * 0.2, ty + cell * 0.8, x + cell * 0.8, ty + cell * 0.8]);
      } else if (t === ROCK) {
        ctx.fillCircle(mx, my, cell * 0.28);
      } else if (t === WATER) {
        ctx.setLineWidth(2);
        ctx.drawLine(x + cell * 0.2, my, x + cell * 0.8, my);
        ctx.drawLine(x + cell * 0.25, my + cell * 0.22, x + cell * 0.75, my + cell * 0.22);
        ctx.setLineWidth(1);
      }
      env.hitZone(x, ty, cell, cell, 'mc:' + c + ':' + r);
    }
  }

  // home keep
  var hk = s.home;
  var hx = gx + hk.c * cell, hy = gy + hk.r * cell;
  drawKeep(ctx, hx, hy, cell, false);

  // objects
  for (var i = 0; i < s.objs.length; i++) {
    var o = s.objs[i];
    var ox = gx + o.c * cell, oy = gy + o.r * cell;
    var cxm = ox + cell / 2, cym = oy + cell / 2;
    ctx.setColor('#000000');
    if (o.kind === 'gold' || o.kind === 'chest') {
      ctx.setFont(Math.floor(cell * 0.5));
      var g = o.kind === 'gold' ? '$' : '☗';
      var gm = ctx.measureText(o.kind === 'gold' ? '$' : 'C');
      ctx.fillText(o.kind === 'gold' ? '$' : 'C', cxm - gm.width / 2, cym - cell * 0.28);
    } else if (o.kind === 'den') {
      ctx.setFont(Math.floor(cell * 0.42));
      var dm = ctx.measureText('w');
      ctx.fillText('w', cxm - dm.width / 2, cym - cell * 0.24);
      ctx.setLineWidth(2); ctx.strokeRect(ox + 3, oy + 3, cell - 6, cell - 6); ctx.setLineWidth(1);
    } else if (o.kind === 'mon') {
      var mch = CR[o.army[0].cid].ch;
      drawGlyphToken(ctx, cxm, cym, Math.floor(cell * 0.36), mch, o.army[0].count, false);
    } else if (o.kind === 'enemy') {
      drawKeep(ctx, ox, oy, cell, true);
    }
  }

  // hero
  var h = s.hero;
  var hxx = gx + h.c * cell, hyy = gy + h.r * cell;
  drawHeroToken(ctx, hxx + cell / 2, hyy + cell / 2, cell * 0.4);
  // highlight adjacent reachable tiles
  if (h.mp > 0) {
    ctx.setLineWidth(3);
    for (var dc = -1; dc <= 1; dc++) for (var dr = -1; dr <= 1; dr++) {
      if (!dc && !dr) continue;
      var nc = h.c + dc, nr = h.r + dr;
      if (nc < 0 || nc >= MCOLS || nr < 0 || nr >= MROWS) continue;
      if (terrainBlocked(s, nc, nr)) continue;
      ctx.strokeRect(gx + nc * cell + 2, gy + nr * cell + 2, cell - 4, cell - 4);
    }
    ctx.setLineWidth(1);
  }

  // message
  ctx.setColor('#000000');
  ctx.setFont(FONT.small);
  ctx.fillText(truncateText(ctx, s.msg || '', W - PAD * 2), PAD, msgY);

  // bottom bar
  var onHome = (h.c === hk.c && h.r === hk.r);
  var nBtns = onHome ? 3 : 2;
  var bw = Math.floor((W - PAD * 2 - GAP * (nBtns - 1)) / nBtns);
  var bx = PAD;
  drawButton(ctx, env, 'End Day', bx, barY, bw, 48, 'endday', { filled: true }); bx += bw + GAP;
  if (onHome) { drawButton(ctx, env, 'Keep', bx, barY, bw, 48, 'entertown'); bx += bw + GAP; }
  drawButton(ctx, env, 'New', bx, barY, bw, 48, 'newgame');
}

function drawKeep(ctx, x, y, cell, enemy) {
  ctx.setColor('#FFFFFF'); ctx.fillRect(x + 2, y + 2, cell - 4, cell - 4);
  ctx.setColor('#000000');
  var bw = cell * 0.6, bx = x + (cell - bw) / 2, by = y + cell * 0.4, bh = cell * 0.42;
  ctx.setLineWidth(2);
  ctx.strokeRect(bx, by, bw, bh);
  // crenellations
  var n = 3, cw = bw / (n * 2 - 1);
  for (var i = 0; i < n; i++) ctx.fillRect(bx + i * 2 * cw, by - cell * 0.12, cw, cell * 0.12);
  // door
  ctx.fillRect(bx + bw / 2 - cw / 2, by + bh - cell * 0.16, cw, cell * 0.16);
  if (enemy) { // flag
    ctx.drawLine(bx + bw / 2, by - cell * 0.12, bx + bw / 2, by - cell * 0.3);
    ctx.fillPolygon([bx + bw / 2, by - cell * 0.3, bx + bw / 2 + cell * 0.16, by - cell * 0.24, bx + bw / 2, by - cell * 0.18]);
  }
  ctx.setLineWidth(1);
}
function drawHeroToken(ctx, cx, cy, rad) {
  ctx.setColor('#000000');
  ctx.fillCircle(cx, cy - rad * 0.35, rad * 0.4);       // head
  ctx.fillPolygon([cx, cy - rad * 0.1, cx - rad * 0.55, cy + rad * 0.7, cx + rad * 0.55, cy + rad * 0.7]); // body/cloak
}

// ── Town / recruit screen ─────────────────────────────────────────────
function drawTownScreen(ctx, env, s, W, H) {
  var title = s.recruitAt === 'den' ? 'Wolf Den' : 'Your Keep';
  var y = drawHeader(ctx, env, title);
  ctx.setColor('#000000');
  ctx.setFont(FONT.body);
  ctx.fillText('Gold: ' + s.gold, PAD, y + 4);
  var ry = y + FONT.body + GAP + 4;

  var list = recruitList(s);
  var rowH = 76;
  for (var i = 0; i < list.length; i++) {
    var it = list[i], cid = it.cid, avail = availOf(s, it.availKey);
    var ty = ry + i * (rowH + GAP);
    ctx.setColor('#000000'); ctx.setLineWidth(2);
    ctx.strokeRect(PAD, ty, W - PAD * 2, rowH); ctx.setLineWidth(1);
    // glyph
    drawGlyphToken(ctx, PAD + 34, ty + rowH / 2, 24, CR[cid].ch, null, false);
    ctx.setColor('#000000');
    ctx.setFont(FONT.body);
    ctx.fillText(CR[cid].name, PAD + 70, ty + 10);
    ctx.setFont(FONT.small);
    ctx.fillText('Cost ' + CR[cid].cost + 'g   Avail ' + avail, PAD + 70, ty + 12 + FONT.body);
    ctx.fillText('A' + CR[cid].att + ' D' + CR[cid].def + ' HP' + CR[cid].hp + ' dmg' + CR[cid].min + '-' + CR[cid].max + (CR[cid].shots ? ' →shoot' : ''), PAD + 70, ty + 12 + FONT.body + FONT.small + 2);
    // buttons +1 / +All
    var bw = 68, bx = W - PAD - bw * 2 - GAP;
    drawButton(ctx, env, '+1', bx, ty + (rowH - 44) / 2, bw, 44, 'rec1:' + cid + ':' + it.availKey, { compact: true });
    drawButton(ctx, env, 'Max', bx + bw + GAP, ty + (rowH - 44) / 2, bw, 44, 'recmax:' + cid + ':' + it.availKey, { compact: true });
  }

  // army summary
  var ay = ry + list.length * (rowH + GAP) + GAP;
  ctx.setColor('#000000'); ctx.setFont(FONT.small);
  ctx.fillText('Your army:', PAD, ay);
  var parts = [];
  for (var j = 0; j < s.army.length; j++) parts.push(s.army[j].count + ' ' + CR[s.army[j].cid].name);
  ctx.fillText(truncateText(ctx, parts.join(', ') || '(empty)', W - PAD * 2), PAD, ay + FONT.small + 4);

  var barY = H - uiFooterBottomPad(env) - 48;
  drawButton(ctx, env, 'Leave', PAD, barY, W - PAD * 2, 48, 'townback', { filled: true });
  ctx.setFont(FONT.small); ctx.setColor('#000000');
  ctx.fillText(truncateText(ctx, s.msg || '', W - PAD * 2), PAD, barY - FONT.small - 6);
}

// ── Battle screen ─────────────────────────────────────────────────────
function drawBattleScreen(ctx, env, s, W, H) {
  var b = s.battle;
  var y = drawHeader(ctx, env, 'Battle');
  ctx.setColor('#000000');
  var cur = curStack(b);

  // top info
  ctx.setFont(FONT.small);
  var pC = 0, eC = 0;
  var pa = aliveStacks(b, 0), ea = aliveStacks(b, 1);
  for (var i = 0; i < pa.length; i++) pC += pa[i].count;
  for (var i = 0; i < ea.length; i++) eC += ea[i].count;
  ctx.fillText('Round ' + b.round + '   You ' + pC + ' vs Foe ' + eC + '   Mana ' + b.mana, PAD, y + 2);
  var gridTop = y + FONT.small + GAP;

  var barH = 56, barY = H - uiFooterBottomPad(env) - barH;
  var logY = barY - FONT.small - 6;
  var availH = logY - gridTop - GAP;

  var cell = Math.floor(Math.min((W - PAD) / BCOLS, availH / BROWS));
  if (cell < 24) cell = 24;
  var gw = cell * BCOLS, gh = cell * BROWS;
  var gx = Math.floor((W - gw) / 2), gy = gridTop;

  // grid
  ctx.setLineWidth(1);
  for (var r = 0; r < BROWS; r++) for (var c = 0; c < BCOLS; c++) {
    var x = gx + c * cell, ty = gy + r * cell;
    ctx.setColor('#000000');
    ctx.strokeRect(x, ty, cell, cell);
    env.hitZone(x, ty, cell, cell, 'bc:' + c + ':' + r);
  }

  // highlight reachable + targets for current player stack
  if (cur && cur.side === 0 && !b.casting) {
    ctx.setLineWidth(3);
    for (var r = 0; r < BROWS; r++) for (var c = 0; c < BCOLS; c++) {
      if (reachableEmpty(b, cur, c, r) && !(c === cur.col && r === cur.row)) {
        // dotted-ish inner rect
        ctx.setColor('#000000');
        var x = gx + c * cell, ty = gy + r * cell;
        ctx.drawLine(x + 6, ty + cell / 2, x + cell - 6, ty + cell / 2);
      }
    }
    ctx.setLineWidth(1);
  }
  if (b.casting) {
    ctx.setFont(FONT.small);
    ctx.fillText('Tap an enemy stack to strike!', PAD, gy - 1);
  }

  // stacks
  for (var i = 0; i < b.stacks.length; i++) {
    var st = b.stacks[i];
    if (st.count <= 0) continue;
    var x = gx + st.col * cell, ty = gy + st.row * cell;
    var mx = x + cell / 2, my = ty + cell / 2;
    var isCur = (st === cur);
    // enemy stacks: filled corner marker
    if (st.side === 1) { ctx.setColor('#000000'); ctx.fillRect(x + 2, ty + 2, 8, 8); }
    drawGlyphToken(ctx, mx, my, Math.floor(cell * 0.42), CR[st.cid].ch, st.count, isCur);
    if (st.defend) { ctx.setColor('#000000'); ctx.setFont(FONT.small); ctx.fillText('[D]', x + 2, ty + cell - FONT.small - 2); }
    if (isCur) { ctx.setLineWidth(3); ctx.setColor('#000000'); ctx.strokeRect(x + 1, ty + 1, cell - 2, cell - 2); ctx.setLineWidth(1); }
  }

  // active stack marker arrow
  if (cur && cur.side === 0) {
    var ax = gx + cur.col * cell, ay = gy + cur.row * cell;
    ctx.setColor('#000000');
    ctx.fillPolygon([ax + cell / 2, ay - 3, ax + cell / 2 - 6, ay - 12, ax + cell / 2 + 6, ay - 12]);
  }

  // log line
  ctx.setColor('#000000'); ctx.setFont(FONT.small);
  ctx.fillText(truncateText(ctx, b.log || '', W - PAD * 2), PAD, logY);

  // buttons
  var canCast = !b.castUsed && b.mana >= 6 && cur && cur.side === 0;
  var bw = Math.floor((W - PAD * 2 - GAP * 2) / 3);
  drawButton(ctx, env, 'Wait', PAD, barY, bw, 48, 'b_wait', { pressed: false });
  drawButton(ctx, env, 'Defend', PAD + bw + GAP, barY, bw, 48, 'b_defend');
  var castLabel = b.casting ? 'Cancel' : ('Bolt(6)');
  drawButton(ctx, env, castLabel, PAD + (bw + GAP) * 2, barY, bw, 48, 'b_cast', { filled: b.casting || canCast, ghost: !canCast && !b.casting });
}

// ── Game over ─────────────────────────────────────────────────────────
function drawOverScreen(ctx, env, s, W, H) {
  ctx.clear('#FFFFFF'); ctx.setColor('#000000');
  ctx.setFont(FONT.title);
  var msg = s.result === 'win' ? 'VICTORY!' : 'DEFEAT';
  centerText(ctx, msg, H / 2 - 60, W);
  ctx.setFont(FONT.body);
  var sub = s.result === 'win' ? 'The enemy keep is yours.' : 'Your hero has fallen.';
  centerText(ctx, sub, H / 2 - 20, W);
  var bw = 220, bx = (W - bw) / 2;
  drawButton(ctx, env, 'New Game', bx, H / 2 + 30, bw, 52, 'newgame', { filled: true });
}

// ═══════════════════════ INPUT ═════════════════════════════════════════

function mapInput(env, s) {
  var hit = env.input.hit;
  var key = env.input.key;
  if (hit === 'newgame' || key === 'n') { newGame(env); return claimed(); }
  if (hit === 'endday') { endDay(s); return claimed(); }
  if (hit === 'entertown') { s.recruitAt = 'home'; s.screen = 'town'; s.msg = ''; return claimed(); }
  if (hit && hit.indexOf('mc:') === 0) {
    var p = hit.split(':'); tryMove(s, parseInt(p[1], 10), parseInt(p[2], 10)); return claimed();
  }
  // arrow keys move too
  var dc = 0, dr = 0;
  if (key === 'ArrowUp') dr = -1; else if (key === 'ArrowDown') dr = 1;
  else if (key === 'ArrowLeft') dc = -1; else if (key === 'ArrowRight') dc = 1;
  if (dc || dr) { tryMove(s, s.hero.c + dc, s.hero.r + dr); return claimed(); }
  return false;
}

function townInput(env, s) {
  var hit = env.input.hit;
  if (hit === 'townback') {
    s.screen = 'map';
    if (s.recruitAt === 'den') { /* stepping done already */ }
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
  if (!cur || cur.side !== 0) return false; // not player's turn

  if (hit === 'b_wait') { playerWait(s); return claimed(); }
  if (hit === 'b_defend') { playerDefend(s); return claimed(); }
  if (hit === 'b_cast') {
    if (b.casting) { b.casting = false; b.log = 'Spell cancelled.'; }
    else if (!b.castUsed && b.mana >= 6) { b.casting = true; b.log = 'Choose a target for Bolt.'; }
    else b.log = (b.castUsed ? 'Already cast this round.' : 'Not enough mana.');
    return claimed();
  }
  if (hit && hit.indexOf('bc:') === 0) {
    var p = hit.split(':'); var c = parseInt(p[1], 10), r = parseInt(p[2], 10);
    var st = stackAt(b, c, r);
    if (b.casting) {
      if (st && st.side === 1) { castLightning(s, st); }
      else { b.log = 'Pick an enemy stack.'; }
      return claimed();
    }
    if (st && st.side === 1) { playerActAttack(s, st); return claimed(); }
    if (st && st === cur) { return claimed(); } // tapped self
    if (!st && reachableEmpty(b, cur, c, r)) { playerActMove(s, c, r); return claimed(); }
    b.log = 'Cannot go there.';
    return claimed();
  }
  return false;
}

module.exports = {
  name: 'app.paperheroes',

  init(env) {
    initState(env, { screen: null });
    if (!env.state.screen) newGame(env);
  },

  onInput(events, env) {
    var s = env.state;
    return eachInputEvent(env, events, function (env) {
      if (s.screen === 'battle') return battleInput(env, s);
      if (s.screen === 'town') return townInput(env, s);
      if (s.screen === 'over') {
        if (env.input.hit === 'newgame') { newGame(env); return claimed(); }
        return false;
      }
      return mapInput(env, s);
    });
  },

  render(ctx, env) {
    var s = env.state;
    var W = env.w, H = env.h;
    ctx.clear('#FFFFFF');
    ctx.setColor('#000000');
    if (s.screen === 'battle') drawBattleScreen(ctx, env, s, W, H);
    else if (s.screen === 'town') drawTownScreen(ctx, env, s, W, H);
    else if (s.screen === 'over') drawOverScreen(ctx, env, s, W, H);
    else drawMapScreen(ctx, env, s, W, H);
  }
};
