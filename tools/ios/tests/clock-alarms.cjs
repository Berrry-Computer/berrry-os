const assert=require('node:assert/strict'),vm=require('node:vm'),fs=require('node:fs');
const sandbox={module:{exports:{}},require:name=>name.includes('_android')?require('../../../vibe/android/eink/minimal_phone/lib/_android.js'):({set(){},remove(){}}),Date,Math,FONT:{},formatSec:String,pad2:n=>String(n).padStart(2,'0'),initState:(env,defaults)=>Object.assign(env.state,defaults),claimed:()=>true};
vm.createContext(sandbox);vm.runInContext(fs.readFileSync('vibe/android/eink/minimal_phone/apps/time/clock@full/index.js','utf8'),sandbox);
const widget=sandbox.module.exports,pending=[],calls=[];
const env={state:{},input:{},cancelTimers(){},timer(){},alarms:{}};
for(const method of ['list','add','toggle','remove'])env.alarms[method]=args=>{calls.push({method,args});return new Promise((resolve,reject)=>pending.push({resolve,reject}));};
function input(event){env.input=event;widget._alarmInput(env)}
(async()=>{
 widget.init(env);pending.shift().resolve([]);await Promise.resolve();
 input({hit:'add_alarm'});input({text:'1'});input({text:'2'});assert.equal(env.state.alarmEditH,'12');
 input({hit:'afield_min'});input({text:'34'});assert.equal(env.state.alarmEditM,'34');
 input({hit:'afield_label'});input({hit:'ahour_up'});input({hit:'amin_down'});assert.equal(env.state.alarmEditH,'13');assert.equal(env.state.alarmEditM,'33');
 input({hit:'arep_weekdays'});input({hit:'alarm_save'});input({hit:'alarm_save'});
 assert.equal(calls.filter(x=>x.method==='add').length,1);assert.equal(env.state.alarms.length,0);
 assert.equal(calls.at(-1).args.repeat,'weekdays');
 pending.shift().reject('denied');await Promise.resolve();assert.equal(env.state.alarmAdding,true);assert.equal(env.state.nativeAlarmError,'denied');
 input({hit:'alarm_save'});pending.shift().resolve([{id:'ios-id',hour:13,minute:33,enabled:true,repeat:'weekdays'}]);await Promise.resolve();assert.equal(env.state.alarmAdding,false);
 input({hit:'atoggle_0'});assert.equal(env.state.alarms[0].enabled,true);pending.shift().resolve([{id:'ios-id',hour:13,minute:33,enabled:false}]);await Promise.resolve();assert.equal(env.state.alarms[0].enabled,false);
 input({hit:'adel_0'});widget.destroy(env);pending.shift().resolve([]);await Promise.resolve();assert.equal(env.state.alarms.length,1);
 env.alarms.scheduleAt=args=>{calls.push({method:'scheduleAt',args});return Promise.resolve(true)};env.alarms.cancelAt=args=>{calls.push({method:'cancelAt',args});return Promise.resolve(true)};
 env.input={hit:'timer_key_Clear'};widget._timerInput(env);
 for(const digit of ['1','5']){env.input={hit:'timer_key_'+digit};widget._timerInput(env)}
 assert.equal(env.state.timerDigits,'15');env.input={hit:'timer_start'};widget._timerInput(env);assert.equal(calls.at(-1).args.tag,'timer');
 env.input={hit:'timer_reset'};widget._timerInput(env);assert.equal(calls.at(-1).method,'cancelAt');
 let stopped=0;env.haptics={stop(){stopped++}};
 env.state.alarmRinging={timer:true};env.input={hit:'alarm_dismiss'};widget._ringInput(env);
 assert.equal(stopped,1);assert.equal(env.state.alarmRinging,null);
 env.state.alarmRinging={label:'Wake'};env.input={hit:'alarm_snooze'};widget._ringInput(env);
 assert.equal(stopped,2);assert.equal(env.state.alarmRinging,null);
 widget.destroy(env);assert.equal(stopped,3);
 console.log('PASS: clock touch/digit editing, repeat forwarding, save guard, denied retry, committed toggles and late callback isolation');
})().catch(e=>{console.error(e);process.exitCode=1});
