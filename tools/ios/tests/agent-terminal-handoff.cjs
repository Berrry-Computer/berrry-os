const fs=require('node:fs'),vm=require('node:vm'),assert=require('node:assert/strict');
let now=1000,raw='',shared={sessionTabs:{'fx:saved':2}},calls=[];
const c=vm.createContext({module:{exports:{}},require:()=>({}),Date:{now:()=>now},console,FONT:{small:16}});
vm.runInContext(fs.readFileSync('vibe/android/eink/minimal_phone/apps/system/terminal@full/index.js','utf8'),c);
c.frameTermAlive=()=>true;c.frameTermWrite=()=>{throw Error('structured handoff must not write shell input')};
const env={fs:{read:()=>raw,write:(p,v)=>raw=v},cacheShared(k,v){if(arguments.length>1)shared[k]=v;return shared[k]},termExecute:(argv,tab)=>{calls.push({argv:Array.from(argv),tab});return true},timer(){},log(){}};
const s={activeTab:0,tabCount:3};
function request(prompt){raw=JSON.stringify({provider:'fx',action:'resume',sessionId:'saved',prompt,ts:now});c.handleAgentHandoff(env,s,{});now+=10000;c.handleAgentHandoff(env,s,{})}
request('first continuation');request("second\n'quoted' $HOME");
assert.equal(calls.length,2);assert.deepEqual(calls.map(x=>x.tab),[2,2]);assert.deepEqual(calls[1].argv,['fx','ask','--resume-id','saved','--',"second\n'quoted' $HOME"]);assert.equal(s.pendingResumeCmd,null);
console.log('PASS: repeated saved Fx continuations execute on the existing tab with literal argv');
let accept=false;
env.termExecute=(argv,tab)=>{calls.push({argv:Array.from(argv),tab});return accept};
request('busy prompt');request('second busy prompt');
assert.equal(s.failedAgentLaunches.length,2);assert.equal(s.failedAgentLaunches[0].argv.at(-1),'busy prompt');
c.retryAgentLaunch(env,s,{});assert.equal(s.failedAgentLaunches.length,2,'failed retry retains both prompts');
accept=true;c.retryAgentLaunch(env,s,{});assert.equal(s.failedAgentLaunches.length,1);assert.equal(calls.at(-1).argv.at(-1),'busy prompt');
c.retryAgentLaunch(env,s,{});assert.equal(s.failedAgentLaunches.length,0);assert.equal(calls.at(-1).argv.at(-1),'second busy prompt');
console.log('PASS: busy launches retain prompts in order and only successful explicit retries remove them');
accept=false;request('discard this');request('keep this');
env.state=s;s.setupMode='done';env.input={hit:'agent_discard'};c.inputHasValue=()=>true;c.syncTabs=()=>s.activeTab;
assert.equal(c.handleTerminalInput(env,{}),true);assert.equal(s.failedAgentLaunches.length,1);assert.equal(s.failedAgentLaunches[0].argv.at(-1),'keep this');
accept=true;env.input={hit:'agent_retry'};assert.equal(c.handleTerminalInput(env,{}),true);assert.equal(s.failedAgentLaunches.length,0);assert.equal(calls.at(-1).argv.at(-1),'keep this');
console.log('PASS: actual Retry/Discard input actions affect only the oldest retained launch');
const sequences=[];
c.frameTermWrite=(frame,env,data,tab)=>sequences.push({data,tab});
for (const key of ['SelectLeft','SelectRight','SelectHome','SelectEnd','SelectUp','SelectDown']) {
 env.input={key};assert.equal(c.handleTerminalKeyInput(env,s,2,{}),true);
}
assert.deepEqual(sequences.map(x=>x.data),['\x1b[1;2D','\x1b[1;2C','\x1b[1;2H','\x1b[1;2F','\x1b[1;2A','\x1b[1;2B']);
assert.ok(sequences.every(x=>x.tab===2));
console.log('PASS: terminal Shift navigation sends modified escape sequences to the active tab');
