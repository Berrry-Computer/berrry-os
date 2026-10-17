const assert = require('node:assert/strict');
const vm = require('node:vm');
const fs = require('node:fs');
const context = vm.createContext({module:{exports:{}}, require:() => { return new Proxy({}, {get() { throw Error('Android provider called'); }}); }});
vm.runInContext(fs.readFileSync('vibe/android/eink/minimal_phone/data/providers/contacts/index.js', 'utf8'), context);
const provider = context.module.exports;
const calls = [];
const env = {contacts:Object.fromEntries(['list', 'getByPhone', 'add', 'remove'].map(method => [method, arg => {
  calls.push([method, arg]); return Promise.resolve(method === 'add' ? 'ios-contact-id' : []);
}]))};
(async () => {
  await provider.list(env, {search:'Alice'});
  await provider.getByPhone(env, '+15550100');
  const id = await provider.add(env, {name:'Test'});
  assert.equal(id, 'ios-contact-id');
  await provider.remove(env, id);
  await provider.remove(env, {rawId:id});
  assert.equal(calls[0][1].search, 'Alice');
  assert.equal(calls[1][1], '+15550100');
  assert.equal(calls[3][1], id);
  assert.equal(calls[4][1].rawId, id);
  await assert.rejects(provider.add(env, {}));
  console.log('PASS: contacts native dispatch, string identifiers, empty-add rejection');
})().catch(error => { console.error(error); process.exitCode = 1; });
