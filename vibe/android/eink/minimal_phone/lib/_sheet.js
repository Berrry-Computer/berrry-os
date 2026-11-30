// _sheet.js -- the spreadsheet model behind app.sheet and the office bridge
// provider. One shape for every format (docs/office.md):
//
//   wb = { path, kind: 'csv'|'xlsx'|'xls', readOnly, sheets: [sheet], kept, lost }
//   sheet = { name, cells: { A1: { v, f, fmt, s, ext, stale } }, rows, cols, dirty }
//     v    value: number | string | boolean | null | {err}
//     f    formula text without '='
//     fmt  number format code (display only)
//     ext  the formula calls something we do not evaluate: v is the value
//          Excel saved; stale once an input changes
//
//   open(env, path) -> wb            read by extension (.csv .xlsx .xlsm .xls)
//   fromBytes(bytes, path) -> wb     same, no env (tests, the bridge)
//   toBytes(wb) -> Uint8Array        .csv / .xlsx bytes for wb.path; throws for .xls
//   save(env, wb)                    write wb.path (refuses .xls: use saveAs)
//   saveAs(env, wb, path) -> wb      new .xlsx or .csv; returns the reopened wb
//   setCell(wb, si, a, text)         what a person typed: '=f', '12', '$4.50', '25%',
//                                    '2026-11-28', 'TRUE', or text; recalcs
//   recalc(wb, changed?)             evaluate formulas; formula cells whose value
//                                    changed are marked dirty (cached <v> stays true)
//   show(cell) -> string             the cell as displayed
//   input(cell) -> string            the cell as typed ('=SUM(A1:A3)' / '12.5')
//   csvValues(wb, si) -> rows        displayed values, for `vibe-data office recalc`
//   shift(wb, si, 'row'|'col', at, n) insert n (> 0) or delete -n rows/columns at
//                                    `at` (0-based); formulas on every sheet follow.
//                                    Throws when an .xlsx sheet has an Excel table or
//                                    the book has pivot tables

var F = require('_formula');
var NF = require('_numfmt');
var CSV = require('_csv');

function kindOf(path) {
  var m = /\.([A-Za-z0-9]+)$/.exec(path || '');
  var e = m ? m[1].toLowerCase() : '';
  return e === 'xlsx' || e === 'xlsm' ? 'xlsx' : e === 'xls' ? 'xls' : 'csv';
}

function bump(sh, a) {
  var r = F.parseAddr(a);
  if (r.r + 1 > sh.rows) sh.rows = r.r + 1;
  if (r.c + 1 > sh.cols) sh.cols = r.c + 1;
}

// Typed text -> {v, f, fmt}. Keeps the format a cell already has when the
// new value fits it; picks one for $, % and ISO dates.
function parseInput(text, old) {
  var s = String(text);
  if (s.charAt(0) === '=' && s.length > 1) return { f: s.slice(1), v: null, fmt: old && old.fmt };
  if (s === '') return null;
  var t = s.trim(), m;
  if (/^(true|false)$/i.test(t)) return { v: /^true$/i.test(t) };
  if ((m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(t))) {
    return { v: F.dateSerial(+m[1], +m[2], +m[3]), fmt: old && old.fmt && NF.isDate(old.fmt) ? old.fmt : 'yyyy-mm-dd' };
  }
  if ((m = /^([+-]?)\$([\d,]*\.?\d+)$/.exec(t))) {
    var dec = (m[2].split('.')[1] || '').length;
    return { v: (m[1] === '-' ? -1 : 1) * parseFloat(m[2].replace(/,/g, '')), fmt: old && old.fmt ? old.fmt : (dec ? '$#,##0.00' : '$#,##0') };
  }
  if ((m = /^([+-]?[\d,]*\.?\d+)%$/.exec(t))) return { v: parseFloat(m[1].replace(/,/g, '')) / 100, fmt: old && old.fmt ? old.fmt : '0%' };
  if (/^[+-]?(\d{1,3}(,\d{3})+|\d+)?(\.\d+)?([eE][+-]?\d+)?$/.test(t) && /\d/.test(t)) {
    return { v: parseFloat(t.replace(/,/g, '')), fmt: old && old.fmt };
  }
  return { v: s };
}

function fromCsv(text) {
  var rows = CSV.parse(text), sh = { name: 'Sheet1', cells: {}, rows: 0, cols: 0, dirty: {} };
  rows.forEach(function (row, r) {
    row.forEach(function (val, c) {
      if (val === '') return;
      var cell = parseInput(val);
      if (!cell) return;
      if (cell.fmt == null) delete cell.fmt;
      sh.cells[F.addr(r, c)] = cell;
      if (r + 1 > sh.rows) sh.rows = r + 1;
      if (c + 1 > sh.cols) sh.cols = c + 1;
    });
  });
  return { kind: 'csv', sheets: [sh], kept: [], lost: [] };
}

function toCsv(wb) {
  var sh = wb.sheets[0], rows = [];
  for (var r = 0; r < sh.rows; r++) {
    var row = [];
    for (var c = 0; c < sh.cols; c++) {
      var cell = sh.cells[F.addr(r, c)];
      row.push(cell ? (cell.f ? '=' + cell.f : csvValue(cell)) : '');
    }
    while (row.length && row[row.length - 1] === '') row.pop();
    rows.push(row);
  }
  return CSV.stringify(rows);
}

// A value written back to CSV keeps what the person typed: $ and % survive,
// dates stay ISO. Plain numbers use General.
function csvValue(cell) {
  var v = cell.v;
  if (typeof v === 'number' && cell.fmt) {
    if (NF.isDate(cell.fmt)) return NF.format(v, 'yyyy-mm-dd');
    if (/[$%]/.test(cell.fmt)) return NF.format(v, cell.fmt).replace(/,/g, '');
  }
  return v == null ? '' : F.isErr(v) ? v.err : F.general(v);
}

function fromBytes(bytes, path) {
  var kind = kindOf(path), wb;
  if (kind === 'xls' || (bytes.length > 8 && bytes[0] === 0xD0 && bytes[1] === 0xCF)) {
    wb = require('_xls').read(bytes); wb.readOnly = true;
  } else if (kind === 'xlsx' || (bytes[0] === 0x50 && bytes[1] === 0x4B)) {
    wb = require('_xlsx').read(bytes);
  } else {
    wb = fromCsv(require('_fflate').strFromU8(bytes));
  }
  wb.path = path;
  wb.sheets.forEach(function (sh) { sh.dirty = {}; });
  recalc(wb, null, true);
  wb.sheets.forEach(function (sh) { sh.dirty = {}; });
  return wb;
}

function open(env, path) {
  var bytes = env.fs.readBytes(path);
  if (!bytes) return null;
  return fromBytes(bytes, path);
}

function toBytes(wb) {
  var kind = kindOf(wb.path);
  if (kind === 'xls') throw new Error('.xls is read-only; save as .xlsx');
  if (kind === 'csv') return require('_fflate').strToU8(toCsv(wb));
  if (wb.kind === 'xlsx' && wb.pkg) return require('_xlsx').save(wb);
  return require('_xlsx').create(wb);
}

// env.fs.writeBytes returns the byte count, or -1 on failure.
function wrote(r) { return typeof r === 'number' ? r >= 0 : r !== false && r != null; }

function save(env, wb) {
  var ok = wrote(env.fs.writeBytes(wb.path, toBytes(wb)));
  if (ok) { wb.sheets.forEach(function (sh) { sh.dirty = {}; }); require('_filechange').changed(wb.path, 'sheet'); }
  return ok;
}

function saveAs(env, wb, path) {
  var copy = { path: path, kind: kindOf(path), sheets: wb.sheets, kept: [], lost: [] };
  if (kindOf(path) === 'xls') throw new Error('cannot write .xls');
  if (kindOf(path) === 'xlsx') copy.pkg = null;
  if (!wrote(env.fs.writeBytes(path, toBytes(copy)))) return null;
  return open(env, path);
}

// ---- evaluation ---------------------------------------------------------

function sheetIndex(wb, name, own) {
  if (name == null) return own;
  for (var i = 0; i < wb.sheets.length; i++) if (wb.sheets[i].name.toLowerCase() === name.toLowerCase()) return i;
  return -1;
}

// changed: list of [sheetIndex, addr] edited since the last recalc, so cells
// we cannot evaluate (ext) can be marked stale when they depend on them. We
// do not track dependencies for those: any edit in the workbook marks them.
function recalc(wb, changed, loading) {
  var memo = {}, busy = {};
  var asts = {};
  wb.sheets.forEach(function (sh, si) {
    for (var a in sh.cells) {
      var c = sh.cells[a];
      if (!c.f) continue;
      var ast = null;
      try { ast = F.parse(c.f); } catch (e) { ast = { bad: e }; }
      asts[si + '!' + a] = ast;
      c.ext = !!(ast && !ast.bad && F.functions(ast).some(function (n) { return !F.supported(n); })) || !!c.array;
    }
  });
  function value(si, a) {
    var key = si + '!' + a, sh = wb.sheets[si], c = sh && sh.cells[a];
    if (!c) return null;
    if (!c.f || c.ext) return c.v;
    if (key in memo) return memo[key];
    if (busy[key]) return { err: '#REF!' };          // circular
    busy[key] = true;
    var ast = asts[key], v;
    if (ast.bad) v = { err: '#ERROR!' };
    else {
      v = F.evaluate(ast, {
        cell: function (sheet, r, cc) {
          var t = sheetIndex(wb, sheet, si);
          if (t < 0) return { err: '#REF!' };
          return value(t, F.addr(r, cc));
        },
        rows: function (sheet) { var t = wb.sheets[sheetIndex(wb, sheet, si)]; return t ? t.rows : 0; },
        cols: function (sheet) { var t = wb.sheets[sheetIndex(wb, sheet, si)]; return t ? t.cols : 0; }
      });
    }
    busy[key] = false;
    memo[key] = v;
    return v;
  }
  var any = changed && changed.length;
  wb.sheets.forEach(function (sh, si) {
    for (var a in sh.cells) {
      var c = sh.cells[a];
      if (!c.f) continue;
      if (c.ext) { if (any) c.stale = true; continue; }
      var v = value(si, a);
      if (!same(v, c.v)) { c.v = v; if (!loading) sh.dirty[a] = true; }
    }
  });
}

function same(a, b) {
  if (F.isErr(a) || F.isErr(b)) return F.isErr(a) && F.isErr(b) && a.err === b.err;
  if (typeof a === 'number' && typeof b === 'number') return Math.abs(a - b) <= 1e-9 * Math.max(1, Math.abs(a));
  return a === b || (a == null && b == null);
}

function setCell(wb, si, a, text) {
  var sh = wb.sheets[si], old = sh.cells[a];
  var cell = parseInput(text, old);
  if (!cell) {
    if (old && old.s != null) sh.cells[a] = { v: null, s: old.s };
    else delete sh.cells[a];
  } else {
    if (old && old.s != null) cell.s = old.s;
    if (cell.fmt == null) delete cell.fmt;
    sh.cells[a] = cell;
    bump(sh, a);
  }
  sh.dirty[a] = true;
  recalc(wb, [[si, a]]);
}

function show(cell) {
  if (!cell) return '';
  return NF.format(cell.v, cell.fmt);
}

function input(cell) {
  if (!cell) return '';
  if (cell.f) return '=' + cell.f;
  if (typeof cell.v === 'number' && cell.fmt && NF.isDate(cell.fmt)) return NF.format(cell.v, 'yyyy-mm-dd');
  return cell.v == null ? '' : F.isErr(cell.v) ? cell.v.err : F.general(cell.v);
}

function csvValues(wb, si) {
  var sh = wb.sheets[si || 0], out = [];
  for (var r = 0; r < sh.rows; r++) {
    var row = [];
    for (var c = 0; c < sh.cols; c++) row.push(show(sh.cells[F.addr(r, c)]));
    out.push(row);
  }
  return out;
}

// What a cell-level save cannot move along with the cells.
function unmovable(wb, sh) {
  if (wb.kind !== 'xlsx' || !wb.pkg || !sh.part) return null;
  var Z = require('_fflate'), xml = Z.strFromU8(wb.pkg.files[sh.part] || new Uint8Array(0));
  // Merged cells, conditional formats, validation, hyperlinks, filters, column
  // widths and named ranges are shifted by _xlsx.save; Excel tables (own parts,
  // column metadata) and pivot tables are not.
  if (/<(?:\w+:)?tableParts\b/.test(xml)) return 'an Excel table';
  if (Object.keys(wb.pkg.files).some(function (k) { return /pivotTable/.test(k); })) return 'pivot tables';
  return null;
}

function shift(wb, si, axis, at, n) {
  if (wb.readOnly) throw new Error('read-only file');
  var sh = wb.sheets[si], why = unmovable(wb, sh);
  if (why) throw new Error('this sheet has ' + why + ', which would not move with the cells: edit rows/columns in Excel');
  var moved = {};
  Object.keys(sh.cells).forEach(function (a) {
    var r = F.parseAddr(a), v = axis === 'row' ? r.r : r.c, nv = v;
    if (n > 0 && v >= at) nv = v + n;
    if (n < 0 && v >= at) nv = v < at - n ? null : v + n;
    var cell = sh.cells[a];
    if (nv === v) { moved[a] = cell; return; }
    sh.dirty[a] = true;                                  // old address: rewritten/cleared
    if (nv == null) return;
    var na = axis === 'row' ? F.addr(nv, r.c) : F.addr(r.r, nv);
    moved[na] = cell; sh.dirty[na] = true;
  });
  sh.cells = moved;
  (sh.shifts = sh.shifts || []).push({ axis: axis, at: at, n: n });
  if (sh.merges) sh.merges = sh.merges.map(function (r) { return F.shiftRefs(r, sh.name, sh.name, axis, at, n); })
    .filter(function (r) { var q = r.split(':'); return !/#REF!/.test(r) && q.length === 2 && q[0] !== q[1]; });
  // Formulas on every sheet that point at this one.
  wb.sheets.forEach(function (other) {
    for (var a in other.cells) {
      var c = other.cells[a];
      if (!c.f) continue;
      var nf = F.shiftRefs(c.f, other.name, sh.name, axis, at, n);
      if (nf !== c.f) { c.f = nf; other.dirty[a] = true; }
    }
  });
  if (axis === 'row') sh.rows = Math.max(0, sh.rows + n); else sh.cols = Math.max(0, sh.cols + n);
  var used = Object.keys(sh.cells).map(F.parseAddr);
  sh.rows = used.reduce(function (m, q) { return Math.max(m, q.r + 1); }, 0);
  sh.cols = used.reduce(function (m, q) { return Math.max(m, q.c + 1); }, 0);
  // Shared-formula groups refer to old addresses: the writer rewrites them as plain formulas.
  for (var g in sh.shared || {}) sh.shared[g].forEach(function (a) { sh.dirty[a] = true; });
  recalc(wb, [[si, 'A1']]);
}

module.exports = {
  open: open, fromBytes: fromBytes, toBytes: toBytes, save: save, saveAs: saveAs,
  setCell: setCell, recalc: recalc, show: show, input: input, csvValues: csvValues,
  kindOf: kindOf, parseInput: parseInput, toCsv: toCsv, shift: shift
};
