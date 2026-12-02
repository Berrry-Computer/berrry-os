// _docx.js -- Word .docx as Markdown, and edits written back in place
// (docs/office.md). Headings (Heading N / Title styles, outline levels),
// bullet and numbered lists, bold, tables, hyperlinks. What Markdown cannot
// hold is counted in `kept`.
//
//   read(u8, {revisions}) -> { md, kept, blocks: [{type, start, end, rev}], revisions: {count, authors} }
//     one Markdown block per body paragraph/table, in order. revisions: true
//     shows tracked deletions as ~~struck~~ (else read as accepted).
//   edit(u8, i, md, {track, author}) -> u8     replace block i ('' deletes it); a table
//                                               block takes a Markdown table (cells by
//                                               position; rows added/removed at the end)
//   insert(u8, after, md, {track, author}) -> u8   new paragraph after block `after` (-1: at the end)
//   accept(u8) / reject(u8) -> u8               every tracked change in the body
//   create(md, {image(url) -> bytes}) -> u8      a new .docx from Markdown (export);
//                                                image blocks become inline pictures
//   comment(u8, i, text, {author}) -> u8         a Word comment anchored on block i
//   read(...).comments: [{id, author, date, text, block}]
// Only word/document.xml changes, and in it only the paragraph touched:
// pPr (style, numbering) is kept, runs are rebuilt from the Markdown with
// the first run's formatting. track: true writes a real Word revision
// (w:del + w:ins, author) that Word shows like any other.

var Z = require('_fflate');
var X = require('_xml');

function str(files, p) { return files[p] ? Z.strFromU8(files[p]) : null; }

// Direct child elements of `el` (or of the whole string from `from`).
function children(xml, el, fn) {
  var pos = el.inner[0], end = el.inner[1];
  while (pos < end) {
    var next = null;
    X.tags(xml, function (t) { next = t; return false; }, pos);
    if (!next || next.start >= end || next.close) return;
    var e = next.self ? { start: next.start, end: next.end, inner: [next.end, next.end] } : X.element(xml, next);
    if (!e) return;
    fn(next, e);
    pos = e.end;
  }
}

function attr(t, name) { var a = t.attrs(); return a['w:' + name] != null ? a['w:' + name] : a[name]; }
function on(t) { var v = attr(t, 'val'); return v == null || !/^(0|false|off|none)$/i.test(v); }

function readStyles(xml) {
  var out = {};
  if (!xml) return out;
  X.tags(xml, function (t) {
    if (t.local !== 'style' || t.close || t.self) return;
    var id = attr(t, 'styleId'), el = X.element(xml, t), name = '', outline = null;
    X.tags(xml, function (u) {
      if (u.start >= el.inner[1]) return false;
      if (u.local === 'name' && !u.close) name = attr(u, 'val') || '';
      if (u.local === 'outlineLvl' && !u.close) outline = +attr(u, 'val');
    }, el.inner[0]);
    var m = /^heading\s*(\d)$/i.exec(name) || /^Heading(\d)$/.exec(id || '');
    var level = m ? +m[1] : /^title$/i.test(name) ? 1 : outline != null && outline < 6 ? outline + 1 : 0;
    out[id] = { level: level, list: /list/i.test(name) };
  });
  return out;
}

function readNumbering(xml) {
  var abs = {}, nums = {};
  if (!xml) return function () { return 'bullet'; };
  X.tags(xml, function (t) {
    if (t.close || t.self) return;
    if (t.local === 'abstractNum') {
      var id = attr(t, 'abstractNumId'), el = X.element(xml, t), lvl = null;
      abs[id] = {};
      X.tags(xml, function (u) {
        if (u.start >= el.inner[1]) return false;
        if (u.local === 'lvl' && !u.close) lvl = attr(u, 'ilvl');
        if (u.local === 'numFmt' && !u.close && lvl != null) abs[id][lvl] = attr(u, 'val');
      }, el.inner[0]);
    } else if (t.local === 'num') {
      var nid = attr(t, 'numId'), e2 = X.element(xml, t);
      X.tags(xml, function (u) {
        if (u.start >= e2.inner[1]) return false;
        if (u.local === 'abstractNumId' && !u.close) nums[nid] = attr(u, 'val');
      }, e2.inner[0]);
    }
  });
  return function (numId, ilvl) {
    var a = abs[nums[numId]];
    var f = a && a[ilvl || '0'];
    return f && f !== 'bullet' && f !== 'none' ? 'ordered' : 'bullet';
  };
}

// One <w:p>: style, list info and Markdown-ish inline text.
function paragraph(xml, el, counts, opts) {
  opts = opts || {};
  var p = { style: null, numId: null, ilvl: 0, outline: null, text: '', rev: false, pics: [], cids: [] };
  var inDel = 0, inRun = false, inRPr = false, bold = false, out = [], inInstr = 0;
  X.tags(xml, function (t) {
    if (t.start >= el.inner[1]) return false;
    var L = t.local;
    if (L === 'del' || L === 'ins' || L === 'moveFrom' || L === 'moveTo') {
      if (!t.close) {
        p.rev = true;
        var au = attr(t, 'author');
        if (au && counts.authors && counts.authors.indexOf(au) < 0) counts.authors.push(au);
        if (!t.self) counts.changes++;
      }
      if (L === 'del' || L === 'moveFrom') { if (t.close) inDel--; else if (!t.self) inDel++; }
      return;
    }
    if (L === 'pStyle' && !t.close) p.style = attr(t, 'val');
    else if (L === 'numId' && !t.close) p.numId = attr(t, 'val');
    else if (L === 'ilvl' && !t.close) p.ilvl = +attr(t, 'val') || 0;
    else if (L === 'outlineLvl' && !t.close && !inRun) p.outline = +attr(t, 'val');
    else if (L === 'r') { if (t.close) inRun = false; else if (!t.self) { inRun = true; bold = false; } }
    else if (L === 'rPr' && inRun) inRPr = !t.close && !t.self;
    else if (L === 'b' && inRPr && !t.close) bold = on(t);
    else if (L === 'instrText') { if (t.close) inInstr--; else if (!t.self) inInstr++; }
    else if (L === 't' && !t.close && !t.self && inRun && !inDel && !inInstr) {
      out.push({ t: X.text(xml, X.element(xml, t)), b: bold });
    }
    else if (L === 'delText' && !t.close && !t.self && inRun && opts.revisions) {
      out.push({ t: X.text(xml, X.element(xml, t)), b: false, del: true });
    }
    else if ((L === 'tab') && inRun && !t.close) out.push({ t: ' ', b: false });
    else if ((L === 'br' || L === 'cr') && inRun && !t.close) out.push({ t: ' ', b: false });
    else if ((L === 'drawing' || L === 'pict') && !t.close && !t.self) counts.images++;
    else if ((L === 'blip' || L === 'imagedata') && !t.close) { var at = t.attrs(), rid = at['r:embed'] || at['r:id']; if (rid) p.pics.push({ rid: rid }); }
    else if (L === 'extent' && !t.close && p.pics.length === 0) { var ex = t.attrs(); p.ext = { cx: +ex.cx, cy: +ex.cy }; }
    else if ((L === 'commentReference' || L === 'commentRangeStart') && !t.close) { var cid = attr(t, 'id'); if (cid != null && p.cids.indexOf(cid) < 0) { p.cids.push(cid); if (L === 'commentReference') counts.comments++; } }
    else if (L === 'footnoteReference' && !t.close) counts.notes++;
  }, el.inner[0]);
  // Merge runs, wrapping bold stretches in ** (spaces kept outside the stars).
  var s = '', i = 0;
  while (i < out.length) {
    var b = out[i].b, dl = !!out[i].del, chunk = '';
    while (i < out.length && out[i].b === b && !!out[i].del === dl) chunk += out[i++].t;
    if (dl && chunk.trim()) {
      var md0 = /^(\s*)([\s\S]*?)(\s*)$/.exec(chunk);
      s += md0[1] + '~~' + md0[2] + '~~' + md0[3];
    } else if (b && chunk.trim()) {
      var m = /^(\s*)([\s\S]*?)(\s*)$/.exec(chunk);
      s += m[1] + '**' + m[2] + '**' + m[3];
    } else s += chunk;
  }
  p.text = s.replace(/\s+/g, ' ').trim();
  return p;
}

function cellText(xml, el, counts, opts) {
  var parts = [];
  children(xml, el, function (t, e) {
    if (t.local === 'p') { var p = paragraph(xml, e, counts, opts); if (p.text) parts.push(p.text); }
    else if (t.local === 'tbl') parts.push('(table)');
  });
  return parts.join(' ').replace(/\|/g, '\\|');
}

function table(xml, el, counts, opts) {
  var rows = [];
  children(xml, el, function (t, e) {
    if (t.local !== 'tr') return;
    var cells = [];
    children(xml, e, function (u, ce) { if (u.local === 'tc') cells.push(cellText(xml, ce, counts, opts)); });
    rows.push(cells);
  });
  if (!rows.length) return '';
  var n = Math.max.apply(null, rows.map(function (r) { return r.length; }));
  var line = function (r) { var c = r.slice(); while (c.length < n) c.push(''); return '| ' + c.join(' | ') + ' |'; };
  var out = [line(rows[0]), '|' + new Array(n + 1).join('---|')];
  for (var i = 1; i < rows.length; i++) out.push(line(rows[i]));
  return out.join('\n');
}

function open(u8) {
  var files = Z.unzipSync(u8);
  var doc = str(files, 'word/document.xml');
  if (!doc) throw new Error('not a Word document');
  var body = null;
  X.tags(doc, function (t) { if (t.local === 'body' && !t.close) { body = X.element(doc, t); return false; } });
  if (!body) throw new Error('document has no body');
  return { files: files, doc: doc, body: body };
}

function read(u8, opts) {
  opts = opts || {};
  var o = open(u8), files = o.files, doc = o.doc, body = o.body;
  var styles = readStyles(str(files, 'word/styles.xml'));
  var listKind = readNumbering(str(files, 'word/numbering.xml'));
  var counts = { images: 0, comments: 0, changes: 0, notes: 0, authors: [] };
  var blocks = [], counters = {}, prevList = false, rels = {};
  var rx = str(files, 'word/_rels/document.xml.rels');
  if (rx) X.tags(rx, function (t) {
    if (t.local !== 'Relationship' || t.close) return;
    var a = t.attrs();
    if (/\/image$/.test(a.Type || '') && a.TargetMode !== 'External') rels[a.Id] = 'word/' + a.Target.replace(/^\.\//, '').replace(/^\/word\//, '');
  });
  children(doc, body, function (t, e) {
    if (t.local === 'tbl') {
      var tb = table(doc, e, counts, opts);
      if (tb) { blocks.push({ s: tb, type: 'table', start: e.start, end: e.end, rev: /<w:(ins|del)\b/.test(doc.slice(e.start, e.end)) }); prevList = false; }
      return;
    }
    if (t.local !== 'p') return;
    var p = paragraph(doc, e, counts, opts);
    if (!p.text && p.pics.length && rels[p.pics[0].rid]) {
      // A picture-only paragraph is an image block (docx: = a part in this package).
      var tg = rels[p.pics[0].rid];
      blocks.push({ s: '![' + (p.ext && p.ext.cx ? Math.round(p.ext.cx / 9525) + 'x' + Math.round(p.ext.cy / 9525) : 'picture') + '](docx:' + tg + ')', type: 'img', start: e.start, end: e.end, rev: p.rev });
      counts.images -= p.pics.length;
      prevList = false;
      return;
    }
    if (!p.text) { prevList = false; return; }
    var b = { type: 'p', start: e.start, end: e.end, rev: p.rev, cids: p.cids };
    var st = styles[p.style] || {}, level = st.level || (p.outline != null && p.outline < 6 ? p.outline + 1 : 0);
    if (level) { b.s = new Array(Math.min(level, 6) + 1).join('#') + ' ' + p.text.replace(/\*\*/g, ''); b.type = 'h'; blocks.push(b); prevList = false; return; }
    if (p.numId != null && p.numId !== '0') {
      var kind = listKind(p.numId, String(p.ilvl)), key = p.numId + ':' + p.ilvl;
      if (!prevList) counters = {};
      counters[key] = (counters[key] || 0) + 1;
      var pad = new Array(p.ilvl + 1).join('  ');
      b.s = pad + (kind === 'ordered' ? counters[key] + '. ' : '- ') + p.text; b.type = 'li'; b.list = true;
      blocks.push(b);
      prevList = true;
      return;
    }
    // A paragraph that only looks like Markdown syntax stays a paragraph.
    b.s = /^([-*+] |\d+[.)] |#|>|\||`{3})/.test(p.text) ? '\u200B' + p.text : p.text;
    blocks.push(b);
    prevList = false;
  });
  var md = '';
  blocks.forEach(function (b, i) {
    if (i) md += b.list && blocks[i - 1].list ? '\n' : '\n\n';
    md += b.s;
  });
  var kept = [];
  if (counts.images > 0) kept.push(counts.images + (counts.images === 1 ? ' inline image' : ' inline images'));
  // Comments: the text from comments.xml, each on the block it is anchored to.
  var comments = [], cx = str(files, 'word/comments.xml');
  if (cx) X.tags(cx, function (t) {
    if (t.local !== 'comment' || t.close || t.self) return;
    var el = X.element(cx, t), a = t.attrs(), parts = [];
    X.tags(cx, function (u) {
      if (u.start >= el.inner[1]) return false;
      if (u.local === 'p' && !u.close && !u.self) { var pp = paragraph(cx, X.element(cx, u), { images: 0, comments: 0, changes: 0, notes: 0 }); if (pp.text) parts.push(pp.text); }
    }, el.inner[0]);
    var id = a['w:id'], bi = -1;
    blocks.forEach(function (b, k) { if (bi < 0 && b.cids && b.cids.indexOf(id) >= 0) bi = k; });
    comments.push({ id: id, author: a['w:author'] || '', date: a['w:date'] || '', text: parts.join(' '), block: bi });
  });
  if (counts.comments && !comments.length) kept.push(counts.comments + (counts.comments === 1 ? ' comment' : ' comments'));
  if (counts.changes && !opts.revisions) kept.push(counts.changes + ' tracked ' + (counts.changes === 1 ? 'change' : 'changes') + ' (shown accepted)');
  if (counts.notes) kept.push(counts.notes + ' footnotes');
  if (Object.keys(files).some(function (k) { return /^word\/(header|footer)\d*\.xml$/.test(k); })) kept.push('headers and footers');
  return { md: md + '\n', kept: kept, revisions: { count: counts.changes, authors: counts.authors }, comments: comments,
           blocks: blocks.map(function (b) { return { type: b.type, start: b.start, end: b.end, rev: !!b.rev }; }) };
}

// ---- writing --------------------------------------------------------------

function save(o, doc) {
  var files = {};
  for (var k in o.files) files[k] = o.files[k];
  files['word/document.xml'] = Z.strToU8(doc);
  return Z.zipSync(files, { level: 6 });
}

function nextId(doc) {
  var max = 0, re = /w:id="(\d+)"/g, m;
  while ((m = re.exec(doc))) if (+m[1] > max) max = +m[1];
  return max + 1;
}

function revAttrs(id, opts) {
  var d = new Date().toISOString().replace(/\.\d+Z$/, 'Z');
  return ' w:id="' + id + '" w:author="' + X.encodeAttr(opts.author || 'Agent') + '" w:date="' + d + '"';
}

// The paragraph's own <w:pPr> (style, numbering), verbatim.
function pPrOf(p) {
  var m = /^<w:p\b[^>]*>\s*(<w:pPr\b[^>]*\/>|<w:pPr\b[^>]*>[\s\S]*?<\/w:pPr>)/.exec(p);
  return m ? m[1] : '';
}

// Formatting of the first run (fonts, size), minus bold: the template for new runs.
function baseRPr(p) {
  var m = /<w:r\b[^>]*>\s*<w:rPr>([\s\S]*?)<\/w:rPr>/.exec(p.replace(/<w:pPr\b[\s\S]*?<\/w:pPr>/, ''));
  return m ? m[1].replace(/<w:bC?s?\b[^>]*\/>/g, '').replace(/<w:b\b[^>]*\/>/g, '') : '';
}

// Runs from Markdown inline text (bold kept, the rest plain).
function runsXml(md, rpr) {
  var MD = require('_md');
  return MD.runs(md).map(function (r) {
    var pr = rpr + (r.b ? '<w:b/>' : '');
    return '<w:r>' + (pr ? '<w:rPr>' + pr + '</w:rPr>' : '') + '<w:t xml:space="preserve">' + X.encode(r.t) + '</w:t></w:r>';
  }).join('');
}

// The words of a Markdown block, without its block syntax.
function textOf(md) {
  return String(md).replace(/^\u200B/, '').replace(/\n/g, ' ')
    .replace(/^\s*#{1,6}\s+/, '').replace(/^\s*([-*+]|\d+[.)])\s+(\[[ xX]\]\s+)?/, '').replace(/^\s*>\s?/, '').trim();
}

// Every run in a paragraph (also inside hyperlinks), as XML.
function runsOf(p) {
  var out = [], re = /<w:r\b[^>]*>[\s\S]*?<\/w:r>/g, m, body = p.replace(/<w:pPr\b[\s\S]*?<\/w:pPr>/, '');
  while ((m = re.exec(body))) out.push(m[0]);
  return out;
}

function toDel(runs) {
  return runs.map(function (r) {
    return r.replace(/<w:t\b/g, '<w:delText').replace(/<\/w:t>/g, '</w:delText>')
            .replace(/<w:instrText\b/g, '<w:delInstrText').replace(/<\/w:instrText>/g, '</w:delInstrText>');
  }).join('');
}

function block(u8, i) {
  var o = open(u8), r = read(u8, { revisions: true }), b = r.blocks[i];
  if (!b) throw new Error('no block ' + i + ' (have ' + r.blocks.length + ')');
  return { o: o, b: b, xml: o.doc.slice(b.start, b.end) };
}

// Direct children of the root element of a standalone XML string.
function kids(xml, local) {
  var root = null, out = [];
  X.tags(xml, function (t) { if (!t.close) { root = t; return false; } });
  if (!root || root.self) return out;
  children(xml, X.element(xml, root), function (t, e) { if (!local || t.local === local) out.push({ start: e.start, end: e.end, xml: xml.slice(e.start, e.end) }); });
  return out;
}

function mdRows(md) {
  return String(md).split('\n').filter(function (l) { return /^\s*\|/.test(l) && !/^\s*\|?\s*:?-{2,}/.test(l.replace(/^\s*\|/, '')); })
    .map(function (l) {
      return l.trim().replace(/^\||\|$/g, '').split(/(?<!\\)\|/).map(function (c) { return c.trim().replace(/\\\|/g, '|'); });
    });
}

// A cell with new text: tcPr kept, first paragraph's pPr / run format reused.
function cellXml(tc, text, opts, id, rowIns) {
  var open0 = /^<w:tc\b[^>]*>/.exec(tc)[0], tcPr = (/<w:tcPr\b[^>]*\/>|<w:tcPr\b[\s\S]*?<\/w:tcPr>/.exec(tc) || [''])[0];
  var ps = kids(tc, 'p'), p0 = ps.length ? ps[0].xml : '<w:p></w:p>', pPr = pPrOf(p0), rpr = baseRPr(p0);
  var runs = runsXml(text, rpr);
  if (!opts.track) return open0 + tcPr + '<w:p>' + pPr + runs + '</w:p></w:tc>';
  var body = ps.map(function (p, j) {
    var old = runsOf(p.xml), o = /^<w:p\b[^>]*>/.exec(p.xml)[0] + pPrOf(p.xml);
    var del = old.length && !rowIns ? '<w:del' + revAttrs(id.n++, opts) + '>' + toDel(old) + '</w:del>' : '';
    return o + del + (j === 0 && text ? '<w:ins' + revAttrs(id.n++, opts) + '>' + runs + '</w:ins>' : '') + '</w:p>';
  }).join('') || '<w:p>' + pPr + (text ? '<w:ins' + revAttrs(id.n++, opts) + '>' + runs + '</w:ins>' : '') + '</w:p>';
  return open0 + tcPr + body + '</w:tc>';
}

// Mark a whole row inserted/deleted (w:trPr) for a tracked change.
function markRow(tr, kind, opts, id) {
  var mark = '<w:' + kind + revAttrs(id.n++, opts) + '/>';
  if (/<w:trPr\b[^>]*\/>/.test(tr)) return tr.replace(/<w:trPr\b[^>]*\/>/, '<w:trPr>' + mark + '</w:trPr>');
  if (/<w:trPr\b/.test(tr)) return tr.replace(/<\/w:trPr>/, mark + '</w:trPr>');
  return tr.replace(/^(<w:tr\b[^>]*>)/, '$1<w:trPr>' + mark + '</w:trPr>');
}

function editTable(k, md, opts) {
  var tbl = k.xml, rows = kids(tbl, 'tr'), want = mdRows(md), counts = { images: 0, comments: 0, changes: 0, notes: 0 };
  if (!want.length) throw new Error('not a Markdown table');
  var id = { n: nextId(k.o.doc) }, edits = [];
  function cellsOf(tr) { return kids(tr, 'tc'); }
  function textOf2(tc) {
    return kids(tc, 'p').map(function (p) { return paragraph(p.xml, { inner: [0, p.xml.length] }, counts).text; }).filter(Boolean).join(' ');
  }
  rows.forEach(function (row, r) {
    var tr = row.xml, cells = cellsOf(tr);
    if (r >= want.length) {
      // Row removed.
      var gone = opts.track ? markRow(tr, 'del', opts, id).replace(/<w:r\b[^>]*>[\s\S]*?<\/w:r>/g, function (run) { return '<w:del' + revAttrs(id.n++, opts) + '>' + toDel([run]) + '</w:del>'; }) : '';
      edits.push({ start: row.start, end: row.end, xml: gone });
      return;
    }
    if (want[r].length > cells.length) throw new Error('row ' + (r + 1) + ' has ' + want[r].length + ' cells, the table ' + cells.length + ': columns cannot be added here');
    var out = tr, shift = 0;
    cells.forEach(function (c, ci) {
      var nt = want[r][ci] != null ? want[r][ci] : '';
      if (nt === textOf2(c.xml)) return;
      var nx = cellXml(c.xml, nt, opts, id, false);
      out = out.slice(0, c.start + shift) + nx + out.slice(c.end + shift);
      shift += nx.length - (c.end - c.start);
    });
    if (out !== tr) edits.push({ start: row.start, end: row.end, xml: out });
  });
  // Rows added: copies of the last row with the new text.
  if (want.length > rows.length && rows.length) {
    var last = rows[rows.length - 1], add = '';
    for (var r2 = rows.length; r2 < want.length; r2++) {
      var tr2 = last.xml, cells2 = cellsOf(tr2), out2 = tr2, sh2 = 0;
      cells2.forEach(function (c, ci) {
        var nx = cellXml(c.xml, want[r2][ci] || '', opts, id, true);
        if (!opts.track) nx = cellXml(c.xml, want[r2][ci] || '', { track: false }, id, true);
        out2 = out2.slice(0, c.start + sh2) + nx + out2.slice(c.end + sh2);
        sh2 += nx.length - (c.end - c.start);
      });
      out2 = out2.replace(/<w:(ins|del)\b[^>]*\/>/g, '');
      add += opts.track ? markRow(out2, 'ins', opts, id) : out2;
    }
    edits.push({ start: last.end, end: last.end, xml: add });
  }
  edits.sort(function (a, b) { return b.start - a.start; });
  var t = tbl;
  edits.forEach(function (e) { t = t.slice(0, e.start) + e.xml + t.slice(e.end); });
  var doc = k.o.doc;
  return save(k.o, doc.slice(0, k.b.start) + t + doc.slice(k.b.end));
}

function edit(u8, i, md, opts) {
  opts = opts || {};
  var k = block(u8, i), doc = k.o.doc, p = k.xml, out;
  if (k.b.type === 'img') throw new Error('pictures are not editable here');
  if (k.b.type === 'table') {
    if (k.b.rev) throw new Error('this table has tracked changes: accept or reject them first');
    if (!String(md).trim()) {
      if (opts.track) throw new Error('deleting a whole table as a tracked change is not supported; edit its rows');
      return save(k.o, doc.slice(0, k.b.start) + doc.slice(k.b.end));
    }
    return editTable(k, md, opts);
  }
  if (k.b.rev) throw new Error('this paragraph has tracked changes: accept or reject them first');
  var text = textOf(md), id = nextId(doc);
  var open0 = /^<w:p\b[^>]*>/.exec(p)[0], pPr = pPrOf(p), runs = runsOf(p), rpr = baseRPr(p);
  // Comment anchors stay on the paragraph: range marks around the new text,
  // the reference runs after it (never inside a deletion).
  var refs = runs.filter(function (r) { return /<w:commentReference\b/.test(r); });
  runs = runs.filter(function (r) { return !/<w:commentReference\b/.test(r); });
  var cs = (p.match(/<w:commentRangeStart\b[^>]*\/>/g) || []).join(''), ce = (p.match(/<w:commentRangeEnd\b[^>]*\/>/g) || []).join('');
  if (refs.length || cs) {
    pPr = pPr + cs;
    var tail = ce + refs.join('');
    var close0 = '</w:p>';
    var wrap = function (x) { return x ? x.replace(/<\/w:p>$/, tail + close0) : x; };
  } else var wrap = function (x) { return x; };
  if (!opts.track) out = text ? wrap(open0 + pPr + runsXml(text, rpr) + '</w:p>') : '';
  else if (!text) {
    // Deleted paragraph: its runs and its paragraph mark.
    var mark = '<w:rPr><w:del' + revAttrs(id + 1, opts) + '/></w:rPr>';
    var pp = pPr ? (/<\/w:pPr>$/.test(pPr) ? pPr.replace(/<w:rPr>[\s\S]*?<\/w:rPr>/, '').replace(/<\/w:pPr>$/, mark + '</w:pPr>') : '<w:pPr>' + mark + '</w:pPr>') : '<w:pPr>' + mark + '</w:pPr>';
    out = open0 + pp + '<w:del' + revAttrs(id, opts) + '>' + toDel(runs) + '</w:del></w:p>';
  } else {
    out = wrap(open0 + pPr + (runs.length ? '<w:del' + revAttrs(id, opts) + '>' + toDel(runs) + '</w:del>' : '') +
          '<w:ins' + revAttrs(id + 1, opts) + '>' + runsXml(text, rpr) + '</w:ins></w:p>');
  }
  return save(k.o, doc.slice(0, k.b.start) + out + doc.slice(k.b.end));
}

function insert(u8, after, md, opts) {
  opts = opts || {};
  var o = open(u8), doc = o.doc, r = read(u8), at, pPr = '', rpr = '';
  var styles = readStyles(str(o.files, 'word/styles.xml'));
  var h = /^\s*(#{1,6})\s/.exec(md);
  if (h) {
    var want = h[1].length;
    for (var sid in styles) if (styles[sid].level === want) { pPr = '<w:pStyle w:val="' + X.encodeAttr(sid) + '"/>'; break; }
  }
  if (after >= 0 && r.blocks[after]) {
    at = r.blocks[after].end;
    if (r.blocks[after].type !== 'table') rpr = baseRPr(doc.slice(r.blocks[after].start, r.blocks[after].end));
  } else {
    // Body end, but before the final <w:sectPr> (it must stay last).
    var tail = doc.slice(o.body.inner[0], o.body.inner[1]), sp = tail.lastIndexOf('<w:sectPr');
    at = sp >= 0 ? o.body.inner[0] + sp : o.body.inner[1];
  }
  var id = nextId(doc), runs = runsXml(textOf(md), rpr);
  if (opts.track) {
    pPr += '<w:rPr><w:ins' + revAttrs(id, opts) + '/></w:rPr>';
    runs = '<w:ins' + revAttrs(id + 1, opts) + '>' + runs + '</w:ins>';
  }
  var p = '<w:p>' + (pPr ? '<w:pPr>' + pPr + '</w:pPr>' : '') + runs + '</w:p>';
  return save(o, doc.slice(0, at) + p + doc.slice(at));
}

var CHANGE = /<w:(rPrChange|pPrChange|sectPrChange|tblPrChange|trPrChange|tcPrChange|numberingChange)\b(?:[^>]*\/>|[\s\S]*?<\/w:\1>)/g;

// Paragraphs left with no text whose paragraph mark was added/removed.
function dropEmptyMarked(doc, which) {
  return doc.replace(/<w:p\b[^>]*>(?:(?!<\/w:p>)[\s\S])*?<\/w:p>/g, function (p) {
    var marked = new RegExp('<w:rPr>[^]*?<w:' + which + '(?:\\s[^>]*)?\\/>[^]*?<\\/w:rPr>').test(pPrOf(p));
    return marked && !/<w:t\b[^>]*>[^<]/.test(p) ? '' : p;
  });
}

// Open tag (attributes optional, not self-closing) / self-closing marker.
function openTag(names) { return '<w:(' + names + ')(?:\\s[^>]*[^\\/>])?>'; }
function markTag(names) { return new RegExp('<w:(' + names + ')(?:\\s[^>]*)?\\/>', 'g'); }

// Table rows whose trPr carries an ins/del mark.
function dropMarkedRows(doc, which) {
  return doc.replace(/<w:tr\b[^>]*>(?:(?!<\/w:tr>)[\s\S])*?<\/w:tr>/g, function (tr) {
    var pr = /<w:trPr>[\s\S]*?<\/w:trPr>/.exec(tr);
    return pr && new RegExp('<w:' + which + '(?:\\s[^>]*)?\\/>').test(pr[0]) ? '' : tr;
  });
}

function accept(u8) {
  var o = open(u8), doc = dropMarkedRows(open(u8).doc, 'del');
  doc = doc.replace(new RegExp(openTag('del|moveFrom') + '[\\s\\S]*?<\\/w:\\1>', 'g'), '');
  doc = dropEmptyMarked(doc, 'del');
  doc = doc.replace(new RegExp(openTag('ins|moveTo'), 'g'), '').replace(/<\/w:(ins|moveTo)>/g, '');
  doc = doc.replace(markTag('ins|del|moveFrom|moveTo'), '').replace(CHANGE, '');
  doc = doc.replace(/<w:rPr>\s*<\/w:rPr>/g, '');
  return save(o, doc);
}

function reject(u8) {
  var o = open(u8), doc = dropMarkedRows(open(u8).doc, 'ins');
  doc = doc.replace(new RegExp(openTag('ins|moveTo') + '[\\s\\S]*?<\\/w:\\1>', 'g'), '');
  doc = dropEmptyMarked(doc, 'ins');
  doc = doc.replace(new RegExp(openTag('del|moveFrom') + '([\\s\\S]*?)<\\/w:\\1>', 'g'), function (m, n, inner) {
    return inner.replace(/<w:delText\b/g, '<w:t').replace(/<\/w:delText>/g, '</w:t>')
                .replace(/<w:delInstrText\b/g, '<w:instrText').replace(/<\/w:delInstrText>/g, '</w:instrText>');
  });
  doc = doc.replace(markTag('ins|del|moveFrom|moveTo'), '').replace(CHANGE, '');
  doc = doc.replace(/<w:rPr>\s*<\/w:rPr>/g, '');
  return save(o, doc);
}

// ---- export: a new package from Markdown ---------------------------------

var W_NS = 'xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"';

function create(md, opts) {
  opts = opts || {};
  var MD = require('_md'), body = '', head = '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n';
  var media = [], dropped = [];
  MD.blocks(md).forEach(function (b) {
    if (b.type === 'img') {
      var bytes = opts.image ? opts.image(b.url) : null, sz = bytes ? require('_officeimg').size(bytes) : null;
      if (!sz) { dropped.push('picture ' + b.url); return; }
      var n = media.length + 1, maxW = 5486400, cx = sz.w * 9525, cy = sz.h * 9525;      // 6 inches wide at most
      if (cx > maxW) { cy = Math.round(cy * maxW / cx); cx = maxW; }
      media.push({ name: 'image' + n + '.' + sz.ext, bytes: bytes, ext: sz.ext, mime: sz.mime });
      body += '<w:p><w:r><w:drawing><wp:inline distT="0" distB="0" distL="0" distR="0"><wp:extent cx="' + cx + '" cy="' + cy + '"/>' +
        '<wp:docPr id="' + n + '" name="Picture ' + n + '" descr="' + X.encodeAttr(b.alt || '') + '"/><a:graphic xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main">' +
        '<a:graphicData uri="http://schemas.openxmlformats.org/drawingml/2006/picture"><pic:pic xmlns:pic="http://schemas.openxmlformats.org/drawingml/2006/picture">' +
        '<pic:nvPicPr><pic:cNvPr id="' + n + '" name="image' + n + '.' + sz.ext + '"/><pic:cNvPicPr/></pic:nvPicPr><pic:blipFill><a:blip r:embed="rIdImg' + n + '"/>' +
        '<a:stretch><a:fillRect/></a:stretch></pic:blipFill><pic:spPr><a:xfrm><a:off x="0" y="0"/><a:ext cx="' + cx + '" cy="' + cy + '"/></a:xfrm>' +
        '<a:prstGeom prst="rect"><a:avLst/></a:prstGeom></pic:spPr></pic:pic></a:graphicData></a:graphic></wp:inline></w:drawing></w:r></w:p>';
      return;
    }
    if (b.type === 'h') { body += '<w:p><w:pPr><w:pStyle w:val="Heading' + Math.min(b.level, 3) + '"/></w:pPr>' + runsXml(b.text, '') + '</w:p>'; return; }
    if (b.type === 'li') {
      var num = b.ordered ? 2 : 1, lvl = Math.min(b.indent, 8);
      body += '<w:p><w:pPr><w:pStyle w:val="ListParagraph"/><w:numPr><w:ilvl w:val="' + lvl + '"/><w:numId w:val="' + num + '"/></w:numPr></w:pPr>' +
              runsXml((b.check != null ? (b.check ? '☑ ' : '☐ ') : '') + b.text, '') + '</w:p>';
      return;
    }
    if (b.type === 'table') {
      var n = b.rows.reduce(function (m, r) { return Math.max(m, r.length); }, 0);
      body += '<w:tbl><w:tblPr><w:tblStyle w:val="TableGrid"/><w:tblW w:w="0" w:type="auto"/></w:tblPr><w:tblGrid>' +
              new Array(n + 1).join('<w:gridCol/>') + '</w:tblGrid>' + b.rows.map(function (r, ri) {
        var cells = '';
        for (var c = 0; c < n; c++) cells += '<w:tc><w:p>' + runsXml(ri === 0 ? '**' + (r[c] || '') + '**' : (r[c] || ''), '') + '</w:p></w:tc>';
        return '<w:tr>' + cells + '</w:tr>';
      }).join('') + '</w:tbl><w:p/>';
      return;
    }
    if (b.type === 'code') { b.text.split('\n').forEach(function (l) { body += '<w:p><w:pPr><w:pStyle w:val="Code"/></w:pPr><w:r><w:t xml:space="preserve">' + X.encode(l) + '</w:t></w:r></w:p>'; }); return; }
    if (b.type === 'quote') { body += '<w:p><w:pPr><w:pStyle w:val="Quote"/></w:pPr>' + runsXml(b.text, '') + '</w:p>'; return; }
    if (b.type === 'hr') { body += '<w:p><w:pPr><w:pBdr><w:bottom w:val="single" w:sz="8" w:space="1" w:color="auto"/></w:pBdr></w:pPr></w:p>'; return; }
    body += '<w:p>' + runsXml(b.text.replace(/^​/, ''), '') + '</w:p>';
  });
  var style = function (id, name, ppr, rpr, extra) {
    return '<w:style w:type="paragraph" w:styleId="' + id + '"><w:name w:val="' + name + '"/><w:basedOn w:val="Normal"/>' + (extra || '') +
           '<w:qFormat/>' + (ppr ? '<w:pPr>' + ppr + '</w:pPr>' : '') + (rpr ? '<w:rPr>' + rpr + '</w:rPr>' : '') + '</w:style>';
  };
  var styles = head + '<w:styles ' + W_NS + '><w:docDefaults><w:rPrDefault><w:rPr><w:rFonts w:ascii="Calibri" w:hAnsi="Calibri" w:cs="Calibri"/><w:sz w:val="22"/></w:rPr></w:rPrDefault>' +
    '<w:pPrDefault><w:pPr><w:spacing w:after="160" w:line="259" w:lineRule="auto"/></w:pPr></w:pPrDefault></w:docDefaults>' +
    '<w:style w:type="paragraph" w:default="1" w:styleId="Normal"><w:name w:val="Normal"/><w:qFormat/></w:style>' +
    style('Heading1', 'heading 1', '<w:keepNext/><w:spacing w:before="240"/><w:outlineLvl w:val="0"/>', '<w:b/><w:sz w:val="32"/>') +
    style('Heading2', 'heading 2', '<w:keepNext/><w:spacing w:before="200"/><w:outlineLvl w:val="1"/>', '<w:b/><w:sz w:val="28"/>') +
    style('Heading3', 'heading 3', '<w:keepNext/><w:spacing w:before="160"/><w:outlineLvl w:val="2"/>', '<w:b/><w:sz w:val="24"/>') +
    style('ListParagraph', 'List Paragraph', '<w:ind w:left="720"/><w:contextualSpacing/>', '') +
    style('Quote', 'Quote', '<w:ind w:left="720"/>', '<w:i/>') +
    style('Code', 'Code', '<w:spacing w:after="0"/>', '<w:rFonts w:ascii="Courier New" w:hAnsi="Courier New"/><w:sz w:val="20"/>') +
    '<w:style w:type="table" w:styleId="TableGrid"><w:name w:val="Table Grid"/><w:tblPr><w:tblBorders>' +
    ['top', 'left', 'bottom', 'right', 'insideH', 'insideV'].map(function (e) { return '<w:' + e + ' w:val="single" w:sz="4" w:space="0" w:color="auto"/>'; }).join('') +
    '</w:tblBorders></w:tblPr></w:style></w:styles>';
  var lvls = function (fmt) {
    var out = '';
    for (var i = 0; i < 9; i++) {
      out += '<w:lvl w:ilvl="' + i + '"><w:start w:val="1"/><w:numFmt w:val="' + fmt + '"/><w:lvlText w:val="' + (fmt === 'bullet' ? '•' : '%' + (i + 1) + '.') + '"/>' +
             '<w:lvlJc w:val="left"/><w:pPr><w:ind w:left="' + (720 * (i + 1)) + '" w:hanging="360"/></w:pPr></w:lvl>';
    }
    return out;
  };
  var numbering = head + '<w:numbering ' + W_NS + '><w:abstractNum w:abstractNumId="0"><w:multiLevelType w:val="hybridMultilevel"/>' + lvls('bullet') + '</w:abstractNum>' +
    '<w:abstractNum w:abstractNumId="1"><w:multiLevelType w:val="hybridMultilevel"/>' + lvls('decimal') + '</w:abstractNum>' +
    '<w:num w:numId="1"><w:abstractNumId w:val="0"/></w:num><w:num w:numId="2"><w:abstractNumId w:val="1"/></w:num></w:numbering>';
  var R = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships/';
  var files = {
    '[Content_Types].xml': head + '<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/>' +
      media.map(function (m) { return m.ext; }).filter(function (e, i, a) { return a.indexOf(e) === i; }).map(function (e) {
        return '<Default Extension="' + e + '" ContentType="image/' + e + '"/>'; }).join('') +
      '<Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/>' +
      '<Override PartName="/word/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.styles+xml"/>' +
      '<Override PartName="/word/numbering.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.numbering+xml"/></Types>',
    '_rels/.rels': head + '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="' + R + 'officeDocument" Target="word/document.xml"/></Relationships>',
    'word/_rels/document.xml.rels': head + '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="' + R + 'styles" Target="styles.xml"/><Relationship Id="rId2" Type="' + R + 'numbering" Target="numbering.xml"/>' +
      media.map(function (m, i) { return '<Relationship Id="rIdImg' + (i + 1) + '" Type="' + R + 'image" Target="media/' + m.name + '"/>'; }).join('') + '</Relationships>',
    'word/document.xml': head + '<w:document ' + W_NS + ' xmlns:wp="http://schemas.openxmlformats.org/drawingml/2006/wordprocessingDrawing"><w:body>' + body +
      '<w:sectPr><w:pgSz w:w="12240" w:h="15840"/><w:pgMar w:top="1440" w:right="1440" w:bottom="1440" w:left="1440" w:header="720" w:footer="720" w:gutter="0"/></w:sectPr></w:body></w:document>',
    'word/styles.xml': styles,
    'word/numbering.xml': numbering
  };
  var bin = {};
  for (var k in files) bin[k] = Z.strToU8(files[k]);
  media.forEach(function (m) { bin['word/media/' + m.name] = m.bytes; });
  var out = Z.zipSync(bin, { level: 6 });
  out.dropped = dropped;
  return out;
}

// A comment from `author` on block i: comments.xml (created with its rel and
// content type if the file has none) plus range marks and a reference run in
// the paragraph. Word shows it like any other comment.
function comment(u8, i, text, opts) {
  opts = opts || {};
  var o = open(u8), r = read(u8), b = r.blocks[i];
  if (!b) throw new Error('no block ' + i + ' (have ' + r.blocks.length + ')');
  if (b.type === 'table') throw new Error('comment on a paragraph, not a table');
  var files = {}, k;
  for (k in o.files) files[k] = o.files[k];
  var cxml = str(files, 'word/comments.xml'), id = 0, m, re = /w:id="(\d+)"/g;
  if (cxml) while ((m = re.exec(cxml))) id = Math.max(id, +m[1] + 1);
  var dm, dre = /<w:comment(?:RangeStart|RangeEnd|Reference)\b[^>]*w:id="(\d+)"/g;
  while ((dm = dre.exec(o.doc))) id = Math.max(id, +dm[1] + 1);
  var author = opts.author || 'Agent', date = new Date().toISOString().replace(/\.\d+Z$/, 'Z');
  var initials = author.split(/\s+/).map(function (w) { return w.charAt(0).toUpperCase(); }).join('').slice(0, 3);
  var c = '<w:comment w:id="' + id + '" w:author="' + X.encodeAttr(author) + '" w:date="' + date + '" w:initials="' + X.encodeAttr(initials) + '">' +
          String(text).split(/\n+/).map(function (t) { return '<w:p><w:r><w:t xml:space="preserve">' + X.encode(t) + '</w:t></w:r></w:p>'; }).join('') + '</w:comment>';
  if (cxml) files['word/comments.xml'] = Z.strToU8(cxml.replace(/<\/w:comments>\s*$/, c + '</w:comments>'));
  else {
    files['word/comments.xml'] = Z.strToU8('<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n<w:comments ' + W_NS + '>' + c + '</w:comments>');
    var rp = 'word/_rels/document.xml.rels', rx = str(files, rp) || '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"></Relationships>', n = 1;
    while (new RegExp('Id="rId' + n + '"').test(rx)) n++;
    files[rp] = Z.strToU8(rx.replace('</Relationships>', '<Relationship Id="rId' + n + '" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/comments" Target="comments.xml"/></Relationships>'));
    if (files['[Content_Types].xml']) files['[Content_Types].xml'] = Z.strToU8(str(files, '[Content_Types].xml').replace('</Types>', '<Override PartName="/word/comments.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.comments+xml"/></Types>'));
  }
  // Range around the paragraph's runs, then the reference run.
  var p = o.doc.slice(b.start, b.end), pPr = pPrOf(p), open0 = /^<w:p\b[^>]*>/.exec(p)[0];
  var head = open0 + pPr, rest = p.slice(head.length, p.length - '</w:p>'.length);
  var np = head + '<w:commentRangeStart w:id="' + id + '"/>' + rest + '<w:commentRangeEnd w:id="' + id + '"/><w:r><w:commentReference w:id="' + id + '"/></w:r></w:p>';
  files['word/document.xml'] = Z.strToU8(o.doc.slice(0, b.start) + np + o.doc.slice(b.end));
  return Z.zipSync(files, { level: 6 });
}

// Bytes of a part (a picture) inside the package.
function part(u8, name) { var f = Z.unzipSync(u8, { filter: function (x) { return x.name === name; } }); return f[name] || null; }

module.exports = { read: read, edit: edit, insert: insert, accept: accept, reject: reject, create: create, part: part, comment: comment };
