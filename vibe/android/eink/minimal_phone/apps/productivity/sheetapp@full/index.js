// app.sheetapp@full -- a little app over a spreadsheet (lib/_sheetapp.js;
// design deck ui/sheetapps). Params: path = a sheet (.csv/.xlsx) or an
// app.json beside one. Views: List (cards, grouped/sorted/flagged, paged),
// Detail (fields + the app's actions), Form (add or edit a row), Board
// (columns of a choice field). Every write goes through lib/_sheet.js, so
// the file stays a normal spreadsheet; outside edits reload it.

var A = require('_sheetapp');
var FC = require('_filechange');
var F = require('_formula');

var U = 1;
function u(n) { return Math.round(n * U); }
function scale() { U = Math.max(1, FONT.body / 18); }

var apps = {};          // path -> { app, mtime }
var lastPage = {};      // path -> { total } (render -> onInput)

function pathOf(env) { return (env.params && env.params.path) || null; }
function mtime(env, p) { var st = env.fs.stat ? env.fs.stat(p) : null; return st ? st.mtime : 0; }

function get(env) {
  var p = pathOf(env), e = apps[p];
  if (e && !e.err && (mtime(env, e.app.sheetPath) !== e.mtime || FC.stale(e.app.sheetPath) !== e.ev)) e = null;   // changed: reload
  if (!e) {
    try { var app = A.open(env, p); e = apps[p] = { app: app, mtime: mtime(env, app.sheetPath), ev: FC.stale(app.sheetPath) }; }
    catch (err) { e = apps[p] = { err: String(err && err.message || err) }; }
  }
  return e;
}

function wrote(env, e) { e.mtime = mtime(env, e.app.sheetPath); e.ev = FC.stale(e.app.sheetPath); }

function recByRow(app, row) { return A.records(app).filter(function (r) { return r.row === row; })[0] || null; }

// ---- list ---------------------------------------------------------------

function drawList(ctx, env, e, s, y) {
  var app = e.app, W = env.w, x = PAD, w = W - PAD * 2, ph = uiCompactPagerHeight(env);
  if (app.list.flag) {
    ctx.setFont(FONT.small, 'bold');
    [['All', 'f_all', !s.flagged], ['Flagged', 'f_flag', !!s.flagged]].forEach(function (c, i) {
      var cw = ctx.measureText(c[0]).width + u(28), cx = x + (i ? u(70) + GAP : 0);
      if (i) cx = x + ctx.measureText('All').width + u(28) + GAP;
      if (c[2]) ctx.fillRoundRect(cx, y, cw, u(36), u(18));
      else { ctx.setLineWidth(RULE); ctx.beginPath(); ctx.roundRect(cx, y, cw, u(36), u(18)); ctx.stroke(); ctx.setLineWidth(1); }
      ctx.setColor(c[2] ? '#FFFFFF' : '#000000'); ctx.fillText(c[0], cx + u(14), y + (u(36) - FONT.small) / 2); ctx.setColor('#000000');
      env.hitZone(cx, y, cw, u(36), c[1]);
    });
    y += u(36) + GAP;
  }
  var recs = A.listRecords(app, s.flagged), gf = app.list.group;
  var cardH = u(66), groupH = u(30), bottom = env.h - GAP - ph - GAP;
  // Page the cards (group headings repeat where a page starts mid-group).
  var pages = [], cur = [], cy = y, lastG = null;
  recs.forEach(function (r) {
    var g = gf ? A.shown(app, r, gf) : null, need = cardH + GAP + (gf && (g !== lastG || !cur.length) ? groupH : 0);
    if (cy + need > bottom && cur.length) { pages.push(cur); cur = []; cy = y; lastG = null; need = cardH + GAP + (gf ? groupH : 0); }
    cur.push({ r: r, head: gf && (g !== lastG) ? g : null }); lastG = g; cy += need;
  });
  if (cur.length) pages.push(cur);
  var pg = Math.min(s.page || 0, Math.max(0, pages.length - 1));
  lastPage[app.path] = { total: pages.length };
  cy = y;
  if (!recs.length) {
    ctx.setFont(FONT.body); ctx.fillText(s.flagged ? 'Nothing flagged.' : 'No rows yet. Tap + to add one.', x, cy + u(10), w);
  }
  (pages[pg] || []).forEach(function (it) {
    if (it.head != null) { ctx.setFont(FONT.small, 'bold'); ctx.fillText(String(it.head || '—').toUpperCase(), x, cy + u(6)); cy += groupH; }
    var r = it.r, title = A.text(app, r, app.list.title), sub = A.text(app, r, app.list.sub), right = A.text(app, r, app.list.right);
    ctx.setLineWidth(RULE); ctx.strokeRect(x, cy, w, cardH); ctx.setLineWidth(1);
    env.hitZone(x, cy, w, cardH, 'rec:' + r.row);
    ctx.setFont(FONT.body, r.flag ? 'bold' : null);
    var rw = right ? ctx.measureText(right).width : 0;
    if (right) ctx.fillText(right, x + w - u(14) - rw, cy + u(10));
    ctx.setFont(FONT.body, 'bold'); ctx.fillText(title || '(empty)', x + u(14), cy + u(10), w - u(28) - rw - GAP);
    ctx.setFont(FONT.small); if (sub) ctx.fillText(sub, x + u(14), cy + u(38), w - u(100));
    if (r.flag) {
      var fw = u(56); ctx.fillRoundRect(x + w - u(14) - fw, cy + u(36), fw, u(22), u(4));
      ctx.setColor('#FFFFFF'); ctx.setFont(FONT.small, 'bold'); ctx.fillText('FLAG', x + w - u(14) - fw + u(8), cy + u(39)); ctx.setColor('#000000');
    }
    cy += cardH + GAP;
  });
  drawPageIndicator(ctx, env, pg, pages.length, PAD, env.h - GAP - ph, W - PAD * 2, ph);
}

// ---- detail -------------------------------------------------------------

function drawDetail(ctx, env, e, s, y) {
  var app = e.app, W = env.w, x = PAD, w = W - PAD * 2, r = recByRow(app, s.row);
  if (!r) { s.view = 'list'; return; }
  var keyH = u(64), keysY = env.h - keyH - PAD, rowH = u(58);
  app.fields.forEach(function (f) {
    if (y + rowH > keysY - GAP) return;
    ctx.setFont(FONT.small, 'bold');
    ctx.fillText(f.name.toUpperCase() + (f.type === 'formula' ? '  (formula)' : ''), x, y, w);
    ctx.setFont(FONT.title); ctx.fillText(A.shown(app, r, f.name) || '—', x, y + u(20), w);
    y += rowH; ctx.fillRect(x, y - u(8), w, RULE);
  });
  var acts = app.actions.length ? app.actions : [];
  if (acts.length) {
    var n = Math.min(acts.length, 4), kw = (w - GAP * (n - 1)) / n;
    acts.slice(0, 4).forEach(function (a, i) { drawButton(ctx, env, a.label, x + i * (kw + GAP), keysY, kw, keyH, 'act:' + i, { filled: i === n - 1 }); });
  }
}

// ---- form ---------------------------------------------------------------

function drawForm(ctx, env, e, s, y) {
  var app = e.app, W = env.w, x = PAD, w = W - PAD * 2, f0 = s.form || {};
  var keyH = u(64), keysY = env.h - keyH - PAD;
  if (env.showKeyboard && f0.focus) env.showKeyboard('text');
  var inset = (env.system && env.system.keyboardInset) || 0;
  if (inset) keysY = env.h - inset - keyH - GAP;
  // Fields page when they do not fit above the keys (the shared pager between).
  var ph = uiCompactPagerHeight(env), y0 = y, fpages = [[]], fy = y0;
  app.form.forEach(function (f) {
    var need = FONT.small + u(8) + (f.type === 'choice' || f.type === 'bool' ? u(36) : u(48)) + PAD;
    if (fy + need > keysY - ph - GAP && fpages[fpages.length - 1].length) { fpages.push([]); fy = y0; }
    fpages[fpages.length - 1].push(f); fy += need;
  });
  var fp = Math.min(s.fpage || 0, fpages.length - 1);
  lastPage[app.path + '#f'] = { total: fpages.length };
  fpages[fp].forEach(function (f) {
    ctx.setFont(FONT.small, 'bold'); ctx.fillText(f.name.toUpperCase(), x, y); y += FONT.small + u(8);
    if (f.type === 'choice' || f.type === 'bool') {
      var opts = f.type === 'bool' ? ['TRUE', 'FALSE'] : f.choices, cx = x;
      opts.forEach(function (o) {
        ctx.setFont(FONT.small, 'bold');
        var cw = ctx.measureText(o).width + u(28), on = String(f0[f.name] || '').toLowerCase() === o.toLowerCase();
        if (cx + cw > x + w) return;
        if (on) ctx.fillRoundRect(cx, y, cw, u(36), u(18));
        else { ctx.setLineWidth(RULE); ctx.beginPath(); ctx.roundRect(cx, y, cw, u(36), u(18)); ctx.stroke(); ctx.setLineWidth(1); }
        ctx.setColor(on ? '#FFFFFF' : '#000000'); ctx.fillText(o, cx + u(14), y + (u(36) - FONT.small) / 2); ctx.setColor('#000000');
        env.hitZone(cx, y, cw, u(36), 'ch:' + f.name + ':' + o);
        cx += cw + GAP;
      });
      y += u(36) + PAD;
      return;
    }
    inputField(ctx, env, f0, f.name, { id: 'f:' + f.name, focusValue: 'f:' + f.name, x: x, y: y, w: w, h: u(48), managed: true,
                                       placeholder: f.type === 'date' ? 'yyyy-mm-dd' : f.type === 'number' ? '0' : '' });
    env.hitZone(x, y, w, u(48), 'fld:' + f.name);
    y += u(48) + PAD;
  });
  if (fpages.length > 1) drawPageIndicator(ctx, env, fp, fpages.length, PAD, keysY - GAP - ph, W - PAD * 2, ph);
  var kw = (w - GAP) / 2;
  drawButton(ctx, env, 'Cancel', x, keysY, kw, keyH, 'f_cancel');
  drawButton(ctx, env, s.row ? 'Save' : 'Add row', x + kw + GAP, keysY, kw, keyH, 'f_save', { filled: true });
}

// ---- board --------------------------------------------------------------

function drawBoard(ctx, env, e, s, y) {
  var app = e.app, bf = app.board, W = env.w, x = PAD;
  var cols = bf.choices && bf.choices.length ? bf.choices.slice(0, 3) : [];
  var recs = A.records(app), cw = (W - PAD * 2 - GAP * (cols.length - 1)) / Math.max(1, cols.length);
  cols.forEach(function (c, i) {
    var cx = x + i * (cw + GAP), cy = y, inCol = recs.filter(function (r) { return A.shown(app, r, bf.name) === c; });
    ctx.setFont(FONT.small, 'bold'); ctx.fillText(c.toUpperCase() + '  ' + inCol.length, cx, cy, cw); cy += FONT.small + u(10);
    ctx.fillRect(cx, cy, cw, RULE); cy += GAP * 2;
    inCol.forEach(function (r) {
      var ch = u(84);
      if (cy + ch > env.h - PAD) return;
      ctx.setLineWidth(RULE); ctx.strokeRect(cx, cy, cw, ch); ctx.setLineWidth(1);
      env.hitZone(cx, cy, cw - (i < cols.length - 1 ? u(40) : 0), ch, 'rec:' + r.row);
      ctx.setFont(FONT.body, 'bold'); ctx.fillText(A.text(app, r, app.list.title), cx + u(10), cy + u(10), cw - u(20));
      if (i < cols.length - 1) {
        ctx.setFont(FONT.title, 'bold'); ctx.fillText('→', cx + cw - u(30), cy + ch - u(34));
        env.hitZone(cx + cw - u(40), cy, u(40), ch, 'mv:' + r.row + ':' + (i + 1));
      }
      cy += ch + GAP;
    });
  });
}

// ---- the app list (no path): office/<name>/app.json ---------------------

function listApps(env) {
  var out = [];
  ((env.fs.readDirStat ? env.fs.readDirStat('office') : null) || []).forEach(function (e) {
    if (!e.isDir) return;
    var p = 'office/' + e.name + '/app.json', st = env.fs.stat(p);
    if (!st) return;
    var title = e.name;
    try { title = JSON.parse(env.fs.read(p)).title || title; } catch (err) {}
    out.push({ path: p, title: title, mtime: st.mtime });
  });
  return out.sort(function (a, b) { return a.title.localeCompare(b.title); });
}

function drawApps(ctx, env) {
  var y = drawHeader(ctx, env, 'Sheet apps') + PAD, W = env.w, items = listApps(env);
  if (!items.length) {
    drawEmptyState(ctx, env, y, { title: 'No sheet apps yet',
      body: 'A sheet app is a spreadsheet plus an app.json in vibe/data/office/<name>/. Ask an agent to make one, or open any sheet in Sheets and tap App.' });
    return;
  }
  var tw = (W - PAD * 2 - GAP) / 2, th = u(110);
  items.forEach(function (it, i) {
    var tx = PAD + (i % 2) * (tw + GAP), ty = y + Math.floor(i / 2) * (th + GAP);
    if (ty + th > env.h - PAD) return;
    ctx.setLineWidth(RULE); ctx.strokeRect(tx, ty, tw, th); ctx.setLineWidth(1);
    ctx.strokeRect(tx + u(14), ty + u(14), u(40), u(30)); ctx.fillRect(tx + u(14), ty + u(14), u(40), u(8)); ctx.fillRect(tx + u(33), ty + u(22), u(2), u(22));
    ctx.setFont(FONT.body, 'bold'); ctx.fillText(it.title, tx + u(14), ty + u(60), tw - u(28));
    env.hitZone(tx, ty, tw, th, 'app:' + it.path);
  });
}

// ---- input --------------------------------------------------------------

function startForm(app, s, rec) {
  s.form = {};
  app.form.forEach(function (f) { s.form[f.name] = rec ? A.asInput(f, rec.cells[f.name] ? rec.cells[f.name].v : null) : ''; });
  s.row = rec ? rec.row : null;
  s.view = 'form'; s.fpage = 0;
}

function onInputApp(env, e, s) {
  var app = e.app, inp = env.input || {}, hit = inp.hit, key = inp.key;
  // Back steps out of a sub-view (form -> detail/list, detail/board -> list) before leaving the app.
  if (hit === 'back_btn' && s.view !== 'list') {
    s.view = s.view === 'form' && s.row ? 'detail' : 'list'; s.form = null;
    return claimed();
  }
  if (hit === 'h_add') { startForm(app, s, null); return claimed(); }
  if (hit === 'h_board') { s.view = s.view === 'board' ? 'list' : 'board'; return claimed(); }
  if (hit === 'h_edit') { startForm(app, s, recByRow(app, s.row)); return claimed(); }
  if (s.view === 'form') {
    if (hit === 'f_cancel' || (key === 'Escape' && !s.form.focus)) { s.view = s.row ? 'detail' : 'list'; s.form = null; return claimed(); }
    if (key === 'Escape') { s.form.focus = null; return claimed(); }
    if (hit && hit.indexOf('fld:') === 0) { s.form.focus = 'f:' + hit.slice(4); return claimed(); }
    var FP = lastPage[app.path + '#f'] || { total: 1 };
    if (hit === '_page_next') { s.fpage = Math.min(FP.total - 1, (s.fpage || 0) + 1); s.form.focus = null; return claimed(); }
    if (hit === '_page_prev') { s.fpage = Math.max(0, (s.fpage || 0) - 1); s.form.focus = null; return claimed(); }
    if (hit && hit.indexOf('ch:') === 0) { var q = hit.split(':'); s.form[q[1]] = q.slice(2).join(':'); return claimed(); }
    if (hit === 'f_save') {
      var vals = {};
      app.form.forEach(function (f) { vals[f.name] = s.form[f.name]; });
      try { var row = A.setFields(env, app, s.row ? recByRow(app, s.row) : null, vals); wrote(env, e); s.row = row; s.view = 'detail'; s.form = null; s.note = null; }
      catch (err) { s.note = String(err && err.message || err); }
      return claimed();
    }
    if (s.form.focus) {
      var fname = s.form.focus.slice(2);
      var fi = fieldInput(env, s.form, fname, { id: s.form.focus, focusValue: s.form.focus });
      if (fi.submitted) { s.form.focus = null; return claimed(); }
      return fi.changed ? claimed() : false;
    }
    return false;
  }
  if (hit && hit.indexOf('rec:') === 0) { s.row = +hit.slice(4); s.view = 'detail'; return claimed(); }
  if (hit && hit.indexOf('mv:') === 0) {
    var p = hit.split(':'), rec = recByRow(app, +p[1]), set = {};
    if (!rec) return claimed(false);
    set[app.board.name] = app.board.choices[+p[2]];
    try { A.setFields(env, app, rec, set); wrote(env, e); } catch (err2) { s.note = String(err2.message || err2); }
    return claimed();
  }
  if (s.view === 'detail') {
    if (hit && hit.indexOf('act:') === 0) {
      if (!recByRow(app, s.row) || !app.actions[+hit.slice(4)]) return claimed(false);
      try { A.act(env, app, recByRow(app, s.row), app.actions[+hit.slice(4)]); wrote(env, e); s.note = null; }
      catch (err3) { s.note = String(err3.message || err3); }
      return claimed();
    }
    if (key === 'Escape' || hit === 'back_btn') { s.view = 'list'; return claimed(); }
    return false;
  }
  if (hit === 'f_all' || hit === 'f_flag') { s.flagged = hit === 'f_flag'; s.page = 0; return claimed(); }
  var P = lastPage[app.path] || { total: 1 }, sw = inp.swipe && inp.swipe.active && inp.swipe.dir;
  if (hit === '_page_next' || sw === 'left') { s.page = Math.min(P.total - 1, (s.page || 0) + 1); return claimed(); }
  if (hit === '_page_prev' || sw === 'right') { s.page = Math.max(0, (s.page || 0) - 1); return claimed(); }
  if (s.view === 'board' && key === 'Escape') { s.view = 'list'; return claimed(); }
  return false;
}

module.exports = {
  init: function (env) {
    var s = env.state;
    s.view = 'list'; s.form = null; s.note = null;
    if (s.page == null) s.page = 0;
  },

  onInput: function (events, env) {
    scale();
    return eachInputEvent(env, events, function (env) {
      if (!pathOf(env)) {
        var h0 = (env.input || {}).hit;
        if (h0 && h0.indexOf('app:') === 0) {
          // app.json may name a custom widget: it opens on the sheet (params.sheet).
          var ap = h0.slice(4), cfg = {};
          try { cfg = JSON.parse(env.fs.read(ap) || '{}'); } catch (err) {}
          if (cfg.widget) {
            var dir = ap.replace(/[^\/]*$/, ''), ref = String(cfg.sheet || '');
            env.navigate(cfg.widget, { sheet: ref.charAt(0) === '/' || /^office\//.test(ref) ? ref : dir + ref });
          } else env.navigate('app.sheetapp@full()', { path: ap });
          return claimed();
        }
        return false;
      }
      var e = get(env);
      if (!e || e.err) return false;
      return onInputApp(env, e, env.state);
    });
  },

  render: function (ctx, env) {
    scale();
    var s = env.state;
    ctx.clear('#FFFFFF');
    if (!pathOf(env)) { drawApps(ctx, env); return; }
    var e = get(env);
    if (e.err) { var y0 = drawHeader(ctx, env, 'Sheet app'); drawEmptyState(ctx, env, y0 + PAD, { title: 'Cannot open', body: e.err }); return; }
    var app = e.app, rec = s.view === 'detail' || (s.view === 'form' && s.row) ? recByRow(app, s.row) : null;
    var title = s.view === 'detail' && rec ? (A.text(app, rec, app.list.title) || app.title) : s.view === 'form' ? (s.row ? 'Edit' : 'New') + ' · ' + app.title : app.title;
    var acts = s.view === 'list' || s.view === 'board' ? [{ label: '+', id: 'h_add', filled: true }].concat(app.board ? [{ label: s.view === 'board' ? 'List' : 'Board', id: 'h_board' }] : [])
             : s.view === 'detail' ? [{ label: 'Edit', id: 'h_edit' }] : undefined;
    var y = drawHeader(ctx, env, title, acts ? { actions: acts } : undefined) + GAP;
    if (app.wb.readOnly) { ctx.setFont(FONT.small, 'bold'); ctx.fillText('Old .xls: read only (Save as .xlsx in Sheets).', PAD, y); y += FONT.small + GAP; }
    if (s.note) { ctx.fillRect(0, y, env.w, u(36)); ctx.setColor('#FFFFFF'); ctx.setFont(FONT.small, 'bold'); ctx.fillText(s.note, PAD, y + u(10), env.w - PAD * 2); ctx.setColor('#000000'); y += u(36) + GAP; }
    if (s.view === 'detail') drawDetail(ctx, env, e, s, y);
    else if (s.view === 'form') drawForm(ctx, env, e, s, y);
    else if (s.view === 'board' && app.board) drawBoard(ctx, env, e, s, y);
    else drawList(ctx, env, e, s, y);
    if (env.cacheShared) env.cacheShared('office_state', { app: 'sheetapp', path: app.path, sheet: app.sheetPath, view: s.view, row: s.row || null, ts: Date.now() });
    env.timer(2000);   // re-armed each frame: notice outside edits
  }
};
