// _xlsx.js -- .xlsx read, in-place save, and create (docs/office.md).
//
//   read(u8) -> workbook (the _sheet.js model) with .pkg kept for save:
//     { kind: 'xlsx', sheets: [{ name, cells: { A1: { v, f, fmt, s } }, rows, cols, part }],
//       kept: [...], pkg }
//   save(wb) -> Uint8Array   same package, only edited cells rewritten:
//     every other ZIP entry keeps its bytes, and inside an edited sheet part
//     only the changed <c>/<row> ranges are spliced ("splice, don't
//     serialize"). Touching a formula drops calcChain.xml and sets
//     fullCalcOnLoad so Excel recalculates what we could not.
//   create(wb) -> Uint8Array  a new minimal package (Save as from .xls/.csv)
//
// Edited cells are the ones in sheet.dirty ({A1: true}); _sheet.js sets it.

var Z = require('_fflate');
var X = require('_xml');
var F = require('_formula');
var NF = require('_numfmt');

function u8s(u8) { return Z.strFromU8(u8); }
function s2u(s) { return Z.strToU8(s); }

// Resolve 'worksheets/sheet1.xml' against 'xl/workbook.xml'.
function resolve(base, target) {
  if (target.charAt(0) === '/') return target.slice(1);
  var parts = base.split('/'); parts.pop();
  target.split('/').forEach(function (p) { if (p === '..') parts.pop(); else if (p !== '.') parts.push(p); });
  return parts.join('/');
}

function relsPath(part) { var i = part.lastIndexOf('/'); return part.slice(0, i + 1) + '_rels/' + part.slice(i + 1) + '.rels'; }

function readRels(files, part) {
  var out = {}, raw = files[relsPath(part)];
  if (!raw) return out;
  X.tags(u8s(raw), function (t) {
    if (t.local !== 'Relationship' || t.close) return;
    var a = t.attrs();
    out[a.Id] = { target: a.TargetMode === 'External' ? a.Target : resolve(part, a.Target), type: a.Type };
  });
  return out;
}

// Text of an <si> or <is>: every <t> except phonetic runs (<rPh>).
function richText(xml, el) {
  var s = '', inPh = 0;
  X.tags(xml, function (t) {
    if (t.start >= el.inner[1]) return false;
    if (t.local === 'rPh') { if (t.close) inPh--; else if (!t.self) inPh++; return; }
    if (t.local === 't' && !t.close && !t.self && !inPh) {
      var e = X.element(xml, t);
      s += X.text(xml, e);
    }
  }, el.inner[0]);
  return s;
}

// Shift the relative parts of every A1 reference in a formula by dr/dc
// (shared formulas: Excel stores the master once, followers say "same, moved").
function shiftFormula(f, dr, dc) {
  var out = '', i = 0;
  while (i < f.length) {
    if (f[i] === '"') { var j = f.indexOf('"', i + 1); while (j >= 0 && f[j + 1] === '"') j = f.indexOf('"', j + 2); j = j < 0 ? f.length : j + 1; out += f.slice(i, j); i = j; continue; }
    var m = /^(\$?)([A-Z]{1,3})(\$?)(\d+)(?![\w(])/.exec(f.slice(i));
    var prev = i ? f[i - 1] : '';
    if (m && !/[A-Za-z0-9_.]/.test(prev)) {
      var c = F.colIndex(m[2]), r = parseInt(m[4], 10) - 1;
      if (!m[1]) c += dc;
      if (!m[3]) r += dr;
      out += (c < 0 || r < 0) ? '#REF!' : m[1] + F.colName(c) + m[3] + (r + 1);
      i += m[0].length; continue;
    }
    var w = /^[A-Za-z_][\w.]*/.exec(f.slice(i));
    if (w) { out += w[0]; i += w[0].length; continue; }
    out += f[i++];
  }
  return out;
}

function read(u8) {
  var files = Z.unzipSync(u8);
  var root = readRels(files, '');
  var wbPart = null;
  Object.keys(root).forEach(function (k) { if (/officeDocument$/.test(root[k].type)) wbPart = root[k].target; });
  wbPart = wbPart || 'xl/workbook.xml';
  if (!files[wbPart]) throw new Error('not a spreadsheet package');
  var wbXml = u8s(files[wbPart]), rels = readRels(files, wbPart);

  var sheets = [], date1904 = false, names = 0;
  X.tags(wbXml, function (t) {
    if (t.close) return;
    if (t.local === 'workbookPr') date1904 = /^(1|true)$/.test(t.attrs().date1904 || '');
    if (t.local === 'definedName') names++;
    if (t.local === 'sheet') {
      var a = t.attrs(), rid = a['r:id'] || a[Object.keys(a).filter(function (k) { return /:id$/.test(k); })[0]];
      var rel = rels[rid];
      sheets.push({ name: a.name, part: rel && rel.target, hidden: a.state === 'hidden' || a.state === 'veryHidden',
                    isChart: rel && /chartsheet$/.test(rel.type) });
    }
  });

  var sst = [], fmts = {}, xfFmt = [];
  Object.keys(rels).forEach(function (k) {
    var r = rels[k];
    if (/sharedStrings$/.test(r.type) && files[r.target]) {
      var sx = u8s(files[r.target]);
      X.tags(sx, function (t) { if (t.local === 'si' && !t.close) sst.push(t.self ? '' : richText(sx, X.element(sx, t))); });
    }
    if (/styles$/.test(r.type) && files[r.target]) {
      var st = u8s(files[r.target]), inXfs = false;
      X.tags(st, function (t) {
        if (t.local === 'numFmt' && !t.close) { var a = t.attrs(); fmts[a.numFmtId] = a.formatCode; }
        if (t.local === 'cellXfs') { inXfs = !t.close && !t.self; return; }
        if (inXfs && t.local === 'xf' && !t.close) xfFmt.push(+(t.attrs().numFmtId || 0));
      });
    }
  });
  function fmtOf(s) {
    var id = xfFmt[s || 0];
    if (!id) return null;
    var code = fmts[id] != null ? fmts[id] : NF.BUILTIN[id];
    return code && !/^general$/i.test(code) ? code : null;
  }

  var wb = { kind: 'xlsx', sheets: [], kept: [], lost: [],
             pkg: { files: files, wbPart: wbPart, rels: rels, styles: { fmts: fmts, xfFmt: xfFmt } } };
  var charts = 0;
  sheets.forEach(function (sd) {
    if (sd.isChart || !sd.part || !files[sd.part]) { charts++; return; }
    var xml = u8s(files[sd.part]), sh = { name: sd.name, part: sd.part, cells: {}, rows: 0, cols: 0, hidden: sd.hidden, shared: {} };
    var shared = {};
    X.tags(xml, function (t) {
      if (t.local !== 'c' || t.close) return;
      var a = t.attrs(), ref = F.parseAddr(a.r || '');
      if (!ref) return;
      var cell = {}, type = a.t || 'n', v = null, f = null, fAttrs = null;
      if (a.s) cell.s = +a.s;
      if (!t.self) {
        var el = X.element(xml, t);
        X.tags(xml, function (u) {
          if (u.start >= el.inner[1]) return false;
          if (u.close) return;
          if (u.local === 'v') v = u.self ? '' : X.text(xml, X.element(xml, u));
          else if (u.local === 'f') { fAttrs = u.attrs(); f = u.self ? '' : X.text(xml, X.element(xml, u)); }
          else if (u.local === 'is') v = u.self ? '' : richText(xml, X.element(xml, u));
        }, el.inner[0]);
      }
      if (type === 's') v = v == null ? null : sst[+v];
      else if (type === 'b') v = v === '1' || v === 'true';
      else if (type === 'e') v = v == null ? null : { err: v };
      else if (type === 'str' || type === 'inlineStr') v = v == null ? '' : v;
      else if (type === 'd') v = v ? F.serial(new Date(v)) : null;
      else v = v == null || v === '' ? null : parseFloat(v);
      if (fAttrs && fAttrs.t === 'shared') {
        var si = fAttrs.si;
        if (f) { shared[si] = { f: f, r: ref.r, c: ref.c }; sh.shared[si] = []; }
        else if (shared[si]) f = shiftFormula(shared[si].f, ref.r - shared[si].r, ref.c - shared[si].c);
        if (sh.shared[si]) sh.shared[si].push(a.r);
        cell.si = si;
      }
      if (fAttrs && fAttrs.t === 'array') cell.array = fAttrs.ref || a.r;
      if (date1904 && typeof v === 'number') { var fm0 = fmtOf(cell.s); if (fm0 && NF.isDate(fm0)) v += 1462; }
      cell.v = v;
      if (f) cell.f = f;
      var fm = fmtOf(cell.s);
      if (fm) cell.fmt = fm;
      if (v == null && !f && cell.s == null) return;
      sh.cells[a.r.replace(/\$/g, '')] = cell;
      if (ref.r + 1 > sh.rows) sh.rows = ref.r + 1;
      if (ref.c + 1 > sh.cols) sh.cols = ref.c + 1;
    });
    if (/<drawing\b/.test(xml)) sh.drawing = true;
    sh.charts = readCharts(files, sd.part, xml);
    sh.merges = [];
    X.tags(xml, function (t) { if (t.local === 'mergeCell' && !t.close) { var rf = t.attrs().ref; if (rf) sh.merges.push(rf); } });
    wb.sheets.push(sh);
  });
  wb.date1904 = date1904;
  var draw = wb.sheets.filter(function (s) { return s.drawing; }).length;
  if (charts) wb.kept.push(charts + (charts === 1 ? ' chart sheet' : ' chart sheets'));
  if (draw) wb.kept.push('charts or pictures on ' + draw + (draw === 1 ? ' sheet' : ' sheets'));
  if (Object.keys(files).some(function (p) { return /vbaProject\.bin$/.test(p); })) wb.kept.push('VBA macros');
  if (names) wb.kept.push(names + ' defined ' + (names === 1 ? 'name' : 'names'));
  if (Object.keys(files).some(function (p) { return /pivotTable/.test(p); })) wb.kept.push('pivot tables');
  return wb;
}

// Charts on a sheet: sheet -> drawing part -> chart parts. Each chart keeps
// its type, title and series as range formulas, so the app draws it from the
// live cells (lib/_chart.js). Read-only: the chart parts ride along untouched.
function readCharts(files, part, xml) {
  var out = [], dm = /<(?:\w+:)?drawing\b[^>]*r:id="([^"]+)"/.exec(xml);
  if (!dm) return out;
  var r1 = readRels(files, part)[dm[1]];
  if (!r1 || !files[r1.target]) return out;
  var dxml = u8s(files[r1.target]), drels = readRels(files, r1.target);
  var re = /<(?:\w+:)?chart\b[^>]*r:id="([^"]+)"/g, m;
  while ((m = re.exec(dxml))) {
    var cr = drels[m[1]];
    if (!cr || !files[cr.target]) continue;
    var cx = u8s(files[cr.target]), ch = { type: null, title: '', series: [], part: cr.target };
    var tm = /<(?:\w+:)?title\b[\s\S]*?<\/(?:\w+:)?title>/.exec(cx);
    if (tm) ch.title = (tm[0].match(/<a:t>([^<]*)<\/a:t>/g) || []).map(function (t) { return X.decode(t.replace(/<\/?a:t>/g, '')); }).join('');
    var ty = /<(?:\w+:)?(bar|bar3D|line|line3D|pie|pie3D|doughnut|area|scatter)Chart\b/.exec(cx);
    ch.type = ty ? ty[1].replace(/3D$/, '').replace('doughnut', 'pie') : 'bar';
    var dir = /<(?:\w+:)?barDir\s+val="(\w+)"/.exec(cx);
    if (dir && dir[1] === 'bar') ch.horizontal = true;
    var sre = /<(?:\w+:)?ser\b[\s\S]*?<\/(?:\w+:)?ser>/g, sm;
    while ((sm = sre.exec(cx))) {
      var sx = sm[0], f = function (tag) {
        var mm = new RegExp('<(?:\\w+:)?' + tag + '\\b[\\s\\S]*?<(?:\\w+:)?f>([^<]*)<\\/(?:\\w+:)?f>').exec(sx);
        return mm ? X.decode(mm[1]) : null;
      };
      var lit = /<(?:\w+:)?tx\b[\s\S]*?<(?:\w+:)?v>([^<]*)<\/(?:\w+:)?v>/.exec(sx);
      ch.series.push({ name: f('tx'), nameText: lit ? X.decode(lit[1]) : null, cat: f('cat') || f('xVal'), val: f('val') || f('yVal') });
    }
    if (ch.series.length) out.push(ch);
  }
  return out;
}

// ---- writing cells ------------------------------------------------------

function numText(v) { return F.general(v); }

// One <c> element for a model cell (null when the cell is gone for good).
function cellXml(a, cell, s) {
  if (!cell || (cell.v == null && !cell.f)) return s != null ? '<c r="' + a + '" s="' + s + '"/>' : null;
  var attr = ' r="' + a + '"' + (s != null ? ' s="' + s + '"' : ''), v = cell.v, f = cell.f;
  var fx = f ? '<f>' + X.encode(f) + '</f>' : '';
  if (F.isErr(v)) return '<c' + attr + ' t="e">' + fx + '<v>' + X.encode(v.err) + '</v></c>';
  if (typeof v === 'boolean') return '<c' + attr + ' t="b">' + fx + '<v>' + (v ? 1 : 0) + '</v></c>';
  if (typeof v === 'number') return '<c' + attr + '>' + fx + '<v>' + numText(v) + '</v></c>';
  if (v == null) return '<c' + attr + '>' + fx + '</c>';
  var sp = /^\s|\s$|\n/.test(v) ? ' xml:space="preserve"' : '';
  if (f) return '<c' + attr + ' t="str">' + fx + '<v>' + X.encode(v) + '</v></c>';
  return '<c' + attr + ' t="inlineStr"><is><t' + sp + '>' + X.encode(v) + '</t></is></c>';
}

// Apply [{at, del, text}] splices to a string (non-overlapping).
function splice(s, edits) {
  edits.sort(function (a, b) { return a.at - b.at || a.seq - b.seq; });
  var out = '', p = 0;
  edits.forEach(function (e) { out += s.slice(p, e.at) + e.text; p = e.at + (e.del || 0); });
  return out + s.slice(p);
}

function writeSheet(xml, sh) {
  var dirty = Object.keys(sh.dirty || {});
  if (!dirty.length) return xml;
  // A shared-formula group with any edited member is rewritten as plain
  // formulas, so no follower points at a master that changed under it.
  Object.keys(sh.shared || {}).forEach(function (si) {
    var members = sh.shared[si];
    if (members.some(function (a) { return sh.dirty[a]; })) members.forEach(function (a) { if (!sh.dirty[a]) dirty.push(a); sh.dirty[a] = true; });
  });
  var rows = {}, sheetData = null, dim = null, edits = [], seq = 0;
  var cur = null;
  X.tags(xml, function (t) {
    if (t.local === 'sheetData' && !t.close) sheetData = t.self ? { self: t } : { open: t };
    else if (t.local === 'sheetData' && t.close) sheetData.close = t;
    else if (t.local === 'dimension' && !t.close) dim = t;
    else if (t.local === 'row' && !t.close) {
      var r = +t.attrs().r;
      cur = { tag: t, r: r, cells: [] };
      rows[r] = cur;
      if (t.self) cur = null;
    } else if (t.local === 'row' && t.close) { if (cur) cur.closeTag = t; cur = null; }
    else if (t.local === 'c' && !t.close && cur) {
      var a = t.attrs(), ref = F.parseAddr(a.r || '');
      var end = t.self ? t.end : X.element(xml, t).end;
      cur.cells.push({ a: (a.r || '').replace(/\$/g, ''), c: ref ? ref.c : -1, start: t.start, end: end, s: a.s });
    }
  });
  if (!sheetData) throw new Error('sheet has no sheetData');
  var prefix = sheetData.open ? sheetData.open.name.replace(/sheetData$/, '') : '';
  var newRows = {};
  dirty.forEach(function (a) {
    var ref = F.parseAddr(a), cell = sh.cells[a], row = rows[ref.r + 1];
    var old = row && row.cells.filter(function (c) { return c.a === a; })[0];
    var s = cell && cell.s != null ? cell.s : (old && old.s != null ? +old.s : null);
    var x = cellXml(a, cell, s);
    if (x && prefix) x = x.replace(/<(\/?)(c|f|v|is|t)\b/g, '<$1' + prefix + '$2');
    if (old) { edits.push({ at: old.start, del: old.end - old.start, text: x || '', seq: seq++ }); return; }
    if (!x) return;
    if (row && !row.tag.self) {
      var after = row.cells.filter(function (c) { return c.c > ref.c; })[0];
      edits.push({ at: after ? after.start : row.closeTag.start, del: 0, text: x, seq: -1e6 + ref.c });
    } else (newRows[ref.r + 1] = newRows[ref.r + 1] || []).push({ c: ref.c, x: x });
  });
  // Rows that did not exist (or were self-closing): build them whole.
  var rowNums = Object.keys(rows).map(Number).sort(function (a, b) { return a - b; });
  Object.keys(newRows).map(Number).sort(function (a, b) { return a - b; }).forEach(function (r) {
    var cells = newRows[r].sort(function (a, b) { return a.c - b.c; }).map(function (c) { return c.x; }).join('');
    var existing = rows[r];
    if (existing && existing.tag.self) {
      var open = xml.slice(existing.tag.start, existing.tag.end).replace(/\s*\/>$/, '>');
      edits.push({ at: existing.tag.start, del: existing.tag.end - existing.tag.start, text: open + cells + '</' + existing.tag.name + '>', seq: seq++ });
      return;
    }
    var text = '<' + prefix + 'row r="' + r + '">' + cells + '</' + prefix + 'row>';
    if (sheetData.self) return; // handled below
    var next = rowNums.filter(function (n) { return n > r; })[0];
    edits.push({ at: next ? rows[next].tag.start : sheetData.close.start, del: 0, text: text, seq: -1e7 + r });
  });
  if (sheetData.self) {
    var all = Object.keys(newRows).map(Number).sort(function (a, b) { return a - b; }).map(function (r) {
      return '<' + prefix + 'row r="' + r + '">' + newRows[r].sort(function (a, b) { return a.c - b.c; }).map(function (c) { return c.x; }).join('') + '</' + prefix + 'row>';
    }).join('');
    var nm = sheetData.self.name;
    edits.push({ at: sheetData.self.start, del: sheetData.self.end - sheetData.self.start, text: '<' + nm + '>' + all + '</' + nm + '>', seq: seq++ });
  }
  if (dim && sh.rows && sh.cols) {
    var ref2 = 'A1:' + F.addr(sh.rows - 1, sh.cols - 1);
    var dt = xml.slice(dim.start, dim.end).replace(/ref="[^"]*"/, 'ref="' + ref2 + '"');
    edits.push({ at: dim.start, del: dim.end - dim.start, text: dt, seq: seq++ });
  }
  return splice(xml, edits);
}

// A cell given a number format it has no style for (a new '$12.50' cell)
// gets one: a <numFmt> (if not built in) plus an <xf>, appended to styles.xml.
function addStyles(files, pkg, wb) {
  var need = [];
  wb.sheets.forEach(function (sh) {
    Object.keys(sh.dirty || {}).forEach(function (a) {
      var c = sh.cells[a];
      if (c && c.fmt && c.s == null && need.indexOf(c.fmt) < 0) need.push(c.fmt);
    });
  });
  var stylesId = Object.keys(pkg.rels).filter(function (id) { return /styles$/.test(pkg.rels[id].type); })[0];
  var path = stylesId && pkg.rels[stylesId].target;
  if (!need.length || !path || !files[path]) return;
  var xml = u8s(files[path]), st = pkg.styles, byCode = {};
  var maxId = 163;
  Object.keys(st.fmts).forEach(function (id) { byCode[st.fmts[id]] = +id; if (+id > maxId) maxId = +id; });
  Object.keys(NF.BUILTIN).forEach(function (id) { if (byCode[NF.BUILTIN[id]] == null) byCode[NF.BUILTIN[id]] = +id; });
  var newFmts = '', newXfs = '', idx = {};
  need.forEach(function (code) {
    var id = byCode[code];
    if (id == null) { id = ++maxId; st.fmts[id] = code; byCode[code] = id; newFmts += '<numFmt numFmtId="' + id + '" formatCode="' + X.encodeAttr(code) + '"/>'; }
    var found = st.xfFmt.indexOf(id);
    if (found >= 0) { idx[code] = found; return; }
    st.xfFmt.push(id);
    idx[code] = st.xfFmt.length - 1;
    newXfs += '<xf numFmtId="' + id + '" fontId="0" fillId="0" borderId="0" xfId="0" applyNumberFormat="1"/>';
  });
  if (newFmts) {
    if (/<numFmts\b[^>]*>/.test(xml)) {
      xml = xml.replace(/<\/numFmts>/, newFmts + '</numFmts>')
               .replace(/<numFmts\b([^>]*?)count="\d+"/, function (m, pre) { return '<numFmts' + pre + 'count="' + Object.keys(st.fmts).length + '"'; });
    } else xml = xml.replace(/(<styleSheet\b[^>]*>)/, '$1<numFmts count="' + Object.keys(st.fmts).length + '">' + newFmts + '</numFmts>');
  }
  if (newXfs) {
    xml = xml.replace(/(<cellXfs\b[^>]*>[\s\S]*?)(<\/cellXfs>)/, function (m, body, end) { return body + newXfs + end; })
             .replace(/<cellXfs\b([^>]*?)count="\d+"/, function (m, pre) { return '<cellXfs' + pre + 'count="' + st.xfFmt.length + '"'; });
  }
  files[path] = s2u(xml);
  wb.sheets.forEach(function (sh) {
    Object.keys(sh.dirty || {}).forEach(function (a) {
      var c = sh.cells[a];
      if (c && c.fmt && c.s == null && idx[c.fmt] != null) c.s = idx[c.fmt];
    });
  });
}

// Rows/columns inserted or deleted (sheet.shifts, from _sheet.shift): move
// everything in the sheet part that names cells -- merged ranges, conditional
// format ranges and rule formulas, validations, hyperlinks, the autofilter,
// column widths -- and named ranges in the workbook.
function shiftRange(r, sheet, sh) {
  var out = F.shiftRefs(r, sheet, sheet, sh.axis, sh.at, sh.n);
  return /#REF!/.test(out) ? null : out;
}
function shiftList(list, sheet, sh) {
  return list.split(/\s+/).map(function (r) { return shiftRange(r, sheet, sh); }).filter(Boolean).join(' ');
}
function applyShifts(xml, sheetName, shifts) {
  shifts.forEach(function (sh) {
    // Merged cells: a merge whose range is gone (or collapses to one cell) goes.
    xml = xml.replace(/<((?:\w+:)?mergeCell)\b([^>]*?)ref="([^"]+)"([^>]*)\/>/g, function (m, tag, a, ref, b) {
      var nr = shiftRange(ref, sheetName, sh);
      return nr && nr.indexOf(':') > 0 && nr.split(':')[0] !== nr.split(':')[1] ? '<' + tag + a + 'ref="' + nr + '"' + b + '/>' : '';
    });
    xml = xml.replace(/(<(?:\w+:)?mergeCells\b[^>]*count=")\d+(")([\s\S]*?<\/(?:\w+:)?mergeCells>)/, function (m, a, b, rest) {
      var n = (rest.match(/<(?:\w+:)?mergeCell\b/g) || []).length;
      return n ? a + n + b + rest : '';
    });
    xml = xml.replace(/<(?:\w+:)?mergeCells\b[^>]*>\s*<\/(?:\w+:)?mergeCells>/, '');
    // sqref lists (conditional formats, validations) and single refs.
    xml = xml.replace(/(<(?:\w+:)?(?:conditionalFormatting|dataValidation|selection)\b[^>]*?sqref=")([^"]*)(")/g, function (m, a, list, b) {
      return a + shiftList(list, sheetName, sh) + b;
    });
    xml = xml.replace(/(<(?:\w+:)?(?:hyperlink|autoFilter)\b[^>]*?ref=")([^"]*)(")/g, function (m, a, ref, b) {
      return a + (shiftRange(ref, sheetName, sh) || ref) + b;
    });
    // Rule and validation formulas.
    xml = xml.replace(/(<(?:\w+:)?(formula|formula1|formula2)>)([\s\S]*?)(<\/(?:\w+:)?\2>)/g, function (m, a, t, f, b) {
      return a + X.encode(F.shiftRefs(X.decode(f), sheetName, sheetName, sh.axis, sh.at, sh.n)) + b;
    });
    // Column widths move with their columns (1-based min/max).
    if (sh.axis === 'col') {
      xml = xml.replace(/<((?:\w+:)?col)\b([^>]*?)min="(\d+)"([^>]*?)max="(\d+)"([^>]*)\/>/g, function (m, tag, a, mn, b, mx, c) {
        var lo = +mn - 1, hi = +mx - 1, at = sh.at, n = sh.n;
        if (n > 0) { if (lo >= at) lo += n; if (hi >= at) hi += n; }
        else {
          var dlo = at, dhi = at - n - 1;
          if (lo >= dlo && hi <= dhi) return '';
          if (lo > dhi) lo += n; else if (lo >= dlo) lo = dlo;
          if (hi > dhi) hi += n; else if (hi >= dlo) hi = dlo - 1;
        }
        return '<' + tag + a + 'min="' + (lo + 1) + '"' + b + 'max="' + (hi + 1) + '"' + c + '/>';
      });
    }
  });
  return xml;
}

function save(wb) {
  var pkg = wb.pkg, files = {}, k, formulas = false;
  for (k in pkg.files) files[k] = pkg.files[k];
  addStyles(files, pkg, wb);
  var wbShift = null;
  wb.sheets.forEach(function (sh) {
    if (!sh.shifts || !sh.shifts.length || !sh.part) return;
    files[sh.part] = s2u(applyShifts(u8s(files[sh.part]), sh.name, sh.shifts));
    // Named ranges in the workbook that point at this sheet.
    var wx0 = wbShift != null ? wbShift : u8s(files[pkg.wbPart]);
    sh.shifts.forEach(function (t) {
      wx0 = wx0.replace(/(<(?:\w+:)?definedName\b[^>]*>)([\s\S]*?)(<\/(?:\w+:)?definedName>)/g, function (m, a, f, b) {
        return a + X.encode(F.shiftRefs(X.decode(f), null, sh.name, t.axis, t.at, t.n)) + b;
      });
    });
    wbShift = wx0;
    sh.shifts = [];
  });
  if (wbShift != null) files[pkg.wbPart] = s2u(wbShift);
  wb.sheets.forEach(function (sh) {
    var d = Object.keys(sh.dirty || {});
    if (!d.length || !sh.part) return;
    if (d.some(function (a) { var c = sh.cells[a]; return c && c.f; }) || Object.keys(sh.shared || {}).length) formulas = true;
    files[sh.part] = s2u(writeSheet(u8s(files[sh.part]), sh));
  });
  if (formulas) {
    // Excel rebuilds calcChain; a stale one makes it "repair" the file.
    var chain = Object.keys(pkg.rels).filter(function (id) { return /calcChain$/.test(pkg.rels[id].type); })[0];
    if (chain) {
      delete files[pkg.rels[chain].target];
      var rp = relsPath(pkg.wbPart);
      files[rp] = s2u(u8s(files[rp]).replace(new RegExp('<Relationship\\b[^>]*Id="' + chain + '"[^>]*/>'), ''));
      files['[Content_Types].xml'] = s2u(u8s(files['[Content_Types].xml']).replace(/<Override\b[^>]*calcChain[^>]*\/>/, ''));
    }
    var wx = u8s(files[pkg.wbPart]);
    if (/<(\w+:)?calcPr\b/.test(wx)) {
      wx = wx.replace(/<((?:\w+:)?calcPr)\b([^>]*?)(\/?)>/, function (m, n, at, sl) {
        return '<' + n + at.replace(/\s*fullCalcOnLoad="[^"]*"/, '') + ' fullCalcOnLoad="1"' + sl + '>';
      });
    } else {
      wx = wx.replace(/(<\/(?:\w+:)?sheets>)/, '$1<calcPr fullCalcOnLoad="1"/>');
    }
    files[pkg.wbPart] = s2u(wx);
  }
  wb.sheets.forEach(function (sh) { sh.dirty = {}; });
  // What was just written is the base for the next save in this session.
  // (Splicing the next edits into the package as first loaded dropped every
  // earlier edit from the file.)
  pkg.files = files;
  return Z.zipSync(files, { level: 6 });
}

// ---- new package --------------------------------------------------------

function create(wb) {
  var codes = [], files = {};
  wb.sheets.forEach(function (sh) {
    for (var a in sh.cells) { var f = sh.cells[a].fmt; if (f && codes.indexOf(f) < 0) codes.push(f); }
  });
  function idFor(code) {
    for (var id in NF.BUILTIN) if (NF.BUILTIN[id] === code) return +id;
    return 164 + codes.indexOf(code);
  }
  var custom = codes.filter(function (c) { return idFor(c) >= 164; });
  var xfs = ['<xf numFmtId="0" fontId="0" fillId="0" borderId="0" xfId="0"/>'].concat(codes.map(function (c) {
    return '<xf numFmtId="' + idFor(c) + '" fontId="0" fillId="0" borderId="0" xfId="0" applyNumberFormat="1"/>';
  }));
  var head = '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n';
  var NS = 'http://schemas.openxmlformats.org/spreadsheetml/2006/main';
  var RNS = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships';
  var R = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships/';
  files['xl/styles.xml'] = head + '<styleSheet xmlns="' + NS + '">' +
    (custom.length ? '<numFmts count="' + custom.length + '">' + custom.map(function (c) {
      return '<numFmt numFmtId="' + idFor(c) + '" formatCode="' + X.encodeAttr(c) + '"/>'; }).join('') + '</numFmts>' : '') +
    '<fonts count="1"><font><sz val="11"/><name val="Calibri"/></font></fonts>' +
    '<fills count="2"><fill><patternFill patternType="none"/></fill><fill><patternFill patternType="gray125"/></fill></fills>' +
    '<borders count="1"><border><left/><right/><top/><bottom/><diagonal/></border></borders>' +
    '<cellStyleXfs count="1"><xf numFmtId="0" fontId="0" fillId="0" borderId="0"/></cellStyleXfs>' +
    '<cellXfs count="' + xfs.length + '">' + xfs.join('') + '</cellXfs>' +
    '<cellStyles count="1"><cellStyle name="Normal" xfId="0" builtinId="0"/></cellStyles></styleSheet>';
  var sheetsXml = '', relsXml = '', ct = '';
  wb.sheets.forEach(function (sh, i) {
    var n = i + 1, byRow = {};
    Object.keys(sh.cells).forEach(function (a) {
      var ref = F.parseAddr(a), c = sh.cells[a], s = c.fmt ? codes.indexOf(c.fmt) + 1 : null;
      var x = cellXml(a, c, s);
      if (x) (byRow[ref.r + 1] = byRow[ref.r + 1] || []).push({ c: ref.c, x: x });
    });
    var rowsXml = Object.keys(byRow).map(Number).sort(function (a, b) { return a - b; }).map(function (r) {
      return '<row r="' + r + '">' + byRow[r].sort(function (a, b) { return a.c - b.c; }).map(function (c) { return c.x; }).join('') + '</row>';
    }).join('');
    var dim = sh.rows && sh.cols ? 'A1:' + F.addr(sh.rows - 1, sh.cols - 1) : 'A1';
    files['xl/worksheets/sheet' + n + '.xml'] = head + '<worksheet xmlns="' + NS + '" xmlns:r="' + RNS + '"><dimension ref="' + dim +
      '"/><sheetData>' + rowsXml + '</sheetData></worksheet>';
    sheetsXml += '<sheet name="' + X.encodeAttr(sh.name.slice(0, 31)) + '" sheetId="' + n + '"' + (sh.hidden ? ' state="hidden"' : '') + ' r:id="rId' + n + '"/>';
    relsXml += '<Relationship Id="rId' + n + '" Type="' + R + 'worksheet" Target="worksheets/sheet' + n + '.xml"/>';
    ct += '<Override PartName="/xl/worksheets/sheet' + n + '.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/>';
  });
  var ns = wb.sheets.length;
  relsXml += '<Relationship Id="rId' + (ns + 1) + '" Type="' + R + 'styles" Target="styles.xml"/>';
  files['xl/workbook.xml'] = head + '<workbook xmlns="' + NS + '" xmlns:r="' + RNS + '"><sheets>' + sheetsXml + '</sheets><calcPr fullCalcOnLoad="1"/></workbook>';
  files['xl/_rels/workbook.xml.rels'] = head + '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">' + relsXml + '</Relationships>';
  files['_rels/.rels'] = head + '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="' + R + 'officeDocument" Target="xl/workbook.xml"/></Relationships>';
  files['[Content_Types].xml'] = head + '<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">' +
    '<Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/>' +
    '<Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/>' + ct +
    '<Override PartName="/xl/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.styles+xml"/></Types>';
  var bin = {};
  for (var p in files) bin[p] = s2u(files[p]);
  return Z.zipSync(bin, { level: 6 });
}

module.exports = { read: read, save: save, create: create, shiftFormula: shiftFormula, writeSheet: writeSheet };
