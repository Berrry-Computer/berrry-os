// Hermetic regression tests: metadata safety, playback ordering and async races.
const assert = require('node:assert/strict');
const api = require('../os/apps/media/music@full/archive.js');
const base = {metadata:{title:'Album', creator:['One','Two'],licenseurl:'https://creativecommons.org/publicdomain/zero/1.0/'},files:[
  {name:'02 second.mp3',title:'Second',track:'2',length:'1:02',original:'b.flac'},
  {name:'01 first.mp3',title:'First',track:'1',length:'03:04',original:'a.flac'},
  {name:'01 duplicate.mp3',original:'a.flac'},
  {name:'private.mp3',private:true}, {name:'art.jpg'}, {name:'lossless.flac'}
]};
const album = api.album(base, 'sample', 'pd');
assert.equal(album.tracks.length,2);
assert.equal(album.tracks[0].name,'First');
assert.equal(album.tracks[0].secs,184);
assert.match(album.tracks[0].url,/01%20first.mp3$/);
assert.equal(album.downloadable,true);
const multidisc = api.album({...base,files:[{name:'show-d2t01.mp3',track:'1'}, {name:'show-d1t02.mp3',track:'2'}, {name:'show-d1t01.mp3',track:'1'}]},'multi','pd');
assert.deepEqual(multidisc.tracks.map(t=>t.file),['show-d1t01.mp3','show-d1t02.mp3','show-d2t01.mp3']);
assert.equal(album.composer,'One, Two');
assert.throws(()=>api.album(base,'../escape','pd'));
assert.throws(()=>api.album({...base,is_dark:true},'sample','pd'));
assert.throws(()=>api.album({...base,files:[]},'sample','pd'));
assert.throws(()=>api.album({...base,metadata:{title:'Unknown license'}},'sample','pd'));
const live = api.album({...base,metadata:{...base.metadata,collection:['etree'],licenseurl:''}},'concert','live');
assert.equal(live.downloadable,false);
assert.equal(live.license,'Artist-permitted live recording');
assert.equal(api.license('https://creativecommons.org/licenses/by-nc-sa/4.0/'),'CC BY-NC-SA 4.0');
const url = new URL(api.searchUrl('Miles Davis','live',2));
assert.equal(url.searchParams.get('page'),'2');
assert.match(url.searchParams.get('q'),/mediatype:\(etree OR audio\)/);
assert.match(url.searchParams.get('q'),/collection:\(etree OR GratefulDead\)/);
assert.match(url.searchParams.get('q'),/title:"Miles"/);
assert.match(new URL(api.searchUrl('', 'pd')).searchParams.get('q'),/licenseurl:\*publicdomain\*/);
// Callback failures are surfaced, not treated as an empty successful search.
api.request({http:(u,o,cb)=>cb({status:503})},'https://example.invalid',err=>assert.ok(err));
api.request({},'',err=>assert.ok(err));
// Simulate a public-domain query replaced by Live concerts, then late responses.
global.fieldInput=()=>({changed:false});
global.pageListInput=()=>false;
const discover=require('../os/apps/media/music@full/discover.js');
const pending=[];
const env={state:{archiveQuery:'',archiveMode:'pd'},input:{},http:(u,o,cb)=>pending.push({u,cb}),timer:()=>{},hideKeyboard:()=>{}};
discover.search(env,1);
env.state.archiveMode='live'; discover.search(env,1);
pending[1].cb({status:200,json:{response:{numFound:1,docs:[{identifier:'new'}]}}});
pending[0].cb({status:200,json:{response:{numFound:1,docs:[{identifier:'old'}]}}});
env.input.hit='archive_item_0';let opened=null;
discover.onInput(env,a=>{opened=a;});
assert.match(pending[2].u,/metadata\/new$/);
discover.cancel(env);
pending[2].cb({status:200,json:{...base,metadata:{...base.metadata,collection:['etree']}}});
assert.equal(opened,null,'leaving Discover must cancel pending album navigation');
env.state.archiveMode='pd';
discover.search(env,1);
pending[3].cb({status:200,json:{response:{numFound:45,docs:[{identifier:'next'}]}}});
env.input.hit='archive_more'; discover.onInput(env,()=>{});
assert.equal(new URL(pending[4].u).searchParams.get('page'),'2');
pending[4].cb({status:200,json:{response:{numFound:45,docs:[{identifier:'next'}]}}});
env.input.hit='archive_item_0'; discover.onInput(env,a=>{opened=a;});
pending[5].cb({status:200,json:base});
assert.equal(opened.id,'ia-next');
assert.equal(opened.downloadable,true);
console.log('Music archive: metadata, URLs, licenses, ordering, errors and stale callbacks PASS');
