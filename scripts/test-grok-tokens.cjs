const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
// The Grok provider is optional. Model its descriptor without installing a CLI.
const grok = {sessionsDir:'/test/grok/sessions', bin:'/test/bin/grok'};
const agents = {
  descriptor: (_, id) => id === 'grok' ? grok : null,
  sessionsDir: (_, id) => id === 'grok' ? grok.sessionsDir : null
};
const dir = __dirname + '/../os/apps/tools/tokens@full/';
function load(file, deps) {
  const ctx = {clamp:(v,min,max)=>Math.max(min,Math.min(v,max)),module:{exports:{}}, require: name => deps[name]};
  vm.runInNewContext(fs.readFileSync(dir + file, 'utf8'), ctx);
  return ctx;
}
const P = load('_tokens_providers.js', {_agents:agents}).module.exports;
const app = load('index.js', {'./_tokens_providers.js':P});
const now = Date.now();
const env = {system:{platform:'android'}};
const {sessionsDir:root, bin} = agents.descriptor(env, 'grok');
const turn = {turnNumber:1, endedAt:new Date(now-1).toISOString(), totalTokens:101, inputTokens:90, outputTokens:11};
const dirs = {
  [root]: ['project'],
  [root+'/project']: ['one','fork','broken'],
};
env.fileExists = path => path === root || path === bin;
env.fs = {
  readDirStat(path) {
    if (dirs[path]) return dirs[path].map(name=>({name,isDir:true}));
    return path.startsWith(root+'/') ? [{name:'usage.json',mtime:now}] : [];
  },
  readHead(path) {
    if (!path.endsWith('/usage.json')) return null;
    if (path.includes('/broken/')) return '{';
    const turns = [turn, {...turn, endedAt:'2020-01-01T00:00:00Z'}];
    if (path.includes('/fork/')) turns.push({...turn,turnNumber:2,endedAt:new Date(now).toISOString()});
    return JSON.stringify({session:{totalTokens:999}, turns});
  }
};
const s = {providers:[{id:'manual',serviceId:'grok',auto:false,limit:2000,cycle:'week',manualUsed:10}]};
app.syncConnectedProviders(env,s,now);
app.syncConnectedProviders(env,s,now);
assert.equal(s.providers.length,2);
const local = s.providers.find(p=>p.usageOnly);
assert.equal(local.autoUsed,202);
assert.match(local.bucketDesc,/180 input · 22 output · 2 turns · Incomplete/);
assert.equal(app.pickUseNext(s,now).provider.id,'manual');
assert.equal(app.pickUseNext({providers:[local]},now),null);

const q = {cycle:'week', used:12, plan:'X Premium', at:Date.UTC(2026,11,29), reset:'January 2, 23:54'};
assert(app.applyGrokQuota(s,q,q.at));
assert(app.applyGrokQuota(s,q,q.at));
const plan = s.providers.filter(p=>p.id==='grok:plan');
assert.equal(plan.length,1);
assert.equal(plan[0].cycleEnd,Date.UTC(2027,0,2,23,54));
assert.equal(app.computeMetrics(plan[0],q.at).remPct,88);
assert(!app.applyGrokQuota(s,{...q,used:110},q.at));
assert(!app.applyGrokQuota(s,q,q.at+16*60000));
console.log('Grok Tokens checks passed');
