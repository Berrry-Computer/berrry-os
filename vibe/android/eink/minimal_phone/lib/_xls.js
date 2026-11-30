// _xls.js -- Excel 97-2003 (.xls, BIFF8) reader. Read-only by design: an
// edited .xls is saved as a new .xlsx beside it and the original is left
// alone (docs/office.md). Reads values, cached formula results, formula text
// for the tokens _formula.js understands, number formats, the 1904 date
// system, and lists what it keeps but cannot show (charts, macros, names).
//
//   read(u8) -> workbook (the _sheet.js model):
//     { kind: 'xls', sheets: [{ name, cells: { A1: { v, f, fmt } }, rows, cols }],
//       kept: ['2 charts', 'VBA macros', ...], lost: ['3 formulas kept as values'] }

var CFB = require('_cfb');
var F = require('_formula');
var NF = require('_numfmt');

// ---- records ------------------------------------------------------------

function records(u8) {
  var dv = new DataView(u8.buffer, u8.byteOffset, u8.byteLength), out = [], p = 0;
  while (p + 4 <= u8.length) {
    var type = dv.getUint16(p, true), len = dv.getUint16(p + 2, true);
    out.push({ type: type, pos: p, data: u8.subarray(p + 4, p + 4 + len) });
    p += 4 + len;
  }
  return out;
}

function dvOf(a) { return new DataView(a.buffer, a.byteOffset, a.byteLength); }

// Reader over a record plus its CONTINUE records. String characters that
// cross into a CONTINUE start with a fresh option byte there (MS-XLS 2.5.293).
function Reader(chunks) { this.chunks = chunks; this.ci = 0; this.p = 0; }
Reader.prototype.left = function () { return this.chunks[this.ci].length - this.p; };
Reader.prototype.next = function () { this.ci++; this.p = 0; return this.ci < this.chunks.length; };
Reader.prototype.ensure = function () { while (this.ci < this.chunks.length && this.left() <= 0) { if (!this.next()) return false; } return this.ci < this.chunks.length; };
Reader.prototype.u8 = function () { this.ensure(); return this.chunks[this.ci][this.p++]; };
Reader.prototype.u16 = function () { var a = this.u8(), b = this.u8(); return a | (b << 8); };
Reader.prototype.u32 = function () { return (this.u16() | (this.u16() << 16)) >>> 0; };
Reader.prototype.skip = function (n) {
  while (n > 0 && this.ensure()) { var k = Math.min(n, this.left()); this.p += k; n -= k; }
};
Reader.prototype.chars = function (cch, high) {
  var s = '';
  while (cch > 0) {
    if (this.left() <= 0) { if (!this.next()) break; high = this.chunks[this.ci][this.p++] & 1; }
    var c = this.chunks[this.ci], take = high ? Math.min(cch, (c.length - this.p) >> 1) : Math.min(cch, c.length - this.p);
    if (take <= 0) { if (!this.next()) break; high = this.chunks[this.ci][this.p++] & 1; continue; }
    for (var i = 0; i < take; i++) {
      s += String.fromCharCode(high ? c[this.p] | (c[this.p + 1] << 8) : c[this.p]);
      this.p += high ? 2 : 1;
    }
    cch -= take;
  }
  return s;
};
// XLUnicodeRichExtendedString (SST) and XLUnicodeString (cch16 = true).
Reader.prototype.ustr = function (cch16) {
  var cch = cch16 ? this.u16() : this.u8(), flags = this.u8(), runs = 0, ext = 0;
  if (flags & 8) runs = this.u16();
  if (flags & 4) ext = this.u32();
  var s = this.chars(cch, flags & 1);
  this.skip(runs * 4 + ext);
  return s;
};

function rk(v) {
  var n;
  if (v & 2) n = v >> 2;
  else {
    var b = new DataView(new ArrayBuffer(8));
    b.setUint32(0, 0, true); b.setUint32(4, v & 0xFFFFFFFC, true);
    n = b.getFloat64(0, true);
  }
  return v & 1 ? n / 100 : n;
}

var ERRCODE = { 0x00: '#NULL!', 0x07: '#DIV/0!', 0x0F: '#VALUE!', 0x17: '#REF!', 0x1D: '#NAME?', 0x24: '#NUM!', 0x2A: '#N/A' };

// ---- formula tokens -> text ---------------------------------------------

// iftab -> [name, fixed arg count or -1 for variable]
var FTAB = {
  0: ['COUNT', -1], 1: ['IF', -1], 2: ['ISNA', 1], 3: ['ISERROR', 1], 4: ['SUM', -1], 5: ['AVERAGE', -1],
  6: ['MIN', -1], 7: ['MAX', -1], 8: ['ROW', -1], 9: ['COLUMN', -1], 10: ['NA', 0], 11: ['NPV', -1],
  15: ['SIN', 1], 16: ['COS', 1], 19: ['PI', 0], 20: ['SQRT', 1], 21: ['EXP', 1], 22: ['LN', 1], 23: ['LOG10', 1],
  24: ['ABS', 1], 25: ['INT', 1], 26: ['SIGN', 1], 27: ['ROUND', 2], 28: ['LOOKUP', -1], 29: ['INDEX', -1],
  30: ['REPT', 2], 31: ['MID', 3], 32: ['LEN', 1], 33: ['VALUE', 1], 34: ['TRUE', 0], 35: ['FALSE', 0],
  36: ['AND', -1], 37: ['OR', -1], 38: ['NOT', 1], 39: ['MOD', 2], 48: ['TEXT', 2], 56: ['PV', -1], 57: ['FV', -1],
  58: ['NPER', -1], 59: ['PMT', -1], 60: ['RATE', -1], 63: ['RAND', 0], 64: ['MATCH', -1], 65: ['DATE', 3],
  66: ['TIME', 3], 67: ['DAY', 1], 68: ['MONTH', 1], 69: ['YEAR', 1], 70: ['WEEKDAY', -1], 71: ['HOUR', 1],
  72: ['MINUTE', 1], 73: ['SECOND', 1], 74: ['NOW', 0], 76: ['ROWS', 1], 77: ['COLUMNS', 1], 100: ['CHOOSE', -1],
  101: ['HLOOKUP', -1], 102: ['VLOOKUP', -1], 109: ['LOG', -1], 111: ['CHAR', 1], 112: ['LOWER', 1], 113: ['UPPER', 1],
  114: ['PROPER', 1], 115: ['LEFT', -1], 116: ['RIGHT', -1], 117: ['EXACT', 2], 118: ['TRIM', 1], 119: ['REPLACE', 4],
  120: ['SUBSTITUTE', -1], 121: ['CODE', 1], 124: ['FIND', -1], 126: ['ISERR', 1], 127: ['ISTEXT', 1],
  128: ['ISNUMBER', 1], 129: ['ISBLANK', 1], 169: ['COUNTA', -1], 183: ['PRODUCT', -1], 184: ['FACT', 1],
  212: ['ROUNDUP', 2], 213: ['ROUNDDOWN', 2], 221: ['TODAY', 0], 227: ['MEDIAN', -1], 228: ['SUMPRODUCT', -1],
  336: ['CONCATENATE', -1], 337: ['POWER', 2], 344: ['SUBTOTAL', -1], 345: ['SUMIF', -1], 346: ['COUNTIF', 2],
  347: ['COUNTBLANK', 1]
};

var BINOP = { 0x03: '+', 0x04: '-', 0x05: '*', 0x06: '/', 0x07: '^', 0x08: '&', 0x09: '<', 0x0A: '<=',
              0x0B: '=', 0x0C: '>=', 0x0D: '>', 0x0E: '<>' };

function refText(rw, col, sheet) {
  var c = col & 0x3FFF;
  var s = (col & 0x4000 ? '' : '$') + F.colName(c) + (col & 0x8000 ? '' : '$') + (rw + 1);
  return s;
}

function sheetPrefix(name) {
  if (name == null) return '';
  return /^[A-Za-z_][\w.]*$/.test(name) ? name + '!' : "'" + name.replace(/'/g, "''") + "'!";
}

// -> formula text without '=', or null when a token is not understood.
function decodeFormula(rgce, xti) {
  var dv = dvOf(rgce), p = 0, st = [];
  while (p < rgce.length) {
    var ptg = rgce[p++];
    if (BINOP[ptg]) { var b = st.pop(), a = st.pop(); if (a == null) return null; st.push(a + BINOP[ptg] + b); continue; }
    switch (ptg) {
      case 0x12: st.push('+' + st.pop()); continue;
      case 0x13: st.push('-' + st.pop()); continue;
      case 0x14: st.push(st.pop() + '%'); continue;
      case 0x15: st.push('(' + st.pop() + ')'); continue;
      case 0x11: { var rb = st.pop(); st.push(st.pop() + ':' + rb); continue; }
      case 0x16: st.push(''); continue;
      case 0x17: {
        var cch = rgce[p], hi = rgce[p + 1] & 1, s = '';
        p += 2;
        for (var i = 0; i < cch; i++) { s += String.fromCharCode(hi ? dv.getUint16(p, true) : rgce[p]); p += hi ? 2 : 1; }
        st.push('"' + s.replace(/"/g, '""') + '"'); continue;
      }
      case 0x19: {
        var g = rgce[p], w = dv.getUint16(p + 1, true);
        p += 3;
        if (g & 0x04) p += (w + 1) * 2;      // tAttrChoose jump table
        if (g & 0x10) st.push('SUM(' + st.pop() + ')');
        continue;
      }
      case 0x1C: st.push(ERRCODE[rgce[p++]] || '#N/A'); continue;
      case 0x1D: st.push(rgce[p++] ? 'TRUE' : 'FALSE'); continue;
      case 0x1E: st.push(String(dv.getUint16(p, true))); p += 2; continue;
      case 0x1F: st.push(F.general(dv.getFloat64(p, true))); p += 8; continue;
    }
    if (!(ptg & 0x60)) return null;
    var base = 0x20 | (ptg & 0x1F);
    switch (base) {
      case 0x21: case 0x22: {
        var argc, tab;
        if (base === 0x22) { argc = rgce[p] & 0x7F; tab = dv.getUint16(p + 1, true); p += 3; }
        else { tab = dv.getUint16(p, true); p += 2; }
        var fn = FTAB[tab & 0x7FFF];
        if (!fn || tab & 0x8000) return null;
        if (base === 0x21) { if (fn[1] < 0) return null; argc = fn[1]; }
        var args = st.splice(st.length - argc, argc);
        st.push(fn[0] + '(' + args.join(',') + ')');
        continue;
      }
      case 0x24: st.push(refText(dv.getUint16(p, true), dv.getUint16(p + 2, true))); p += 4; continue;
      case 0x25:
        st.push(refText(dv.getUint16(p, true), dv.getUint16(p + 4, true)) + ':' + refText(dv.getUint16(p + 2, true), dv.getUint16(p + 6, true)));
        p += 8; continue;
      case 0x2A: st.push('#REF!'); p += 4; continue;
      case 0x2B: st.push('#REF!'); p += 8; continue;
      case 0x3A: {
        var x1 = xti(dv.getUint16(p, true));
        if (x1 === undefined) return null;
        st.push(sheetPrefix(x1) + refText(dv.getUint16(p + 2, true), dv.getUint16(p + 4, true))); p += 6; continue;
      }
      case 0x3B: {
        var x2 = xti(dv.getUint16(p, true));
        if (x2 === undefined) return null;
        st.push(sheetPrefix(x2) + refText(dv.getUint16(p + 2, true), dv.getUint16(p + 6, true)) + ':' +
                refText(dv.getUint16(p + 4, true), dv.getUint16(p + 8, true)));
        p += 10; continue;
      }
    }
    return null;   // names, shared formulas (ptgExp), arrays, ...
  }
  return st.length === 1 ? st[0] : null;
}

// ---- workbook -----------------------------------------------------------

function read(u8) {
  var cf = CFB.open(u8);
  var wb = cf.stream('Workbook') || cf.stream('Book');
  if (!wb) throw new Error('no Workbook stream');
  var recs = records(wb);
  if (!recs.length || recs[0].type !== 0x0809 || dvOf(recs[0].data).getUint16(0, true) !== 0x0600)
    throw new Error('only Excel 97-2003 (BIFF8) files are supported');

  var sst = [], formats = {}, xfs = [], bound = [], date1904 = false, xtis = [], names = 0;
  var i, r, d;
  // Globals: up to the first EOF.
  for (i = 0; i < recs.length; i++) {
    r = recs[i]; d = dvOf(r.data);
    if (r.type === 0x000A) break;
    if (r.type === 0x0022) date1904 = d.getUint16(0, true) === 1;
    else if (r.type === 0x041E) { var rd = new Reader([r.data]); var id = rd.u16(); formats[id] = rd.ustr(true); }
    else if (r.type === 0x00E0) xfs.push(d.getUint16(2, true));
    else if (r.type === 0x0085) {
      var br = new Reader([r.data]), pos = br.u32(), vis = br.u8(), kind = br.u8();
      bound.push({ pos: pos, hidden: vis !== 0, kind: kind, name: br.ustr(false) });
    } else if (r.type === 0x0017) {
      var n = d.getUint16(0, true);
      for (var k = 0; k < n; k++) xtis.push(d.getUint16(2 + k * 6 + 2, true));
    } else if (r.type === 0x0018) names++;
    else if (r.type === 0x00FC) {
      var chunks = [r.data.subarray(8)];
      while (recs[i + 1] && recs[i + 1].type === 0x003C) chunks.push(recs[++i].data);
      var sr = new Reader(chunks), cnt = d.getUint32(4, true);
      for (var s = 0; s < cnt && sr.ensure(); s++) sst.push(sr.ustr(true));
    }
  }

  function fmtOf(xf) {
    var id = xfs[xf];
    if (id == null) return null;
    var code = formats[id] != null ? formats[id] : NF.BUILTIN[id];
    return code && code !== 'General' ? code : null;
  }
  function xti(ix) { var t = xtis[ix]; return t != null && bound[t] ? bound[t].name : undefined; }

  var out = { kind: 'xls', sheets: [], kept: [], lost: [] };
  var charts = 0, dropped = 0;
  var byPos = {};
  recs.forEach(function (x, idx) { byPos[x.pos] = idx; });

  bound.forEach(function (b) {
    if (b.kind !== 0) { if (b.kind === 2) charts++; return; }
    var sh = { name: b.name, cells: {}, rows: 0, cols: 0, hidden: b.hidden };
    var j = byPos[b.pos];
    if (j == null) return;
    function put(row, col, v, xf, f) {
      if (date1904 && typeof v === 'number' && fmtOf(xf) && NF.isDate(fmtOf(xf))) v += 1462;
      var c = { v: v };
      var fm = fmtOf(xf);
      if (fm) c.fmt = fm;
      if (f) c.f = f;
      sh.cells[F.addr(row, col)] = c;
      if (row + 1 > sh.rows) sh.rows = row + 1;
      if (col + 1 > sh.cols) sh.cols = col + 1;
    }
    for (j = j + 1; j < recs.length; j++) {
      r = recs[j]; d = dvOf(r.data);
      if (r.type === 0x000A) break;
      if (r.type === 0x0809) { // embedded substream (chart in a sheet): skip it
        var depth = 1;
        while (++j < recs.length && depth) { if (recs[j].type === 0x0809) depth++; else if (recs[j].type === 0x000A) depth--; }
        charts++; j--; continue;
      }
      var row = r.data.length >= 4 ? d.getUint16(0, true) : 0, col = r.data.length >= 4 ? d.getUint16(2, true) : 0;
      switch (r.type) {
        case 0x00FD: put(row, col, sst[d.getUint32(6, true)], d.getUint16(4, true)); break;
        case 0x0203: put(row, col, d.getFloat64(6, true), d.getUint16(4, true)); break;
        case 0x027E: put(row, col, rk(d.getUint32(6, true)), d.getUint16(4, true)); break;
        case 0x00BD: {
          var last = d.getUint16(r.data.length - 2, true);
          for (var c2 = col, q = 4; c2 <= last; c2++, q += 6) put(row, c2, rk(d.getUint32(q + 2, true)), d.getUint16(q, true));
          break;
        }
        case 0x0205: {
          var val = r.data[6], isE = r.data[7];
          put(row, col, isE ? { err: ERRCODE[val] || '#N/A' } : !!val, d.getUint16(4, true));
          break;
        }
        case 0x0204: { var lr = new Reader([r.data.subarray(6)]); put(row, col, lr.ustr(true), d.getUint16(4, true)); break; }
        case 0x0006: {
          var xf = d.getUint16(4, true), v;
          if (r.data[12] === 0xFF && r.data[13] === 0xFF) {
            var t = r.data[6];
            if (t === 0) {
              v = '';
              if (recs[j + 1] && recs[j + 1].type === 0x0207) {
                var chunks2 = [recs[j + 1].data], jj = j + 1;
                while (recs[jj + 1] && recs[jj + 1].type === 0x003C) chunks2.push(recs[++jj].data);
                v = new Reader(chunks2).ustr(true);
              }
            } else if (t === 1) v = !!r.data[8];
            else if (t === 2) v = { err: ERRCODE[r.data[8]] || '#N/A' };
            else v = '';
          } else v = d.getFloat64(6, true);
          var cce = d.getUint16(20, true);
          var ftext = decodeFormula(r.data.subarray(22, 22 + cce), xti);
          if (ftext == null) dropped++;
          put(row, col, v, xf, ftext);
          break;
        }
      }
    }
    out.sheets.push(sh);
  });

  if (charts) out.kept.push(charts + (charts === 1 ? ' chart' : ' charts'));
  if (cf.has('_VBA_PROJECT_CUR') || cf.has('VBA')) out.kept.push('VBA macros');
  if (names) out.kept.push(names + ' defined ' + (names === 1 ? 'name' : 'names'));
  if (dropped) out.lost.push(dropped + (dropped === 1 ? ' formula' : ' formulas') + ' read as values only');
  return out;
}

module.exports = { read: read, decodeFormula: decodeFormula };
