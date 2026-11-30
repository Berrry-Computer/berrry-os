// _deck.js -- decks for app.deck and the office bridge (docs/office.md).
// A deck is office/<name>/pages.json: the same pages app.pager presents
// ({type:'slide', title, heading, body, bullets, footer, notes}, or widget /
// mermaid pages). .pptx is edited in place through lib/_pptx.js (only the
// slides and parts that changed); old .ppt opens read-only; saveAs makes a
// deck from either.
//
//   open(env, path) -> { path, pages, readOnly, kept, kind: 'deck'|'pptx'|'ppt' }
//   save(env, deck) -> bool              pages.json pretty-printed, or the
//                                        .pptx rewritten; deck.dropped lists
//                                        edits a .pptx slide had no box for
//   saveAs(env, deck, dir) -> path        office/<dir>/pages.json (never overwrites)
//   toText(page) / fromText(text, old)    a slide as editable text:
//       # Heading / body lines / - bullet (indent kept) / > footer / Notes: ...
//     a widget or diagram page edits as its JSON
//   name(path)                            what to call it on screen

function kind(path) {
  if (/\.pptx$/i.test(path)) return 'pptx';
  if (/\.ppt$/i.test(path)) return 'ppt';
  return 'deck';
}

function name(path) {
  var k = kind(path);
  if (k !== 'deck') return path.split('/').pop().replace(/\.pptx?$/i, '');
  var parts = path.split('/');
  return parts[parts.length - 1] === 'pages.json' ? parts[parts.length - 2] : parts.pop().replace(/\.json$/, '');
}

function open(env, path) {
  var k = kind(path);
  if (k !== 'deck') {
    var bytes = env.fs.readBytes(path);
    if (!bytes) return null;
    var r = require(k === 'pptx' ? '_pptx' : '_ppt').read(bytes);
    return { path: path, kind: k, pages: r.pages, readOnly: k === 'ppt', kept: r.kept,
             bytes: k === 'pptx' ? bytes : null, orig: k === 'pptx' ? JSON.parse(JSON.stringify(r.pages)) : null };
  }
  var raw = env.fs.read(path);
  if (raw == null) return null;
  var j = JSON.parse(raw);
  return { path: path, kind: 'deck', pages: Array.isArray(j) ? j : (j.pages || []), readOnly: false, kept: [], wrapped: !Array.isArray(j), extra: Array.isArray(j) ? null : j };
}

function serialize(deck) {
  var out = {};
  if (deck.extra) for (var k in deck.extra) out[k] = deck.extra[k];
  out.pages = deck.pages;
  return JSON.stringify(out, null, 2) + '\n';
}

function save(env, deck) {
  if (deck.readOnly) return false;
  if (deck.kind === 'pptx') {
    var PX = require('_pptx'), res = PX.write(deck.bytes, deck.orig, deck.pages);
    var w = env.fs.writeBytes(deck.path, res.bytes);
    if (typeof w === 'number' ? w < 0 : w === false) return false;
    // Re-read: new slides now have their parts (_slide), and this is the new baseline.
    var r = PX.read(res.bytes);
    deck.bytes = res.bytes; deck.pages = r.pages; deck.orig = JSON.parse(JSON.stringify(r.pages));
    deck.dropped = res.dropped;
    require('_filechange').changed(deck.path, 'deck');
    return true;
  }
  var ok = env.fs.write(deck.path, serialize(deck)) !== false;
  if (ok) require('_filechange').changed(deck.path, 'deck');
  return ok;
}

function saveAs(env, deck, dir) {
  var path = 'office/' + dir + '/pages.json';
  if (env.fs.stat && env.fs.stat(path)) return null;
  var copy = { path: path, pages: deck.pages.map(function (p) {
    var q = {}; for (var k in p) if (k.charAt(0) !== '_') q[k] = p[k]; return q;   // drop _slide/_src
  }), extra: null };
  return env.fs.write(path, serialize(copy)) !== false ? path : null;
}

function isSlide(p) {
  return p && (p.type === 'slide' || p.type === 'presentation' || (!p.spec && !p.mermaid && p.type !== 'mermaid'));
}

function toText(p) {
  if (!isSlide(p)) return JSON.stringify(p, null, 2);
  var out = [];
  if (p.heading) out.push('# ' + p.heading);
  if (p.body) out.push(String(p.body));
  (p.bullets || []).forEach(function (b) {
    var m = /^(\s*)([\s\S]*)$/.exec(String(b));
    out.push(m[1] + '- ' + m[2]);
  });
  if (p.footer) out.push('> ' + p.footer);
  if (p.notes) out.push('Notes: ' + p.notes);
  return out.join('\n');
}

function fromText(text, old) {
  if (old && !isSlide(old)) return JSON.parse(text);
  var p = { type: 'slide' }, body = [], bullets = [], m;
  String(text).split('\n').forEach(function (l) {
    if ((m = /^#+\s+(.*)$/.exec(l))) p.heading = m[1].trim();
    else if ((m = /^(\s*)[-*•]\s+(.*)$/.exec(l))) bullets.push(m[1] + m[2]);
    else if ((m = /^>\s?(.*)$/.exec(l))) p.footer = m[1];
    else if ((m = /^notes:\s*(.*)$/i.exec(l))) p.notes = m[1];
    else if (l.trim()) body.push(l.trim());
  });
  if (body.length) p.body = body.join('\n');
  if (bullets.length) p.bullets = bullets;
  p.title = p.heading || (old && old.title) || 'Slide';
  // Keep fields this text form does not show (an agent's extras).
  if (old) for (var k in old) if (!(k in p) && ['heading', 'body', 'bullets', 'footer', 'notes', 'title', 'type'].indexOf(k) < 0) p[k] = old[k];
  return p;
}

// LCS over page JSON: which new pages are new/changed, how many went away.
function diff(a, b) {
  var ka = a.map(function (p) { return JSON.stringify(p); }), kb = b.map(function (p) { return JSON.stringify(p); });
  var n = ka.length, m = kb.length, i, j, dp = [];
  for (i = 0; i <= n; i++) dp.push(new Int32Array(m + 1));
  for (i = n - 1; i >= 0; i--) for (j = m - 1; j >= 0; j--)
    dp[i][j] = ka[i] === kb[j] ? dp[i + 1][j + 1] + 1 : Math.max(dp[i + 1][j], dp[i][j + 1]);
  var added = {}, removed = 0;
  i = 0; j = 0;
  while (i < n && j < m) {
    if (ka[i] === kb[j]) { i++; j++; }
    else if (dp[i + 1][j] >= dp[i][j + 1]) { removed++; i++; }
    else { added[j] = true; j++; }
  }
  removed += n - i;
  for (; j < m; j++) added[j] = true;
  return { added: added, removed: removed };
}

module.exports = { open: open, save: save, saveAs: saveAs, toText: toText, fromText: fromText,
                   diff: diff, kind: kind, name: name, isSlide: isSlide, serialize: serialize };
