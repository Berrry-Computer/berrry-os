const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const context = vm.createContext({module:{exports:{}}, require:() => new Proxy({}, {get() { throw Error('Android API called'); }})});
vm.runInContext(fs.readFileSync('vibe/android/eink/minimal_phone/data/providers/calendar/index.js','utf8'),context);
const provider = context.module.exports, calls = [];
const env = {calendar:Object.fromEntries(['listCalendars','listEvents','addEvent','updateEvent','removeEvent'].map(method => [method,arg => {
  calls.push([method,arg]); return Promise.resolve(method === 'addEvent' ? 'event-id' : []);
}]))};
(async () => {
  await provider.listCalendars(env);
  await provider.listEvents(env,{start:0,end:86400000});
  const id = await provider.addEvent(env,{calId:'calendar-id',title:'Test',start:0,end:3600000});
  await provider.updateEvent(env,{id,title:'Renamed'});
  await provider.removeEvent(env,id);
  await provider.removeEvent(env,{eventId:id});
  assert.equal(calls[1][1].start,0);
  assert.equal(calls[2][1].calId,'calendar-id');
  assert.equal(calls[3][1].id,'event-id');
  assert.equal(calls[4][1],'event-id');
  assert.equal(calls[5][1].eventId,'event-id');
  assert.equal(provider.observeEvents(env,()=>{}),-1);
  provider.unobserve(env,-1);
  console.log('PASS: calendar native dispatch, epoch zero and opaque IDs');
})().catch(error => {console.error(error); process.exitCode=1;});
