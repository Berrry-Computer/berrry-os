// office provider -- the agent side of Office (docs/office.md). Files are the
// main interface (an agent can edit office/*.csv or .xlsx itself); this adds
// what files can't say -- what the person is looking at -- and safe edits of
// native .xlsx without an XML toolchain.
//
//   vibe-data office list
//   vibe-data office state                          what's open, selected cell
//   vibe-data office open --path office/trip.xlsx [--cell B4] [--sheet Notes] [--by claude]
//   vibe-data office open --path office/plan.md [--line 12] [--by claude]   docs open in app.doc
//   vibe-data office read --path P [--sheet S] [--range A1:D10]   inputs + shown values
//                                                   (.md: the blocks with their line ranges)
//   vibe-data office recalc --path P [--sheet S]    shown values as CSV rows
//   vibe-data office set --path P --cell B4 --value '=SUM(B2:B3)' [--sheet S] [--by claude]
//   vibe-data office convert --path office/old.xls [--to xlsx|csv]
//
// Paths are relative to vibe/data (office/...). set/convert never touch an
// .xls in place: it is read-only, convert makes the .xlsx beside it.

var SH = require('_sheet');
var MD = require('_md');
var F = require('_formula');

var DIR = 'office';

function isDoc(p) { return /\.(md|markdown|txt)$/i.test(p); }

function need(args, key) {
  if (!args || args[key] == null || args[key] === '') throw new Error('missing --' + key);
  return String(args[key]);
}

function openBook(env, path) {
  var wb = SH.open(env, path);
  if (!wb) throw new Error('cannot read ' + path);
  return wb;
}

function sheetIdx(wb, s) {
  if (s == null || s === '') return 0;
  for (var i = 0; i < wb.sheets.length; i++) if (wb.sheets[i].name === String(s)) return i;
  var n = parseInt(s, 10);
  if (n >= 0 && n < wb.sheets.length) return n;
  throw new Error('no sheet ' + s + ' (have: ' + wb.sheets.map(function (x) { return x.name; }).join(', ') + ')');
}

function by(env, args, path) {
  if (args.by && env.cacheShared) env.cacheShared('office_by', { path: path, by: String(args.by), ts: Date.now() });
}

module.exports = {
  list: function (env) {
    var files = (env.fs.readDirStat ? env.fs.readDirStat(DIR) : null) || [];
    return files.filter(function (f) { return !f.isDir && /\.(csv|xlsx|xlsm|xls|md|markdown|txt)$/i.test(f.name); })
      .sort(function (a, b) { return b.mtime - a.mtime; })
      .map(function (f) { return { path: DIR + '/' + f.name, size: f.size, mtime: f.mtime, readOnly: /\.xls$/i.test(f.name) }; });
  },

  state: function (env) {
    return (env.cacheShared && env.cacheShared('office_state')) || null;
  },

  open: function (env, args) {
    var path = need(args, 'path'), p = { path: path };
    if (isDoc(path)) {
      if (args.line) p.line = +args.line;
      by(env, args, path);
      env.navigate('app.doc@full()', p);
      return { opened: path, line: p.line || null };
    }
    if (args.cell) p.cell = String(args.cell);
    if (args.sheet != null) p.sheet = String(args.sheet);
    by(env, args, path);
    env.navigate('app.sheet@full()', p);
    return { opened: path, cell: p.cell || null };
  },

  read: function (env, args) {
    if (isDoc(args && args.path)) {
      var text = env.fs.read(String(args.path));
      if (text == null) throw new Error('cannot read ' + args.path);
      return { path: String(args.path), blocks: MD.blocks(text).map(function (b) {
        return { type: b.type, lines: [b.line0 + 1, b.line1 + 1], text: b.text != null ? b.text : undefined };
      }) };
    }
    var path = need(args, 'path'), wb = openBook(env, path), si = sheetIdx(wb, args.sheet), sh = wb.sheets[si];
    var r0 = 0, c0 = 0, r1 = sh.rows - 1, c1 = sh.cols - 1;
    if (args.range) {
      var parts = String(args.range).split(':'), a = F.parseAddr(parts[0]), b = F.parseAddr(parts[1] || parts[0]);
      if (!a || !b) throw new Error('bad --range');
      r0 = a.r; c0 = a.c; r1 = b.r; c1 = b.c;
    }
    var cells = {};
    for (var r = r0; r <= r1; r++) for (var c = c0; c <= c1; c++) {
      var ad = F.addr(r, c), cell = sh.cells[ad];
      if (!cell) continue;
      var o = { input: SH.input(cell), shown: SH.show(cell) };
      if (cell.ext) o.excelValue = true;
      if (cell.stale) o.stale = true;
      cells[ad] = o;
    }
    return { path: path, sheet: sh.name, sheets: wb.sheets.map(function (x) { return x.name; }),
             size: F.addr(Math.max(0, sh.rows - 1), Math.max(0, sh.cols - 1)), readOnly: !!wb.readOnly,
             kept: wb.kept, lost: wb.lost, cells: cells };
  },

  recalc: function (env, args) {
    var wb = openBook(env, need(args, 'path'));
    return SH.csvValues(wb, sheetIdx(wb, args.sheet));
  },

  set: function (env, args) {
    var path = need(args, 'path'), wb = openBook(env, path);
    if (isDoc(path)) throw new Error('docs are plain Markdown: edit the file');
    if (wb.readOnly) throw new Error(path + ' is an old .xls (read-only): office convert --path ' + path + ' first');
    var si = sheetIdx(wb, args.sheet), cell = need(args, 'cell').toUpperCase();
    if (!F.parseAddr(cell)) throw new Error('bad --cell ' + cell);
    SH.setCell(wb, si, cell, args.value == null ? '' : String(args.value));
    by(env, args, path);
    if (!SH.save(env, wb)) throw new Error('write failed: ' + path);
    var c = wb.sheets[si].cells[cell];
    return { path: path, cell: cell, input: SH.input(c), shown: SH.show(c) };
  },

  convert: function (env, args) {
    var path = need(args, 'path'), to = String(args.to || 'xlsx').toLowerCase();
    if (to !== 'xlsx' && to !== 'csv') throw new Error('--to xlsx or csv');
    var wb = openBook(env, path), out = path.replace(/\.[^.\/]+$/, '') + '.' + to;
    if (out === path) throw new Error('already .' + to);
    if (env.fs.stat(out)) throw new Error(out + ' exists; not overwriting');
    if (!SH.saveAs(env, wb, out)) throw new Error('write failed: ' + out);
    return { from: path, to: out, sheets: to === 'csv' ? 1 : wb.sheets.length,
             notCarried: wb.kept.concat(wb.lost).concat(to === 'csv' && wb.sheets.length > 1 ? ['sheets after the first'] : []) };
  }
};
