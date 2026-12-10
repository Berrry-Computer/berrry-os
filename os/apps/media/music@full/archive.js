// Internet Archive search/metadata adapter. No credentials, scraping or audio proxies.
var BASE = 'https://archive.org/';
function text(v) { return (Array.isArray(v) ? v.join(', ') : String(v || '')).replace(/<[^>]*>/g, '').replace(/\s+/g, ' ').trim(); }
function validId(id) { return /^[A-Za-z0-9][A-Za-z0-9_.-]{0,199}$/.test(id); }
function license(value) {
  var v = text(value);
  if (/creativecommons\.org\/publicdomain\/zero\//i.test(v)) return 'CC0';
  if (/creativecommons\.org\/publicdomain\/mark\//i.test(v)) return 'Public domain mark';
  var cc = v.match(/creativecommons\.org\/licenses\/([a-z-]+)\/([\d.]+)/i);
  return cc ? 'CC ' + cc[1].toUpperCase() + ' ' + cc[2] : 'See source rights';
}
function searchUrl(query, mode, page) {
  var scope = mode === 'live' ? 'collection:(etree OR GratefulDead)' : '(collection:audio_music OR subject:music) AND licenseurl:*publicdomain*';
  // Treat the user's words as literal terms, never as query operators.
  var terms = text(query).slice(0, 160).split(/\s+/).filter(Boolean).map(function(t) {
    var term = t.replace(/["\\]/g, '');
    return '(title:"' + term + '" OR creator:"' + term + '")';
  });
  var q = (mode === 'live' ? 'mediatype:(etree OR audio)' : 'mediatype:audio') + ' AND NOT collection:(librivoxaudio OR audio_bookspoetry) AND (' + scope + ')' + (terms.length ? ' AND (' + terms.join(' AND ') + ')' : '');
  return BASE + 'advancedsearch.php?q=' + encodeURIComponent(q) +
    '&fl[]=identifier&fl[]=title&fl[]=creator&fl[]=date&fl[]=licenseurl&rows=20&page=' + Math.max(1, page || 1) + '&sort[]=downloads+desc&output=json';
}
// The Dial's archive stations: a broad, popular slice of one scope. With
// monthDay ("12-10") only shows played on that calendar date match.
var STATION_SCOPES = {
  live: 'mediatype:etree AND collection:etree AND NOT collection:GratefulDead',
  dead: 'collection:GratefulDead',
  pd: 'mediatype:audio AND NOT collection:(librivoxaudio OR audio_bookspoetry) AND (collection:audio_music OR subject:music) AND licenseurl:*publicdomain*'
};
function stationUrl(scope, monthDay, page, rows) {
  var q = '(' + STATION_SCOPES[scope] + ')' + (monthDay ? ' AND title:"' + monthDay.replace(/[^0-9-]/g, '') + '"' : '');
  return BASE + 'advancedsearch.php?q=' + encodeURIComponent(q) +
    '&fl[]=identifier&fl[]=title&fl[]=creator&fl[]=date&fl[]=venue&fl[]=coverage&rows=' + (rows || 50) +
    '&page=' + Math.max(1, page || 1) + '&sort[]=downloads+desc&output=json';
}
function seconds(v) {
  var a = String(v || '').split(':'), n = 0;
  for (var i = 0; i < a.length; i++) n = n * 60 + (parseFloat(a[i]) || 0);
  return Math.max(0, Math.round(n));
}
function album(data, id, mode) {
  if (!validId(id) || !data || !data.metadata || data.is_dark || data.is_restricted) throw Error('This recording is unavailable.');
  var m = data.metadata, files = data.files || [], seen = Object.create(null), tracks = [];
  var collections = Array.isArray(m.collection) ? m.collection : [m.collection];
  var live = mode === 'live' || collections.indexOf('etree') >= 0 || collections.indexOf('GratefulDead') >= 0;
  var rights = license(m.licenseurl);
  if (mode === 'pd' && rights !== 'CC0' && rights !== 'Public domain mark') throw Error('No public-domain recording license found. Check Source for details.');
  for (var i = 0; i < files.length; i++) {
    var f = files[i], name = String(f.name || '');
    if (!/\.mp3$/i.test(name) || (f.private && f.private !== 'false')) continue;
    var key = f.original || name;
    if (seen[key]) continue;
    seen[key] = true;
    tracks.push({name: text(f.title) || name.replace(/\.mp3$/i, ''),
      url: BASE + 'download/' + encodeURIComponent(id) + '/' + name.split('/').map(encodeURIComponent).join('/'),
      secs: seconds(f.length), order: parseInt(f.track, 10) || 0,
      disc: parseInt(f.disc || f.discnumber, 10) || Number((name.match(/(?:^|[-_.])d(\d+)t\d/i) || [])[1]) || 1, file: name});
  }
  tracks.sort(function(a, b) { return a.disc - b.disc || (a.order && b.order ? a.order - b.order : 0) || a.file.localeCompare(b.file); });
  if (!tracks.length) throw Error('No playable MP3 tracks in this item. Try another recording.');
  var restricted = data.is_restricted || m.no_download || m.nodownload;
  return { id: 'ia-' + id, archiveId: id, title: text(m.title) || id,
    composer: text(m.creator) || 'Unknown artist', artist: live ? 'Live concert' : 'Internet Archive',
    source: 'archive.org/details/' + id, date: text(m.date).slice(0, 10),
    venue: text(m.venue), coverage: text(m.coverage), license: live && rights === 'See source rights' ? 'Artist-permitted live recording' : rights,
    // Public domain/CC0 downloads use our existing offline pipeline. Live
    // recordings stay streaming-only here because band policies vary.
    downloadable: !restricted && !live && (rights === 'CC0' || rights === 'Public domain mark'),
    tracks: tracks };
}
function request(env, url, cb) {
  if (!env.http) { cb('Network access is unavailable.'); return; }
  env.http(url, {}, function(res) {
    var data = res && res.json;
    if (!data && res && res.body) { try { data = JSON.parse(res.body); } catch (_) {} }
    if (!res || res.status >= 400 || !data || data.error) { cb('Archive could not be reached. Try again.'); return; }
    cb(null, data);
  });
}
module.exports = {text:text, license:license, validId:validId, searchUrl:searchUrl, stationUrl:stationUrl, album:album, request:request};
