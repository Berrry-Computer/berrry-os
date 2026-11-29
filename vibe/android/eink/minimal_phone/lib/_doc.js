// _doc.js -- Word 97-2003 (.doc) -> Markdown text, read-only ([MS-DOC]).
// Reads the text through the piece table (so fast-saved files come out in
// order), keeps paragraphs and tables, shows field results (not codes).
// Paragraph properties come from the PAPX FKPs: built-in Heading 1-9 styles
// become # headings, list paragraphs become bullets (with their level).
// Bold comes from the CHPX FKPs (direct formatting, not character styles).
// List numbering: the LST/LFO tables say per list and level whether it is
// numbered or bulleted; numbered items count per list and level. Fonts are
// not read; `kept` says so.
//
//   read(u8) -> { md, kept }

var CFB = require('_cfb');

// cp1252 0x80-0x9F (the rest of the byte range is Latin-1).
var CP1252 = [0x20AC, 0x81, 0x201A, 0x0192, 0x201E, 0x2026, 0x2020, 0x2021, 0x02C6, 0x2030, 0x0160, 0x2039, 0x0152, 0x8D, 0x017D, 0x8F,
              0x90, 0x2018, 0x2019, 0x201C, 0x201D, 0x2022, 0x2013, 0x2014, 0x02DC, 0x2122, 0x0161, 0x203A, 0x0153, 0x9D, 0x017E, 0x0178];

function pieces(table, fcClx, lcbClx) {
  var dv = new DataView(table.buffer, table.byteOffset, table.byteLength), p = fcClx, end = fcClx + lcbClx;
  while (p < end && table[p] === 0x01) p += 3 + dv.getUint16(p + 1, true);     // Prc: skip
  if (table[p] !== 0x02) throw new Error('no piece table');
  var lcb = dv.getUint32(p + 1, true), base = p + 5, n = (lcb - 4) / 12;
  var out = [];
  for (var i = 0; i < n; i++) {
    var cp0 = dv.getUint32(base + i * 4, true), cp1 = dv.getUint32(base + (i + 1) * 4, true);
    var pcd = base + (n + 1) * 4 + i * 8, fc = dv.getUint32(pcd + 2, true);
    var compressed = (fc & 0x40000000) !== 0;
    out.push({ cp0: cp0, cp1: cp1, fc: compressed ? (fc & 0x3FFFFFFF) / 2 : fc, compressed: compressed });
  }
  return out;
}

// Size of a sprm operand ([MS-DOC] 2.2.5.1): spra = sprm >> 13.
function sprmLen(sprm, buf, p) {
  switch (sprm >> 13) {
    case 0: case 1: return 1;
    case 2: case 4: case 5: return 2;
    case 3: return 4;
    case 7: return 3;
    default:
      if (sprm === 0xD608) return 2 + (buf[p] | (buf[p + 1] << 8)) - 1;   // sprmTDefTable
      if (sprm === 0xC615 && buf[p] === 255) return 1 + buf[p + 1] * 4 + 1 + buf[p + 2 + buf[p + 1] * 4] * 3;
      return 1 + buf[p];
  }
}

// Paragraph properties by file offset: istd (style) and list membership.
function paragraphProps(word, table, fcPlc, lcbPlc) {
  var runs = [];
  if (!lcbPlc) return function () { return null; };
  var tv = new DataView(table.buffer, table.byteOffset, table.byteLength);
  var wv = new DataView(word.buffer, word.byteOffset, word.byteLength);
  var n = (lcbPlc - 4) / 8;
  for (var i = 0; i < n; i++) {
    var pn = tv.getUint32(fcPlc + (n + 1) * 4 + i * 4, true) & 0x3FFFFF, off = pn * 512;
    if (off + 512 > word.length) continue;
    var crun = word[off + 511];
    for (var k = 0; k < crun; k++) {
      var fc0 = wv.getUint32(off + k * 4, true), fc1 = wv.getUint32(off + (k + 1) * 4, true);
      var bo = word[off + (crun + 1) * 4 + k * 13] * 2;
      if (!bo) { runs.push({ fc0: fc0, fc1: fc1, istd: 0 }); continue; }
      var q = off + bo, cb = word[q], len;
      if (cb === 0) { len = word[q + 1] * 2; q += 2; } else { len = cb * 2 - 1; q += 1; }
      var end = q + len, istd = wv.getUint16(q, true), r = { fc0: fc0, fc1: fc1, istd: istd, ilfo: 0, ilvl: 0 };
      q += 2;
      while (q + 2 <= end) {
        var sprm = wv.getUint16(q, true); q += 2;
        if (sprm === 0x460B) r.ilfo = wv.getUint16(q, true);
        else if (sprm === 0x260A) r.ilvl = word[q];
        q += sprmLen(sprm, word, q);
      }
      runs.push(r);
    }
  }
  return function (fc) {
    for (var j = 0; j < runs.length; j++) if (fc >= runs[j].fc0 && fc < runs[j].fc1) return runs[j];
    return null;
  };
}

// Bold by file offset, from the CHPX FKPs (sprmCFBold 0x0835).
function charProps(word, table, fcPlc, lcbPlc) {
  var runs = [], last = 0;
  if (!lcbPlc) return function () { return false; };
  var tv = new DataView(table.buffer, table.byteOffset, table.byteLength);
  var wv = new DataView(word.buffer, word.byteOffset, word.byteLength);
  var n = (lcbPlc - 4) / 8;
  for (var i = 0; i < n; i++) {
    var pn = tv.getUint32(fcPlc + (n + 1) * 4 + i * 4, true) & 0x3FFFFF, off = pn * 512;
    if (off + 512 > word.length) continue;
    var crun = word[off + 511];
    for (var k = 0; k < crun; k++) {
      var fc0 = wv.getUint32(off + k * 4, true), fc1 = wv.getUint32(off + (k + 1) * 4, true);
      var bo = word[off + (crun + 1) * 4 + k] * 2, bold = false;
      if (bo) {
        var q = off + bo, end = q + 1 + word[q];
        q++;
        while (q + 2 <= end) {
          var sprm = wv.getUint16(q, true); q += 2;
          if (sprm === 0x0835) bold = word[q] === 1 || word[q] === 0x81;
          q += sprmLen(sprm, word, q);
        }
      }
      if (bold) runs.push({ fc0: fc0, fc1: fc1 });
    }
  }
  return function (fc) {
    if (runs[last] && fc >= runs[last].fc0 && fc < runs[last].fc1) return true;
    for (var j = 0; j < runs.length; j++) if (fc >= runs[j].fc0 && fc < runs[j].fc1) { last = j; return true; }
    return false;
  };
}

// ilfo (1-based) -> function(ilvl) -> true if that level is numbered.
function listFormats(table, fcLst, lcbLst, fcLfo, lcbLfo) {
  var byLsid = {}, lfo = [];
  try {
    if (lcbLst) {
      var dv = new DataView(table.buffer, table.byteOffset, table.byteLength);
      var n = dv.getUint16(fcLst, true), p = fcLst + 2, lsts = [];
      for (var i = 0; i < n; i++, p += 28) lsts.push({ lsid: dv.getInt32(p, true), simple: table[p + 26] & 1 });
      lsts.forEach(function (l) {
        var nfc = [];
        for (var k = 0; k < (l.simple ? 1 : 9); k++) {
          nfc.push(table[p + 4]);
          var cbChpx = table[p + 24], cbPapx = table[p + 25];
          p += 28 + cbPapx + cbChpx;
          p += 2 + dv.getUint16(p, true) * 2;          // xst: the number text
        }
        byLsid[l.lsid] = nfc;
      });
    }
    if (lcbLfo) {
      var dv2 = new DataView(table.buffer, table.byteOffset, table.byteLength), m = dv2.getUint32(fcLfo, true);
      for (var j = 0; j < m; j++) lfo.push(dv2.getInt32(fcLfo + 4 + j * 16, true));
    }
  } catch (e) {}
  return function (ilfo, ilvl) {
    var nfc = byLsid[lfo[ilfo - 1]];
    var f = nfc ? (nfc[Math.min(ilvl, nfc.length - 1)]) : 23;
    return f !== 23 && f !== 255;
  };
}

function text(word, ps, limit) {
  var s = '', dv = new DataView(word.buffer, word.byteOffset, word.byteLength);
  for (var i = 0; i < ps.length && s.length < limit; i++) {
    var p = ps[i], n = Math.min(p.cp1 - p.cp0, limit - s.length);
    for (var k = 0; k < n; k++) {
      var c;
      if (p.compressed) { c = word[p.fc + k]; if (c >= 0x80 && c <= 0x9F) c = CP1252[c - 0x80]; }
      else c = dv.getUint16(p.fc + k * 2, true);
      s += String.fromCharCode(c);
    }
  }
  return s;
}

// Raw Word text -> blocks: paragraphs (\r), table cells (\x07), fields.
function toMarkdown(raw, counts, props, isBold, numbered) {
  var blocks = [], buf = '', row = [], rows = [], cellEnd = false, fields = [], bold = false, nums = {}, lastLfo = 0;
  function closeBold() { if (bold) { buf += '**'; bold = false; } }
  function emitTable() {
    if (!rows.length) return;
    var n = Math.max.apply(null, rows.map(function (r) { return r.length; }));
    var line = function (r) { var c = r.slice(); while (c.length < n) c.push(''); return '| ' + c.join(' | ') + ' |'; };
    var out = [line(rows[0]), '|' + new Array(n + 1).join('---|')];
    for (var i = 1; i < rows.length; i++) out.push(line(rows[i]));
    blocks.push(out.join('\n'));
    rows = [];
  }
  function clean(s) { return s.replace(/\s+/g, ' ').trim(); }
  for (var i = 0; i < raw.length; i++) {
    var ch = raw[i], code = raw.charCodeAt(i);
    if (code === 0x13) { fields.push('code'); continue; }
    if (code === 0x14) { if (fields.length) fields[fields.length - 1] = 'result'; continue; }
    if (code === 0x15) { fields.pop(); continue; }
    if (fields.some(function (f) { return f === 'code'; })) continue;
    if (code === 0x07) {
      closeBold();
      if (cellEnd && buf === '') { rows.push(row); row = []; cellEnd = false; }
      else { row.push(clean(buf).replace(/\|/g, '\\|')); buf = ''; cellEnd = true; }
      continue;
    }
    if (code === 0x0D || code === 0x0C) {
      closeBold();
      if (row.length) { buf += ' '; cellEnd = false; continue; }
      emitTable();
      var t = clean(buf);
      if (t) {
        var pp = props ? props(i) : null;
        if (pp && pp.istd >= 1 && pp.istd <= 9) blocks.push(new Array(Math.min(pp.istd, 6) + 1).join('#') + ' ' + t);
        else if (pp && pp.ilfo) {
          // Counters per list and level; deeper levels restart when a shallower one advances.
          if (pp.ilfo !== lastLfo) { nums = {}; lastLfo = pp.ilfo; }
          var mark = '- ';
          if (numbered && numbered(pp.ilfo, pp.ilvl)) {
            nums[pp.ilvl] = (nums[pp.ilvl] || 0) + 1;
            for (var dl = pp.ilvl + 1; dl < 9; dl++) delete nums[dl];
            mark = nums[pp.ilvl] + '. ';
          } else for (var dl2 = pp.ilvl + 1; dl2 < 9; dl2++) delete nums[dl2];
          blocks.push({ li: new Array(Math.min(pp.ilvl, 8) + 1).join('  ') + mark + t });
        }
        else { lastLfo = 0; blocks.push(/^[-*+] |^\d+[.)] |^#|^>/.test(t) ? '\\' + t : t); }
      }
      buf = ''; cellEnd = false;
      continue;
    }
    cellEnd = false;
    if (code === 0x01 || code === 0x08) { counts.images++; continue; }
    if (code === 0x02 || code === 0x05) { if (code === 0x05) counts.comments++; else counts.notes++; continue; }
    if (code === 0x0B || code === 0x09 || code === 0xA0) { buf += ' '; continue; }
    if (code === 0x1E) { buf += '-'; continue; }
    if (code === 0x1F || code < 0x20) continue;
    if (isBold) {
      var b = ch !== ' ' && isBold(i);
      if (b && !bold) { buf += '**'; bold = true; }
      else if (!b && bold && ch !== ' ') { buf = buf.replace(/(\s*)$/, '**$1'); bold = false; }
    }
    buf += ch;
  }
  if (row.length) rows.push(row);
  emitTable();
  var t2 = clean(buf);
  if (t2) blocks.push(t2);
  var md = '';
  blocks.forEach(function (b, k) {
    var li = typeof b === 'object';
    if (k) md += li && typeof blocks[k - 1] === 'object' ? '\n' : '\n\n';
    md += li ? b.li : b;
  });
  return md + '\n';
}

function read(u8) {
  var cf = CFB.open(u8);
  var word = cf.stream('WordDocument');
  if (!word) throw new Error('no WordDocument stream (not a Word 97-2003 file)');
  var dv = new DataView(word.buffer, word.byteOffset, word.byteLength);
  if (dv.getUint16(0, true) !== 0xA5EC) throw new Error('not a Word 97-2003 file (Word 6/95 is not supported)');
  var flags = dv.getUint16(0x0A, true);
  if (flags & 0x0100) throw new Error('the document is password protected');
  var table = cf.stream(flags & 0x0200 ? '1Table' : '0Table');
  if (!table) throw new Error('no table stream');
  // FIB: base (32) | csw + fibRgW | cslw + fibRgLw | cbRgFcLcb + fibRgFcLcb
  var p = 32, csw = dv.getUint16(p, true); p += 2 + csw * 2;
  var cslw = dv.getUint16(p, true); p += 2;
  var ccpText = dv.getInt32(p + 3 * 4, true);
  p += cslw * 4 + 2;
  var fcClx = dv.getUint32(p + 33 * 8, true), lcbClx = dv.getUint32(p + 33 * 8 + 4, true);
  var ps = pieces(table, fcClx, lcbClx);
  var raw = text(word, ps, ccpText);
  var pap = paragraphProps(word, table, dv.getUint32(p + 13 * 8, true), dv.getUint32(p + 13 * 8 + 4, true));
  var chp = charProps(word, table, dv.getUint32(p + 12 * 8, true), dv.getUint32(p + 12 * 8 + 4, true));
  function fcOf(cp) {
    for (var k = 0; k < ps.length; k++) {
      var pc = ps[k];
      if (cp >= pc.cp0 && cp < pc.cp1) return pc.fc + (cp - pc.cp0) * (pc.compressed ? 1 : 2);
    }
    return -1;
  }
  function isBold(cp) { var f = fcOf(cp); return f >= 0 && chp(f); }
  function props(cp) {
    for (var k = 0; k < ps.length; k++) {
      var pc = ps[k];
      if (cp >= pc.cp0 && cp < pc.cp1) return pap(pc.fc + (cp - pc.cp0) * (pc.compressed ? 1 : 2));
    }
    return null;
  }
  var counts = { images: 0, comments: 0, notes: 0 };
  var numbered = listFormats(table, dv.getUint32(p + 73 * 8, true), dv.getUint32(p + 73 * 8 + 4, true),
                                     dv.getUint32(p + 74 * 8, true), dv.getUint32(p + 74 * 8 + 4, true));
  var md = toMarkdown(raw, counts, props, isBold, numbered);
  var kept = ['fonts and character styles'];
  if (counts.images) kept.push(counts.images + (counts.images === 1 ? ' picture' : ' pictures'));
  if (counts.comments) kept.push(counts.comments + ' comments');
  if (counts.notes) kept.push(counts.notes + ' footnotes');
  return { md: md, kept: kept };
}

module.exports = { read: read };
