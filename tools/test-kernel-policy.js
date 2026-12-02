#!/usr/bin/env node
// Unit test of the kernel's step-2b policy (lib/_runtime.js (d)-(f)) with no
// engine at all: navigation queue + cap, instance registry + LRU victim,
// screen-leave, env.close, and the state-save debounce. The engines' own
// application of it is covered by hosts/kindle/nav-policy-test.sh (QuickJS)
// and the device checklist (Android).
//   node tools/test-kernel-policy.js
'use strict';
var fs = require('fs');
var path = require('path');
var vm = require('vm');

var src = fs.readFileSync(path.join(__dirname,
  '../vibe/android/eink/minimal_phone/lib/_runtime.js'), 'utf8');
function fresh() {
  var sandbox = {};
  vm.createContext(sandbox);
  vm.runInContext(src + '\n;this.__runtime = __runtime;', sandbox);
  return sandbox.__runtime;
}

var fails = 0;
function eq(label, got, want) {
  var g = JSON.stringify(got), w = JSON.stringify(want);
  if (g === w) console.log('ok    ' + label);
  else { console.log('FAIL  ' + label + ' got=' + g + ' want=' + w); fails++; }
}

// (d) navigation
var k = fresh();
eq('nothing pending', k.navNext(1), null);
k.navRequest('push', 'app.a@full()', '{}');
k.navRequest('pop');
k.navRequest('push', 'app.b@full()', '');
eq('pending counts every request', k.navPending(), 3);
var r = k.navNext(1);
eq('push at root ok', [r.op, r.spec, r.ok], ['push', 'app.a@full()', true]);
r = k.navNext(2);
eq('pop then applies in order', [r.op, r.ok], ['pop', true]);
r = k.navNext(1);
eq('push after pop', [r.spec, r.ok], ['app.b@full()', true]);
k.navRequest('push', 'app.c@full()');
eq('push at cap refused', k.navNext(8).why, 'full');
k.navRequest('push', 'app.c@full()');
eq('push one below cap ok', k.navNext(7).ok, true);
k.navRequest('pop'); k.navRequest('pop');
eq('pop at root refused', k.navNext(1).why, 'root');
eq('second pop at root also reported', k.navNext(1).why, 'root');
k.navRequest('push', '');
eq('empty push refused', k.navNext(1).why, 'empty');
k.navRequest('push', 'x'); k.navClear();
eq('navClear drops pending', k.navNext(1), null);
eq('bad op rejected', k.navRequest('jump', 'x'), false);

// (e) instances
k = fresh();
eq('new instance', k.instance('a', false, 1), 1);
eq('not inited yet stays new', k.instance('a', false, 2), 1);
k.instInited('a');
eq('alive after init', k.instance('a', false, 3), 0);
k.instance('svc', true, 4); k.instInited('svc');
k.instance('b', false, 5); k.instInited('b');
k.instance('a', false, 6);          // a is now more recent than b
eq('victim = least recently used', k.victim(''), 'b');
eq('victim skips protected', k.victim('b'), 'a');
eq('victim never a service', k.victim('a\nb'), '');
k.pin('b');
eq('victim never pinned', k.victim('a'), '');
k.instGone('b'); k.instance('b', false, 9);
eq('a pin outlives destroy + re-create', k.victim('a'), '');
k.instance('route|{}>child|{}', false, 7);
k.instance('route|{}', false, 8);
k.instGone('route|{}', true);
eq('scoped gone drops children', [k.instAlive('route|{}'), k.instAlive('route|{}>child|{}')], [false, false]);
eq('cover keeps', k.screenLeave('x', 'cover', true), false);
eq('pop keeps a singleton', k.screenLeave('x', 'pop', false), false);
eq('pop destroys a parameterized screen', k.screenLeave('x', 'pop', true), true);
eq('replace destroys', k.screenLeave('x', 'replace', false), true);
k.stateDirty('a', 10);
eq('close of alive instance', k.close('a'), true);
eq('close dropped the pending save', k.stateFlush('a'), false);
eq('close of unknown instance', k.close('nope'), false);

// (f) state saves
k = fresh();
eq('default debounce 2000', (function () {
  k.stateDirty('s', 1000);
  var early = k.stateDue(2999);
  var late = k.stateDue(3000);
  return [early, late];
})(), [[], ['s']]);
k.stateDirty('s', 0); k.stateDirty('s', 1900);
eq('clock starts at the FIRST change', k.stateDue(2000), ['s']);
eq('due clears', k.stateDue(99999), []);
k.stateDirty('s', 5);
eq('flush when dirty', k.stateFlush('s'), true);
eq('flush when clean', k.stateFlush('s'), false);
k.configure({ saveDebounceMs: 0 });
k.stateDirty('s', 7);
eq('one-shot (0ms) writes at once', k.stateDue(7), ['s']);
k.configure({ navMax: 3 });
k.navRequest('push', 'x');
eq('navMax configurable', k.navNext(3).why, 'full');

console.log(fails ? fails + ' FAILED' : 'kernel policy holds');
process.exit(fails ? 1 : 0);
