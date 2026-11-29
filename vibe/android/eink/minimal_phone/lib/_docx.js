// _docx.js -- Word .docx as Markdown, and edits written back in place
// (docs/office.md). Headings (Heading N / Title styles, outline levels),
// bullet and numbered lists, bold, tables, hyperlinks. What Markdown cannot
// hold is counted in `kept`.
//
//   read(u8, {revisions}) -> { md, kept, blocks: [{type, start, end, rev}], revisions: {count, authors} }
//     one Markdown block per body paragraph/table, in order. revisions: true
//     shows tracked deletions as ~~struck~~ (else read as accepted).
//   edit(u8, i, md, {track, author}) -> u8     replace block i ('' deletes it)
//   insert(u8, after, md, {track, author}) -> u8   new paragraph after block `after` (-1: at the end)
//   accept(u8) / reject(u8) -> u8               every tracked change in the body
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
  var p = { style: null, numId: null, ilvl: 0, outline: null, text: '', rev: false };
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
    else if (L === 'commentReference' && !t.close) counts.comments++;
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

function cellText(xml, el, counts) {
  var parts = [];
  children(xml, el, function (t, e) {
    if (t.local === 'p') { var p = paragraph(xml, e, counts); if (p.text) parts.push(p.text); }
    else if (t.local === 'tbl') parts.push('(table)');
  });
  return parts.join(' ').replace(/\|/g, '\\|');
}

function table(xml, el, counts) {
  var rows = [];
  children(xml, el, function (t, e) {
    if (t.local !== 'tr') return;
    var cells = [];
    children(xml, e, function (u, ce) { if (u.local === 'tc') cells.push(cellText(xml, ce, counts)); });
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
  var blocks = [], counters = {}, prevList = false;
  children(doc, body, function (t, e) {
    if (t.local === 'tbl') {
      var tb = table(doc, e, counts);
      if (tb) { blocks.push({ s: tb, type: 'table', start: e.start, end: e.end, rev: /<w:(ins|del)\b/.test(doc.slice(e.start, e.end)) }); prevList = false; }
      return;
    }
    if (t.local !== 'p') return;
    var p = paragraph(doc, e, counts, opts);
    if (!p.text) { prevList = false; return; }
    var b = { type: 'p', start: e.start, end: e.end, rev: p.rev };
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
  if (counts.images) kept.push(counts.images + (counts.images === 1 ? ' image' : ' images'));
  if (counts.comments) kept.push(counts.comments + (counts.comments === 1 ? ' comment' : ' comments'));
  if (counts.changes && !opts.revisions) kept.push(counts.changes + ' tracked ' + (counts.changes === 1 ? 'change' : 'changes') + ' (shown accepted)');
  if (counts.notes) kept.push(counts.notes + ' footnotes');
  if (Object.keys(files).some(function (k) { return /^word\/(header|footer)\d*\.xml$/.test(k); })) kept.push('headers and footers');
  return { md: md + '\n', kept: kept, revisions: { count: counts.changes, authors: counts.authors },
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

function edit(u8, i, md, opts) {
  opts = opts || {};
  var k = block(u8, i), doc = k.o.doc, p = k.xml, out;
  if (k.b.type === 'table') throw new Error('tables in .docx are not editable here yet');
  if (k.b.rev) throw new Error('this paragraph has tracked changes: accept or reject them first');
  var text = textOf(md), id = nextId(doc);
  var open0 = /^<w:p\b[^>]*>/.exec(p)[0], pPr = pPrOf(p), runs = runsOf(p), rpr = baseRPr(p);
  if (!opts.track) out = text ? open0 + pPr + runsXml(text, rpr) + '</w:p>' : '';
  else if (!text) {
    // Deleted paragraph: its runs and its paragraph mark.
    var mark = '<w:rPr><w:del' + revAttrs(id + 1, opts) + '/></w:rPr>';
    var pp = pPr ? (/<\/w:pPr>$/.test(pPr) ? pPr.replace(/<w:rPr>[\s\S]*?<\/w:rPr>/, '').replace(/<\/w:pPr>$/, mark + '</w:pPr>') : '<w:pPr>' + mark + '</w:pPr>') : '<w:pPr>' + mark + '</w:pPr>';
    out = open0 + pp + '<w:del' + revAttrs(id, opts) + '>' + toDel(runs) + '</w:del></w:p>';
  } else {
    out = open0 + pPr + (runs.length ? '<w:del' + revAttrs(id, opts) + '>' + toDel(runs) + '</w:del>' : '') +
          '<w:ins' + revAttrs(id + 1, opts) + '>' + runsXml(text, rpr) + '</w:ins></w:p>';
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

function accept(u8) {
  var o = open(u8), doc = o.doc;
  doc = doc.replace(new RegExp(openTag('del|moveFrom') + '[\\s\\S]*?<\\/w:\\1>', 'g'), '');
  doc = dropEmptyMarked(doc, 'del');
  doc = doc.replace(new RegExp(openTag('ins|moveTo'), 'g'), '').replace(/<\/w:(ins|moveTo)>/g, '');
  doc = doc.replace(markTag('ins|del|moveFrom|moveTo'), '').replace(CHANGE, '');
  doc = doc.replace(/<w:rPr>\s*<\/w:rPr>/g, '');
  return save(o, doc);
}

function reject(u8) {
  var o = open(u8), doc = o.doc;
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

module.exports = { read: read, edit: edit, insert: insert, accept: accept, reject: reject };
