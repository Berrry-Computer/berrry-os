const fs=require('node:fs'),vm=require('node:vm'),assert=require('node:assert/strict');
const context=vm.createContext({module:{exports:{}},require:()=>require('../../../vibe/android/eink/minimal_phone/lib/_agents.js'),Date});
vm.runInContext(fs.readFileSync('vibe/android/eink/minimal_phone/lib/_stdlib.js','utf8'),context);
vm.runInContext(fs.readFileSync('vibe/android/eink/minimal_phone/apps/system/claude@full/index.js','utf8'),context);
const widget=context.module.exports,cache=new Map(),shared=new Map(),launches=[];
widget._launchSession=(...args)=>launches.push(args.slice(1));
const env={state:{query:'abcd\nx\nabcdef',scroll:0},input:{},params:{},showKeyboard(){},cache(k,v){if(arguments.length>1)cache.set(k,v);return cache.get(k)},cacheShared(k,v){if(arguments.length>1)shared.set(k,v);return shared.get(k)},timer(){},hitZone(){}};
const ctx={measureText:t=>({width:t.length*8,height:16}),setLineWidth(){},strokeRect(){},fillRect(){},setColor(){},fillText(){}};
function draw(){context.drawTextField(ctx,env,env.state.query,0,0,100,80,'search',{focused:true,multiline:true})}
function key(k){return widget.onInput([{key:k}],env)}
key('Home');key('ArrowRight');key('ArrowRight');draw();assert.equal(key('ArrowDown'),true);assert.equal(cache.get('_fieldCursor:search').index,6);assert.equal(env.state.scroll,0);
draw();assert.equal(key('ArrowDown'),true);assert.equal(cache.get('_fieldCursor:search').index,9);assert.equal(env.state.scroll,0);
assert.equal(key('Enter'),true);assert.equal(launches.length,1);assert.equal(launches[0][1],'abcd\nx\nabcdef');assert.equal(env.state.query,'');
console.log('PASS: actual agent input preserves Enter submission and consumes cursor navigation without scrolling sessions');
context.module={exports:{}};
vm.runInContext(fs.readFileSync('vibe/android/eink/minimal_phone/apps/system/home_launcher@full+scroll__columns~int/index.js','utf8'),context);
const launcher=context.module.exports;
let rendered;
const pshared=shared; // one cacheShared namespace, as on a real host
const parent={state:{agentQuery:'stale parent'},w:600,render:(spec,opts)=>rendered=opts,cacheShared(k,v){if(arguments.length>1)pshared.set(k,v);return pshared.get(k)}};
launcher._renderClaude(null,parent,0,800);assert.equal(pshared.get('agentQuery'),'stale parent');assert.equal(rendered.params,undefined,'query must not be a param (instance key)');
pshared.clear();parent.hasFocus=()=>false;launcher._renderClaude(null,parent,0,800);assert.equal(pshared.has('agentQuery'),false,'focused child must not be overwritten by stale parent query');
console.log('PASS: embedded agent owns prompt on focus-aware hosts; legacy parent prompt remains supported');

const providers=require('../../../vibe/android/eink/minimal_phone/lib/_agents.js');
assert.equal(providers.defaultProvider({system:{platform:'ios'}}),'fx');
assert.equal(providers.sessionsDir({system:{platform:'ios'}},'claude'),null);
assert.equal(providers.sessionsDir({system:{platform:'ios'}},'codex'),null);
assert.equal(providers.defaultProvider({system:{platform:'kindle'}}),'claude');
assert.equal(providers.agentCwd({system:{platform:'kindle'}},'claude'),'/workspace');
context.module={exports:{}};
vm.runInContext(fs.readFileSync('vibe/android/eink/minimal_phone/apps/system/terminal@full/index.js','utf8'),context);
assert.equal(context.buildAgentCommand({provider:'fx',action:'new',prompt:''}),'fx --help');
assert.equal(context.buildAgentCommand({provider:'fx',action:'new',prompt:'--yolo'}),"fx ask -- '--yolo'");
assert.equal(context.buildAgentCommand({provider:'fx',action:'resume',sessionId:'abc',prompt:"don't"}),"fx ask --resume-id 'abc' -- 'don'\\''t'");
console.log('PASS: iOS Fx provider, platform paths, empty help and quoted prompt/resume handoff');
const hostile="--yolo\n'quotes' $HOME; echo nope\r\x1b[2J";
assert.deepEqual(JSON.parse(JSON.stringify(context.fxAgentArguments({action:'new',prompt:hostile}))),['fx','ask','--',hostile]);
console.log('PASS: structured Fx handoff preserves multiline/control bytes as a single literal prompt');

// Exercise parent delivery into the real child render/input path. Stop drawing
// after action processing so this test does not duplicate layout machinery.
context.module={exports:{}};
vm.runInContext(fs.readFileSync('vibe/android/eink/minimal_phone/apps/system/claude@full/index.js','utf8'),context);
const panel=context.module.exports,writes=[],routes=[];
const child={...env,state:{query:'typed child prompt',scroll:0},w:600,h:800,
 system:{platform:'ios'},params:{},embedded:true,hasFocus:()=>true, // focus-aware host: the panel owns its prompt
 fs:{write:(path,text)=>writes.push(JSON.parse(text))},navigate:s=>routes.push(s)};
const stop=new Error('drawing reached');
const drawing={clear(){throw stop}};
function deliver(hit){
 parent.state.agentPanelAction=hit;
 launcher._renderClaude(null,parent,0,800);
 child.params=rendered.params||{}; child.embedded=true;
 try{panel.render(drawing,child)}catch(e){if(e!==stop)throw e}
 assert.equal(parent.state.agentPanelAction,null);
}
deliver('new_agent');
assert.equal(writes.at(-1).prompt,'typed child prompt');
assert.equal(child.state.query,'');
const count=writes.length;
deliver('sess:fx:existing-session');
assert.equal(writes.length,count,'row selection must await a continuation prompt');
assert.equal(child.state.fxSessionId,'existing-session');
child.state.query='continue this session';deliver('new_agent');
assert.equal(writes.at(-1).sessionId,'existing-session');
assert.equal(writes.at(-1).prompt,'continue this session');
assert.equal(writes.at(-1).action,'resume');
console.log('PASS: launcher taps preserve child prompt and Fx continuation selection');
