const assert = require('node:assert/strict'), vm = require('node:vm'), fs = require('node:fs');
const root = 'vibe/android/eink/minimal_phone/apps/';
function load(path) {
  const sandbox = {module:{exports:{}}, Date, VIBE_DATA:'/test', PAD:16,GAP:8,RULE:2,
    FONT:{jumbo:80,title:30,body:20,small:16,label:16},hasJni:()=>false,
    initState:(env,defaults)=>Object.assign(env.state,defaults),
    eachInputEvent:(env,events,fn)=>{for(const event of events){env.input=event;fn(env);}},
    handleBack:()=>false,drawHeader:()=>60,drawButton(){},centerText(){},pageList(){},
    pageListInput:()=>false,uiPagerHeight:()=>30,formatMs:String};
  vm.createContext(sandbox); vm.runInContext(fs.readFileSync(root+path,'utf8'),sandbox); return sandbox;
}
const ctx = new Proxy({}, {get:(_,key)=>key==='measureText'?()=>({width:40,height:20}):()=>{}});
let state='idle', samples=[], rate=48000, starts=[], stops=0, played=[];
const microphone = {start:mode=>{starts.push(mode);state='requesting';}, stop:()=>{stops++;state='idle';},
  status:()=>({state,error:state==='error'?'denied':'',elapsed:1000}),
  samples:()=>({state,sampleRate:rate,samples,error:state==='error'?'denied':''}),
  files:()=>[{name:'test.m4a',path:'/test/test.m4a',size:1024}]};
const env={state:{},w:800,h:1100,input:{},timer(){},cancelTimers(){},hitZone(){},microphone,
 audio:{play:p=>played.push(p),stop(){},status:()=>({playing:false})}};
const tuner=load('tools/tuner@full/index.js');
tuner.module.exports.init(env);assert.deepEqual(starts,['listen']);state='listening';
for (rate of [22050,44100,48000]) for (const freq of [82.4069,110,146.8324,195.9977,246.9417,329.6276]) {
  samples=Array.from({length:8192},(_,i)=>0.4*Math.sin(2*Math.PI*freq*i/rate));
  tuner.module.exports.render(ctx,env);
  assert.ok(Math.abs(1200*Math.log2(tuner._freq/freq)) < 5, `${rate}: ${freq} -> ${tuner._freq}`);
}
state='error';tuner.module.exports.render(ctx,env);assert.equal(starts.length,1);
tuner.module.exports.render(ctx,env);assert.equal(starts.length,1);
tuner.module.exports.onInput([{hit:'mic_retry'}],env);assert.equal(starts.length,2);
tuner.module.exports.destroy(env);assert.equal(state,'idle');
const recorder=load('media/recorder@full/index.js');env.state={};recorder.module.exports.init(env);
const prior=starts.length;recorder.module.exports.render(ctx,env);assert.equal(starts.length,prior);
recorder.module.exports.onInput([{hit:'rec_btn'}],env);assert.equal(starts.at(-1),'record');
recorder.module.exports.render(ctx,env);recorder.module.exports.render(ctx,env);assert.equal(starts.length,prior+1);
state='recording';recorder.module.exports.render(ctx,env);assert.equal(recorder._recording,true);
recorder.module.exports.onInput([{hit:'stop_btn'}],env);assert.equal(state,'idle');
recorder.module.exports.onInput([{hit:'play_0'}],env);assert.deepEqual(played,['/test/test.m4a']);
recorder.module.exports.onInput([{hit:'rec_btn'}],env);recorder.module.exports.destroy(env);assert.equal(state,'idle');
assert.ok(stops>=3);
console.log('PASS: six strings within 5 cents at 22.05/44.1/48 kHz; explicit retry, recorder start/stop/play and pending-permission exit');
