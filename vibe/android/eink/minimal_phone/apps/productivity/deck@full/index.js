// app.deck@full -- slide decks, agent first (docs/office.md). A deck is
// office/<name>/pages.json, the format app.pager presents, so Present is
// just the pager. Tap a slide to edit it as text (# heading, body lines,
// - bullets, > footer, Notes: ...); + Slide, Delete; Earlier / Later in the
// editor move a slide. The only < > on screen are the pager's.
// .pptx is edited in place (lib/_pptx.js: only the slides that changed);
// old .ppt opens read-only, Save as deck makes an editable copy.
// An agent edits pages.json itself; the open app notices, marks the slides
// that changed and offers Undo / Seen.
//
// Params: path (data-relative: office/<deck>/pages.json, office/x.pptx).
// No path: the list.

var DK = require('_deck');
var FC = require('_filechange');

var DIR = 'office';
// Pixel sizes below are for the 600x800 phone; U scales them with the
// stdlib type size (FONT.body), so the Kindle's 1236x1648 panel gets the same
// layout at its own DPI.
var U = 1;
function u(n) { return Math.round(n * U); }
var KEY_H = 60, TOOL_H = 56;
function scale() { U = Math.max(1, FONT.body / 18); KEY_H = u(60); TOOL_H = u(56); }
var decks = {};          // path -> open deck state (module scope)
var lastGrid = {};       // path -> { perPage, total } for onInput

function pathOf(env) { return (env.params && env.params.path) || null; }
function mtime(env, p) { var st = env.fs.stat ? env.fs.stat(p) : null; return st ? st.mtime : 0; }

function load(env, path) {
  var d = null;
  try { d = DK.open(env, path); } catch (e) { return { path: path, err: String(e && e.message || e) }; }
  if (!d) return null;
  d.mtime = mtime(env, path);
  d.raw = d.readOnly ? null : env.fs.read(path);
  d.base = d.pages;
  d.changes = null;
  d.prev = null;
  d.ev = FC.stale(path);
  return d;
}

function deck(env) {
  var path = pathOf(env);
  if (!path) return null;
  var d = decks[path];
  if (!d) return (decks[path] = load(env, path));
  var m = mtime(env, path);
  if (!d.err && FC.stale(path) !== d.ev && m === d.mtime) m = d.mtime + 1;   // announced by another writer
  if (m && m !== d.mtime && !d.err) {
    var nd = load(env, path);
    if (nd && !nd.err) {
      nd.prev = d.prev != null ? d.prev : (d.kind === 'pptx' ? d.bytes : d.raw);
      nd.base = d.base;
      var ch = DK.diff(d.base, nd.pages);
      nd.changes = Object.keys(ch.added).length || ch.removed ? ch : null;
      if (!nd.changes) { nd.prev = null; nd.base = nd.pages; }
      d = decks[path] = nd;
    } else d.mtime = m;
  }
  return d;
}

function changeCount(d) { return d && d.changes ? Object.keys(d.changes.added).length + d.changes.removed : 0; }

function write(env, d) {
  if (!DK.save(env, d)) { d.err = 'Could not save'; return; }
  d.raw = d.kind === 'pptx' ? null : env.fs.read(d.path);
  d.ev = FC.stale(d.path);
  d.mtime = mtime(env, d.path);
  if (!d.changes) d.base = d.pages;
  else { var ch = DK.diff(d.base, d.pages); d.changes = Object.keys(ch.added).length || ch.removed ? ch : null; }
}

// ---- drawing ------------------------------------------------------------

function wrapLines(ctx, text, w) {
  var out = [];
  String(text).split('\n').forEach(function (para) {
    var words = para.split(' '), line = '';
    words.forEach(function (wd) {
      var t = line ? line + ' ' + wd : wd;
      if (ctx.measureText(t).width > w && line) { out.push(line); line = wd; } else line = t;
    });
    out.push(line);
  });
  return out;
}

// A slide drawn into rect r at preview size.
var deckPath = '';   // the open deck, for resolving slide pictures

function drawSlide(ctx, env, page, r, small) {
  ctx.save();
  ctx.clip(r.x, r.y, r.w, r.h);
  ctx.setColor('#000000');
  var x = r.x + u(small ? 8 : 20), w = r.w - u(small ? 16 : 40), y = r.y + u(small ? 8 : 18);
  var hs = u(small ? 14 : 24), bs = u(small ? 14 : 16), lh = Math.round(bs * 1.45);
  if (!DK.isSlide(page)) {
    ctx.setFont(small ? u(14) : FONT.body, 'bold');
    ctx.fillText(page.spec ? 'Widget page' : 'Diagram', x, y, w);
    ctx.setFont(small ? u(14) : FONT.small);
    ctx.fillText(page.spec || String(page.mermaid || '').split('\n')[0], x, y + u(small ? 20 : 30), w);
    ctx.restore();
    return;
  }
  if (page.heading) {
    ctx.setFont(hs, 'bold');
    wrapLines(ctx, page.heading, w).slice(0, small ? 2 : 3).forEach(function (l) { ctx.fillText(l, x, y, w); y += Math.round(hs * 1.35); });
    if (!small) { ctx.fillRect(x, y + u(4), u(60), RULE); y += u(18); } else y += u(4);
  }
  ctx.setFont(bs);
  if (page.body) wrapLines(ctx, page.body, w).forEach(function (l) { if (y < r.y + r.h - lh) { ctx.fillText(l, x, y, w); y += lh; } });
  (page.bullets || []).forEach(function (b) {
    var m = /^(\s*)([\s\S]*)$/.exec(String(b)), ind = Math.floor(m[1].length / 2) * u(small ? 8 : 20);
    if (small) {
      if (y < r.y + r.h - u(10)) { ctx.fillRect(x + ind, y + u(5), Math.min(w - ind, ctx.measureText(m[2]).width * 0.6), u(3)); y += u(10); }
      return;
    }
    wrapLines(ctx, m[2], w - ind - u(18)).forEach(function (l, i) {
      if (y >= r.y + r.h - lh) return;
      if (!i) ctx.fillText('•', x + ind, y);
      ctx.fillText(l, x + ind + u(18), y, w - ind - u(18));
      y += lh;
    });
  });
  if (page.image) {
    var IMG = require('_officeimg'), ip = IMG.resolve(env, deckPath, page.image);
    var top = y + u(small ? 4 : 10), bot = r.y + r.h - (page.footer && !small ? u(14) + FONT.small : u(small ? 6 : 12));
    if (bot - top > u(small ? 20 : 48)) IMG.draw(ctx, env, ip, x, top, w, bot - top, '');
  }
  if (page.footer && !small) { ctx.setFont(FONT.small); ctx.fillText(page.footer, x, r.y + r.h - u(10) - FONT.small, w); }
  ctx.restore();
}

function drawList(ctx, env) {
  ctx.clear('#FFFFFF');
  var y = drawHeader(ctx, env, 'Decks', { actions: [{ label: '+ New', id: 'new' }] });
  var ents = (env.fs.readDirStat ? env.fs.readDirStat(DIR) : null) || [], items = [];
  ents.forEach(function (e) {
    if (e.isDir) {
      var p = DIR + '/' + e.name + '/pages.json', st = env.fs.stat(p);
      if (st) items.push({ path: p, name: e.name, mtime: st.mtime, kind: 'deck' });
    } else if (/\.pptx?$/i.test(e.name)) items.push({ path: DIR + '/' + e.name, name: e.name.replace(/\.pptx?$/i, ''), mtime: e.mtime, kind: e.name.split('.').pop().toLowerCase() });
  });
  items.sort(function (a, b) { return b.mtime - a.mtime; });
  if (!items.length) {
    drawEmptyState(ctx, env, y + PAD, {
      title: 'No decks yet',
      body: 'A deck is a folder in vibe/data/office with a pages.json. Make one here, ask an agent to, or drop in a .pptx.',
      action: { label: '+ New deck', id: 'new' }
    });
    return;
  }
  var rowH = u(72), W = env.w;
  items.slice(0, Math.floor((env.h - y - PAD) / rowH)).forEach(function (it, i) {
    var ry = y + i * rowH;
    env.hitZone(0, ry, W, rowH, 'file:' + it.path);
    ctx.setColor('#000000');
    ctx.setFont(FONT.body, 'bold');
    ctx.fillText(it.name, PAD, ry + u(12), W - PAD * 2);
    ctx.setFont(FONT.small);
    var when = new Date(it.mtime), now = new Date();
    var ds = when.toDateString() === now.toDateString() ? pad2(when.getHours()) + ':' + pad2(when.getMinutes()) : (when.getMonth() + 1) + '/' + when.getDate();
    ctx.fillText((it.kind === 'deck' ? 'deck' : '.' + it.kind + ' (read only)') + '  ·  ' + ds, PAD, ry + u(42), W - PAD * 2);
    ctx.fillRect(PAD, ry + rowH - 1, W - PAD * 2, 1);
  });
}

function drawEditor(ctx, env, s) {
  if (env.showKeyboard) env.showKeyboard('text');   // sets keyboardInset for this frame
  var W = env.w, inset = (env.system && env.system.keyboardInset) || 0;
  var bottom = env.h - inset, lineH = FONT.body + 8;
  var maxLines = Math.max(2, Math.min(8, Math.floor((bottom - KEY_H - 40 - 90) / lineH)));
  var fh = maxLines * lineH + 16, top = bottom - KEY_H - fh - 48;
  ctx.setColor('#000000'); ctx.fillRect(0, top, W, 4);
  ctx.setColor('#FFFFFF'); ctx.fillRect(0, top + 4, W, bottom - top - 4);
  ctx.setColor('#000000');
  ctx.setFont(FONT.small, 'bold');
  ctx.fillText(s.edit.i >= 0 ? 'SLIDE ' + (s.edit.i + 1) + '  ·  # heading, - bullet, > footer, Notes:' : 'NEW SLIDE  ·  # heading, - bullet', PAD, top + 14, W - PAD * 2);
  inputField(ctx, env, s, 'draft', { id: 'slide', x: PAD, y: top + 40, w: W - PAD * 2, h: fh, focused: true, managed: true,
                                     multiline: true, maxLines: maxLines });
  // Existing slide: Earlier / Later move it (and keep the edit open).
  var keys = s.edit.i >= 0 ? [['Cancel', 'cancel'], ['Earlier', 'left'], ['Later', 'right'], ['Save', 'save']] : [['Cancel', 'cancel'], ['Save', 'save']];
  var ky = bottom - KEY_H + 4, kw = (W - PAD * 2 - GAP * (keys.length - 1)) / keys.length;
  keys.forEach(function (k, i) { drawButton(ctx, env, k[0], PAD + i * (kw + GAP), ky, kw, KEY_H - 12, k[1], { filled: k[1] === 'save' }); });
  if (s.editErr) { ctx.setFont(FONT.small, 'bold'); ctx.fillText(s.editErr, PAD, top + 40 + fh + 2, W - PAD * 2); }
}

function drawFooter(ctx, env, d, s, grid) {
  var W = env.w, n = changeCount(d);
  ctx.setColor('#000000');
  if (n) {
    var y = env.h - KEY_H;
    ctx.fillRect(0, y, W, 4);
    var by = env.cacheShared && env.cacheShared('office_by');
    var who = by && by.path === d.path && Date.now() - by.ts < 3600000 ? by.by : null;
    ctx.setFont(FONT.body, 'bold');
    ctx.fillText((who ? who.charAt(0).toUpperCase() + who.slice(1) + ' changed ' : 'Changed outside: ') + n + (n === 1 ? ' slide' : ' slides'), PAD, y + (KEY_H - FONT.body) / 2, W - PAD * 2 - u(260));
    var kw = u(120);
    drawButton(ctx, env, 'Undo', W - PAD - kw * 2 - GAP, y + u(8), kw, KEY_H - u(14), 'undo');
    drawButton(ctx, env, 'Seen', W - PAD - kw, y + u(8), kw, KEY_H - u(14), 'seen', { filled: true });
    return;
  }
  var ph = uiCompactPagerHeight(env);
  if (!d.readOnly) {
    var ty = env.h - GAP - ph - TOOL_H, labels = [['+ Slide', 'add'], ['Edit', 'edit'], ['Ask', 'ask'], ['Delete', 'del']];
    var widths = [u(130), u(110), u(100), u(120)], total = widths.reduce(function (a, b) { return a + b; }, 0) + GAP * 4, x = Math.max(PAD, (W - total) / 2);
    labels.forEach(function (l, i) { drawButton(ctx, env, l[0], x, ty + u(4), widths[i], TOOL_H - u(10), l[1]); x += widths[i] + GAP; });
  }
  drawPageIndicator(ctx, env, s.tpage || 0, grid.total, PAD, env.h - GAP - ph, W - PAD * 2, ph);
}

function footerH(env, d) {
  if (changeCount(d)) return KEY_H;
  return uiCompactPagerHeight(env) + GAP + (d.readOnly ? 0 : TOOL_H);
}

// ---- input --------------------------------------------------------------

function startEdit(s, d, i) {
  s.edit = { i: i };
  s.draft = i >= 0 ? DK.toText(d.pages[i]) : '# ';
  s.focus = 'slide';
  s.editErr = null;
}

function finishEdit(env, d, s, save) {
  if (save) {
    var i = s.edit.i, page;
    try { page = DK.fromText(s.draft || '', i >= 0 ? d.pages[i] : null); }
    catch (e) { s.editErr = 'Not valid JSON: ' + (e.message || e); return; }
    var pages = d.pages.slice();
    if (i >= 0) pages[i] = page; else { pages.splice(s.sel + 1, 0, page); s.sel = Math.min(s.sel + 1, pages.length - 1); }
    d.pages = pages;
    write(env, d);
  }
  s.edit = null; s.draft = ''; s.focus = null; s.editErr = null;
}

function onDeckInput(env, d, s) {
  var inp = env.input || {}, hit = inp.hit, key = inp.key, n = d.pages.length;
  var G = lastGrid[d.path] || { perPage: 6, total: 1 };
  if (s.edit) {
    if (hit === 'cancel' || key === 'Escape') { finishEdit(env, d, s, false); return claimed(); }
    if (hit === 'save') { finishEdit(env, d, s, true); return claimed(); }
    if ((hit === 'left' || hit === 'right') && s.edit.i >= 0) {
      var at = s.edit.i, to = at + (hit === 'left' ? -1 : 1);
      if (to < 0 || to >= n) return claimed(false);
      var pm = d.pages.slice(), tm = pm[at];
      pm[at] = pm[to]; pm[to] = tm; d.pages = pm;
      s.edit.i = to; s.sel = to; s.tpage = Math.floor(to / G.perPage);
      write(env, d);
      return claimed();
    }
    var f = fieldInput(env, s, 'draft', { id: 'slide', focused: true, multiline: true });
    return f.changed ? claimed() : (hit ? claimed(false) : false);
  }
  if (hit === 'undo' && d.prev != null) {
    if (typeof d.prev === 'string') env.fs.write(d.path, d.prev); else env.fs.writeBytes(d.path, d.prev);
    decks[d.path] = load(env, d.path);
    return claimed();
  }
  if (hit === 'seen') { d.base = d.pages; d.changes = null; d.prev = null; return claimed(); }
  if (hit === 'present') {
    // The pager reads pages.json itself; a .pptx/.ppt hands it the pages.
    var IMGp = require('_officeimg');
    var params = d.kind === 'deck' ? { path: d.path, start: s.sel } : { pages: d.pages.map(function (p) {
      if (!p.image) return p;
      var q = {}; for (var k in p) q[k] = p[k];
      q.image = IMGp.resolve(env, d.path, p.image) || undefined;     // the pager draws data-relative files
      return q;
    }), start: s.sel };
    env.navigate('app.pager@full()', params);
    return claimed();
  }
  if (hit === 'saveas') {
    var base = DK.name(d.path), dir = base, k = 2;
    while (env.fs.stat(DIR + '/' + dir + '/pages.json')) dir = base + ' ' + k++;
    var to = DK.saveAs(env, d, dir);
    if (to) { env.back(); env.navigate('app.deck@full()', { path: to }); }
    return claimed();
  }
  if (hit && hit.indexOf('thumb:') === 0) {
    var t = +hit.slice(6);
    if (t === s.sel && !d.readOnly) startEdit(s, d, t); else s.sel = t;
    return claimed();
  }
  if (hit === 'preview' && !d.readOnly && n) { startEdit(s, d, s.sel); return claimed(); }
  if (hit === '_page_next' || (inp.swipe && inp.swipe.active && inp.swipe.dir === 'left')) {
    if ((s.tpage || 0) < G.total - 1) { s.tpage = (s.tpage || 0) + 1; s.sel = s.tpage * G.perPage; }
    return claimed();
  }
  if (hit === '_page_prev' || (inp.swipe && inp.swipe.active && inp.swipe.dir === 'right')) {
    if ((s.tpage || 0) > 0) { s.tpage--; s.sel = s.tpage * G.perPage; }
    return claimed();
  }
  if (key === 'ArrowRight' || key === 'ArrowDown') { s.sel = Math.min(n - 1, s.sel + 1); s.tpage = Math.floor(s.sel / G.perPage); return claimed(); }
  if (key === 'ArrowLeft' || key === 'ArrowUp') { s.sel = Math.max(0, s.sel - 1); s.tpage = Math.floor(s.sel / G.perPage); return claimed(); }
  if (hit === 'ask' && n) { require('_askagent').ask(env, '"vibe/data/' + d.path + '" slide ' + (s.sel + 1)); return claimed(); }
  if (d.readOnly) return false;
  if (hit === 'add') { startEdit(s, d, -1); return claimed(); }
  if ((hit === 'edit' || key === 'Enter') && n) { startEdit(s, d, s.sel); return claimed(); }
  if (hit === 'del' && n) {
    var pages = d.pages.slice(); pages.splice(s.sel, 1); d.pages = pages;
    s.sel = Math.max(0, Math.min(s.sel, pages.length - 1));
    write(env, d);
    return claimed();
  }
  return false;
}

function newDeck(env) {
  var n = 1;
  while (env.fs.stat(DIR + '/Deck ' + n + '/pages.json')) n++;
  var path = DIR + '/Deck ' + n + '/pages.json';
  env.fs.write(path, JSON.stringify({ pages: [{ type: 'slide', title: 'Deck ' + n, heading: 'Deck ' + n }] }, null, 2) + '\n');
  env.navigate('app.deck@full()', { path: path });
}

function publish(env, d, s) {
  if (!env.cacheShared) return;
  var p = d.pages[s.sel];
  env.cacheShared('office_state', { app: 'deck', path: d.path, slide: s.sel + 1, slides: d.pages.length,
    heading: p && p.heading || null, editing: s.edit ? (s.edit.i >= 0 ? s.edit.i + 1 : 'new') : null,
    changed: changeCount(d), readOnly: !!d.readOnly, ts: Date.now() });
}

module.exports = {
  init: function (env) {
    var s = env.state;
    if (!pathOf(env)) return;
    s.edit = null; s.focus = null;
    if (s.sel == null) s.sel = 0;
    if (env.params.slide) s.sel = Math.max(0, +env.params.slide - 1);
  },

  onInput: function (events, env) {
    scale();
    return eachInputEvent(env, events, function (env) {
      var hit = (env.input || {}).hit;
      if (!pathOf(env)) {
        if (hit === 'new') { newDeck(env); return claimed(); }
        if (hit && hit.indexOf('file:') === 0) { env.navigate('app.deck@full()', { path: hit.slice(5) }); return claimed(); }
        return false;
      }
      var d = deck(env);
      if (!d || d.err) return false;
      return onDeckInput(env, d, env.state);
    });
  },

  render: function (ctx, env) {
    scale();
    if (!pathOf(env)) { drawList(ctx, env); return; }
    var s = env.state, d = deck(env), W = env.w;
    deckPath = pathOf(env) || '';
    ctx.clear('#FFFFFF');
    var nm = DK.name(pathOf(env));
    var acts = d && !d.err ? (d.readOnly ? [{ label: 'Present', id: 'present' }, { label: 'Save as deck', id: 'saveas', filled: true }]
                                         : [{ label: 'Present', id: 'present', filled: true }]) : undefined;
    var y = drawHeader(ctx, env, nm, acts ? { actions: acts } : undefined);
    if (!d || d.err) { drawEmptyState(ctx, env, y + PAD, { title: 'Cannot open ' + nm, body: d && d.err ? d.err : 'The file is missing.' }); return; }
    var n = d.pages.length;
    s.sel = Math.max(0, Math.min(s.sel || 0, n - 1));
    if (d.readOnly) {
      ctx.setColor('#E0E0E0'); ctx.fillRect(0, y, W, u(56)); ctx.setColor('#000000');
      ctx.setFont(FONT.small, 'bold');
      ctx.fillText('Old PowerPoint file: read only. Save as deck to edit.', PAD, y + u(8), W - PAD * 2);
      ctx.setFont(FONT.small);
      ctx.fillText('Not shown, kept in the file: ' + d.kept.join(', '), PAD, y + u(30), W - PAD * 2);
      y += u(56);
    }
    // Preview of the selected slide.
    var pw = W - PAD * 2, phh = Math.round(pw * 0.48), pr = { x: PAD, y: y + u(10), w: pw, h: phh };
    ctx.setLineWidth(RULE); ctx.strokeRect(pr.x, pr.y, pr.w, pr.h); ctx.setLineWidth(1);
    if (n) drawSlide(ctx, env, d.pages[s.sel], pr, false);
    env.hitZone(pr.x, pr.y, pr.w, pr.h, 'preview');
    y = pr.y + pr.h + u(6);
    ctx.setFont(FONT.small);
    var cur = d.pages[s.sel];
    if (d.dropped && d.dropped.length) { ctx.setFont(FONT.small, 'bold'); ctx.fillText('Not saved into the .pptx: ' + d.dropped.join('; '), PAD, y, W - PAD * 2); }
    else ctx.fillText(n ? 'Slide ' + (s.sel + 1) + ' of ' + n + (cur && cur.notes ? '  ·  Notes: ' + cur.notes : '') : 'No slides', PAD, y, W - PAD * 2);
    y += FONT.small + u(12);
    // Thumbnail grid, paged with the shared pager.
    var cols = 3, gap = GAP, tw = Math.floor((W - PAD * 2 - gap * (cols - 1)) / cols), th = Math.round(tw * 0.56) + u(22);
    var areaH = env.h - footerH(env, d) - y - GAP;
    var rows = Math.max(1, Math.floor((areaH + gap) / (th + gap))), per = rows * cols;
    var total = Math.max(1, Math.ceil(n / per));
    if (s.tpage == null || Math.floor(s.sel / per) !== s.tpage) s.tpage = Math.floor(s.sel / per);
    lastGrid[d.path] = { perPage: per, total: total };
    var added = d.changes ? d.changes.added : {};
    for (var k = 0; k < per; k++) {
      var i = s.tpage * per + k;
      if (i >= n) break;
      var tx = PAD + (k % cols) * (tw + gap), ty = y + Math.floor(k / cols) * (th + gap), box = { x: tx, y: ty, w: tw, h: th - u(22) };
      if (added[i]) { ctx.setColor('#E0E0E0'); ctx.fillRect(box.x, box.y, box.w, box.h); ctx.setColor('#000000'); ctx.fillRect(box.x - u(6), box.y, u(4), box.h); }
      ctx.setLineWidth(i === s.sel ? 4 : RULE); ctx.strokeRect(box.x, box.y, box.w, box.h); ctx.setLineWidth(1);
      drawSlide(ctx, env, d.pages[i], box, true);
      ctx.setFont(FONT.small, i === s.sel ? 'bold' : null);
      ctx.fillText(String(i + 1), tx + tw / 2 - u(4), ty + th - u(20));
      env.hitZone(tx, ty, tw, th, 'thumb:' + i);
    }
    drawFooter(ctx, env, d, s, { total: total });
    if (s.edit) drawEditor(ctx, env, s);
    publish(env, d, s);
    // Re-armed every frame (the engine keeps one timer per screen): poll the
    // file's mtime for outside edits. An unchanged frame is not redrawn on e-ink.
    env.timer(2000);
  }
};
