const assert = require('node:assert/strict'), fs = require('node:fs'), vm = require('node:vm');
let writes = 0, complete, fail, backs = 0;
const provider = {addEvent:()=>{writes++;return new Promise((resolve,reject)=>{complete=resolve;fail=reject;});},
  listCalendars:()=>{throw Error('permission denied');}};
const context = vm.createContext({module:{exports:{}},require:name=>name==='./calendar'?provider:{}});
vm.runInContext(fs.readFileSync('vibe/android/eink/minimal_phone/apps/productivity/eventedit@full/index.js','utf8'),context);
const shared = {};
const env = {state:{},system:{time:new Date()},calendar:{timezone:()=> 'UTC'},
  cacheShared:(key,value)=>value===undefined?shared[key]:(shared[key]=value),
  back:()=>backs++,hideKeyboard(){},timer(){},cancelTimers(){}};
const widget = context.module.exports;
function prepare() { widget.init(env); env.state.title='Test'; context._cals=[{id:'cal',writable:true,tz:'UTC'}]; }
const settle = ()=>new Promise(resolve=>setImmediate(resolve));
(async()=>{
  prepare(); context.save(env); context.save(env); await settle();
  assert.equal(writes,1,'Repeated Save must not submit twice');
  fail('save unavailable'); await settle();
  assert.equal(context._saving,false); assert.equal(backs,0);
  context.save(env); await settle(); assert.equal(writes,2);
  complete('id'); await settle(); assert.equal(backs,1);
  assert.equal(shared.calDirty,true);
  prepare(); context.save(env); await settle();
  const oldComplete = complete;
  widget.destroy(env); prepare(); env.state.title='New draft';
  oldComplete('old-id'); await settle();
  assert.equal(backs,1,'Old save must not close the new editor');
  assert.equal(env.state.title,'New draft');
  context._cals=[]; context.loadCals(env); await settle();
  assert.equal(context._loading,false); assert.match(context._err,/permission denied/);
  context.loadCals(env); assert.equal(context._loading,false,'Failed calendar load waits for explicit retry');
  console.log('PASS: save deduplication, failure retry, closed-editor isolation, calendar load failure');
})().catch(error=>{console.error(error);process.exitCode=1;});
