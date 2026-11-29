// _docx.js -- Word .docx -> Markdown, read-only (docs/office.md). Headings
// (Heading N / Title styles, outline levels), bullet and numbered lists,
// bold, tables, hyperlinks. Tracked changes read as accepted (deletions
// dropped). What Markdown cannot hold is counted in `kept` so the reader
// says so instead of losing it silently.
//
//   read(u8) -> { md, kept: ['3 images', '2 comments', ...] }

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
function paragraph(xml, el, counts) {
  var p = { style: null, numId: null, ilvl: 0, outline: null, text: '' };
  var inDel = 0, inRun = false, inRPr = false, bold = false, out = [], inInstr = 0;
  X.tags(xml, function (t) {
    if (t.start >= el.inner[1]) return false;
    var L = t.local;
    if (L === 'del') { if (t.close) inDel--; else if (!t.self) { inDel++; counts.changes++; } return; }
    if (L === 'ins' && !t.close && !t.self) counts.changes++;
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
    else if ((L === 'tab') && inRun && !t.close) out.push({ t: ' ', b: false });
    else if ((L === 'br' || L === 'cr') && inRun && !t.close) out.push({ t: ' ', b: false });
    else if ((L === 'drawing' || L === 'pict') && !t.close && !t.self) counts.images++;
    else if (L === 'commentReference' && !t.close) counts.comments++;
    else if (L === 'footnoteReference' && !t.close) counts.notes++;
  }, el.inner[0]);
  // Merge runs, wrapping bold stretches in ** (spaces kept outside the stars).
  var s = '', i = 0;
  while (i < out.length) {
    var b = out[i].b, chunk = '';
    while (i < out.length && out[i].b === b) chunk += out[i++].t;
    if (b && chunk.trim()) {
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

function read(u8) {
  var files = Z.unzipSync(u8);
  var doc = str(files, 'word/document.xml');
  if (!doc) throw new Error('not a Word document');
  var styles = readStyles(str(files, 'word/styles.xml'));
  var listKind = readNumbering(str(files, 'word/numbering.xml'));
  var counts = { images: 0, comments: 0, changes: 0, notes: 0 };
  var body = null;
  X.tags(doc, function (t) { if (t.local === 'body' && !t.close) { body = X.element(doc, t); return false; } });
  if (!body) throw new Error('document has no body');
  var blocks = [], counters = {}, prevList = false;
  children(doc, body, function (t, e) {
    if (t.local === 'tbl') { var tb = table(doc, e, counts); if (tb) { blocks.push({ s: tb }); prevList = false; } return; }
    if (t.local !== 'p') return;
    var p = paragraph(doc, e, counts);
    if (!p.text) { prevList = false; return; }
    var st = styles[p.style] || {}, level = st.level || (p.outline != null && p.outline < 6 ? p.outline + 1 : 0);
    if (level) { blocks.push({ s: new Array(Math.min(level, 6) + 1).join('#') + ' ' + p.text.replace(/\*\*/g, '') }); prevList = false; return; }
    if (p.numId != null && p.numId !== '0') {
      var kind = listKind(p.numId, String(p.ilvl)), key = p.numId + ':' + p.ilvl;
      if (!prevList) counters = {};
      counters[key] = (counters[key] || 0) + 1;
      var pad = new Array(p.ilvl + 1).join('  ');
      blocks.push({ s: pad + (kind === 'ordered' ? counters[key] + '. ' : '- ') + p.text, list: true });
      prevList = true;
      return;
    }
    blocks.push({ s: p.text });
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
  if (counts.changes) kept.push(counts.changes + ' tracked ' + (counts.changes === 1 ? 'change' : 'changes') + ' (shown accepted)');
  if (counts.notes) kept.push(counts.notes + ' footnotes');
  if (Object.keys(files).some(function (k) { return /^word\/(header|footer)\d*\.xml$/.test(k); })) kept.push('headers and footers');
  return { md: md + '\n', kept: kept };
}

module.exports = { read: read };
