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
