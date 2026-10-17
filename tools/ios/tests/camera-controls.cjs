const assert = require('node:assert/strict'), vm = require('node:vm'), fs = require('node:fs');
let now=1000, captures=[], state='ready', qr='', copied=[], opened=[];
const context=vm.createContext({module:{exports:{}},Date:{now:()=>now},PAD:16,GAP:8,FONT:{small:16,body:20},
 initState:(env,defaults)=>Object.assign(env.state,defaults),clamp:(v,a,b)=>Math.max(a,Math.min(b,v)),
 eachInputEvent:(env,events,fn)=>{for(const event of events){env.input=event;fn(env);}},
 backPressed:env=>env.input.hit==='back_btn',drawHeader:()=>60,uiTouchSize:()=>64,drawButton(){},centerText(){},truncateText:(_,text)=>text});
vm.runInContext(fs.readFileSync('vibe/android/eink/minimal_phone/apps/media/camera@full/_native_camera.js','utf8'),context);
const widget=context.module.exports;
const env={state:{},w:800,h:1100,timer(){},cancelTimers(){},hitZone(){},navigate(){},camera:{start(){},stop(){},flash(){},exposure(){},setRect(){},
 status:()=>({state,qr}),capture:mono=>captures.push(mono)}};
env.clipboard={set:text=>copied.push(text)}; env.openUrl=text=>opened.push(text);
const ctx={clear(){},setColor(){},setFont(){}};
widget.init(env); env.state.timerSec=3; env.state.bw=true;
widget.onInput([{hit:'shutter'}],env);
now=3999;widget.render(ctx,env);assert.equal(captures.length,0);
now=4000;widget.render(ctx,env);widget.render(ctx,env);assert.deepEqual(captures,[true]);
widget.onInput([{hit:'shutter'},{hit:'shutter'}],env); // second tap cancels countdown
now=8000;widget.render(ctx,env);assert.equal(captures.length,1);
widget.onInput([{hit:'shutter'},{hit:'back_btn'}],env);
now=12000;widget.render(ctx,env);assert.equal(captures.length,1);
widget.onInput([{hit:'shutter'}],env);state='interrupted';widget.render(ctx,env);
state='ready';now=16000;widget.render(ctx,env);assert.equal(captures.length,1);
console.log('PASS: timed monochrome capture fires once; tap, Back and interruption cancel countdown');

qr='https://example.com/scanned';widget.render(ctx,env);
assert.equal(opened.length,0); // Detection never opens a link automatically.
qr='https://example.com/replacement'; // Action belongs to the last rendered payload.
widget.onInput([{hit:'qr_copy'},{hit:'qr_open'}],env);
assert.deepEqual(copied,['https://example.com/scanned']);
assert.deepEqual(opened,['https://example.com/scanned']);
qr='javascript:alert(1)';widget.render(ctx,env);
widget.onInput([{hit:'qr_open'},{hit:'qr_copy'}],env);
assert.equal(opened.length,1);assert.equal(copied.at(-1),qr);
qr='WIFI:T:WPA;S:example;P:password;;';widget.render(ctx,env);
widget.onInput([{hit:'qr_open'}],env);assert.equal(opened.length,1);
console.log('PASS: QR actions use displayed text; only explicit HTTP(S) links open');
