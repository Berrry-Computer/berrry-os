#!/usr/bin/env node
// Playtest bot for Paper Heroes: plays whole games headlessly through the
// game's own functions and reports win rate, game length and how runs end.
// Balance tool, not shipped. The bot sees the whole map (no fog) but fights
// with the game's Auto battle, so results track real combat.
//
//   node scripts/paperheroes-bot.js [games=40] [size=medium] [rivals=1]
//
// Prints one line per difficulty: wins, median day of a win, losses by cause.
var Module = require('module'), fs = require('fs'), path = require('path');
var DIR = path.join(__dirname, '../vibe/android/eink/minimal_phone/apps/games/adventure/paperheroes@full');
var GAMES = +(process.argv[2] || 40), SIZE = process.argv[3] || 'medium', RIVALS = +(process.argv[4] || 1);
var CAUTION = +(process.env.BOT_CAUTION || 1.8); // attack only when this much stronger
var MAX_DAY = SIZE === "large" ? 210 : 140, TRACE = process.env.BOT_TRACE; // BOT_TRACE=1: log one game's fights

global.FONT = { small: 14, body: 18, title: 22 }; global.PAD = 20; global.GAP = 8; global.RULE = 2;
global.claimed = function () { return { handled: true }; };
function load() {
  var src = fs.readFileSync(path.join(DIR, 'index.js'), 'utf8') +
    '\nmodule.exports.__t = { newGameState: newGameState, tryMove: tryMove, endDay: endDay, autoBattle: autoBattle,' +
    ' chooseOpt: chooseOpt, recruit: recruit, recruitList: recruitList, build: build, heroHome: heroHome, openKeep: openKeep,' +
    ' hNeighbors: hNeighbors, terrainBlocked: terrainBlocked, objAt: objAt, isFighter: isFighter, idx: idx, inWorld: inWorld,' +
    ' armyHp: armyHp, CR: CR, BUILDS: BUILDS, SPELLS: SPELLS, reveal: reveal, availOf: availOf, joinGarrison: joinGarrison,' +
    ' g: function () { return [WCOLS, WROWS]; } };';
  var m = new Module('paperheroes'); m.require = function (p) { return p === './_art.js' ? {} : require(p); };
  m._compile(src, path.join(DIR, 'index.js'));
  return m.exports.__t;
}
var T = load();

// Rough fighting power: hp x average damage x attack bonus.
function power(army, att) {
  var p = 0;
  for (var i = 0; i < army.length; i++) { var C = T.CR[army[i].cid]; p += army[i].count * C.hp * (C.min + C.max) / 2 * (1 + 0.05 * (C.att + (att || 0))); }
  return p;
}
function value(s, o) {
  if (o._seenDay === s.day) return 0; // visited today: no ping-pong
  if (o.kind === 'gold' || o.kind === 'chest') return o.amt || 1000;
  if (o.kind === 'mine') return o.owner === 'you' ? 0 : 2500;
  if (o.kind === 'piece') return 3000;
  if (o.kind === 'shrine') return o.used ? 0 : 1200;
  if (o.kind === 'event') {
    if (o.ev === 'refugee') return o.avail ? 800 : 0;
    if (o.ev === 'fountain') return o.week === Math.floor((s.day - 1) / 7) ? 0 : 300;
    if (o.ev === 'merchant') return s.hero.arts.length < 6 && s.gold >= o.price + 1500 ? 1500 : 0;
    if (o.ev === 'village') return o.quest ? 0 : 400;
    return o.used ? 0 : 600;
  }
  if (o.kind === 'den') return 300;
  if (o.kind === 'town') return o.owner === 'you' ? 0 : 4000;
  if (o.kind === 'mon') return (o.reward && o.reward.gold || 300) + 500;
  if (o.kind === 'rival') return 2500;
  if (o.kind === 'enemy') return 20000;
  return 0;
}
// BFS over walkable land from the hero (fighters only as the last step).
function paths(s) {
  var W = T.g()[0], H = T.g()[1], prev = {}, dist = {}, q = [T.idx(s.hero.c, s.hero.r)];
  prev[q[0]] = -1; dist[q[0]] = 0;
  while (q.length) {
    var u = q.shift(), uc = u % W, ur = Math.floor(u / W);
    var oi = T.objAt(s, uc, ur);
    if (dist[u] > 0 && oi >= 0 && T.isFighter(s.objs[oi])) continue;
    var nb = T.hNeighbors(uc, ur);
    for (var k = 0; k < 6; k++) {
      var nc = nb[k][0], nr = nb[k][1];
      if (!T.inWorld(nc, nr) || T.terrainBlocked(s, nc, nr)) continue;
      var v = T.idx(nc, nr);
      if (prev[v] !== undefined) continue;
      prev[v] = u; dist[v] = dist[u] + 1; q.push(v);
    }
  }
  return { prev: prev, dist: dist };
}
function firstStep(P, from, to) {
  var p = to;
  while (P.prev[p] !== undefined && P.prev[p] !== from && P.prev[p] >= 0) p = P.prev[p];
  return P.prev[p] === from ? p : -1;
}
function atKeep(s) {
  // recruit everything affordable, best creatures first; one build a day
  T.openKeep(s);
  var order = ['tower', 'market', 'pens', 'roost'];
  for (var b = 0; b < order.length; b++) { var before = s.gold; T.build(s, order[b]); if (s.gold !== before) break; }
  s.recruitAt = 'home';
  var list = T.recruitList(s).slice().sort(function (a, c) { return T.CR[c.cid].tier - T.CR[a.cid].tier; });
  for (var i = 0; i < list.length; i++) T.recruit(s, list[i].cid, list[i].availKey, 9999);
  s.screen = 'map';
}
function play(diff, seed) {
  var s = { setup: { size: SIZE, diff: diff, rivals: RIVALS, win: 'keep' } };
  T.newGameState(s, seed);
  var steps = 0, homeTrips = 0;
  while (s.day <= MAX_DAY && steps < 80000) {
    steps++;
    if (s.screen === 'over') break;
    if (s.screen === 'battle') {
      var foes = TRACE && JSON.stringify(s.battle.stacks.filter(function (x) { return x.side === 1; }).map(function (x) { return [T.CR[x.cid].name, x.count]; }));
      var foeKind = s.battle.onWin && s.battle.onWin.removeObj >= 0 && s.objs[s.battle.onWin.removeObj] ? s.objs[s.battle.onWin.removeObj].kind : (s.battle.onWin && s.battle.onWin.winGame ? 'enemy' : 'event');
      if (s.battle.log === 'The rival hero attacks you!') foeKind = 'rival-ambush';
      s._lastFoe = foeKind + '@d' + s.day;
      T.autoBattle(s);
      if (TRACE) console.log('  d' + s.day, 'vs', foes, '->', s.screen, (s.msg || '').slice(0, 70), 'army', JSON.stringify(s.army.map(function (a) { return [T.CR[a.cid].name, a.count]; })));
      continue;
    }
    if (s.pending) { T.chooseOpt(s, 0); continue; }
    if (s.screen !== 'map') { s.screen = 'map'; continue; }
    if (T.heroHome(s) && !s._recruitedToday) { atKeep(s); s._recruitedToday = true; s._lastHome = s.day; }
    if (TRACE && s._td !== s.day) { s._td = s.day; console.log('d' + s.day, 'gold', s.gold, 'power', Math.round(power(s.army, s.hero.att)), 'at', s.hero.c + ',' + s.hero.r, 'home', s.home.c + ',' + s.home.r, 'mp', s.hero.mp); }
    if (s.hero.mp <= 0) { T.endDay(s); s._recruitedToday = false; continue; }
    var P = paths(s), from = T.idx(s.hero.c, s.hero.r), myP = power(s.army, s.hero.att), best = -1, bestScore = 0;
    for (var i = 0; i < s.objs.length; i++) {
      var o = s.objs[i], v = T.idx(o.c, o.r), d = P.dist[v];
      if (d == null || d === 0) continue;
      var val = value(s, o);
      if (!val) continue;
      if (T.isFighter(o) && myP < power(o.army || []) * CAUTION) continue;
      var sc = val / (d + 2);
      if (sc > bestScore) { bestScore = sc; best = v; }
    }
    var home = T.idx(s.home.c, s.home.r), ready = 0;
    for (var ak in s.townAvail) ready += s.townAvail[ak] * T.CR[+ak].cost;
    if (!T.heroHome(s) && P.dist[home] != null && s.gold >= 1500 && ready >= 1000 && s.day - (s._lastHome || -99) >= 7) {
      var hs = Math.min(s.gold, ready) / 2 / (P.dist[home] + 2);
      if (hs > bestScore) { bestScore = hs; best = home; }
    }
    // nothing worth it: go home and recruit, or wait a day
    if (best < 0 || (s.gold > 3000 && !T.heroHome(s) && bestScore < 40)) {
      if (!T.heroHome(s) && P.dist[home] != null) best = home; else { T.endDay(s); s._recruitedToday = false; continue; }
    }
    var st = firstStep(P, from, best);
    if (st < 0) { T.endDay(s); s._recruitedToday = false; continue; }
    var W = T.g()[0], beforeMp = s.hero.mp;
    T.tryMove(s, st % W, Math.floor(st / W));
    var here = T.objAt(s, s.hero.c, s.hero.r);
    if (here >= 0) s.objs[here]._seenDay = s.day;
    if (s.screen === 'town') s.screen = 'map';
    if (s.hero.mp === beforeMp && s.screen === 'map' && !s.pending) { T.endDay(s); s._recruitedToday = false; }
  }
  var why = s.result === 'win' ? 'win' : s.screen === 'over' ? 'killed' : 'timeout';
  return { why: why, day: s.day, level: s.hero.level, foe: s._lastFoe };
}
if (TRACE) { console.log(play(process.argv[5] || 'easy', 1000)); process.exit(0); }
var out = {};
['easy', 'normal', 'hard'].forEach(function (diff) {
  var wins = [], causes = { killed: 0, timeout: 0 }, lv = 0;
  for (var g = 0; g < GAMES; g++) {
    var r = play(diff, 1000 + g * 37);
    lv += r.level;
    if (r.why === 'win') wins.push(r.day); else { causes[r.why]++; if (r.why === 'killed') { var fk = r.foe.split('@')[0]; causes[fk] = (causes[fk] || 0) + 1; } }
  }
  wins.sort(function (a, b) { return a - b; });
  out[diff] = { winPct: Math.round(100 * wins.length / GAMES), medianWinDay: wins.length ? wins[Math.floor(wins.length / 2)] : null, killed: causes.killed, timeout: causes.timeout, avgLevel: +(lv / GAMES).toFixed(1) };
  console.log(diff.padEnd(7), 'win', String(out[diff].winPct).padStart(3) + '%', ' median win day', String(out[diff].medianWinDay).padStart(4),
              ' killed', causes.killed, ' timeout', causes.timeout, ' avg level', out[diff].avgLevel,
              ' killed by', JSON.stringify(Object.keys(causes).filter(function (k) { return k !== 'killed' && k !== 'timeout'; }).reduce(function (o, k) { o[k] = causes[k]; return o; }, {})));
});
if (process.env.BOT_JSON) fs.writeFileSync(process.env.BOT_JSON, JSON.stringify(out));
