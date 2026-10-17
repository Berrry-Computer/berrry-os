const assert=require('node:assert/strict'),vm=require('node:vm'),fs=require('node:fs');
const sandbox={module:{exports:{}},FONT:{body:20,hero:42,section:20},Date,Math,Uint8Array,Float32Array};
vm.createContext(sandbox);vm.runInContext(fs.readFileSync('vibe/android/eink/minimal_phone/apps/media/chords@full/index.js','utf8'),sandbox);
let writes=[],pending=[],stops=0,playing=false;
const env={log(){},timeout(){},pcm:{start(){playing=true;return{playing:true}},stop(){stops++;playing=false},status(){return{playing,frames:2646}},write(bytes){
  writes.push(new Uint8Array(bytes)); return new Promise((resolve,reject)=>pending.push({resolve,reject}));
}}};
const s={capo:0,bpm:90,metroOn:false,page:0};
(async()=>{
  sandbox.startProgression(env,s,sandbox.PROGS[0],0);
  assert.equal(writes.length,3);assert.equal(pending.length,3);
  assert.ok(writes.some(bytes=>bytes.some(x=>x!==0)),'synth emits nonzero PCM');
  assert.ok(writes.every(bytes=>bytes.length===5292));
  pending.shift().resolve(2646);await Promise.resolve();assert.equal(writes.length,4);
  sandbox.audioStop(env);const before=writes.length;
  for(const item of pending.splice(0)) item.reject('stopped');await Promise.resolve();assert.equal(writes.length,before);
  sandbox.metroStart(env,s,120);assert.equal(writes.length,before+3);
  pending.shift().reject('interrupted');await Promise.resolve();assert.equal(s.metroOn,false);assert.equal(sandbox._synth,null);
  const one=sandbox.renderChord('C',0,90,'D-------',{},4);let completed=0;
  sandbox.audioPlay(env,one,()=>completed++);pending.at(-1).resolve(one.length/2);await Promise.resolve();assert.equal(completed,1);
  sandbox.audioPlay(env,one,()=>completed++);sandbox.audioStop(env);pending.at(-1).resolve(one.length/2);await Promise.resolve();assert.equal(completed,1);
  assert.ok(stops>=3);console.log('PASS: bounded nonzero progression PCM, refill, interruption, metronome and one-shot cancellation');
})().catch(e=>{console.error(e);process.exitCode=1});
