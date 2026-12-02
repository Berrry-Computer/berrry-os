// _sheetapp.js -- little apps backed by a spreadsheet (design deck:
// app.pager(path=ui/sheetapps/pages.json)). The sheet is the database:
// header row = field names, each row below = a record. An optional app.json
// shapes the app; without one everything is inferred from the columns.
//
//   open(env, path) -> app        path: a sheet (.csv/.xlsx/.xls) or an app.json
//     app = { path, sheetPath, wb, si, cfg, fields, records() }
//   fields: [{ name, col, type: 'text'|'number'|'date'|'bool'|'choice'|'formula', choices }]
//   records(app) -> [{ row, cells: { name: cell } }]     non-empty rows, sheet order
//   text(app, rec, template)    '{Name} · {Qty} {Unit}' with shown values
//   evaluate(app, rec, expr)    a formula with column names as variables: 'Qty<Min',
//                               '=Qty+1', '=TODAY()'; {Last bought} for names with spaces
//   setFields(env, app, rec|null, values)   write a row (null appends one), save
//   act(env, app, rec, action)  {set: {Field: '=expr' | 'value'}}
//
// app.json keys (all optional): title, sheet ('file.xlsx#Sheet', relative to
// the app.json), key, list {title, sub, right, group, sort ('Qty' / '-Qty'),
// flag}, actions [{label, set}], form [fields], board (a choice field).

var F = require('_formula');
var SH = require('_sheet');
var NF = require('_numfmt');

function dirOf(p) { var i = p.lastIndexOf('/'); return i < 0 ? '' : p.slice(0, i); }

function infer(sh) {
  var fields = [];
  for (var c = 0; c < sh.cols; c++) {
    var h = sh.cells[F.addr(0, c)];
    if (!h || h.v == null || h.v === '') continue;
    var name = F.general(h.v), kinds = {}, vals = {}, n = 0, formula = 0, fmt = null;
    for (var r = 1; r < sh.rows; r++) {
      var cell = sh.cells[F.addr(r, c)];
      if (!cell || cell.v == null || cell.v === '') continue;
      n++;
      if (cell.f) formula++;
      if (cell.fmt && !fmt) fmt = cell.fmt;
      var k = typeof cell.v === 'boolean' ? 'bool' : typeof cell.v === 'number' ? (cell.fmt && NF.isDate(cell.fmt) ? 'date' : 'number') : 'text';
      kinds[k] = (kinds[k] || 0) + 1;
      if (k === 'text') vals[cell.v] = 1;
    }
    var type = Object.keys(kinds).sort(function (a, b) { return kinds[b] - kinds[a]; })[0] || 'text';
    var distinct = Object.keys(vals);
    if (formula && formula >= n / 2) type = 'formula';
    // A few values that repeat: a choice (chips, board columns).
    else if (type === 'text' && n >= 4 && distinct.length <= 6 && distinct.length <= Math.max(2, n / 2)) type = 'choice';
    fields.push({ name: name, col: c, type: type, choices: type === 'choice' ? distinct : null, fmt: fmt });
  }
  return fields;
}

function field(app, name) {
  var lo = String(name).toLowerCase();
  for (var i = 0; i < app.fields.length; i++) if (app.fields[i].name.toLowerCase() === lo) return app.fields[i];
  return null;
}

function open(env, path) {
  var cfg = {}, sheetPath = path, sheetName = null;
  var hash = path.indexOf('#');
  if (hash >= 0 && !/\.json$/i.test(path)) { sheetPath = path.slice(0, hash); sheetName = path.slice(hash + 1); }
  else if (/\.json$/i.test(path)) {
    var raw = env.fs.read(path);
    if (raw == null) throw new Error('cannot read ' + path);
    cfg = JSON.parse(raw);
    var ref = String(cfg.sheet || ''), h = ref.indexOf('#');
    sheetPath = (dirOf(path) ? dirOf(path) + '/' : '') + (h >= 0 ? ref.slice(0, h) : ref);
    sheetName = h >= 0 ? ref.slice(h + 1) : null;
  }
  var wb = SH.open(env, sheetPath);
  if (!wb) throw new Error('cannot read ' + sheetPath);
  var si = 0;
  if (sheetName) for (var i = 0; i < wb.sheets.length; i++) if (wb.sheets[i].name === sheetName) si = i;
  var app = { path: path, sheetPath: sheetPath, wb: wb, si: si, cfg: cfg };
  app.fields = infer(wb.sheets[si]);
  // Inferred defaults for whatever app.json leaves out.
  var texts = app.fields.filter(function (f) { return f.type === 'text' || f.type === 'choice'; });
  var nums = app.fields.filter(function (f) { return f.type === 'number' || f.type === 'formula'; });
  var list = cfg.list || {};
  app.list = {
    title: list.title || (texts[0] ? '{' + texts[0].name + '}' : app.fields[0] ? '{' + app.fields[0].name + '}' : ''),
    sub: list.sub != null ? list.sub : (texts[1] ? '{' + texts[1].name + '}' : ''),
    right: list.right != null ? list.right : (nums[0] ? '{' + nums[0].name + '}' : ''),
    group: list.group || null, sort: list.sort || null, flag: list.flag || null
  };
  app.title = cfg.title || sheetPath.split('/').pop().replace(/\.[^.]+$/, '');
  app.key = cfg.key || (texts[0] && texts[0].name) || null;
  app.actions = cfg.actions || [];
  app.form = (cfg.form || app.fields.filter(function (f) { return f.type !== 'formula'; }).map(function (f) { return f.name; }))
    .map(function (n) { return field(app, n); }).filter(Boolean);
  var board = cfg.board || (app.fields.filter(function (f) { return f.type === 'choice'; })[0] || {}).name;
  app.board = board ? field(app, board) : null;
  return app;
}

function records(app) {
  var sh = app.wb.sheets[app.si], out = [];
  for (var r = 1; r < sh.rows; r++) {
    var cells = {}, any = false;
    app.fields.forEach(function (f) {
      var c = sh.cells[F.addr(r, f.col)];
      cells[f.name] = c || null;
      if (c && c.v != null && c.v !== '') any = true;
    });
    if (any) out.push({ row: r, cells: cells });
  }
  return out;
}

function shown(app, rec, name) {
  var f = field(app, name), c = f ? rec.cells[f.name] : null;
  return c ? SH.show(c) : '';
}

function text(app, rec, tpl) {
  return String(tpl || '').replace(/\{([^}]+)\}/g, function (m, n) { return shown(app, rec, n); }).replace(/\s+/g, ' ').trim();
}

// Column names -> this row's cell addresses, then the formula engine.
function evaluate(app, rec, expr) {
  var src = String(expr).replace(/^=/, ''), sh = app.wb.sheets[app.si];
  src = src.replace(/\{([^}]+)\}/g, function (m, n) { var f = field(app, n); return f ? F.addr(rec.row, f.col) : '#NAME?'; });
  var names = app.fields.map(function (f) { return f.name; }).filter(function (n) { return /^[A-Za-z_][\w]*$/.test(n); })
    .sort(function (a, b) { return b.length - a.length; });
  var out = '', i = 0;
  while (i < src.length) {
    if (src[i] === '"') { var j = src.indexOf('"', i + 1); j = j < 0 ? src.length : j + 1; out += src.slice(i, j); i = j; continue; }
    var w = /^[A-Za-z_][\w.]*/.exec(src.slice(i));
    if (w) {
      var hit = null;
      for (var k = 0; k < names.length; k++) if (names[k].toLowerCase() === w[0].toLowerCase()) { hit = names[k]; break; }
      var isFn = src[i + w[0].length] === '(';
      out += hit && !isFn ? F.addr(rec.row, field(app, hit).col) : w[0];
      i += w[0].length; continue;
    }
    out += src[i++];
  }
  var ast;
  try { ast = F.parse(out); } catch (e) { return { err: '#ERROR!' }; }
  var wb = app.wb;
  return F.evaluate(ast, {
    cell: function (sheet, r, c) {
      var t = sheet == null ? sh : wb.sheets.filter(function (x) { return x.name === sheet; })[0];
      var cell = t && t.cells[F.addr(r, c)];
      return cell ? cell.v : null;
    },
    rows: function () { return sh.rows; }, cols: function () { return sh.cols; }
  });
}

function truthy(v) { return v === true || (typeof v === 'number' && v !== 0); }

// A value as text the sheet's input parser reads back the same way.
function asInput(f, v) {
  if (v == null) return '';
  if (F.isErr(v)) return v.err;
  if (typeof v === 'boolean') return v ? 'TRUE' : 'FALSE';
  if (typeof v === 'number' && f && (f.type === 'date' || (f.fmt && NF.isDate(f.fmt)))) return NF.format(v, 'yyyy-mm-dd');
  return F.general(v);
}

function save(env, app) {
  if (app.wb.readOnly) throw new Error('old .xls: Save as .xlsx in Sheets first');
  if (!SH.save(env, app.wb)) throw new Error('could not save ' + app.sheetPath);
}

// values: { Field: text as typed }. rec null = append a row.
function setFields(env, app, rec, values) {
  var sh = app.wb.sheets[app.si], row = rec ? rec.row : Math.max(1, sh.rows);
  Object.keys(values).forEach(function (n) {
    var f = field(app, n);
    if (!f || f.type === 'formula') return;
    SH.setCell(app.wb, app.si, F.addr(row, f.col), String(values[n] == null ? '' : values[n]));
  });
  if (!rec && row > 1) {
    // A new row looks like the one above: formula columns copied (shifted a
    // row), number/date formats and cell styles carried over.
    var XL = require('_xlsx');
    app.fields.forEach(function (f) {
      var above = sh.cells[F.addr(row - 1, f.col)], a = F.addr(row, f.col), cur = sh.cells[a];
      if (!above) return;
      if (f.type === 'formula' && above.f && !(cur && cur.f)) { SH.setCell(app.wb, app.si, a, '=' + XL.shiftFormula(above.f, 1, 0)); cur = sh.cells[a]; }
      if (cur && cur.s == null && above.s != null) { cur.s = above.s; sh.dirty[a] = true; }
      if (cur && !cur.fmt && above.fmt) cur.fmt = above.fmt;
    });
    SH.recalc(app.wb, [[app.si, 'A1']]);
  }
  save(env, app);
  return row;
}

function act(env, app, rec, action) {
  if (!rec) throw new Error('no such row');
  var vals = {};
  Object.keys(action.set || {}).forEach(function (n) {
    var e = action.set[n], f = field(app, n);
    vals[n] = typeof e === 'string' && e.charAt(0) === '=' ? asInput(f, evaluate(app, rec, e)) : String(e);
  });
  return setFields(env, app, rec, vals);
}

// Sorted, grouped, flagged records for the list view.
function listRecords(app, filterFlag) {
  var recs = records(app), L = app.list;
  recs.forEach(function (r) { r.flag = L.flag ? truthy(evaluate(app, r, L.flag)) : false; });
  if (filterFlag) recs = recs.filter(function (r) { return r.flag; });
  if (L.sort || L.group) {
    var desc = L.sort && L.sort.charAt(0) === '-', sf = L.sort ? field(app, L.sort.replace(/^-/, '')) : null, gf = L.group ? field(app, L.group) : null;
    recs.sort(function (a, b) {
      if (gf) { var g = F.cmp(a.cells[gf.name] ? a.cells[gf.name].v : null, b.cells[gf.name] ? b.cells[gf.name].v : null); if (g) return g; }
      if (sf) { var s = F.cmp(a.cells[sf.name] ? a.cells[sf.name].v : null, b.cells[sf.name] ? b.cells[sf.name].v : null); if (s) return desc ? -s : s; }
      return a.row - b.row;
    });
  }
  return recs;
}

module.exports = { open: open, records: records, listRecords: listRecords, text: text, shown: shown, evaluate: evaluate,
                   setFields: setFields, act: act, field: field, asInput: asInput, truthy: truthy };
