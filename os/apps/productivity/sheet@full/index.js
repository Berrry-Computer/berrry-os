// app.sheet@full -- spreadsheets on e-ink: .csv, .xlsx (edited in place) and
// old .xls (read-only, Save as .xlsx). Files live in vibe/data/office/.
// Agent-first: an agent edits the file (or calls `vibe-data office set`), this
// app notices the new mtime, reloads, marks what changed and offers Undo /
// Seen. Format + agent interface: docs/office.md.
//
// Params: path (data-relative, e.g. office/trip.xlsx), sheet, cell. No path:
// the file list.

var SH = require('_sheet');
var FC = require('_filechange');
var F = require('_formula');

var DIR = 'office';
// Pixel sizes below are for the 600x800 phone; U scales them with the
// stdlib type size (FONT.body), so the Kindle's 1236x1648 panel gets the same
// layout at its own DPI.
var U = 1;
function u(n) { return Math.round(n * U); }
var ROW_H, HEAD_H, NUM_W, BAR_H, KEY_H, TAB_H;  // KEY_H: the change strip
function scale() {
  U = Math.max(1, FONT.body / 18);
  ROW_H = u(44); HEAD_H = u(32); NUM_W = u(44); BAR_H = u(56); KEY_H = u(60); TAB_H = u(52);
}
scale();

// Open workbooks by path (module scope: survives renders, not reloads).
var books = {};

function pathOf(env) { return (env.params && env.params.path) || null; }

function stat(env, path) { var st = env.fs.stat ? env.fs.stat(path) : null; return st ? st.mtime : 0; }

function load(env, path) {
  var bytes = env.fs.readBytes(path);
  if (!bytes) return null;
  var b = { path: path, wb: null, err: null, mtime: stat(env, path), seen: bytes, prev: null, changed: null, ev: FC.stale(path) };
  try { b.wb = SH.fromBytes(bytes, path); } catch (e) { b.err = String(e && e.message || e); }
  return b;
}

function book(env) {
  var path = pathOf(env);
  if (!path) return null;
  var b = books[path];
  if (!b) { b = books[path] = load(env, path); return b; }
  // Changed on disk by someone else (an agent, a sync): reload, diff, mark.
  // Changed by another writer (an event from _sheetdb / the office bridge) or behind our back (mtime).
  var m = stat(env, path);
  if ((m && m !== b.mtime) || FC.stale(path) !== b.ev) {
    var nb = load(env, path);
    if (nb && nb.wb && b.wb) {
      nb.prev = b.prev || b.seen;
      nb.changed = diff(b.wb, nb.wb, b.changed);
    }
    if (nb) b = books[path] = nb;
    b.ev = FC.stale(path);
  }
  return b;
}

function cellKey(cell) { return cell ? SH.input(cell) + '\u0000' + SH.show(cell) : ''; }

// {sheetIndex: {A1: true}} for every cell whose input or display differs.
function diff(a, b, acc) {
  var out = acc || {};
  b.sheets.forEach(function (sh, si) {
    var old = a.sheets[si] ? a.sheets[si].cells : {}, k;
    var seen = {};
    for (k in sh.cells) { seen[k] = 1; if (cellKey(sh.cells[k]) !== cellKey(old[k])) (out[si] = out[si] || {})[k] = true; }
    for (k in old) if (!seen[k] && cellKey(old[k])) (out[si] = out[si] || {})[k] = true;
  });
  return out;
}

function changedCount(b) {
  if (!b || !b.changed) return 0;
  var n = 0;
  for (var si in b.changed) n += Object.keys(b.changed[si]).length;
  return n;
}

function persist(env, b) {
  if (!SH.save(env, b.wb)) { b.err = 'Could not save'; return; }
  b.mtime = stat(env, b.path);
  b.seen = env.fs.readBytes(b.path);
  b.ev = FC.stale(b.path);           // our own write's event is not an outside change
}

function sel(s) { if (!s.sel) s.sel = { si: 0, r: 0, c: 0 }; return s.sel; }

function curSheet(b, s) { var si = Math.min(sel(s).si, b.wb.sheets.length - 1); return b.wb.sheets[si]; }

// Publish what the person is looking at, for `vibe-data office state`.
function publish(env, b, s) {
  if (!env.cacheShared) return;
  var p = sel(s), sh = curSheet(b, s), a = F.addr(p.r, p.c);
  env.cacheShared('office_state', { app: 'sheet', path: b.path, sheet: sh.name, cell: a,
    input: SH.input(sh.cells[a]), shown: SH.show(sh.cells[a]), editing: !!s.editing,
    changed: changedCount(b), readOnly: !!b.wb.readOnly, ts: Date.now() });
}

// ---- layout -------------------------------------------------------------

// Column widths that fit what is shown on this page (clamped).
function layout(ctx, env, b, s, top, bottom) {
  var sh = curSheet(b, s), W = env.w;
  var rowsFit = Math.max(1, Math.floor((bottom - top - HEAD_H) / ROW_H));
  var page = s.page || (s.page = { r0: 0, c0: 0 });
  var r0 = page.r0, c0 = page.c0, cols = [], x = NUM_W;
  ctx.setFont(FONT.body);
  for (var c = c0; x < W; c++) {
    var w = u(72);
    for (var r = r0; r < r0 + rowsFit; r++) {
      var t = SH.show(sh.cells[F.addr(r, c)]);
      if (t) w = Math.max(w, Math.min(u(220), ctx.measureText(t).width + u(16)));
    }
    if (x + w > W && cols.length) break;
    cols.push({ c: c, x: x, w: Math.min(w, W - x) });
    x += w;
  }
  return { r0: r0, rows: rowsFit, cols: cols, top: top };
}

function follow(s, L) {
  var p = sel(s), page = s.page;
  if (p.r < page.r0 || p.r >= page.r0 + L.rows) page.r0 = Math.floor(p.r / L.rows) * L.rows;
  var n = L.cols.length;
  if (p.c < page.c0) page.c0 = p.c;
  if (p.c >= page.c0 + n) page.c0 = p.c - n + 1;
}

// Last layout, for onInput (render computes it; input reads it).
var lastLayout = {};

// ---- drawing ------------------------------------------------------------

function drawKey(ctx, env, label, x, y, w, h, id, filled) {
  drawButton(ctx, env, label, x, y, w, h, id, { filled: !!filled });
}

function drawList(ctx, env) {
  ctx.clear('#FFFFFF');
  var y = drawHeader(ctx, env, 'Sheets', { actions: [{ label: '+ New', id: 'new' }] });
  var files = (env.fs.readDirStat ? env.fs.readDirStat(DIR) : null) || [];
  files = files.filter(function (f) { return !f.isDir && /\.(csv|xlsx|xlsm|xls)$/i.test(f.name); })
               .sort(function (a, b) { return b.mtime - a.mtime; });
  if (!files.length) {
    drawEmptyState(ctx, env, y + PAD, {
      title: 'No sheets yet',
      body: 'Spreadsheets live in vibe/data/office: .csv, .xlsx and old .xls. Make one here, or ask an agent to.',
      action: { label: '+ New sheet', id: 'new' }
    });
    return;
  }
  var rowH = u(72), W = env.w;
  files.slice(0, Math.floor((env.h - y - PAD) / rowH)).forEach(function (f, i) {
    var ry = y + i * rowH;
    env.hitZone(0, ry, W, rowH, 'file:' + f.name);
    ctx.setColor('#000000');
    ctx.setFont(FONT.body, 'bold');
    ctx.fillText(f.name.replace(/\.[^.]+$/, ''), PAD, ry + u(12), W - PAD * 2);
    ctx.setFont(FONT.small);
    var ext = f.name.split('.').pop().toLowerCase();
    var when = new Date(f.mtime), now = new Date();
    var ds = when.toDateString() === now.toDateString() ? pad2(when.getHours()) + ':' + pad2(when.getMinutes())
           : (when.getMonth() + 1) + '/' + when.getDate();
    ctx.fillText('.' + ext + (ext === 'xls' ? ' (old, read only)' : '') + '  ·  ' + ds, PAD, ry + u(42), W - PAD * 2);
    ctx.fillRect(PAD, ry + rowH - 1, W - PAD * 2, 1);
  });
}

function drawGrid(ctx, env, b, s, L) {
  var sh = curSheet(b, s), p = sel(s), W = env.w;
  var top = L.top, ch = b.changed && b.changed[sel(s).si] || {};
  var gridH = HEAD_H + L.rows * ROW_H;
  // Column headers
  ctx.setColor('#000000');
  ctx.fillRect(0, top + HEAD_H - RULE, W, RULE);
  ctx.setFont(FONT.small, 'bold');
  L.cols.forEach(function (col) {
    var name = F.colName(col.c), m = ctx.measureText(name);
    if (col.c === p.c) { ctx.fillRect(col.x, top, col.w, HEAD_H - RULE); ctx.setColor('#FFFFFF'); }
    ctx.fillText(name, col.x + (col.w - m.width) / 2, top + (HEAD_H - FONT.small) / 2);
    env.hitZone(col.x, top, col.w, HEAD_H, 'colhdr:' + col.c);
    ctx.setColor('#000000');
    ctx.fillRect(col.x, top, 1, gridH);
  });
  for (var i = 0; i < L.rows; i++) {
    var r = L.r0 + i, y = top + HEAD_H + i * ROW_H;
    var label = String(r + 1);
    ctx.setFont(FONT.small, 'bold');
    if (r === p.r) { ctx.fillRect(0, y, NUM_W, ROW_H); ctx.setColor('#FFFFFF'); }
    ctx.fillText(label, NUM_W - 8 - ctx.measureText(label).width, y + (ROW_H - FONT.small) / 2);
    env.hitZone(0, y, NUM_W, ROW_H, 'rowhdr:' + r);
    ctx.setColor('#000000');
    for (var k = 0; k < L.cols.length; k++) {
      var col = L.cols[k], a = F.addr(r, col.c), cell = sh.cells[a];
      if (ch[a]) { ctx.setColor('#E0E0E0'); ctx.fillRect(col.x + 1, y, col.w - 1, ROW_H - 1); ctx.setColor('#000000'); }
      env.hitZone(col.x, y, col.w, ROW_H, 'cell:' + r + ':' + col.c);
      if (!cell) continue;
      var t = SH.show(cell);
      if (!t) continue;
      var num = typeof cell.v === 'number';
      ctx.setFont(FONT.body);
      var tw = ctx.measureText(t).width, tx = num && tw < col.w - 12 ? col.x + col.w - 8 - tw : col.x + 6;
      ctx.fillText(t, tx, y + (ROW_H - FONT.body) / 2, col.w - 10);
      if (cell.stale) ctx.fillPolygon([col.x + col.w - 10, y + 1, col.x + col.w - 1, y + 1, col.x + col.w - 1, y + 10]);
    }
    ctx.fillRect(0, y + ROW_H - 1, W, 1);
  }
  ctx.fillRect(NUM_W, top, RULE, gridH);
  // Merged ranges: one white box over the inner grid lines, the top-left text across it.
  (sh.merges || []).forEach(function (ref) {
    var q = ref.split(':'), a = F.parseAddr(q[0]), z = F.parseAddr(q[1]);
    if (!a || !z) return;
    var cs = L.cols.filter(function (c) { return c.c >= a.c && c.c <= z.c; });
    var r0 = Math.max(a.r, L.r0), r1 = Math.min(z.r, L.r0 + L.rows - 1);
    if (!cs.length || r1 < r0) return;
    var mx = cs[0].x + 1, mw = cs[cs.length - 1].x + cs[cs.length - 1].w - mx;
    var my = top + HEAD_H + (r0 - L.r0) * ROW_H, mh = (r1 - r0 + 1) * ROW_H - 1;
    ctx.setColor(ch[q[0]] ? '#E0E0E0' : '#FFFFFF'); ctx.fillRect(mx, my, mw, mh); ctx.setColor('#000000');
    var cell = sh.cells[q[0]], t = cell ? SH.show(cell) : '';
    if (t && a.r >= L.r0 && cs[0].c === a.c) { ctx.setFont(FONT.body); ctx.fillText(t, mx + u(6), my + (Math.min(mh, ROW_H) - FONT.body) / 2, mw - u(10)); }
  });
  // Selected cell
  var sc = L.cols.filter(function (c) { return c.c === p.c; })[0];
  if (sc && p.r >= L.r0 && p.r < L.r0 + L.rows) {
    ctx.setLineWidth(4);
    ctx.strokeRect(sc.x + 1, top + HEAD_H + (p.r - L.r0) * ROW_H, sc.w - 1, ROW_H - 1);
    ctx.setLineWidth(1);
  }
}

function drawBar(ctx, env, b, s, y) {
  var sh = curSheet(b, s), p = sel(s), W = env.w, a = F.addr(p.r, p.c), cell = sh.cells[a];
  ctx.setColor('#000000');
  ctx.setFont(FONT.body, 'bold');
  ctx.fillText(a, PAD, y + (BAR_H - FONT.body) / 2);
  var fx = PAD + u(64), fw = W - fx - PAD;
  if (s.editing) {
    inputField(ctx, env, s, 'draft', { id: 'cell', x: fx, y: y + 6, w: fw, h: BAR_H - 12, focused: true, managed: true });
  } else {
    env.hitZone(fx, y, fw, BAR_H, 'bar');
    ctx.setFont(FONT.body, cell && cell.f ? 'mono' : null);
    var t = SH.input(cell);
    if (cell && cell.ext) t += cell.stale ? '   (Excel value, may be stale)' : '   (Excel value)';
    ctx.fillText(t, fx, y + (BAR_H - FONT.body) / 2, fw);
  }
  ctx.fillRect(0, y + BAR_H - RULE, W, RULE);
  return y + BAR_H;
}


// Footer: the change strip, or sheet tabs (several sheets) over the shared
// compact pager, which pages rows. Columns page with a sideways swipe.
function footerH(env, b) {
  if (b.menu) return KEY_H;
  if (changedCount(b)) return KEY_H;
  return (b.wb.sheets.length > 1 ? TAB_H : 0) + uiCompactPagerHeight(env) + GAP;
}

function rowPages(b, s, L) {
  var sh = curSheet(b, s);
  // One blank page past the data: there is always room to add rows.
  return Math.max(Math.ceil(sh.rows / L.rows) + 1, Math.floor(L.r0 / L.rows) + 1);
}

function drawFooter(ctx, env, b, s, y) {
  if (b.menu) {
    // Row / column strip: insert before or after, delete; a note replaces the label on refusal.
    var M = b.menu, W0 = env.w, row = M.axis === 'row';
    ctx.setColor('#000000'); ctx.fillRect(0, y, W0, 4);
    ctx.setFont(FONT.body, 'bold');
    var keys = [[row ? '+ Above' : '+ Left', 'm_before'], [row ? '+ Below' : '+ Right', 'm_after'], ['Delete', 'm_delete'], ['×', 'm_close']];
    var kws = [u(110), u(110), u(100), u(56)], kx = W0 - PAD - kws.reduce(function (a, c) { return a + c; }, 0) - GAP * 3;
    ctx.fillText(M.note || (row ? 'Row ' + (M.i + 1) : 'Column ' + F.colName(M.i)), PAD, y + (KEY_H - FONT.body) / 2, kx - PAD - GAP);
    keys.forEach(function (k, j) { drawButton(ctx, env, k[0], kx, y + u(8), kws[j], KEY_H - u(14), k[1]); kx += kws[j] + GAP; });
    return;
  }
  var W = env.w, n = changedCount(b), kw;
  ctx.setColor('#000000');
  if (n) {
    ctx.fillRect(0, y, W, 4);
    var by = env.cacheShared && env.cacheShared('office_by');
    var who = by && by.path === b.path && Date.now() - by.ts < 3600000 ? by.by : null;
    ctx.setFont(FONT.body, 'bold');
    ctx.fillText((who ? who.charAt(0).toUpperCase() + who.slice(1) + ' changed ' : 'Changed outside: ') + n + (n === 1 ? ' cell' : ' cells'), PAD, y + 12, W - PAD * 2 - u(260));
    kw = u(120);
    drawKey(ctx, env, 'Undo', W - PAD - kw * 2 - GAP, y + 8, kw, KEY_H - 12, 'undo');
    drawKey(ctx, env, 'Seen', W - PAD - kw, y + 8, kw, KEY_H - 12, 'seen', true);
    return;
  }
  var sheets = b.wb.sheets;
  if (sheets.length > 1) {
    var x = PAD;
    ctx.setFont(FONT.small, 'bold');
    for (var i = 0; i < sheets.length && x < W - PAD; i++) {
      var nm = sheets[i].name, tw = Math.min(u(160), ctx.measureText(nm).width + u(24));
      var on = i === sel(s).si;
      if (on) ctx.fillRect(x, y + 8, tw, TAB_H - 12);
      else { ctx.setLineWidth(RULE); ctx.strokeRect(x, y + 8, tw, TAB_H - 12); ctx.setLineWidth(1); }
      ctx.setColor(on ? '#FFFFFF' : '#000000');
      ctx.fillText(nm, x + u(12), y + 8 + (TAB_H - 12 - FONT.small) / 2, tw - 20);
      ctx.setColor('#000000');
      env.hitZone(x, y + 4, tw, TAB_H - 4, 'tab:' + i);
      x += tw + GAP;
    }
  }
  var L = lastLayout[b.path];
  if (!L) return;
  var ph = uiCompactPagerHeight(env);
  drawPageIndicator(ctx, env, Math.floor(L.r0 / L.rows), rowPages(b, s, L), PAD, env.h - GAP - ph, W - PAD * 2, ph);
}

// ---- input --------------------------------------------------------------

function startEdit(s, sh, text) {
  var p = sel(s);
  s.editing = true;
  s.draft = text != null ? text : SH.input(sh.cells[F.addr(p.r, p.c)]);
  s.focus = 'cell';
}

function commit(env, b, s, dr, dc) {
  var p = sel(s), a = F.addr(p.r, p.c);
  s.editing = false; s.focus = null;
  if (SH.input(curSheet(b, s).cells[a]) !== s.draft) {
    SH.setCell(b.wb, p.si, a, s.draft);
    persist(env, b);
  }
  s.draft = '';
  move(s, dr || 0, dc || 0);
}

function move(s, dr, dc) {
  var p = sel(s);
  p.r = Math.max(0, p.r + dr);
  p.c = Math.max(0, p.c + dc);
}

function pageBy(s, L, dr, dc) {
  var page = s.page || (s.page = { r0: 0, c0: 0 }), p = sel(s);
  if (dr) { page.r0 = Math.max(0, page.r0 + dr * L.rows); p.r = page.r0; }
  if (dc) { page.c0 = Math.max(0, page.c0 + dc * Math.max(1, L.cols.length)); p.c = page.c0; }
}

function onSheetInput(env, b, s) {
  var inp = env.input || {}, hit = inp.hit, key = inp.key;
  var L = lastLayout[b.path] || { rows: 10, cols: [{ c: 0 }] }, sh = curSheet(b, s);
  if (hit === 'undo' && b.prev) {
    env.fs.writeBytes(b.path, b.prev);
    var nb = load(env, b.path);
    if (nb) books[b.path] = nb;
    return claimed();
  }
  if (hit === 'seen') { b.changed = null; b.prev = null; return claimed(); }
  if (hit && (hit.indexOf('rowhdr:') === 0 || hit.indexOf('colhdr:') === 0)) {
    if (b.wb.readOnly) return claimed(false);
    var ax = hit.charAt(0) === 'r' ? 'row' : 'col', idx = +hit.slice(7);
    b.menu = { axis: ax, i: idx };
    if (ax === 'row') sel(s).r = idx; else sel(s).c = idx;
    return claimed();
  }
  if (b.menu && (hit === 'm_close' || key === 'Escape')) { b.menu = null; return claimed(); }
  if (b.menu && (hit === 'm_before' || hit === 'm_after' || hit === 'm_delete')) {
    var M = b.menu, at = hit === 'm_after' ? M.i + 1 : M.i;
    try {
      SH.shift(b.wb, sel(s).si, M.axis, at, hit === 'm_delete' ? -1 : 1);
      persist(env, b);
      b.menu = null;
    } catch (e) { M.note = String(e && e.message || e); }
    return claimed();
  }
  if (hit === 'asapp') {
    // The sheet as a little app: its folder's app.json if there is one, else inferred.
    var dir0 = b.path.replace(/[^\/]*$/, ''), aj = dir0 + 'app.json';
    env.navigate('app.sheetapp@full()', { path: env.fs.stat(aj) ? aj : b.path });
    return claimed();
  }
  if (hit === 'charts') { s.view = s.view === 'charts' ? null : 'charts'; s.chart = 0; return claimed(); }
  if (s.view === 'charts') {
    var nch = (curSheet(b, s).charts || []).length, sw0 = inp.swipe && inp.swipe.active && inp.swipe.dir;
    if (hit === '_page_next' || sw0 === 'left') { s.chart = Math.min(nch - 1, (s.chart || 0) + 1); return claimed(); }
    if (hit === '_page_prev' || sw0 === 'right') { s.chart = Math.max(0, (s.chart || 0) - 1); return claimed(); }
    if (key === 'Escape') { s.view = null; return claimed(); }
    return hit === 'ask' ? claimed(false) : false;
  }
  if (hit === 'ask') {
    var ap = sel(s), ash = curSheet(b, s);
    require('_askagent').ask(env, '"vibe/data/' + b.path + '"' + (b.wb.sheets.length > 1 ? ' sheet ' + ash.name + ',' : '') + ' cell ' + F.addr(ap.r, ap.c));
    return claimed();
  }
  if (hit === 'saveas') {
    var to = b.path.replace(/\.xls$/i, '.xlsx');
    var nwb = SH.saveAs(env, b.wb, to);
    if (nwb) { delete books[to]; env.back(); env.navigate('app.sheet@full()', { path: to }); }
    return claimed();
  }
  if (s.editing) {
    if (key === 'Escape') { s.editing = false; s.focus = null; s.draft = ''; return claimed(); }
    if (key === 'Tab') { commit(env, b, s, 0, 1); return claimed(); }
    var field = fieldInput(env, s, 'draft', { id: 'cell', focused: true });
    if (field.submitted) { commit(env, b, s, 1, 0); return claimed(); }
    if (hit && hit.indexOf('cell:') === 0) { commit(env, b, s, 0, 0); }
    else return field.changed ? claimed() : false;
  }
  if (hit && hit.indexOf('tab:') === 0) { sel(s).si = +hit.slice(4); s.page = { r0: 0, c0: 0 }; sel(s).r = 0; sel(s).c = 0; return claimed(); }
  if (hit && hit.indexOf('cell:') === 0) {
    var parts = hit.split(':'), r = +parts[1], c = +parts[2], p = sel(s);
    if (p.r === r && p.c === c && !b.wb.readOnly) startEdit(s, sh);
    p.r = r; p.c = c;
    return claimed();
  }
  if (hit === 'bar' && !b.wb.readOnly) { startEdit(s, sh); return claimed(); }
  if (hit === '_page_prev') { pageBy(s, L, -1, 0); return claimed(); }
  if (hit === '_page_next') { pageBy(s, L, 1, 0); return claimed(); }
  var sw = inp.swipe && inp.swipe.active && inp.swipe.dir;
  if (sw === 'up') { pageBy(s, L, 1, 0); return claimed(); }
  if (sw === 'down') { pageBy(s, L, -1, 0); return claimed(); }
  if (sw === 'left') { pageBy(s, L, 0, 1); return claimed(); }
  if (sw === 'right') { pageBy(s, L, 0, -1); return claimed(); }
  if (key === 'ArrowUp') { move(s, -1, 0); return claimed(); }
  if (key === 'ArrowDown') { move(s, 1, 0); return claimed(); }
  if (key === 'ArrowLeft') { move(s, 0, -1); return claimed(); }
  if (key === 'ArrowRight' || key === 'Tab') { move(s, 0, 1); return claimed(); }
  if (b.wb.readOnly) return false;
  if (key === 'Enter') { startEdit(s, sh); return claimed(); }
  if (key === 'Backspace' || key === 'Delete') {
    var cp = sel(s), ca = F.addr(cp.r, cp.c);
    if (sh.cells[ca]) { SH.setCell(b.wb, cp.si, ca, ''); persist(env, b); }
    return claimed();
  }
  if (inp.text && inp.text.length && !inp.ctrl && key !== 'Escape') { startEdit(s, sh, inp.text); return claimed(); }
  return false;
}

function newSheet(env) {
  var names = ((env.fs.readDir && env.fs.readDir(DIR)) || []);
  var n = 1;
  while (names.indexOf('Sheet ' + n + '.csv') >= 0) n++;
  var path = DIR + '/Sheet ' + n + '.csv';
  env.fs.write(path, '\n');
  env.navigate('app.sheet@full()', { path: path });
}

module.exports = {
  init: function (env) {
    var p = env.params || {}, s = env.state;
    if (!p.path) return;
    s.editing = false; s.focus = null;
    var b = book(env);
    if (!b || !b.wb) return;
    if (p.sheet != null) {
      var idx = b.wb.sheets.map(function (x) { return x.name; }).indexOf(String(p.sheet));
      sel(s).si = idx >= 0 ? idx : Math.min(+p.sheet || 0, b.wb.sheets.length - 1);
    }
    if (p.cell) { var a = F.parseAddr(String(p.cell)); if (a) { sel(s).r = a.r; sel(s).c = a.c; } }
  },

  onInput: function (events, env) {
    scale();
    return eachInputEvent(env, events, function (env) {
      var hit = (env.input || {}).hit;
      if (!pathOf(env)) {
        if (hit === 'new') { newSheet(env); return claimed(); }
        if (hit && hit.indexOf('file:') === 0) { env.navigate('app.sheet@full()', { path: DIR + '/' + hit.slice(5) }); return claimed(); }
        return false;
      }
      var b = book(env);
      if (!b || !b.wb) return false;
      return onSheetInput(env, b, env.state);
    });
  },

  render: function (ctx, env) {
    scale();
    if (!pathOf(env)) { drawList(ctx, env); return; }
    var s = env.state, b = book(env);
    ctx.clear('#FFFFFF');
    var name = pathOf(env).split('/').pop();
    var ro = b && b.wb && b.wb.readOnly;
    var acts = [{ label: 'Ask', id: 'ask' }, { label: 'App', id: 'asapp' }];
    var charts = b && b.wb ? (curSheet(b, s).charts || []) : [];
    if (charts.length) acts.push({ label: s.view === 'charts' ? 'Grid' : 'Charts', id: 'charts' });
    else s.view = null;
    if (ro) acts.unshift({ label: 'Save as .xlsx', id: 'saveas', filled: true });
    var y = drawHeader(ctx, env, name, b && b.wb ? { actions: acts } : undefined);
    if (!b || !b.wb) {
      drawEmptyState(ctx, env, y + PAD, { title: 'Cannot open ' + name, body: b && b.err ? b.err : 'The file is missing.' });
      return;
    }
    if (ro) {
      ctx.setColor('#E0E0E0'); ctx.fillRect(0, y, env.w, u(64)); ctx.setColor('#000000');
      ctx.setFont(FONT.small, 'bold');
      ctx.fillText('Old Excel file: read only. Save as .xlsx to edit.', PAD, y + u(10), env.w - PAD * 2);
      ctx.setFont(FONT.small);
      var notes = b.wb.kept.concat(b.wb.lost);
      ctx.fillText(notes.length ? 'Not shown, kept in the .xls: ' + notes.join(', ') : 'The original is never changed.', PAD, y + u(36), env.w - PAD * 2);
      y += u(64);
    }
    if (s.view === 'charts') {
      // Charts on this sheet, one per page, drawn from the live cells.
      var CH = require('_chart'), ph = uiCompactPagerHeight(env), ci = Math.min(s.chart || 0, charts.length - 1);
      CH.draw(ctx, env, CH.data(b.wb, charts[ci]), PAD, y + PAD, env.w - PAD * 2, env.h - y - PAD * 2 - ph - GAP);
      drawPageIndicator(ctx, env, ci, charts.length, PAD, env.h - GAP - ph, env.w - PAD * 2, ph);
      publish(env, b, s);
      env.timer(2000);
      return;
    }
    y = drawBar(ctx, env, b, s, y);
    var bottom = env.h - footerH(env, b);
    var L = layout(ctx, env, b, s, y, bottom);
    follow(s, L);
    L = layout(ctx, env, b, s, y, bottom);
    lastLayout[b.path] = L;
    drawGrid(ctx, env, b, s, L);
    drawFooter(ctx, env, b, s, bottom);
    publish(env, b, s);
    // Re-armed every frame (the engine keeps one timer per screen): poll the
    // file's mtime for outside edits. An unchanged frame is not redrawn on e-ink.
    env.timer(2000);
  }
};
