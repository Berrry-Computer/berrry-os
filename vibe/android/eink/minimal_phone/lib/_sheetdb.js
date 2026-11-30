// _sheetdb.js -- a spreadsheet as the data store for any widget
// (docs/office.md, "Sheets as widget data"). The header row names the
// columns, each row below is a record. Writes go through lib/_sheet.js, so
// the file stays a normal .csv / .xlsx that Sheets, Excel and agents edit.
//
//   var db = require('_sheetdb').open(env, 'office/Habits.csv')          // or 'x.xlsx#Sheet'
//   open(env, spec, { columns: ['Date', 'Habit', 'Done'] })   creates a .csv with that
//                         header when the file does not exist yet
//   db.columns            [{ name, type: 'text'|'number'|'date'|'bool'|'choice'|'formula' }]
//   db.rows([where])      [{ $row, Name: 'Run', Done: true, Date: '2026-11-30', ... }]
//                         where: { Col: value } or function (row) -> bool
//   db.find(where)        first match or null
//   db.add(values)        append a row (formulas/formats copied from the row above) -> row
//   db.update(where, values)   values: { Col: value | '=formula' } -> number updated
//   db.remove(where)      delete matching rows -> number removed
//   db.sum(col, [where]), db.count([where]), db.group(col) -> { value: [rows] }
//   db.fresh()            reload if another writer announced a change (lib/_filechange)
//                         or the file's mtime moved; true if it did. Call it from render.
//                         Writes call it first, so they never save over an unseen edit.
//   db.version            bumps on every change (yours, another widget's, outside)
//
// Values: numbers, strings, booleans, null; date columns as 'yyyy-mm-dd'.
// Every widget in the process shares one copy per file, so two widgets on
// the same sheet see each other's writes at once.

var SA = require('_sheetapp');
var SH = require('_sheet');
var F = require('_formula');
var NF = require('_numfmt');

var FC = require('_filechange');

var open_ = {};          // spec -> shared entry { app, mtime, version, seen }

function mtime(env, p) { var st = env.fs.stat ? env.fs.stat(p) : null; return st ? st.mtime : 0; }

function value(f, cell) {
  if (!cell || cell.v == null) return null;
  var v = cell.v;
  if (F.isErr(v)) return v.err;
  if (typeof v === 'number' && (f.type === 'date' || (cell.fmt && NF.isDate(cell.fmt)))) return NF.format(v, 'yyyy-mm-dd');
  return v;
}

function open(env, spec, opts) {
  var e = open_[spec];
  if (!e) {
    var file = spec.split('#')[0];
    if (opts && opts.columns && !(env.fs.stat && env.fs.stat(file))) {
      if (!/\.csv$/i.test(file)) throw new Error(file + ' does not exist (only a .csv is created)');
      env.fs.write(file, require('_csv').stringify([opts.columns]));
    }
    var app = SA.open(env, spec);
    e = open_[spec] = { app: app, mtime: mtime(env, app.sheetPath), version: 1, seen: FC.stale(app.sheetPath) };
  }
  return api(env, spec, e);
}

function api(env, spec, e) {
  function recs() { return SA.records(e.app); }
  function obj(r) {
    var o = { $row: r.row };
    e.app.fields.forEach(function (f) { o[f.name] = value(f, r.cells[f.name]); });
    return o;
  }
  function match(where) {
    if (!where) return function () { return true; };
    if (typeof where === 'function') return where;
    return function (o) {
      for (var k in where) {
        var a = o[k], b = where[k];
        if (a == null && b == null) continue;
        if (a == null || b == null) return false;
        if (typeof a === 'string' && typeof b === 'string' ? a.toLowerCase() !== b.toLowerCase() : a !== b) return false;
      }
      return true;
    };
  }
  function input(name, v) {
    var f = SA.field(e.app, name);
    if (typeof v === 'string') return v;                       // as typed: '=Qty+1', '$4', '2026-11-30'
    return SA.asInput(f, v);
  }
  // Announce our write; remember the event count so it is not taken as someone else's.
  function wrote() {
    e.mtime = mtime(env, e.app.sheetPath); e.version++;
    FC.changed(e.app.sheetPath, 'sheetdb');
    e.seen = FC.stale(e.app.sheetPath);
  }
  // Before reading or writing: another writer's event, or the file's mtime.
  function sync() {
    var st = FC.stale(e.app.sheetPath), m = mtime(env, e.app.sheetPath);
    if (st === e.seen && m === e.mtime) return false;
    e.app = SA.open(env, spec); e.mtime = m; e.seen = st; e.version++;
    return true;
  }
  var db = {
    get columns() { return e.app.fields.map(function (f) { return { name: f.name, type: f.type }; }); },
    get version() { return e.version; },
    get path() { return e.app.sheetPath; },
    rows: function (where) { if (FC.stale(e.app.sheetPath) !== e.seen) sync(); var m = match(where); return recs().map(obj).filter(function (o) { return m(o); }); },
    find: function (where) { return db.rows(where)[0] || null; },
    count: function (where) { return db.rows(where).length; },
    sum: function (col, where) { return db.rows(where).reduce(function (s, o) { return s + (typeof o[col] === 'number' ? o[col] : 0); }, 0); },
    group: function (col, where) {
      var g = {};
      db.rows(where).forEach(function (o) { var k = o[col] == null ? '' : String(o[col]); (g[k] = g[k] || []).push(o); });
      return g;
    },
    add: function (values) {
      sync();                     // never write over an edit we have not seen
      var vals = {};
      Object.keys(values).forEach(function (k) { vals[k] = input(k, values[k]); });
      var row = SA.setFields(env, e.app, null, vals);
      wrote();
      return db.rows(function (o) { return o.$row === row; })[0] || null;
    },
    update: function (where, values) {
      sync();
      var m = match(where), n = 0;
      recs().forEach(function (r) {
        if (!m(obj(r))) return;
        var set = {};
        Object.keys(values).forEach(function (k) { set[k] = typeof values[k] === 'string' ? values[k] : input(k, values[k]); });
        SA.act(env, e.app, r, { set: set });
        n++;
      });
      if (n) wrote();
      return n;
    },
    remove: function (where) {
      sync();
      var m = match(where), rows = recs().filter(function (r) { return m(obj(r)); }).map(function (r) { return r.row; });
      rows.sort(function (a, b) { return b - a; }).forEach(function (row) { SH.shift(e.app.wb, e.app.si, 'row', row, -1); });
      if (rows.length) {
        if (!SH.save(env, e.app.wb)) throw new Error('could not save ' + e.app.sheetPath);
        wrote();
      }
      return rows.length;
    },
    fresh: function () { return sync(); }
  };
  return db;
}

module.exports = { open: open };
