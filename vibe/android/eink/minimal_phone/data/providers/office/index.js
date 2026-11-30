// office provider -- the agent side of Office (docs/office.md). Files are the
// main interface (an agent can edit office/*.csv or .xlsx itself); this adds
// what files can't say -- what the person is looking at -- and safe edits of
// native .xlsx without an XML toolchain.
//
//   vibe-data office list
//   vibe-data office state                          what's open, selected cell
//   vibe-data office open --path office/trip.xlsx [--cell B4] [--sheet Notes] [--by claude]
//   vibe-data office open --path office/plan.md [--line 12] [--by claude]   docs open in app.doc
//   vibe-data office open --path "office/Board update/pages.json" [--slide 3]  decks open in app.deck
//   vibe-data office read --path P [--sheet S] [--range A1:D10]   inputs + shown values
//                                                   (.md: the blocks with their line ranges;
//                                                    .docx/.doc: Markdown; decks/.pptx/.ppt: pages)
//   vibe-data office recalc --path P [--sheet S]    shown values as CSV rows
//   vibe-data office set --path P --cell B4 --value '=SUM(B2:B3)' [--sheet S] [--by claude]
//   vibe-data office convert --path office/old.xls [--to xlsx|csv]
//   vibe-data office edit --path office/memo.docx --block 3 --text 'New words' [--by claude] [--plain]
//       one block (index from `read`); .docx: a tracked change by --by unless --plain;
//       --after N inserts after block N (-1 = end), --delete removes; also works on .md
//   vibe-data office rows --path office/trip.xlsx --insert 4 [--count 2] [--sheet S]   (--delete 4)
//   vibe-data office cols --path office/trip.xlsx --insert C [--count 1]               (--delete C)
//       formulas on every sheet follow; an .xlsx sheet with merged cells, conditional
//       formats, validation, tables, filters, hyperlinks or named ranges is refused
//   vibe-data office comment --path office/memo.docx --block 2 --text 'Is this date fixed?' [--by claude]
//       a Word comment anchored on the block (read lists comments with their blocks)
//   vibe-data office app --sheet "office/Home stock/Home stock.xlsx" [--name "Home stock"]
//       write office/<name>/app.json for a sheet (inferred list/form/board); open
//       it with: office open --path office/<name>/app.json
//   vibe-data office row --path <sheet or app.json> --add --values '{"Name":"Tea","Qty":3}'
//   vibe-data office row --path ... --key Tea --set '{"Qty":"=Qty+1"}'   (--delete)
//   vibe-data office review --path office/memo.docx --accept | --reject   all tracked changes
//   vibe-data office slide --path office/talk.pptx --slide 2 --text '# Title\n- point' [--by claude]
//       replace slide N (1-based); --add [--after N] inserts, --delete removes; .pptx or pages.json
//   vibe-data office convert --path office/memo.docx          (.doc/.docx -> .md)
//   vibe-data office convert --path office/plan.md --to docx   (.md -> new .docx, on request)
//   vibe-data office convert --path office/talk.pptx          (.ppt/.pptx -> office/talk/pages.json)
//   vibe-data office convert --path "office/Talk/pages.json" --to pptx   (deck -> new .pptx, on request)
//
// Paths are relative to vibe/data (office/...). set/convert never touch an
// .xls in place: it is read-only, convert makes the .xlsx beside it.

var SH = require('_sheet');
var MD = require('_md');
var DK = require('_deck');
var F = require('_formula');

var DIR = 'office';

function isDoc(p) { return /\.(md|markdown|txt)$/i.test(p); }
function isWord(p) { return /\.docx?$/i.test(p); }
function isDeck(p) { return /\.pptx?$/i.test(p) || /(^|\/)pages\.json$/i.test(p); }

function wordMd(env, path) {
  var bytes = env.fs.readBytes(path);
  if (!bytes) throw new Error('cannot read ' + path);
  return require(/x$/i.test(path) ? '_docx' : '_doc').read(bytes);
}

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

var FC = require('_filechange');

function by(env, args, path) {
  if (args.by && env.cacheShared) env.cacheShared('office_by', { path: path, by: String(args.by), ts: Date.now() });
}

function shiftIt(env, args, axis) {
  var path = need(args, 'path'), wb = openBook(env, path), si = sheetIdx(wb, args.sheet);
  if (wb.readOnly) throw new Error(path + ' is read-only: office convert first');
  var del = args['delete'] != null, raw = String(del ? args['delete'] : need(args, 'insert')).toUpperCase();
  var at = axis === 'row' ? parseInt(raw, 10) - 1 : (/^[A-Z]+$/.test(raw) ? F.colIndex(raw) : parseInt(raw, 10) - 1);
  if (!(at >= 0)) throw new Error('bad ' + (axis === 'row' ? 'row number' : 'column letter') + ': ' + raw);
  var count = Math.max(1, parseInt(args.count || '1', 10));
  SH.shift(wb, si, axis, at, del ? -count : count);
  by(env, args, path);
  if (!SH.save(env, wb)) throw new Error('write failed: ' + path);
  return { path: path, sheet: wb.sheets[si].name, done: (del ? 'deleted ' : 'inserted ') + count + ' ' + axis + (count > 1 ? 's' : '') + ' at ' + (axis === 'row' ? at + 1 : F.colName(at)) };
}

var api = {
  list: function (env) {
    var files = (env.fs.readDirStat ? env.fs.readDirStat(DIR) : null) || [], out = [];
    files.forEach(function (f) {
      if (f.isDir) {
        var p = DIR + '/' + f.name + '/pages.json', st = env.fs.stat(p);
        if (st) out.push({ path: p, kind: 'deck', size: st.size, mtime: st.mtime, readOnly: false });
        return;
      }
      var m = /\.(csv|xlsx|xlsm|xls|md|markdown|txt|docx|doc|pptx|ppt)$/i.exec(f.name);
      if (!m) return;
      var e = m[1].toLowerCase();
      out.push({ path: DIR + '/' + f.name, kind: /^(csv|xls)/.test(e) ? 'sheet' : /^(md|markdown|txt|doc)/.test(e) ? 'doc' : 'deck',
                 size: f.size, mtime: f.mtime, readOnly: /^(xls|doc|docx|ppt|pptx)$/.test(e) });
    });
    return out.sort(function (a, b) { return b.mtime - a.mtime; });
  },

  state: function (env) {
    return (env.cacheShared && env.cacheShared('office_state')) || null;
  },

  open: function (env, args) {
    var path = need(args, 'path'), p = { path: path };
    if (/(^|\/)app\.json$/i.test(path)) {
      by(env, args, path);
      env.navigate('app.sheetapp@full()', p);
      return { opened: path };
    }
    if (isDeck(path)) {
      if (args.slide) p.slide = +args.slide;
      by(env, args, path);
      env.navigate('app.deck@full()', p);
      return { opened: path, slide: p.slide || null };
    }
    if (isDoc(path) || isWord(path)) {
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
    var ap = args && args.path ? String(args.path) : '';
    if (/\.docx$/i.test(ap)) {
      var bx = env.fs.readBytes(ap);
      if (!bx) throw new Error('cannot read ' + ap);
      var rx = require('_docx').read(bx, { revisions: true });
      return { path: ap, readOnly: false, kept: rx.kept, tracked: rx.revisions, comments: rx.comments, markdown: rx.md,
               blocks: MD.blocks(rx.md).map(function (b, i) { return { block: i, type: rx.blocks[i] ? rx.blocks[i].type : b.type, tracked: !!(rx.blocks[i] && rx.blocks[i].rev), text: b.src.replace(/^\u200B/, '') }; }) };
    }
    if (isWord(ap)) { var w = wordMd(env, ap); return { path: ap, readOnly: true, kept: w.kept, markdown: w.md }; }
    if (isDeck(ap)) {
      var dk = DK.open(env, ap);
      if (!dk) throw new Error('cannot read ' + ap);
      return { path: ap, readOnly: dk.readOnly, kept: dk.kept, slides: dk.pages.length,
               pages: dk.pages.map(function (p) { var q = {}; for (var k in p) if (k.charAt(0) !== '_') q[k] = p[k]; return q; }) };
    }
    if (isDoc(args && args.path)) {
      var text = env.fs.read(String(args.path));
      if (text == null) throw new Error('cannot read ' + args.path);
      return { path: String(args.path), blocks: MD.blocks(text).map(function (b, i) {
        return { block: i, type: b.type, lines: [b.line0 + 1, b.line1 + 1], text: b.src };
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
    var charts = (sh.charts || []).map(function (c) {
      var dd = require('_chart').data(wb, c);
      return { title: c.title, type: c.type, series: c.series.map(function (q, k) { return { name: dd.series[k].name, values: q.val, categories: q.cat }; }) };
    });
    return { path: path, sheet: sh.name, sheets: wb.sheets.map(function (x) { return x.name; }), charts: charts.length ? charts : undefined,
             size: F.addr(Math.max(0, sh.rows - 1), Math.max(0, sh.cols - 1)), readOnly: !!wb.readOnly,
             kept: wb.kept, lost: wb.lost, cells: cells };
  },

  recalc: function (env, args) {
    var wb = openBook(env, need(args, 'path'));
    return SH.csvValues(wb, sheetIdx(wb, args.sheet));
  },

  set: function (env, args) {
    var path = need(args, 'path'), wb = openBook(env, path);
    if (isDoc(path) || isWord(path) || isDeck(path)) throw new Error('set is for sheet cells; edit .md / pages.json directly (Word and PowerPoint files are read-only: convert them)');
    if (wb.readOnly) throw new Error(path + ' is an old .xls (read-only): office convert --path ' + path + ' first');
    var si = sheetIdx(wb, args.sheet), cell = need(args, 'cell').toUpperCase();
    if (!F.parseAddr(cell)) throw new Error('bad --cell ' + cell);
    SH.setCell(wb, si, cell, args.value == null ? '' : String(args.value));
    by(env, args, path);
    if (!SH.save(env, wb)) throw new Error('write failed: ' + path);
    var c = wb.sheets[si].cells[cell];
    return { path: path, cell: cell, input: SH.input(c), shown: SH.show(c) };
  },

  edit: function (env, args) {
    var path = need(args, 'path'), del = args['delete'] != null, after = args.after != null ? +args.after : null;
    var text = del ? '' : String(args.text == null ? '' : args.text).replace(/\\n/g, '\n');
    if (!del && after == null && args.block == null) throw new Error('--block N (or --after N to insert)');
    if (!del && !text) throw new Error('--text (or --delete)');
    var i = args.block != null ? +args.block : null;
    by(env, args, path);
    if (/\.docx$/i.test(path)) {
      var DX = require('_docx'), bytes = env.fs.readBytes(path);
      if (!bytes) throw new Error('cannot read ' + path);
      var opts = { track: args.plain == null, author: args.by ? String(args.by).charAt(0).toUpperCase() + String(args.by).slice(1) : 'Agent' };
      var out = after != null ? DX.insert(bytes, after, text, opts) : DX.edit(bytes, i, text, opts);
      if (env.fs.writeBytes(path, out) < 0) throw new Error('write failed: ' + path);
      return { path: path, tracked: opts.track, author: opts.track ? opts.author : null };
    }
    if (!isDoc(path)) throw new Error('edit is for docs (.md, .docx); sheets use set, decks use slide');
    var md = env.fs.read(path);
    if (md == null) throw new Error('cannot read ' + path);
    var bl = MD.blocks(md);
    if (after != null) {
      var anchor = after >= 0 ? bl[after] : null;
      md = anchor ? MD.replace(md, anchor, anchor.src + '\n\n' + text) : MD.append(md, text);
    } else {
      if (!bl[i]) throw new Error('no block ' + i + ' (have ' + bl.length + ')');
      md = MD.replace(md, bl[i], text);
    }
    if (env.fs.write(path, md) === false) throw new Error('write failed: ' + path);
    return { path: path, blocks: MD.blocks(md).length };
  },

  rows: function (env, args) { return shiftIt(env, args, 'row'); },
  cols: function (env, args) { return shiftIt(env, args, 'col'); },

  comment: function (env, args) {
    var path = need(args, 'path');
    if (!/\.docx$/i.test(path)) throw new Error('comments are for .docx');
    var bytes = env.fs.readBytes(path);
    if (!bytes) throw new Error('cannot read ' + path);
    var by0 = args.by ? String(args.by).charAt(0).toUpperCase() + String(args.by).slice(1) : 'Agent';
    var out = require('_docx').comment(bytes, +need(args, 'block'), String(need(args, 'text')).replace(/\\n/g, '\n'), { author: by0 });
    if (env.fs.writeBytes(path, out) < 0) throw new Error('write failed: ' + path);
    by(env, args, path);
    return { path: path, block: +args.block, author: by0, comments: require('_docx').read(out).comments.length };
  },

  app: function (env, args) {
    var sheet = need(args, 'sheet'), A = require('_sheetapp'), app = A.open(env, sheet);
    var name = String(args.name || app.title), dir = DIR + '/' + name, rel = sheet.indexOf(dir + '/') === 0 ? sheet.slice(dir.length + 1) : null;
    var cfg = { title: name, sheet: (rel || sheet.replace(/^office\//, '../')) + (app.wb.sheets.length > 1 ? '#' + app.wb.sheets[app.si].name : ''),
                key: app.key, list: { title: app.list.title, sub: app.list.sub, right: app.list.right },
                form: app.form.map(function (f) { return f.name; }) };
    if (app.board) cfg.board = app.board.name;
    if (env.fs.stat(dir + '/app.json') && args.force == null) throw new Error(dir + '/app.json exists (--force to replace)');
    if (env.fs.write(dir + '/app.json', JSON.stringify(cfg, null, 2) + '\n') === false) throw new Error('write failed');
    return { app: dir + '/app.json', config: cfg, fields: app.fields.map(function (f) { return f.name + ':' + f.type; }) };
  },

  row: function (env, args) {
    var A = require('_sheetapp'), app = A.open(env, need(args, 'path')), recs = A.records(app);
    var parse = function (v) { return typeof v === 'string' ? JSON.parse(v) : v; };
    if (args.add != null) {
      var row = A.setFields(env, app, null, parse(need(args, 'values')));
      return { added: row + 1, rows: recs.length + 1 };
    }
    var kf = A.field(app, args.keyField || app.key), want = String(need(args, 'key')).toLowerCase();
    var rec = recs.filter(function (r) { return kf && A.shown(app, r, kf.name).toLowerCase() === want; })[0];
    if (!rec) throw new Error('no row with ' + (kf ? kf.name : 'key') + ' = ' + args.key);
    if (args['delete'] != null) {
      require('_sheet').shift(app.wb, app.si, 'row', rec.row, -1);
      if (!require('_sheet').save(env, app.wb)) throw new Error('write failed');
      return { deleted: rec.row + 1 };
    }
    A.act(env, app, rec, { set: parse(need(args, 'set')) });
    var after = A.records(A.open(env, args.path)).filter(function (r) { return r.row === rec.row; })[0];
    var out = {};
    app.fields.forEach(function (f) { out[f.name] = A.shown(app, after, f.name); });
    return { row: rec.row + 1, values: out };
  },

  review: function (env, args) {
    var path = need(args, 'path');
    if (!/\.docx$/i.test(path)) throw new Error('review is for .docx tracked changes');
    if ((args.accept == null) === (args.reject == null)) throw new Error('--accept or --reject');
    var DX = require('_docx'), bytes = env.fs.readBytes(path);
    if (!bytes) throw new Error('cannot read ' + path);
    var n = DX.read(bytes, { revisions: true }).revisions.count;
    if (env.fs.writeBytes(path, args.accept != null ? DX.accept(bytes) : DX.reject(bytes)) < 0) throw new Error('write failed');
    return { path: path, changes: n, done: args.accept != null ? 'accepted' : 'rejected' };
  },

  slide: function (env, args) {
    var path = need(args, 'path'), dk = DK.open(env, path);
    if (!dk) throw new Error('cannot read ' + path);
    if (dk.readOnly) throw new Error(path + ' is an old .ppt (read-only): office convert --path ' + path + ' first');
    var pages = dk.pages.slice(), n = args.slide != null ? +args.slide - 1 : null;
    var text = String(args.text == null ? '' : args.text).replace(/\\n/g, '\n');
    if (args['delete'] != null) {
      if (!pages[n]) throw new Error('no slide ' + (n + 1));
      pages.splice(n, 1);
    } else if (args.add != null) {
      var at = args.after != null ? +args.after : pages.length;
      pages.splice(at, 0, DK.fromText(text, null));
    } else {
      if (!pages[n]) throw new Error('--slide N (1-' + pages.length + ')');
      pages[n] = DK.fromText(text, pages[n]);
    }
    dk.pages = pages;
    by(env, args, path);
    if (!DK.save(env, dk)) throw new Error('write failed: ' + path);
    return { path: path, slides: dk.pages.length, dropped: dk.dropped || [] };
  },

  convert: function (env, args) {
    var path = need(args, 'path');
    if (/(^|\/)pages\.json$/i.test(path) && String(args.to || '').toLowerCase() === 'pptx') {
      var dk0 = DK.open(env, path);
      if (!dk0) throw new Error('cannot read ' + path);
      var bp = DIR + '/' + DK.name(path), outp = bp + '.pptx', kp = 2;
      while (env.fs.stat(outp)) outp = bp + ' ' + kp++ + '.pptx';
      var IMGp = require('_officeimg');
      var res = require('_pptx').create(dk0.pages, { image: function (url) { var rp = IMGp.resolve(env, path, url); return rp ? env.fs.readBytes(rp) : null; } });
      if (env.fs.writeBytes(outp, res.bytes) < 0) throw new Error('write failed: ' + outp);
      return { from: path, to: outp, slides: dk0.pages.length, notCarried: res.dropped };
    }
    if (isDoc(path) && String(args.to || '').toLowerCase() === 'docx') {
      var mdx = env.fs.read(path);
      if (mdx == null) throw new Error('cannot read ' + path);
      var bx = path.replace(/\.(md|markdown|txt)$/i, ''), outx = bx + '.docx', kx = 2;
      while (env.fs.stat(outx)) outx = bx + ' ' + kx++ + '.docx';
      var IMGx = require('_officeimg');
      var bytesx = require('_docx').create(mdx, { image: function (url) { var rp = IMGx.resolve(env, path, url); return rp ? env.fs.readBytes(rp) : null; } });
      if (env.fs.writeBytes(outx, bytesx) < 0) throw new Error('write failed: ' + outx);
      return { from: path, to: outx, notCarried: bytesx.dropped || [] };
    }
    if (isWord(path)) {
      var w = wordMd(env, path), base = path.replace(/\.docx?$/i, ''), out = base + '.md', k = 2;
      while (env.fs.stat(out)) out = base + ' ' + k++ + '.md';
      if (env.fs.write(out, w.md) === false) throw new Error('write failed: ' + out);
      return { from: path, to: out, notCarried: w.kept };
    }
    if (/\.pptx?$/i.test(path)) {
      var dk = DK.open(env, path), nm = DK.name(path), dir = nm, j = 2;
      while (env.fs.stat(DIR + '/' + dir + '/pages.json')) dir = nm + ' ' + j++;
      var to2 = DK.saveAs(env, dk, dir);
      if (!to2) throw new Error('write failed');
      return { from: path, to: to2, slides: dk.pages.length, notCarried: dk.kept };
    }
    var to = String(args.to || 'xlsx').toLowerCase();
    if (to !== 'xlsx' && to !== 'csv') throw new Error('--to xlsx or csv');
    var wb = openBook(env, path), out = path.replace(/\.[^.\/]+$/, '') + '.' + to;
    if (out === path) throw new Error('already .' + to);
    if (env.fs.stat(out)) throw new Error(out + ' exists; not overwriting');
    if (!SH.saveAs(env, wb, out)) throw new Error('write failed: ' + out);
    return { from: path, to: out, sheets: to === 'csv' ? 1 : wb.sheets.length,
             notCarried: wb.kept.concat(wb.lost).concat(to === 'csv' && wb.sheets.length > 1 ? ['sheets after the first'] : []) };
  }
};

// Every method that writes announces the files it touched (lib/_filechange),
// so open apps and widgets reload them on the render this query triggers.
['set', 'edit', 'review', 'slide', 'comment', 'rows', 'cols', 'row', 'convert', 'app'].forEach(function (name) {
  var fn = api[name];
  api[name] = function (env, args) {
    var out = fn(env, args), touched = [];
    if (args && args.path) touched.push(String(args.path));
    if (args && args.sheet) touched.push(String(args.sheet).split('#')[0]);
    if (out && out.to) touched.push(out.to);
    if (out && out.app) touched.push(out.app);
    touched.forEach(function (p) {
      if (/\.json$/i.test(p) && name === 'row') { try { p = require('_sheetapp').open(env, p).sheetPath; } catch (e) {} }
      FC.changed(p, args && args.by ? String(args.by) : 'office');
    });
    return out;
  };
});

module.exports = api;
