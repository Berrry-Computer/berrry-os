// The Dial: Music as a radio. Each station turns a slice of the catalogue,
// the user's own files or a live Internet Archive search into a play queue,
// the way a station picks the next record. The archive stations are live
// in both senses: Live Wire and The Vault look for concerts played on
// today's calendar date, so the evening's show was recorded on this very
// night some years ago.
//
// A tuned queue is an ordinary player queue under queueKey 'radio:<id>';
// every item carries `tuning`, so the player hisses static while a stream
// connects (lib/_player.js, "Tuning static").
var api = require('./archive.js');
var CATALOG = require('./catalog.js');
var download = require('./download.js');

var STATIONS = [
  { id: 'bach', freq: 88.1, call: 'KBCH', name: 'Bach Hall', tag: 'All fugues, all the time',
    kind: 'catalog', albums: ['goldberg', 'artoffugue'],
    patter: ['Counterpoint, served warm.', 'Request line closed since 1750.',
             'Two hands, four voices, no waiting.', 'Stay tuned: the subject returns.'] },
  { id: 'keys', freq: 91.3, call: 'KEYS', name: 'Night Piano', tag: 'Lamps low, keys soft',
    kind: 'catalog', albums: ['chopin', 'beethoven'],
    patter: ['Eighty-eight keys and one lamp on.', 'Slippers recommended.',
             'Played by moonlight, mostly.', 'Nocturnes until further notice.'] },
  { id: 'live', freq: 94.5, call: 'KLIV', name: 'Live Wire', tag: 'Shows played on this date',
    kind: 'archive', scope: 'live', midSet: true,
    patter: ['Taped from the crowd, crowd included.', 'You joined mid-set. Nobody minds.',
             'Somebody in row J is yelling a request.', 'Tape-traded, never mastered.'] },
  { id: 'vault', freq: 97.7, call: 'KDED', name: 'The Vault', tag: 'The Grateful Dead, on this day',
    kind: 'archive', scope: 'dead', midSet: true,
    patter: ['Long jams ahead. Get comfortable.', 'Recorded somewhere in America.',
             'From the soundboard, more or less.', 'The tuning is part of the show.'] },
  { id: 'crate', freq: 100.9, call: 'KDIG', name: 'Crate Digger', tag: 'Dusty public-domain finds',
    kind: 'archive', scope: 'pd',
    patter: ['Nobody owns this one. Enjoy.', 'Pulled from the back of the crate.',
             'Free as in air.', 'Blow the dust off and drop the needle.'] },
  { id: 'mix', freq: 104.1, call: 'KMIX', name: 'Shuffle', tag: 'No plan. Good plan.',
    kind: 'shuffle',
    patter: ['The dice picked this one.', 'Anything can happen next.',
             'Programmed by a coin toss.'] },
  { id: 'mine', freq: 107.3, call: 'KYOU', name: 'Your Records', tag: 'From your own shelf',
    kind: 'library',
    patter: ['Your taste, on the air.', 'Straight from your Music folder.',
             'A request from you, to you.'] }
];
var FREQ_MIN = 87.5, FREQ_MAX = 108;

// Your Records is on the dial only when the library has files.
function list(env) {
  var files = env.state.files || [];
  return STATIONS.filter(function(st) { return st.id !== 'mine' || files.length > 0; });
}
function byId(env, id) {
  var l = list(env);
  for (var i = 0; i < l.length; i++) if (l[i].id === id) return l[i];
  return null;
}
// The station `delta` steps from `id` along the dial, wrapping at the ends.
function step(env, id, delta) {
  var l = list(env), i = 0;
  for (var k = 0; k < l.length; k++) if (l[k].id === id) i = k;
  return l[((i + delta) % l.length + l.length) % l.length];
}

function shuffle(a) {
  for (var i = a.length - 1; i > 0; i--) {
    var j = Math.floor(Math.random() * (i + 1)), t = a[i];
    a[i] = a[j]; a[j] = t;
  }
  return a;
}

function albumItems(env, a) {
  var out = [];
  for (var i = 0; i < a.tracks.length; i++) {
    var p = download.resolvePath(env, a, i);
    out.push({ name: a.tracks[i].name, path: p, secs: a.tracks[i].secs, stream: p === a.tracks[i].url,
               local: p !== a.tracks[i].url, tuning: true, by: a.composer, album: a.title });
  }
  return out;
}
function fileItems(files) {
  return files.map(function(f) {
    return { name: f.name, path: f.path, secs: f.secs, tuning: true, by: 'Your Music folder' };
  });
}

function monthDay(d) { return pad2(d.getMonth() + 1) + '-' + pad2(d.getDate()); }

// Pick one archive item for a scope: tonight's date first, the whole scope
// when the date has nothing, then open its metadata. A recording that turns
// out unplayable (no MP3s, wrong license) is skipped for the next pick.
function pickArchive(env, st, now, cb) {
  var md = monthDay(now), tried = 0;
  function search(dated) {
    var page = dated ? 1 : 1 + Math.floor(Math.random() * 8);
    api.request(env, api.stationUrl(st.scope, dated ? md : null, page, dated ? 100 : 50), function(err, data) {
      if (err) { cb(err); return; }
      var docs = (data.response && data.response.docs) || [];
      docs = docs.filter(function(d) {
        return api.validId(d.identifier) && (!dated || String(d.date || '').slice(5, 10) === md);
      });
      if (!docs.length) {
        if (dated) { search(false); return; }
        cb('Nothing on this frequency tonight.');
        return;
      }
      openOne(shuffle(docs), dated);
    });
  }
  function openOne(docs, dated) {
    var d = docs[tried++];
    if (!d || tried > 4) { cb('Static only. Try again in a moment.'); return; }
    api.request(env, 'https://archive.org/metadata/' + encodeURIComponent(d.identifier), function(err, data) {
      if (err) { cb(err); return; }
      var album;
      try { album = api.album(data, d.identifier, st.scope === 'pd' ? 'pd' : 'live'); }
      catch (e) { openOne(docs, dated); return; }
      cb(null, album, dated);
    });
  }
  search(st.scope !== 'pd');
}

// tune(env, station, cb): cb(err, {queue, index, show}) where show describes
// the archive recording on the air (null for the catalogue stations).
function tune(env, st, cb) {
  var s = env.state;
  if (st.kind === 'catalog') {
    var items = [];
    for (var i = 0; i < CATALOG.length; i++)
      if (st.albums.indexOf(CATALOG[i].id) >= 0) items = items.concat(albumItems(env, CATALOG[i]));
    cb(null, { queue: shuffle(items).slice(0, 60), index: 0, show: null });
    return;
  }
  if (st.kind === 'shuffle') {
    var all = [], shelf = CATALOG.concat(s.archiveAlbums || []);
    for (var k = 0; k < shelf.length; k++) all = all.concat(albumItems(env, shelf[k]));
    all = all.concat(fileItems(s.files || []));
    cb(null, { queue: shuffle(all).slice(0, 80), index: 0, show: null });
    return;
  }
  if (st.kind === 'library') {
    var f = fileItems(s.files || []);
    if (!f.length) { cb('Your Music folder is empty.'); return; }
    cb(null, { queue: shuffle(f), index: 0, show: null });
    return;
  }
  pickArchive(env, st, new Date(env.system && env.system.time || Date.now()), function(err, album, dated) {
    if (err) { cb(err); return; }
    var q = albumItems(env, album);
    // Live stations join the show mid-set, like turning the radio on.
    var idx = st.midSet && q.length > 3 ? Math.floor(Math.random() * Math.ceil(q.length * 0.6)) : 0;
    cb(null, { queue: q, index: idx, show: {
      title: album.title, creator: album.composer, date: album.date || '', venue: album.venue || '',
      coverage: album.coverage || '', onThisDay: !!dated, album: album } });
  });
}

// One line of DJ chatter for what is on: a greeting for the hour, the
// station's own lines, and what comes next.
function patter(env, st, status, show) {
  if (!st) return '';
  var lines = st.patter.slice();
  var h = new Date(env.system && env.system.time || Date.now()).getHours();
  lines.push(h < 5 ? 'Still up? Same here.' : h < 12 ? 'Good morning, early birds.' :
             h < 18 ? 'Afternoon session, no commercials.' : 'Good evening, night owls.');
  if (show && show.onThisDay && show.date) {
    var yrs = new Date(env.system && env.system.time || Date.now()).getFullYear() - parseInt(show.date, 10);
    if (yrs > 0) lines.push('Played ' + yrs + (yrs === 1 ? ' year' : ' years') + ' ago tonight.');
  }
  var nx = status && status.queue[status.index + 1];
  if (nx) lines.push('Coming up: ' + nx.name.replace(/\.(mp3|m4a|ogg|wav|flac|aac)$/i, '') + '.');
  var seed = (status ? status.index : 0) + st.id.length;
  return lines[seed % lines.length];
}

module.exports = { STATIONS: STATIONS, FREQ_MIN: FREQ_MIN, FREQ_MAX: FREQ_MAX, list: list,
                   byId: byId, step: step, tune: tune, patter: patter };
