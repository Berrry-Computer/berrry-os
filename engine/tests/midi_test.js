// engine/tests/midi_test.js -- checks for env.midi, evaluated by
// engine/tests/midi_test.c (scripts/test-midi.sh). Globals: env, SF2, log,
// fail, nowMs.
var BLOCK = 882, RATE = 44100;

function check(cond, what) { if (!cond) fail(what); }

function stats(buf) {
  var sum = 0, peak = 0, bad = 0;
  for (var i = 0; i < buf.length; i++) {
    var v = buf[i];
    if (v !== v || v === Infinity || v === -Infinity) { bad++; continue; }
    sum += v * v;
    if (Math.abs(v) > peak) peak = Math.abs(v);
  }
  return { rms: Math.sqrt(sum / buf.length), peak: peak, bad: bad };
}
function db(x) { return x > 0 ? (20 * Math.log10(x)).toFixed(1) : '-inf'; }

// Render `seconds` the way the mixer does: one accumulator per 882-frame
// block, render() adds into it, possibly split at an event offset.
function renderSecs(id, seconds, split) {
  var blocks = Math.round(seconds * RATE / BLOCK), all = new Float32Array(blocks * BLOCK);
  var acc = new Float32Array(BLOCK), active = 0;
  for (var b = 0; b < blocks; b++) {
    acc.fill(0);
    if (split) { env.midi.render(id, acc, 0, 300); active = env.midi.render(id, acc, 300, BLOCK - 300); }
    else active = env.midi.render(id, acc, 0, BLOCK);
    all.set(acc, b * BLOCK);
  }
  return { buf: all, active: active };
}

// ---- API surface + bad input -------------------------------------------
check(typeof env.midi === 'object', 'env.midi missing');
check(env.midi.load('/nonexistent/x.sf2') === 0, 'load of a missing file returned an id');
check(env.midi.error().length > 0, 'no error after failed load');
log('error() after bad load:', env.midi.error());

var t0 = nowMs();
var id = env.midi.load(SF2);
log('load', SF2, '->', id, (nowMs() - t0).toFixed(1) + ' ms');
check(id > 0, 'load failed: ' + env.midi.error());
check(env.midi.error() === '', 'error not cleared after good load');
var t1 = nowMs(), id2 = env.midi.load(SF2);
log('second load (cached bank) ->', id2, (nowMs() - t1).toFixed(2) + ' ms');
check(id2 > 0 && id2 !== id, 'second synth on the same bank');

// ---- silence, then notes + a drum hit ----------------------------------
var r = renderSecs(id, 0.1);
check(stats(r.buf).peak === 0 && r.active === 0, 'idle synth not silent');
// out is an accumulator: render must ADD, not overwrite.
var pre = new Float32Array(BLOCK).fill(0.25);
env.midi.render(id, pre, 0, BLOCK);
check(pre[0] === 0.25 && pre[BLOCK - 1] === 0.25, 'idle render touched the accumulator');

env.midi.send(id, 0xC0, 0, 0);           // piano
env.midi.send(id, 0x90, 60, 100);
env.midi.send(id, 0x90, 64, 100);
env.midi.send(id, 0x90, 67, 100);
env.midi.send(id, 0x99, 36, 120);        // kick on channel 10
env.midi.send(id, 0x99, 38, 110);        // snare
r = renderSecs(id, 1.0, true);
var s = stats(r.buf);
log('chord + drums 1 s: rms', s.rms.toFixed(4), '(' + db(s.rms) + ' dBFS) peak', s.peak.toFixed(3),
    '(' + db(s.peak) + ' dBFS) NaN/Inf', s.bad, 'active', r.active);
check(s.bad === 0, 'NaN/Inf in output');
check(s.rms > 0.01, 'output too quiet: rms ' + s.rms);
check(s.peak < 1.0, 'clipping at default gain');

// accumulate on top of existing content
var acc = new Float32Array(BLOCK).fill(0.5), ref = new Float32Array(BLOCK);
var idA = env.midi.load(SF2), idB = env.midi.load(SF2);
[idA, idB].forEach(function (k) { env.midi.send(k, 0x90, 72, 100); });
env.midi.render(idA, acc, 0, BLOCK);
env.midi.render(idB, ref, 0, BLOCK);
var maxd = 0;
for (var i = 0; i < BLOCK; i++) maxd = Math.max(maxd, Math.abs(acc[i] - 0.5 - ref[i]));
check(maxd < 1e-6, 'render does not add into out (diff ' + maxd + ')');
// offset/frames bounds: past the end is clipped, not written out of range
var small = new Float32Array(100);
env.midi.render(idA, small, 90, 882);
env.midi.render(idA, small, 500, 10);
env.midi.close(idA); env.midi.close(idB);

// ---- drums alone (channel 10 is the kit) -------------------------------
env.midi.reset(id);
renderSecs(id, 0.05);
env.midi.send(id, 0x99, 42, 120);         // closed hi-hat
r = renderSecs(id, 0.3);
s = stats(r.buf);
log('hi-hat alone: rms', s.rms.toFixed(4), 'peak', s.peak.toFixed(3));
check(s.rms > 0.002, 'drum channel silent');

// ---- reset() silences; gain() scales mid-note --------------------------
env.midi.send(id, 0x90, 60, 100);
renderSecs(id, 0.05);
env.midi.reset(id);
r = renderSecs(id, 0.2);
s = stats(r.buf.subarray(BLOCK * 3));
log('after reset(): peak', s.peak.toExponential(2), 'active', r.active);
check(s.peak < 1e-3 && r.active === 0, 'reset did not silence');

// A twin synth playing the same note in lockstep is the reference: the
// strings' slow attack would otherwise swamp the ratio.
var twin = env.midi.load(SF2);
function both(fn) { fn(id); fn(twin); }
function ratio(secs) {
  var x = renderSecs(id, secs).buf, y = renderSecs(twin, secs).buf;
  return stats(x).rms / stats(y).rms;
}
both(function (k) { env.midi.send(k, 0xC0, 48, 0); env.midi.send(k, 0x90, 60, 100); });
check(Math.abs(ratio(0.2) - 1) < 1e-6, 'twin synths differ');
env.midi.gain(id, 0.5);
var g5 = ratio(0.1);
env.midi.gain(id, 1);
log('gain 0.5 mid-note: rms ratio', g5.toFixed(4));
check(Math.abs(g5 - 0.5) < 1e-3, 'gain() did not scale a sounding note');
check(env.midi.sysex(id, new Uint8Array([0xF0, 0x7F, 0x7F, 0x04, 0x01, 0x00, 0x20, 0xF7])) === 1,
      'master volume not recognised');
var mv = ratio(0.1);
log('master volume 0x20<<7 (0.25): rms ratio', mv.toFixed(4));
check(Math.abs(mv - 4096 / 16383) < 1e-3, 'master volume not applied');
env.midi.close(twin);
check(env.midi.sysex(id, new Uint8Array([0xF0, 0x43, 0x10, 0x4C, 0x01, 0x02, 0x03, 0xF7])) === 0,
      'unknown sysex accepted');
check(env.midi.sysex(id, new Uint8Array([0xF0, 0x7E, 0x7F, 0x09, 0x01, 0xF7])) === 1, 'GM reset not recognised');
check(env.midi.sysex(id, new Uint8Array([0xF0, 0x41, 0x10, 0x42, 0x12, 0x40, 0x00, 0x7F, 0x00, 0x41, 0xF7])) === 1,
      'GS reset not recognised');
check(env.midi.sysex(id, new Uint8Array([0xF0, 0x43, 0x10, 0x4C, 0x00, 0x00, 0x7E, 0x00, 0xF7])) === 1,
      'XG reset not recognised');
renderSecs(id, 0.3);
env.midi.send(id, 0x99, 38, 110);          // drums still on ch 10 after reset
s = stats(renderSecs(id, 0.3).buf);
check(s.rms > 0.002, 'drums lost after GM reset');
// CC 7/10/11/64/121/123, bend, pressure: accepted without throwing
[[0xB0, 7, 90], [0xB0, 10, 20], [0xB0, 11, 100], [0xB0, 64, 127], [0xE0, 0, 96], [0xD0, 64, 0],
 [0xB0, 64, 0], [0xB0, 123, 0], [0xB0, 121, 0], [0xB0, 120, 0]].forEach(function (m) {
  env.midi.send(id, m[0], m[1], m[2]);
});

// ---- default level: a GM arrangement at gain 1 -------------------------
env.midi.reset(id);
renderSecs(id, 0.2);
var parts = [[0, 0, [60, 64, 67]], [1, 33, [36]], [2, 48, [55, 60, 64, 67]], [3, 61, [72]],
             [4, 25, [52, 59]], [5, 73, [79]], [6, 81, [84]]];
parts.forEach(function (p) {
  env.midi.send(id, 0xC0 | p[0], p[1], 0);
  p[2].forEach(function (k) { env.midi.send(id, 0x90 | p[0], k, 96); });
});
[36, 38, 42, 49].forEach(function (k) { env.midi.send(id, 0x99, k, 110); });
r = renderSecs(id, 1.0);
s = stats(r.buf);
log('GM arrangement (7 parts + kit, CC7 100, vel 96) at gain 1: rms', s.rms.toFixed(4),
    '(' + db(s.rms) + ' dBFS) peak', s.peak.toFixed(3), '(' + db(s.peak) + ' dBFS) voices', r.active);
check(s.peak < 1.0, 'arrangement clips at the default level');

// ---- perf: 16 voices, then the 64-voice cap, 1 s each ------------------
function perf(program, wantVoices) {
  env.midi.reset(id);
  renderSecs(id, 0.2);
  env.midi.send(id, 0xC0, program, 0);
  var blk = new Float32Array(BLOCK), k = 0;
  while (k < 64 && env.midi.render(id, blk, 0, 1) < wantVoices) env.midi.send(id, 0x90, 36 + k++, 100);
  var voices = 0, nb = 50, t = nowMs();
  for (var j = 0; j < nb; j++) voices = env.midi.render(id, blk, 0, BLOCK);
  var el = nowMs() - t;
  log('perf: program ' + program + ', ' + k + ' notes, ' + voices + ' voices at the end: 1 s (' + nb +
      ' blocks) in ' + el.toFixed(2) + ' ms = ' + (el / nb).toFixed(3) + ' ms/block (' +
      (el / 10).toFixed(2) + '% of real time)');
}
perf(48, 16);   // strings, sustained
perf(48, 64);
// ---- parseFile ---------------------------------------------------------
function vlq(n) {
  var out = [n & 0x7F];
  while ((n >>= 7)) out.unshift((n & 0x7F) | 0x80);
  return out;
}
function track(evs) {   // evs: [deltaTicks, bytes...]
  var body = [];
  evs.forEach(function (e) { body = body.concat(vlq(e[0]), e.slice(1)); });
  body = body.concat([0, 0xFF, 0x2F, 0]);
  return [0x4D, 0x54, 0x72, 0x6B, (body.length >>> 24) & 255, (body.length >>> 16) & 255,
          (body.length >>> 8) & 255, body.length & 255].concat(body);
}
// format 1, 96 ticks/quarter. Track 0: 120 bpm, at tick 192 -> 240 bpm.
// Track 1: program, notes, sysex + text (dropped), a bend, running status.
var tr0 = track([[0, 0xFF, 0x51, 3, 0x07, 0xA1, 0x20], [192, 0xFF, 0x51, 3, 0x03, 0xD0, 0x90]]);
var tr1 = track([[0, 0xC1, 5], [0, 0x91, 60, 100], [96, 0x81, 60, 0], [0, 0xF0, 3, 0x7E, 0x09, 0xF7],
                 [0, 0xFF, 0x01, 2, 0x68, 0x69],
                 [96, 0x91, 62, 90], [0, 0xE1, 0x00, 0x50], [96, 0x91, 62, 0], [0, 64, 80],
                 [96, 0xB1, 7, 99]]);
var hdr = [0x4D, 0x54, 0x68, 0x64, 0, 0, 0, 6, 0, 1, 0, 2, 0, 96];
var smf = new Uint8Array(hdr.concat(tr0, tr1));
var want = [[0, 0xC1, 5, 0], [0, 0x91, 60, 100], [500, 0x81, 60, 0], [1000, 0x91, 62, 90],
            [1000, 0xE1, 0x00, 0x50], [1250, 0x91, 62, 0], [1250, 0x91, 64, 80], [1500, 0xB1, 7, 99]];
function checkParse(p, label) {
  check(p && p.ms instanceof Float64Array && p.msg instanceof Uint32Array, label + ': bad result shape');
  if (!p) return;
  var got = [];
  for (var i = 0; i < p.ms.length; i++)
    got.push([p.ms[i], p.msg[i] & 0xFF, (p.msg[i] >> 8) & 0xFF, (p.msg[i] >> 16) & 0xFF]);
  log(label + ':', JSON.stringify(got), 'lengthMs', p.lengthMs);
  check(JSON.stringify(got) === JSON.stringify(want), label + ': want ' + JSON.stringify(want));
  check(p.lengthMs >= 1500, label + ': lengthMs ' + p.lengthMs);
}
checkParse(env.midi.parseFile(smf), 'SMF');
var riffLen = 4 + 8 + smf.length;
var rmi = new Uint8Array(12 + 8 + smf.length + (smf.length & 1));
rmi.set([0x52, 0x49, 0x46, 0x46, riffLen & 255, (riffLen >> 8) & 255, (riffLen >> 16) & 255, 0,
         0x52, 0x4D, 0x49, 0x44, 0x64, 0x61, 0x74, 0x61,
         smf.length & 255, (smf.length >> 8) & 255, 0, 0]);
rmi.set(smf, 20);
checkParse(env.midi.parseFile(rmi), 'RMID');
check(env.midi.parseFile(new Uint8Array([1, 2, 3, 4])) === null, 'garbage parsed');
check(env.midi.parseFile(new Uint8Array(0)) === null, 'empty parsed');

env.midi.close(id);
env.midi.close(id2);
check(env.midi.render(id, new Float32Array(BLOCK), 0, BLOCK) === 0, 'render after close');
env.midi.send(id, 0x90, 60, 100);   // closed id: ignored
