const assert=require('node:assert/strict'),fs=require('node:fs'),vm=require('node:vm');
const sandbox={module:{exports:{}},console};vm.createContext(sandbox);
vm.runInContext(fs.readFileSync('vibe/android/eink/minimal_phone/lib/_stdlib.js','utf8'),sandbox);
vm.runInContext(fs.readFileSync('vibe/android/eink/minimal_phone/widgets/view/notes_editor@full/index.js','utf8'),sandbox);
const editor=sandbox.module.exports;
const segmenter=new Intl.Segmenter('en',{granularity:'grapheme'});
function boundary(text,index,direction){const boundaries=[...segmenter.segment(text)].map(x=>x.index).concat(text.length);return direction<0?(boundaries.filter(x=>x<index).at(-1)||0):direction>0?(boundaries.find(x=>x>index)??text.length):(boundaries.filter(x=>x<=index).at(-1)||0);}
const ctx={setFont(){},measureText(text){return {width:text.length*8,height:16}}};sandbox._ctx=ctx;
let saved;
const cache=new Map();
const env={w:600,state:{},params:{noteId:1},fs:{read(){return ''},write(path,text){saved=text}},text:{boundary},input:{},cache(key,value){if(arguments.length>1)cache.set(key,JSON.parse(JSON.stringify(value)));return cache.get(key)},showKeyboard(){}};
editor.init(env);
function reset(text,col){Object.assign(env.state,{lines:[text],cursorLine:0,cursorCol:col,selActive:false,editing:true});}
function key(key){env.input={key};editor._handleInput(env);}
for(const cluster of ['👩🏽‍💻','e\u0301','🇺🇦','👍🏽']){
 reset('a'+cluster+'z',1+cluster.length);key('ArrowLeft');assert.equal(env.state.cursorCol,1);key('ArrowRight');assert.equal(env.state.cursorCol,1+cluster.length);key('Backspace');assert.equal(saved,'az');assert.equal(env.state.cursorCol,1);
 reset('a'+cluster+'z',1);key('Delete');assert.equal(saved,'az');
 reset('a'+cluster+'z',1);Object.assign(env.state,{selActive:true,selStartLine:0,selEndLine:0,selStartCol:2,selEndCol:3});key('Backspace');assert.equal(saved,'az');
 const pieces=editor._wrapLine(ctx,cluster+'x',8,env);assert.equal(pieces[0].text,cluster);assert.equal(pieces.map(x=>x.text).join(''),cluster+'x');
 const state={value:'a'+cluster};env.input={key:'Backspace'};sandbox.fieldInput(env,state,'value',{focused:true});assert.equal(state.value,'a');
}
reset('a',1);env.state.lines.push('b');key('Delete');assert.equal(saved,'ab');
reset('ab',2);env.state.lines=['a','b'];env.state.cursorLine=1;env.state.cursorCol=0;key('Backspace');assert.equal(saved,'ab');
assert.equal(sandbox.textBoundary({},'a😀b',3,-1),1);
assert.equal(sandbox.textBoundary({},'a😀b',1,1),3);
for (const cluster of ['👩🏽‍💻','e\u0301','🇺🇦','👍🏽']) {
 assert.equal(sandbox._fieldFilterValue('a',cluster,'text',{maxLen:2},env),'a');
 assert.equal(sandbox._fieldFilterValue('a'+cluster,'\b','text',{},env),'a');
}
assert.equal(sandbox._fieldFilterValue('', 'a\r\nb', 'text', {multiline:true}, env), 'a\nb');
assert.equal(sandbox._fieldFilterValue('', '123x', 'integer', {maxLen:2}, env), '12');
let clipboard='';env.clipboard={set(value){clipboard=value;return true},get(){return clipboard}};
reset('a👩🏽‍💻z',1);env.state.lines.push('second');
key('SelectAll');key('Copy');assert.equal(clipboard,'a👩🏽‍💻z\nsecond');
key('Cut');assert.equal(saved,'');key('Paste');assert.equal(saved,'a👩🏽‍💻z\nsecond');
reset('leftRIGHT',4);clipboard='one\r\ntwo';key('Paste');assert.equal(saved,'leftone\ntwoRIGHT');assert.equal(env.state.cursorLine,1);assert.equal(env.state.cursorCol,3);
reset('abc',1);Object.assign(env.state,{selActive:true,selStartLine:0,selEndLine:0,selStartCol:2,selEndCol:1});clipboard='X';key('Paste');assert.equal(saved,'aXc');
key('SelectAll');env.clipboard.set=()=>false;key('Cut');assert.equal(env.state.lines.join('\n'),'aXc');
console.log('PASS: grapheme deletion, cursor movement, wrapping, field backspace, line joining and surrogate fallback');

// Each edit is reversible, including selection, cursor, multiline paste and saved bytes.
cache.clear();reset('a👩🏽‍💻z',1);env.state.lines.push('second');env.clipboard.set=value=>{clipboard=value;return true};
key('SelectAll');key('Cut');assert.equal(saved,'');
key('Undo');assert.equal(saved,'a👩🏽‍💻z\nsecond');assert.equal(env.state.selActive,true);assert.equal(env.state.cursorLine,1);
key('Redo');assert.equal(saved,'');key('Undo');
clipboard='one\r\ntwo';key('Paste');assert.equal(saved,'one\ntwo');
key('Undo');assert.equal(saved,'a👩🏽‍💻z\nsecond');key('Redo');assert.equal(saved,'one\ntwo');
key('Backspace');assert.equal(saved,'one\ntw');key('Undo');assert.equal(saved,'one\ntwo');
key('Undo');env.input={text:'X'};editor._handleInput(env);assert.equal(saved,'X');key('Redo');assert.equal(saved,'X');
// Empty history never inserts the command name; outside changes invalidate history.
reset('external',8);key('Undo');assert.equal(env.state.lines[0],'external');
cache.clear();reset('',0);
for(let i=0;i<60;i++){env.input={text:'x'};editor._handleInput(env);}
for(let i=0;i<60;i++)key('Undo');assert.equal(env.state.lines[0],'x'.repeat(10));
for(let i=0;i<60;i++)key('Redo');assert.equal(env.state.lines[0],'x'.repeat(60));
assert.ok(cache.get('_editHistory').undo.length<=50);
// Notes has its own selection model; exercise the actual editor input path.
for (const cluster of ['👩🏽‍💻','e\u0301','🇺🇦','你']) {
 cache.clear();reset('a'+cluster+'z',1+cluster.length);
 key('SelectLeft');key('Copy');assert.equal(clipboard,cluster);
 key('Cut');assert.equal(saved,'az');key('Undo');key('Copy');assert.equal(clipboard,cluster);
 key('ArrowLeft');assert.equal(env.state.cursorCol,1);assert.equal(env.state.selActive,false);
}
cache.clear();reset('abcd',3);env.state.lines=['abcd','x','abcdef'];
key('SelectDown');assert.equal(env.state.cursorLine,1);assert.equal(env.state.cursorCol,1);
key('Copy');assert.equal(clipboard,'d\nx');
key('SelectDown');assert.equal(env.state.cursorLine,2);assert.equal(env.state.cursorCol,3);
key('Copy');assert.equal(clipboard,'d\nx\nabc');
key('SelectUp');key('SelectUp');assert.equal(env.state.selActive,false);assert.equal(env.state.cursorCol,3);
key('SelectHome');key('Copy');assert.equal(clipboard,'abc');key('SelectEnd');key('Copy');assert.equal(clipboard,'d');
key('ArrowRight');assert.equal(env.state.selActive,false);assert.equal(env.state.cursorCol,4);
key('ArrowDown');key('ArrowDown');assert.equal(env.state.cursorCol,4);
key('Home');assert.equal(env.state.cursorCol,0);key('End');assert.equal(env.state.cursorCol,6);
cache.clear();reset('abcdefghijklmnop',1);env.w=48+sandbox.PAD*2;
const visual=editor._buildVisualLines(ctx,env.state.lines,48,env);
key('SelectDown');assert.equal(env.state.cursorCol,visual.vlines[1].startCol+1);
key('Copy');assert.equal(clipboard,'abcdefghijklmnop'.slice(1,env.state.cursorCol));
key('SelectUp');assert.equal(env.state.selActive,false);assert.equal(env.state.cursorCol,1);env.w=600;
console.log('PASS: Notes Shift selection, collapse, Home/End, preferred visual column, soft wraps and Unicode range editing');
const words=new Intl.Segmenter('en',{granularity:'word'});
env.text.wordRange=(text,index)=>{
 const word=[...words.segment(text)].find(w=>w.isWordLike&&index>=w.index&&index<w.index+w.segment.length);
 return word?{start:word.index,end:word.index+word.segment.length}:{start:boundary(text,index,0),end:boundary(text,index,1)};
};
for(const word of ['hello','café','привіт','👩🏽‍💻']){
 cache.clear();reset(word+' world',0);env.state.scrollY=0;
 env.input={touch:{active:true,type:'hold',x:sandbox.PAD+word.length*8-1,y:1}};
 editor._handleInput(env);key('Copy');assert.equal(clipboard,word);
 key('Cut');assert.equal(saved,' world');key('Undo');key('Copy');assert.equal(clipboard,word);
}
cache.clear();reset('first second',0);env.state.lines.push('third fourth');env.state.scrollY=0;
env.input={touch:{active:true,type:'hold',x:sandbox.PAD+8,y:1}};editor._handleInput(env);
env.input={drag:{active:false,ended:true,x:sandbox.PAD+7*8,y:16+sandbox.GAP+1}};editor._handleInput(env);
key('Copy');assert.equal(clipboard,'first second\nthird fourth');
delete env.text.wordRange;
console.log('PASS: Notes Unicode long-press selection, final-letter hit testing, range cut/undo and multiline word-snap drag');
editor._buildVisualLines=()=>({vlines:[]});env.text.boundary=(text,index,direction)=>Math.max(0,Math.min(text.length,index+direction));
cache.clear();reset('x'.repeat(600000),600000);key('Backspace');key('Backspace');
assert.equal(cache.get('_editHistory').undo.length,1);
console.log('PASS: Notes undo/redo restores saved text, cursor and selection; branching, external changes and history bounds');
