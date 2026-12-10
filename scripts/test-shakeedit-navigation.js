const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const scope = {
  module: { exports: {} }, require: () => ({}),
  claimed: () => ({ handled: true }),
  eachInputEvent: (env, events, fn) => fn(env, events[0]),
  fieldInput: () => ({ repaint: false })
};
vm.runInNewContext(fs.readFileSync('os/apps/system/shakeedit@full/index.js', 'utf8'), scope);
const app = scope.module.exports;
let exits = 0;
const env = { state: {}, input: {}, hideKeyboard() {}, back() { exits++; } };
const send = input => { env.input = input; return app.onInput([{ kind: 'tap' }], env); };
app.init(env);
assert.equal(env.state.step, 'confirm');
env.state.note = 'Keep this request\nand its second line';
send({ hit: 'marks' });
env.state.marks.push({ t: 'box', c: '' });
env.state.open = 0;
env.state.cdraft = 'Make this bigger';
send({ hit: 'next' });
assert.equal(env.state.step, 'confirm');
assert.equal(env.state.marks[0].c, 'Make this bigger');
assert.equal(env.state.open, null);
send({ hit: 'marks' });
send({ hit: 'request' });
assert.equal(env.state.step, 'confirm');
assert.equal(exits, 0);
assert.equal(env.state.note, 'Keep this request\nand its second line');
send({ hit: 'marks' });
env.state.open = 0;
env.state.cdraft = 'Updated comment';
assert.equal(send({ key: 'Back' }).handled, true);
assert.equal(env.state.step, 'mark');
assert.equal(env.state.marks[0].c, 'Updated comment');
assert.equal(send({ key: 'Back' }).handled, true);
assert.equal(env.state.step, 'confirm');
assert.equal(exits, 0);
send({ hit: 'cancel' });
assert.equal(exits, 1);
assert.equal(env.state.note, '');
assert.equal(env.state.marks.length, 0);
console.log('shakeedit navigation: PASS');

// Exercise the actual export path without launching an agent session.
let handoff, saved, contextFile;
scope.AGENTS.defaultProvider = () => 'codex';
scope.AGENTS.agentCwd = () => '/repo';
scope.AGENTS.handoff = (env, data) => { handoff = data; };
scope.VIBE_DATA = '/repo/vibe/data';
scope.VIBE_CODE = '/repo/os';
scope.VIBE_ROOT = '/repo/vibe';
scope.THEME = { bg: '#fff' };
Object.assign(env, {
  w: 2, h: 1, params: {
    spec: 'view.contact@full()', dir: '/repo/contact', sourceParams: { id: '42' },
    sourceNavigation: {
      active: { spec: 'view.contact@full()', params: { id: '42' } },
      stack: [{ spec: 'app.contacts@full()', params: { query: 'Ada' } }]
    }
  },
  fs: {
    writeBytes(path, bytes) { saved = { path, bytes }; return true; },
    write(path, text) { contextFile = { path, data: JSON.parse(text) }; return true; },
    readAbs() { return ''; }, readHead() { return ''; }, readDirStat() { return []; }
  },
  render() {}, log() {}, navigate() {}
});
const pixels = { width: 2, height: 1, data: new Uint8Array([255,255,255,255,0,0,0,255]) };
const ctx = { clear() {}, putImageData() {}, getImageData: () => pixels };
env.state.note = 'Make the contact details easier to read.\nKeep the phone number visible.';
send({ hit: 'edit' });
app.render(ctx, env);
assert.ok(handoff.prompt.startsWith('Make the contact details easier to read.\nKeep the phone number visible.\n\nEdit Contact (app: view.contact@full(); source: /repo/contact/).'));
assert.equal(handoff.prompt.split('Make the contact details easier to read.').length, 2);
assert.match(saved.path, /^shake\/.*\.png$/);
assert.match(handoff.prompt, /Screenshot: .*\.png \(2x1\); look at it first/);
assert.ok(!handoff.prompt.includes('I marked the screen'));
assert.deepEqual(Array.from(saved.bytes.slice(0, 8)), [137,80,78,71,13,10,26,10]);
assert.equal(contextFile.path, saved.path.replace(/\.png$/, '.json'));
assert.deepEqual(contextFile.data.navigation, env.params.sourceNavigation);
assert.deepEqual(contextFile.data.app.params, { id: '42' });
assert.equal(contextFile.data.screenshot, '/repo/vibe/data/' + saved.path);
assert.equal(contextFile.data.request, handoff.prompt.split('\n\n')[0]);
assert.ok(handoff.prompt.includes('Context: /repo/vibe/data/' + contextFile.path));

// Annotations still accompany the image and retain their description.
scope.drawMark = () => {};
env.state.marks = [{ t: 'box', x: 0, y: 0, w: 1, h: 1, c: 'Fix this' }];
send({ hit: 'edit' });
app.render(ctx, env);
assert.match(handoff.prompt, /with numbered marks/);
assert.match(handoff.prompt, /1 box x0 y0 1x1: Fix this/);
assert.equal(contextFile.data.annotations[0].c, 'Fix this');

for (const write of [() => false, () => { throw new Error('full'); }, null]) {
  env.fs.writeBytes = write;
  send({ hit: 'edit' });
  app.render(ctx, env);
  assert.match(handoff.prompt, /Screenshot could not be saved/);
  assert.ok(!handoff.prompt.includes('Screenshot:'));
  assert.equal(contextFile.data.screenshot, null);
}
console.log('shakeedit screenshot export: PASS');

for (const write of [() => false, () => { throw new Error('full'); }, null]) {
  env.fs.write = write;
  send({ hit: 'edit' });
  app.render(ctx, env);
  assert.match(handoff.prompt, /Context file could not be saved/);
  assert.ok(!handoff.prompt.includes('Context:'));
}

// The service passes the original stack, before navigating to the editor.
let onShake, opened;
const navigation = env.params.sourceNavigation;
const serviceScope = {
  module: { exports: {} }, VIBE_ROOT: '/repo/vibe',
  require: () => ({
    available: () => true, start: (env, cb) => { onShake = cb; },
    sourceDir: () => '/repo/contact'
  })
};
vm.runInNewContext(fs.readFileSync('os/services/shake/index.js', 'utf8'), serviceScope);
serviceScope.module.exports.init({
  fs: {
    readDirStat: () => [{ name: 'home.routes.json', mtime: 1 }],
    readAbs: () => JSON.stringify(navigation)
  },
  log() {}, navigate: (spec, params) => { opened = { spec, params }; }
});
onShake();
assert.equal(opened.spec, 'app.shakeedit@full()');
assert.deepEqual(JSON.parse(JSON.stringify(opened.params.sourceNavigation)), navigation);
assert.deepEqual(JSON.parse(JSON.stringify(opened.params.sourceParams)), { id: '42' });
console.log('shakeedit context export and route capture: PASS');
