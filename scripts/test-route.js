#!/usr/bin/env node
// Tests lib/_route.js (map directions) against saved Valhalla replies for one
// SF trip, Union Square -> The Chapel, walk / bike / car
// (app/testbed/fixtures/route/sf-*.json). No network, no device.
//   node scripts/test-route.js         # -v prints the merged steps
'use strict';
var fs = require('fs');
var path = require('path');
var root = path.join(__dirname, '..');
var R = require(path.join(root, 'vibe/android/eink/minimal_phone/lib/_route.js'));
var verbose = process.argv.indexOf('-v') >= 0;

var failed = 0, passed = 0;
function ok(cond, msg) {
  if (cond) passed++; else { failed++; console.log('FAIL ' + msg); }
}
function fixture(mode) {
  return JSON.parse(fs.readFileSync(path.join(root, 'app/testbed/fixtures/route/sf-' + mode + '.json'), 'utf8'));
}

var FROM = { lat: 37.788, lon: -122.4075 }, TO = { lat: 37.7605, lon: -122.4213 };

R.MODES.forEach(function (mode) {
  var json = fixture(mode), r = R.parse(json, mode);
  var raw = json.trip.legs[0].maneuvers.length, n = r.line.length / 2;
  if (verbose) {
    console.log(mode + ': ' + raw + ' maneuvers -> ' + r.steps.length + ' steps, ' + R.fmtTime(r.time) + ', ' + R.fmtDist(r.dist));
    r.steps.forEach(function (s) { console.log('  ' + s.turn + '\t' + s.verb + ' ' + s.street + '\t' + R.fmtDist(s.dist)); });
  }
  ok(R.metres(r.line[0], r.line[1], FROM.lat, FROM.lon) < 60, mode + ': line starts at the origin');
  ok(R.metres(r.line[2 * n - 2], r.line[2 * n - 1], TO.lat, TO.lon) < 60, mode + ': line ends at the destination');
  ok(Math.abs(r.cum[n - 1] - r.dist) / r.dist < 0.03, mode + ': line length ' + Math.round(r.cum[n - 1]) + ' ~ summary ' + Math.round(r.dist));
  ok(r.steps[0].turn === 'start' && r.steps[r.steps.length - 1].turn === 'arrive', mode + ': start .. arrive');
  ok(r.steps.length <= 10 && r.steps.length < raw, mode + ': merged ' + raw + ' -> ' + r.steps.length);
  var sum = r.steps.reduce(function (a, s) { return a + s.dist; }, 0);
  ok(Math.abs(sum - r.dist) < 5, mode + ': step distances add up (' + Math.round(sum) + ' vs ' + Math.round(r.dist) + ')');
  for (var i = 1; i < r.steps.length; i++) {
    ok(r.steps[i].along >= r.steps[i - 1].along, mode + ': steps in order at ' + i);
    if (r.steps[i].turn !== 'arrive' && r.steps[i].turn !== 'roundabout') {
      ok(r.steps[i].street || r.steps[i].dist >= 150, mode + ': step ' + i + ' named or long');
    }
  }
  // No two steps in a row on the same street that only carry on.
  for (var j = 1; j < r.steps.length; j++) {
    var a = r.steps[j - 1], b = r.steps[j];
    ok(!(b.street && a.street === b.street && b.turn === 'straight'), mode + ': no repeated "continue" at ' + j);
  }
});

// Walk: the clean version is Powell -> Market -> Valencia.
var walk = R.parse(fixture('walk'), 'walk');
var names = walk.steps.map(function (s) { return s.street; }).filter(Boolean).join(' > ');
ok(/Powell St > Market St > Valencia St/.test(names), 'walk: street sequence (' + names + ')');
ok(walk.steps[0].verb.indexOf('Head ') === 0, 'walk: start says Head <dir>');

// snap: on a vertex, then 40 m east of it.
var v = 40, la = walk.line[2 * v], lo = walk.line[2 * v + 1];
var s0 = R.snap(walk, la, lo);
ok(s0.off < 1 && Math.abs(s0.along - walk.cum[v]) < 1, 'snap: on the line (off ' + s0.off.toFixed(1) + ')');
var east = lo + 40 / (111320 * Math.cos(la * Math.PI / 180));
var s1 = R.snap(walk, la, east);
ok(s1.off > 5 && s1.off <= 41, 'snap: 40 m east is off by ' + s1.off.toFixed(1));

// nextStep: the start counts as behind you; just past a turn, the next one.
ok(R.nextStep(walk, 0) === 1, 'nextStep at 0 -> 1');
ok(R.nextStep(walk, walk.steps[2].along + 10) === 3, 'nextStep just past step 2 -> 3');
ok(R.nextStep(walk, walk.dist + 50) === walk.steps.length - 1, 'nextStep past the end -> arrive');

// Ramps and exits read as such, not as two 'Bear right's; an unnamed keep
// right after an exit folds into it.
var fw = R.merge([
  { type: 1, street_names: ['University Avenue'], length: 2.2, begin_shape_index: 0, instruction: 'Drive west on University Avenue.' },
  { type: 18, street_names: ['I 80 East'], length: 2.1, begin_shape_index: 5, instruction: 'Take the I 80 East ramp toward Richmond/Sacramento.' },
  { type: 20, length: 0.5, begin_shape_index: 9, instruction: 'Take exit 69 toward Kidwell Road.' },
  { type: 23, length: 0.2, begin_shape_index: 11, instruction: 'Keep right toward Kidwell Road.' },
  { type: 15, street_names: ['Kidwell Road'], length: 0.4, begin_shape_index: 12, instruction: 'Turn left onto Kidwell Road.' },
  { type: 4, length: 0, begin_shape_index: 14, instruction: 'You have arrived.' }
]);
var fwText = fw.map(function (s) { return (s.verb + ' ' + s.street).trim(); });
ok(fwText[1] === 'Take ramp onto I 80 East' && fwText[2] === 'Take exit 69 toward Kidwell Rd' &&
   fwText[3] === 'Turn left onto Kidwell Rd' && fw.length === 5, 'ramp/exit wording: ' + fwText.join(' | '));

// pointAt / bearing: halfway along a leg lies on it; Powell runs ~south.
var pa = R.pointAt(walk, walk.steps[1].along + 50), sp = R.snap(walk, pa.lat, pa.lon);
ok(sp.off < 0.5 && Math.abs(sp.along - (walk.steps[1].along + 50)) < 0.5, 'pointAt lies on the line');
var b = R.bearing(R.pointAt(walk, walk.steps[1].along + 20), R.pointAt(walk, walk.steps[1].along + 120));
ok(Math.abs(Math.abs(b) - Math.PI) < 0.35, 'Powell St heads south (' + (b * 180 / Math.PI).toFixed(0) + ' deg)');

ok(R.fmtDist(183) === '0.1 mi' && R.fmtDist(1698) === '1.1 mi' && R.fmtDist(42) === '150 ft' &&
   R.fmtDist(120) === '400 ft' && R.fmtDist(20000) === '12 mi', 'fmtDist (US): ' + [R.fmtDist(183), R.fmtDist(1698), R.fmtDist(42), R.fmtDist(120), R.fmtDist(20000)]);
R.setUnits('metric');
ok(R.fmtDist(183) === '180 m' && R.fmtDist(1698) === '1.7 km' && R.fmtDist(42) === '40 m', 'fmtDist (metric)');
R.setUnits('imperial');
ok(R.fmtTime(2940) === '49 min' && R.fmtTime(3900) === '1 h 05', 'fmtTime');

// route(): one request for two callers, written to disk, then served from memory.
var calls = 0, files = {}, pending = [];
var env = {
  http: function (url, opts, cb) { calls++; pending.push(function () { cb({ status: 200, json: fixture('walk') }); }); },
  fs: { read: function (p) { return files[p] || null; }, write: function (p, d) { files[p] = d; return true; } }
};
var got = [];
R.route(env, FROM, TO, 'walk', function (e, r) { got.push(e || r.steps.length); });
R.route(env, FROM, TO, 'walk', function (e, r) { got.push(e || r.steps.length); });
pending.forEach(function (f) { f(); });
ok(calls === 1 && got.length === 2 && got[0] === walk.steps.length, 'route: shared in-flight fetch');
var k = 'routes/' + R.key(FROM, TO, 'walk') + '.json';
ok(!!files[k] && files[k].length < 8000, 'route: slim disk copy (' + (files[k] || '').length + ' bytes)');
var back = R.parse(JSON.parse(files[k]), 'walk');
ok(back.steps.length === walk.steps.length && back.line.length === walk.line.length, 'route: disk copy parses the same');

// The disk cache keeps the newest 50 files.
var many = {}, t0 = 1000;
for (var q = 0; q < 55; q++) many['routes/old' + q + '.json'] = { mtime: t0 + q };
var env2 = {
  http: function (url, opts, cb) { cb({ status: 200, json: fixture('walk') }); },
  fs: {
    read: function () { return null; },
    write: function (p) { many[p] = { mtime: 1e9 }; return true; },
    readDirStat: function () { return Object.keys(many).map(function (k) { return { name: k.slice(7), mtime: many[k].mtime, isDir: false }; }); },
    unlink: function (p) { delete many[p]; return true; }
  }
};
R.route(env2, { lat: 37.7, lon: -122.4 }, TO, 'walk', function () {});
ok(Object.keys(many).length === 50 && many['routes/old54.json'] && !many['routes/old0.json'],
   'cache keeps the newest 50 (' + Object.keys(many).length + ')');

console.log((failed ? 'FAILED ' : 'ok ') + passed + ' passed, ' + failed + ' failed');
process.exit(failed ? 1 : 0);
