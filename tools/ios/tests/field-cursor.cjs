const fs=require('node:fs'),vm=require('node:vm'),assert=require('node:assert/strict');
const sandbox={Date:{now:()=>0}};vm.createContext(sandbox);
vm.runInContext(fs.readFileSync('vibe/android/eink/minimal_phone/lib/_stdlib.js','utf8'),sandbox);
const segmenter=new Intl.Segmenter('en',{granularity:'grapheme'});
function boundary(text,index,direction){const points=[...segmenter.segment(text)].map(x=>x.index).concat(text.length);return direction<0?(points.filter(x=>x<index).at(-1)||0):direction>0?(points.find(x=>x>index)??text.length):(points.filter(x=>x<=index).at(-1)||0)}
const cache=new Map();let clipboard='';
const env={w:600,h:800,input:{},text:{boundary},cache(key,value){if(arguments.length>1)cache.set(key,JSON.parse(JSON.stringify(value)));return cache.get(key)},showKeyboard(){},hideKeyboard(){},timer(){},hitZone(){},clipboard:{get:()=>clipboard,set:t=>{clipboard=t;return true}}};
let state,opts;
function reset(value,extra={}){cache.clear();state={value,focus:'field'};opts={id:'field',...extra}}
function key(key,text){env.input={key,text};return sandbox.fieldInput(env,state,'value',opts)}
function cursor(){return cache.get('_fieldCursor:field').index}
reset('abcd');key('ArrowLeft');key('ArrowLeft');assert.equal(cursor(),2);key('X','X');assert.equal(state.value,'abXcd');key('Undo');assert.equal(state.value,'abcd');assert.equal(cursor(),2);key('Redo');assert.equal(cursor(),3);
key('Delete');assert.equal(state.value,'abXd');key('Backspace');assert.equal(state.value,'abd');key('Home');key('!','!');assert.equal(state.value,'!abd');key('End');key('?','?');assert.equal(state.value,'!abd?');
key('SelectAll');key('ArrowLeft');assert.equal(cursor(),0);key('SelectAll');key('ArrowRight');assert.equal(cursor(),5);
for(const cluster of ['👩🏽‍💻','e\u0301','🇺🇦','👍🏽']){reset('a'+cluster+'z');key('ArrowLeft');key('ArrowLeft');assert.equal(cursor(),1);key('Delete');assert.equal(state.value,'az');key('Undo');assert.equal(cursor(),1);key('ArrowRight');key('Backspace');assert.equal(state.value,'az')}
reset('12.5',{filter:'decimal'});key('Home');key('ArrowRight');key('.','.');assert.equal(state.value,'12.5');assert.equal(cursor(),1);clipboard='x3.';key('Paste');assert.equal(state.value,'132.5');assert.equal(cursor(),2);
reset('12',{filter:'integer',multiline:true});key('Enter');assert.equal(state.value,'12');
reset('-12',{filter:'integer'});key('Home');key('3','3');assert.equal(state.value,'-12');
reset('abcd',{maxLen:4});key('Home');key('x','x');assert.equal(state.value,'abcd');key('Delete');key('x','x');assert.equal(state.value,'xbcd');
reset('ab',{multiline:true});key('ArrowLeft');assert.equal(key('Enter').submitted,false);assert.equal(state.value,'a\nb');clipboard='x\r\ny';key('Paste');assert.equal(state.value,'a\nx\nyb');key('Undo');assert.equal(state.value,'a\nb');assert.equal(cursor(),2);
// Drawing uses the same cursor and exposes only visible, grapheme-safe tap stops.
const fills=[];const ctx={measureText:t=>({width:[...segmenter.segment(String(t))].length*8,height:16}),setLineWidth(){},strokeRect(){},fillRect(...args){fills.push(args)},setColor(){},fillText(){},clip(){},unclip(){}};
function draw(w=100,extra={}){fills.length=0;env.input={touch:{}};sandbox.drawTextField(ctx,env,state.value,10,20,w,80,'field',{focused:true,...extra})}
reset('a👩🏽‍💻bc');key('Home');key('ArrowRight');draw();assert.ok(fills.some(r=>r[0]===27 && r[2]===2));
let layout=cache.get('_fieldLayout:field');assert.deepEqual(layout.lines[0].points.map(p=>p.index),[0,1,8,9,10]);
env.input={hit:'field',touch:{active:true,type:'tap',x:34,y:50}};sandbox.fieldInput(env,state,'value',opts);assert.equal(cursor(),8);key('X','X');assert.equal(state.value,'a👩🏽‍💻Xbc');
reset('abcdefghijklmnopqrstuv');key('End');draw(64);layout=cache.get('_fieldLayout:field');assert.ok(layout.lines[0].points.length<10);assert.equal(layout.lines[0].points.at(-1).index,state.value.length);key('Home');draw(64);assert.equal(cache.get('_fieldLayout:field').lines[0].points[0].index,0);
reset('a👩🏽‍💻b\ncdef',{multiline:true});key('Home');key('ArrowRight');draw(48,{multiline:true,maxLines:2});layout=cache.get('_fieldLayout:field');assert.equal(layout.lines[0].points[1].index,1);assert.ok(fills.some(r=>r[0]===27&&r[1]===31&&r[2]===2));
console.log('PASS: field cursor insertion/deletion, graphemes, undo position, numeric suffix protection, multiline Enter, caret rendering, scrolling and tap placement');

// Visual vertical movement retains x across short rows and scroll boundaries.
reset('abcd\nx\nabcdef',{multiline:true});key('Home');key('ArrowRight');key('ArrowRight');key('ArrowRight');
function vertical(k,w=100){draw(w,{multiline:true,maxLines:1});key(k)}
vertical('ArrowDown');assert.equal(cursor(),6);env.input={};sandbox.fieldInput(env,state,'value',opts);vertical('ArrowDown');assert.equal(cursor(),10);
vertical('ArrowUp');assert.equal(cursor(),6);vertical('ArrowUp');assert.equal(cursor(),3);
vertical('ArrowUp');assert.equal(cursor(),3);key('ArrowLeft');vertical('ArrowDown');vertical('ArrowDown');assert.equal(cursor(),9);
reset('a👩🏽‍💻b\na👩🏽‍💻b',{multiline:true});key('Home');key('ArrowRight');key('ArrowRight');vertical('ArrowDown');assert.equal(cursor(),18);vertical('ArrowUp');assert.equal(cursor(),8);
reset('abcdefghij',{multiline:true});key('Home');key('ArrowRight');vertical('ArrowDown',48);assert.equal(cursor(),5);vertical('ArrowDown',48);assert.equal(cursor(),9);vertical('ArrowUp',48);assert.equal(cursor(),5);
key('SelectAll');vertical('ArrowUp',48);assert.equal(cursor(),0);key('SelectAll');vertical('ArrowDown',48);assert.equal(cursor(),10);
console.log('PASS: multiline vertical movement, preferred column, soft wraps, offscreen rows and grapheme boundaries');

reset('agent prompt',{multiline:true,submitOnEnter:true});assert.equal(key('Enter').submitted,true);assert.equal(state.value,'agent prompt');

for (const cluster of ['👩🏽‍💻','e\u0301','🇺🇦','你']) {
 reset('a'+cluster+'z');key('ArrowLeft');key('SelectLeft');key('Copy');assert.equal(clipboard,cluster);
 key('Cut');assert.equal(state.value,'az');assert.equal(cursor(),1);
 key('Undo');assert.equal(state.value,'a'+cluster+'z');key('Copy');assert.equal(clipboard,cluster);
 clipboard='X';key('Paste');assert.equal(state.value,'aXz');
 key('Undo');key('Delete');assert.equal(state.value,'az');
}
reset('abcdef');key('Home');key('ArrowRight');key('SelectRight');key('SelectRight');key('Copy');assert.equal(clipboard,'bc');
draw();assert.ok(fills.some(r=>r[2]===16 && r[3]===16),'only the selected two characters are highlighted');
key('SelectLeft');key('Copy');assert.equal(clipboard,'b');key('SelectLeft');assert.equal(cache.get('_fieldSelection:field'),null);
key('SelectHome');key('Copy');assert.equal(clipboard,'a');key('ArrowRight');assert.equal(cursor(),1);
key('SelectEnd');key('Copy');assert.equal(clipboard,'bcdef');key('ArrowLeft');assert.equal(cursor(),1);
reset('12.5',{filter:'decimal'});key('Home');key('SelectRight');key('x','x');key('Copy');assert.equal(clipboard,'1');assert.equal(state.value,'12.5');
key('Backspace');assert.equal(state.value,'2.5');
reset('ab\ncd',{multiline:true});key('Home');key('ArrowRight');key('SelectEnd');key('Copy');assert.equal(clipboard,'b\ncd');draw(100,{multiline:true});
key('Enter');assert.equal(state.value,'a\n');
console.log('PASS: partial selection grows/shrinks across graphemes, highlights ranges, edits only selected text, restores on undo and retains rejected edits');

reset('abcd\nx\nabcdef',{multiline:true});key('Home');key('ArrowRight');key('ArrowRight');key('ArrowRight');
vertical('SelectDown');assert.equal(cursor(),6);key('Copy');assert.equal(clipboard,'d\nx');
vertical('SelectDown');assert.equal(cursor(),10);
key('Copy');assert.equal(clipboard,'d\nx\nabc');
// Restart to check preferred column survives short rows without another command.
reset('abcd\nx\nabcdef',{multiline:true});key('Home');key('ArrowRight');key('ArrowRight');key('ArrowRight');
vertical('SelectDown');vertical('SelectDown');vertical('SelectUp');vertical('SelectUp');assert.equal(cursor(),3);assert.equal(cache.get('_fieldSelection:field'),null);
vertical('SelectUp');assert.equal(cursor(),3);assert.equal(cache.get('_fieldSelection:field'),null);
reset('abcdefghij',{multiline:true});key('Home');key('ArrowRight');vertical('SelectDown',48);vertical('SelectDown',48);key('Copy');assert.equal(clipboard,'bcdefghi');
key('Cut');assert.equal(state.value,'aj');key('Undo');key('Copy');assert.equal(clipboard,'bcdefghi');
reset('a👩🏽‍💻b\na👩🏽‍💻b',{multiline:true});key('Home');key('ArrowRight');key('ArrowRight');vertical('SelectDown');key('Copy');assert.equal(clipboard,'b\na👩🏽‍💻');
// Stale layout must not move the caret or create an invalid range.
reset('ab\ncd',{multiline:true});key('Home');draw(100,{multiline:true});state.value='changed';key('SelectDown');assert.equal(cursor(),7);assert.equal(cache.get('_fieldSelection:field'),null);
console.log('PASS: vertical ranges preserve preferred column, shrink to anchor, span soft wraps/graphemes, survive undo and reject stale layout');
reset('hello world');draw(300);
env.input={hit:'field',touch:{active:true,type:'hold',x:74,y:50}};sandbox.fieldInput(env,state,'value',opts);key('Copy');assert.equal(clipboard,'world');
key('X','X');assert.equal(state.value,'hello X');key('Undo');key('Copy');assert.equal(clipboard,'world');
reset('hello world');env.text.wordRange=()=>({start:0,end:5});draw(300);
env.input={hit:'field',touch:{active:true,type:'hold',x:34,y:50}};sandbox.fieldInput(env,state,'value',opts);key('Copy');assert.equal(clipboard,'hello');
delete env.text.wordRange;
console.log('PASS: long press selects a word through native or fallback ranges, with replacement and undo');

reset('hello world');draw(300);
env.input={hit:'field',touch:{active:true,type:'hold',x:10+sandbox.GAP+5*8-1,y:50}};sandbox.fieldInput(env,state,'value',opts);key('Copy');assert.equal(clipboard,'hello');
console.log('PASS: field long press on final-letter right half selects the word, not following whitespace');

function selectWordAt(index){opts.rect=[10,20,300,80];draw(300);env.input={hit:'field',touch:{active:true,type:'hold',x:10+sandbox.GAP+index*8,y:50}};sandbox.fieldInput(env,state,'value',opts)}
function dragTo(index,ended=false,startIndex=1){env.input={drag:{active:!ended,ended,startX:10+sandbox.GAP+startIndex*8,startY:50,x:10+sandbox.GAP+index*8,y:50}};sandbox.fieldInput(env,state,'value',opts)}
reset('hello world');selectWordAt(1);dragTo(11,true);key('Copy');assert.equal(clipboard,'hello world');
key('Cut');assert.equal(state.value,'');key('Undo');key('Copy');assert.equal(clipboard,'hello world');
reset('hello world');selectWordAt(7);dragTo(0,true,7);key('Copy');assert.equal(clipboard,'hello world');
reset('hello world');selectWordAt(1);dragTo(0);assert.equal(cache.get('_fieldSelection:field'),null);dragTo(11,true);key('Copy');assert.equal(clipboard,'hello world');
reset('hello world');selectWordAt(1);env.input={drag:{ended:true,startX:500,startY:500,x:100,y:50}};sandbox.fieldInput(env,state,'value',opts);key('Copy');assert.equal(clipboard,'hello');
console.log('PASS: field drag extends selection in both directions, survives zero-width crossing, supports ended-only events, cut/undo and ignores outside gestures');

reset('one\ntwo\n👩🏽‍💻abc\nfour\nfive',{multiline:true,rect:[10,20,100,80]});key('Home');
function drawShort(){draw(100,{multiline:true,maxLines:2})}
drawShort();env.input={hit:'field',touch:{active:true,type:'hold',x:10+sandbox.GAP+4,y:32}};sandbox.fieldInput(env,state,'value',opts);
function edgeDrag(y,ended=false){env.input={drag:{active:!ended,ended,startX:10+sandbox.GAP+4,startY:32,x:10+sandbox.GAP,y}};sandbox.fieldInput(env,state,'value',opts);drawShort()}
edgeDrag(200);assert.equal(cursor(),8,'cross viewport into emoji row without splitting cluster');
edgeDrag(200);assert.equal(cursor(),19,'continued drag reaches next offscreen row');
edgeDrag(200,true);key('Copy');assert.equal(clipboard,'one\ntwo\n👩🏽‍💻abc\nfour\n');
// Selected text remains undoable after extending beyond initially visible rows.
key('Cut');assert.equal(state.value,'five');key('Undo');key('Copy');assert.equal(clipboard,'one\ntwo\n👩🏽‍💻abc\nfour\n');
console.log('PASS: continued edge drag reaches offscreen multiline rows at grapheme boundaries and preserves cut/undo');

reset('one\ntwo\nthree\nfour\nfive',{multiline:true,rect:[10,20,100,80]});drawShort();
let last=cache.get('_fieldLayout:field').lines.at(-1);
const originY=last.y+1;
env.input={hit:'field',touch:{active:true,type:'hold',x:10+sandbox.GAP+4,y:originY}};sandbox.fieldInput(env,state,'value',opts);
for(let n=0;n<4;n++){env.input={drag:{active:n<3,ended:n===3,startX:10+sandbox.GAP+4,startY:originY,x:10+sandbox.GAP,y:0}};sandbox.fieldInput(env,state,'value',opts);drawShort()}
key('Copy');assert.equal(clipboard,'one\ntwo\nthree\nfour\nfive');
console.log('PASS: upward edge drag reaches the beginning while preserving the original selection end');

let repeatDelay=-1;env.text.repeatDrag=delay=>{repeatDelay=delay};
reset('one\ntwo\nthree\nfour\nfive',{multiline:true,rect:[10,20,100,80]});key('Home');drawShort();
env.input={hit:'field',touch:{active:true,type:'hold',x:10+sandbox.GAP+4,y:32}};sandbox.fieldInput(env,state,'value',opts);
edgeDrag(200);assert.equal(repeatDelay,120);
edgeDrag(32);assert.equal(repeatDelay,0,'moving back inside stops repeat');
edgeDrag(200,true);assert.equal(repeatDelay,0,'release stops repeat');
delete env.text.repeatDrag;
console.log('PASS: only active offscreen selection opts into timed repeats; returning inside or releasing stops them');
let measurements=0,advance=8;
const measuring={measureText:text=>{measurements++;return {width:text.length*advance}}};
const repeated='alpha '.repeat(200);
let wrapped=sandbox._fieldVisualLines(measuring,null,repeated,96);
assert.equal(wrapped.map(line=>line.text).join(''),repeated);
assert.equal(wrapped.length,100);assert.ok(measurements<30,`repeated rows needed ${measurements} measurements`);
advance=16;measurements=0;wrapped=sandbox._fieldVisualLines(measuring,null,repeated,96);
assert.equal(wrapped.length,200,'font metrics are re-read on every wrapping call');
assert.equal(wrapped.map(line=>line.text).join(''),repeated);
console.log('PASS: repeated multiline prefixes avoid redundant measurements without stale font metrics or changed wrapping');
