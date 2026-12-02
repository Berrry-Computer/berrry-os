// app.doc@full -- Markdown documents on e-ink, agent first (docs/office.md).
// Files live in vibe/data/office/*.md. The page is paged, never scrolled.
// Tap a block to edit its source (one block = one paragraph, list item,
// heading, table...), + Add appends one. An agent edits the file itself; this
// app notices the new mtime, reloads, and marks what changed since you last
// looked: new or changed blocks on a gray band with a margin bar, removed
// ones struck through. Undo puts that version back; Seen accepts it.
//
// .docx is edited in place (lib/_docx.js): a block edit rewrites just that
// paragraph, and tracked changes (an agent's, Word's) show as gray blocks
// with deletions struck, with Accept / Reject for the whole file. Old .doc
// opens read-only (lib/_doc.js); Save as .md makes an editable copy.
//
// Params: path (data-relative, e.g. office/plan.md), line (jump to the page
// holding that 1-based source line). No path: the file list.

var MD = require('_md');
var FC = require('_filechange');

var DIR = 'office';
// Pixel sizes below are for the 600x800 phone; U scales them with the
// stdlib type size (FONT.body), so the Kindle's 1236x1648 panel gets the same
// layout at its own DPI.
var U = 1;
function u(n) { return Math.round(n * U); }
var KEY_H = 60;
function scale() { U = Math.max(1, FONT.body / 18); KEY_H = u(60); }
var docs = {};          // path -> open document (module scope)
var lastPages = {};     // path -> page layout from the last render, for onInput

function pathOf(env) { return (env.params && env.params.path) || null; }
function mtime(env, p) { var st = env.fs.stat ? env.fs.stat(p) : null; return st ? st.mtime : 0; }

function isWord(path) { return /\.docx?$/i.test(path); }

// Text of a doc: the file itself, or a Word file read as Markdown.
function readText(env, path, d) {
  if (!isWord(path)) return env.fs.read(path);
  var bytes = env.fs.readBytes(path);
  if (!bytes) return null;
  var r = require(/x$/i.test(path) ? '_docx' : '_doc').read(bytes);
  if (d) d.kept = r.kept;
  return r.md;
}

function isDocx(path) { return /\.docx$/i.test(path); }

// .docx: Markdown plus the paragraph ranges it came from; blocks holding
// tracked changes are the "changed" ones.
function loadDocx(env, path, d) {
  var bytes = env.fs.readBytes(path);
  if (!bytes) return null;
  var r = require('_docx').read(bytes, { revisions: true });
  d.docx = { bytes: bytes, blocks: r.blocks, rev: r.revisions, comments: r.comments || [] };
  d.kept = r.kept;
  // Edits map block i to paragraph i; if the two ever disagree, stay read-only.
  d.readOnly = MD.blocks(r.md).length !== r.blocks.length;
  var added = {}, n = 0;
  r.blocks.forEach(function (b, i) { if (b.rev) { added[i] = true; n++; } });
  d.changes = n ? { added: added, removed: [] } : null;
  return r.md;
}

function load(env, path) {
  var d = { path: path, readOnly: isWord(path), kept: [], prev: null, changes: null };
  var text;
  try { text = isDocx(path) ? loadDocx(env, path, d) : readText(env, path, d); } catch (e) { d.err = String(e && e.message || e); text = ''; }
  if (text == null) return null;
  d.text = d.base = text;
  d.mtime = mtime(env, path);
  d.ev = FC.stale(path);
  return d;
}

function writeDocx(env, d, bytes) {
  env.fs.writeBytes(d.path, bytes);
  FC.changed(d.path, 'app.doc');
  docs[d.path] = load(env, d.path);
}

function doc(env) {
  var path = pathOf(env);
  if (!path) return null;
  var d = docs[path];
  if (!d) return (docs[path] = load(env, path));
  var m = mtime(env, path), ev = FC.stale(path);
  if (ev !== d.ev && m === d.mtime) m = d.mtime + 1;   // an announced change: treat like a new mtime
  d.ev = ev;
  if (m && m !== d.mtime && d.docx) return (docs[path] = load(env, path) || d);
  if (m && m !== d.mtime) {
    var text = null;
    try { text = readText(env, path, d); } catch (e) { text = null; }
    if (text != null && text !== d.text) {
      if (!d.prev) d.prev = d.text;              // what Undo restores (Markdown only)
      d.text = text;
      d.changes = MD.diff(MD.blocks(d.base), MD.blocks(text));
      if (!Object.keys(d.changes.added).length && !d.changes.removed.length) { d.changes = null; d.prev = null; d.base = text; }
    }
    d.mtime = m;
  }
  return d;
}

function changeCount(d) {
  return d && d.changes ? Object.keys(d.changes.added).length + d.changes.removed.length : 0;
}

function write(env, d, text) {
  d.text = text;
  if (!d.changes) d.base = text;
  else d.changes = MD.diff(MD.blocks(d.base), MD.blocks(text));
  env.fs.write(d.path, text);
  FC.changed(d.path, 'app.doc');
  d.mtime = mtime(env, d.path);
  d.ev = FC.stale(d.path);
}

// ---- layout -------------------------------------------------------------

var STYLE = {
  h1: { size: 26, bold: true, gap: 14 }, h2: { size: 22, bold: true, gap: 12 }, h3: { size: 18, bold: true, gap: 10 },
  p: { size: 18, gap: 10 }, li: { size: 18, gap: 4 }, quote: { size: 18, gap: 10 }, code: { size: 16, gap: 10 },
  table: { size: 16, gap: 10 }, hr: { size: 18, gap: 10 }, img: { size: 18, gap: 10 }
};

function styleOf(b) {
  var st = b.type === 'h' ? STYLE['h' + Math.min(3, b.level)] : STYLE[b.type];
  return { size: u(st.size), gap: u(st.gap), bold: st.bold };
}

function setRunFont(ctx, size, run, bold) {
  ctx.setFont(size, run.code ? 'mono' : (bold || run.b ? 'bold' : null));
}

// Word-wrap inline runs into lines of segments [{x, t, run}].
function wrapRuns(ctx, runs, w, size, bold) {
  var lines = [], line = [], x = 0;
  runs.forEach(function (run) {
    setRunFont(ctx, size, run, bold);
    var parts = run.t.split(/(\s+)/);
    parts.forEach(function (p) {
      if (!p) return;
      var pw = ctx.measureText(p).width;
      if (/^\s+$/.test(p)) { if (x > 0) { line.push({ x: x, t: ' ', run: run }); x += ctx.measureText(' ').width; } return; }
      if (x + pw > w && x > 0) {
        while (line.length && line[line.length - 1].t === ' ') line.pop();
        lines.push(line); line = []; x = 0;
      }
      line.push({ x: x, t: p, run: run });
      x += pw;
    });
  });
  if (line.length) lines.push(line);
  return lines.length ? lines : [[]];
}

// One document -> rows [{h, bi, kind, ...}] that the pager packs into pages.
// Removed blocks (outside edit) are interleaved as rows with removed: true.
function layoutDoc(ctx, env, d) {
  var W = env.w, x0 = PAD + 10, w = W - x0 - PAD, rows = [];
  var bl = MD.blocks(d.text), ch = d.changes, cmts = {};
  if (d.docx) d.docx.comments.forEach(function (c) { if (c.block >= 0) cmts[c.block] = (cmts[c.block] || 0) + 1; });
  var removedAt = {};
  if (ch) ch.removed.forEach(function (r) { (removedAt[r.before] = removedAt[r.before] || []).push(r.block); });
  function addBlock(b, bi, flags) {
    var st = styleOf(b), lh = Math.round(st.size * 1.45), first = true;
    function row(h, extra) {
      var r = { h: h, bi: bi, b: b, st: st, first: first, added: flags.added, removed: flags.removed };
      for (var k in extra) r[k] = extra[k];
      rows.push(r); first = false;
    }
    if (b.type === 'hr') { row(st.gap * 2 + RULE, { kind: 'hr' }); return; }
    if (b.type === 'img') {
      // Height from the size in the alt text (docx writes WxH) or a 4:3 guess.
      var dm = /^(\d+)x(\d+)$/.exec(b.alt || ''), ar = dm && +dm[1] ? +dm[2] / +dm[1] : 0.75;
      var ih = Math.max(u(60), Math.min(Math.round(w * ar), Math.round(env.h * 0.45)));
      row(ih + st.gap, { kind: 'img', top: st.gap, url: b.url, alt: b.alt });
      return;
    }
    if (b.type === 'code') {
      b.text.split('\n').forEach(function (t, i, all) { row(Math.round(st.size * 1.4) + (i === 0 ? st.gap : 0) + (i === all.length - 1 ? 6 : 0), { kind: 'code', t: t, top: i === 0 ? st.gap : 0 }); });
      return;
    }
    if (b.type === 'table') {
      b.rows.forEach(function (cells, i) { row(u(36) + (i === 0 ? st.gap : 0), { kind: 'trow', cells: cells, head: i === 0, ncol: b.rows[0].length, top: i === 0 ? st.gap : 0 }); });
      return;
    }
    var indent = b.type === 'li' ? u(28) + b.indent * u(24) : b.type === 'quote' ? u(20) : 0;
    var nc = bi >= 0 && cmts[bi] ? cmts[bi] : 0, badge = nc ? u(34) : 0;
    var lines = wrapRuns(ctx, MD.runs(b.text), w - indent - badge, st.size, st.bold);
    lines.forEach(function (segs, i) {
      row(lh + (i === 0 ? st.gap : 0), { kind: 'text', segs: segs, x: x0 + indent, top: i === 0 ? st.gap : 0, lineIdx: i, comments: i === 0 ? nc : 0 });
    });
  }
  bl.forEach(function (b, i) {
    (removedAt[i] || []).forEach(function (rb) { addBlock(rb, -1, { removed: true }); });
    addBlock(b, i, { added: ch && ch.added[i] });
  });
  (removedAt[bl.length] || []).forEach(function (rb) { addBlock(rb, -1, { removed: true }); });
  if (!d.readOnly) rows.push({ h: u(64), kind: 'add', bi: -2 });
  return { rows: rows, blocks: bl, x0: x0, w: w, path: d.path };
}

function paginate(rows, h) {
  var pages = [], cur = [], used = 0;
  rows.forEach(function (r) {
    var rh = r.first || !cur.length ? r.h : r.h;
    if (used + rh > h && cur.length) { pages.push(cur); cur = []; used = 0; }
    cur.push(r); used += rh;
  });
  if (cur.length) pages.push(cur);
  return pages;
}

// ---- drawing ------------------------------------------------------------

// Inline runs on one line, cut with an ellipsis at maxW (table cells).
function drawRunsLine(ctx, text, x, y, maxW, size, bold) {
  var cx = x, rs = MD.runs(text);
  for (var i = 0; i < rs.length; i++) {
    setRunFont(ctx, size, rs[i], bold);
    var t = rs[i].t, tw = ctx.measureText(t).width;
    if (cx + tw > x + maxW) { ctx.fillText(t, cx, y, x + maxW - cx); return; }
    ctx.fillText(t, cx, y);
    cx += tw;
  }
}

function drawRow(ctx, env, r, y, L) {
  var W = env.w, b = r.b;
  if (r.kind === 'add') {
    drawButton(ctx, env, '+ Add', PAD, y + u(8), u(140), u(48), 'add');
    return;
  }
  var top = r.top || 0, hh = r.h - top;
  if (r.added) { ctx.setColor('#E0E0E0'); ctx.fillRect(L.x0 - 4, y + top - 2, W - PAD - L.x0 + 8, hh + 2); }
  if (r.added || r.removed) { ctx.setColor('#000000'); ctx.fillRect(u(4), y + top, u(5), hh); }
  ctx.setColor('#000000');
  if (r.bi >= 0) env.hitZone(0, y, W, r.h, 'blk:' + r.bi);
  if (r.kind === 'hr') { ctx.fillRect(L.x0, y + Math.floor(r.h / 2), L.w, RULE); return; }
  if (r.kind === 'img') {
    var IMG = require('_officeimg');
    IMG.draw(ctx, env, IMG.resolve(env, L.path, r.url), L.x0, y + r.top, L.w, r.h - r.top, /^\d+x\d+$/.test(r.alt || '') ? '' : r.alt);
    if (r.removed) ctx.fillRect(L.x0, y + r.top + (r.h - r.top) / 2, L.w, 2);
    return;
  }
  if (r.kind === 'code') {
    ctx.setColor('#EBEBEB'); ctx.fillRect(L.x0, y + top, L.w, hh); ctx.setColor('#000000');
    ctx.setFont(r.st.size, 'mono');
    ctx.fillText(r.t, L.x0 + 8, y + top + 3, L.w - 16);
    if (r.removed) ctx.fillRect(L.x0 + 8, y + top + Math.round(r.st.size * 0.6), Math.min(L.w - 16, ctx.measureText(r.t).width), 2);
    return;
  }
  if (r.kind === 'trow') {
    var cw = L.w / r.ncol;
    for (var c = 0; c < r.ncol; c++) {
      drawRunsLine(ctx, r.cells[c] || '', L.x0 + c * cw + 6, y + top + (hh - r.st.size) / 2, cw - 12, r.st.size, r.head);
      if (c) ctx.fillRect(L.x0 + c * cw, y + top, 1, hh);
    }
    ctx.fillRect(L.x0, y + r.h - (r.head ? RULE : 1), L.w, r.head ? RULE : 1);
    if (r.removed) ctx.fillRect(L.x0, y + top + hh / 2, L.w, 2);
    return;
  }
  var ty = y + top + 2;
  if (r.lineIdx === 0) {
    ctx.setFont(r.st.size, 'bold');
    if (b.type === 'li') {
      var mx = r.x - u(26);
      if (b.check != null) {
        var bs = r.st.size - 2;
        ctx.setLineWidth(RULE); ctx.strokeRect(mx, ty + 2, bs, bs); ctx.setLineWidth(1);
        if (b.check) ctx.fillRect(mx + 4, ty + 6, bs - 8, bs - 8);
      } else ctx.fillText(b.ordered ? b.n + '.' : '•', mx + (b.ordered ? -4 : 2), ty);
    }
  }
  if (b.type === 'quote') ctx.fillRect(r.x - u(16), y + top, u(4), hh);
  var endX = r.x;
  r.segs.forEach(function (s) {
    setRunFont(ctx, r.st.size, s.run, r.st.bold);
    ctx.fillText(s.t, r.x + s.x, ty);
    var sw = ctx.measureText(s.t).width;
    if (s.run.link) ctx.fillRect(r.x + s.x, ty + r.st.size + 2, sw, 1);
    if (s.run.strike) ctx.fillRect(r.x + s.x, ty + Math.round(r.st.size * 0.55), sw, 2);
    endX = r.x + s.x + sw;
  });
  if (r.removed) ctx.fillRect(r.x, ty + Math.round(r.st.size * 0.55), endX - r.x, 2);
  if (r.comments) {
    // Comment badge at the right margin: a filled tab with the count.
    var bw = u(28), bx = env.w - PAD - bw, bh = r.st.size + u(4);
    ctx.fillRoundRect(bx, ty - u(2), bw, bh, u(4));
    ctx.setColor('#FFFFFF'); ctx.setFont(FONT.small, 'bold');
    var ct = String(r.comments); ctx.fillText(ct, bx + (bw - ctx.measureText(ct).width) / 2, ty + (bh - FONT.small) / 2 - u(2));
    ctx.setColor('#000000');
  }
}

function drawList(ctx, env) {
  ctx.clear('#FFFFFF');
  var y = drawHeader(ctx, env, 'Docs', { actions: [{ label: '+ New', id: 'new' }] });
  var files = (env.fs.readDirStat ? env.fs.readDirStat(DIR) : null) || [];
  files = files.filter(function (f) { return !f.isDir && /\.(md|markdown|txt|docx?)$/i.test(f.name); })
               .sort(function (a, b) { return b.mtime - a.mtime; });
  if (!files.length) {
    drawEmptyState(ctx, env, y + PAD, {
      title: 'No docs yet',
      body: 'Documents are Markdown files in vibe/data/office. Start one here, or ask an agent to write one.',
      action: { label: '+ New doc', id: 'new' }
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
    var head = isWord(f.name) ? '(' + f.name.split('.').pop().toLowerCase() + ', read only)' : env.fs.readHead ? (env.fs.readHead(DIR + '/' + f.name, 200) || '') : '';
    var first = isWord(f.name) ? head : head.split('\n').filter(function (l) { return /\S/.test(l) && !/^#/.test(l); })[0] || '';
    var when = new Date(f.mtime), now = new Date();
    var ds = when.toDateString() === now.toDateString() ? pad2(when.getHours()) + ':' + pad2(when.getMinutes())
           : (when.getMonth() + 1) + '/' + when.getDate();
    ctx.fillText(ds + (first ? '  ·  ' + first.replace(/[*_`#>]/g, '') : ''), PAD, ry + u(42), W - PAD * 2);
    ctx.fillRect(PAD, ry + rowH - 1, W - PAD * 2, 1);
  });
}

function drawFooter(ctx, env, d, s, page, total) {
  var W = env.w, y = env.h - KEY_H, n = changeCount(d);
  ctx.setColor('#000000');
  if (n && d.docx) {
    ctx.fillRect(0, y, W, 4);
    var au = d.docx.rev.authors.join(', ') || 'Someone';
    ctx.setFont(FONT.body, 'bold');
    ctx.fillText(au + ': ' + n + (n === 1 ? ' tracked change' : ' tracked changes'), PAD, y + (KEY_H - FONT.body) / 2, W - PAD * 2 - u(260));
    drawButton(ctx, env, 'Reject', W - PAD - u(240) - GAP, y + u(8), u(120), KEY_H - u(14), 'reject');
    drawButton(ctx, env, 'Accept', W - PAD - u(120), y + u(8), u(120), KEY_H - u(14), 'accept', { filled: true });
    return;
  }
  if (n) {
    ctx.fillRect(0, y, W, 4);
    var by = env.cacheShared && env.cacheShared('office_by');
    var who = by && by.path === d.path && Date.now() - by.ts < 3600000 ? by.by : null;
    ctx.setFont(FONT.body, 'bold');
    var lbl = (who ? who.charAt(0).toUpperCase() + who.slice(1) + ' changed ' : 'Changed outside: ') + n + (n === 1 ? ' block' : ' blocks');
    ctx.fillText(lbl, PAD, y + (KEY_H - FONT.body) / 2, W - PAD * 2 - u(260));
    var kw = u(120);
    if (!d.readOnly) drawButton(ctx, env, 'Undo', W - PAD - kw * 2 - GAP, y + 8, kw, KEY_H - 14, 'undo');
    drawButton(ctx, env, 'Seen', W - PAD - kw, y + 8, kw, KEY_H - 14, 'seen', { filled: true });
    return;
  }
  var ph = uiCompactPagerHeight(env);
  drawPageIndicator(ctx, env, page, total, PAD, env.h - GAP - ph, W - PAD * 2, ph);
}

// Height the footer takes: the change strip, or the shared compact pager.
function footerH(env, d) { return changeCount(d) ? KEY_H : uiCompactPagerHeight(env) + GAP; }

// Comments: one card each (author, date, the passage, the text), paged.
function drawComments(ctx, env, d, s, y) {
  var W = env.w, ph = uiCompactPagerHeight(env), bottom = env.h - GAP - ph - GAP, bl = MD.blocks(d.text);
  var cards = [], cur = [], cy = y + GAP;
  d.docx.comments.forEach(function (c, i) {
    ctx.setFont(FONT.body);
    var body = wrapText(ctx, c.text || '', W - PAD * 2 - u(16));
    var on = c.block >= 0 && bl[c.block] ? String(bl[c.block].text || bl[c.block].src || '').replace(/[*~`#>]/g, '') : '(no text it points at)';
    var h = u(16) + FONT.small + u(8) + FONT.small + u(8) + body.length * (FONT.body + u(6)) + u(12);
    if (cy + h > bottom && cur.length) { cards.push(cur); cur = []; cy = y + GAP; }
    cur.push({ c: c, i: i, h: h, body: body, on: on }); cy += h + GAP;
  });
  if (cur.length) cards.push(cur);
  var page = Math.min(s.cpage || 0, Math.max(0, cards.length - 1));
  cy = y + GAP;
  (cards[page] || []).forEach(function (k) {
    ctx.setColor('#000000'); ctx.setLineWidth(RULE); ctx.strokeRect(PAD, cy, W - PAD * 2, k.h); ctx.setLineWidth(1);
    env.hitZone(PAD, cy, W - PAD * 2, k.h, 'cmt:' + k.i);
    var x = PAD + u(8), ty = cy + u(8);
    ctx.setFont(FONT.small, 'bold'); ctx.fillText((k.c.author || 'Someone') + (k.c.date ? '  ·  ' + k.c.date.slice(0, 10) : ''), x, ty, W - PAD * 2 - u(16));
    ty += FONT.small + u(8);
    ctx.setFont(FONT.small); ctx.fillText('On: ' + k.on, x, ty, W - PAD * 2 - u(16));
    ty += FONT.small + u(8);
    ctx.setFont(FONT.body);
    k.body.forEach(function (l) { ctx.fillText(l, x, ty); ty += FONT.body + u(6); });
    cy += k.h + GAP;
  });
  drawPageIndicator(ctx, env, page, cards.length, PAD, env.h - GAP - ph, W - PAD * 2, ph);
  lastPages[d.path + '#c'] = { total: cards.length };
}

function drawEditor(ctx, env, d, s) {
  // The sheet sits above the soft / overlay keyboard, sized to its lines.
  if (env.showKeyboard) env.showKeyboard('text');   // sets keyboardInset for this frame
  var W = env.w, H = env.h, inset = (env.system && env.system.keyboardInset) || 0;
  var bottom = H - inset, lineH = FONT.body + 8;
  var maxLines = Math.max(2, Math.min(8, Math.floor((bottom - KEY_H - 40 - 90) / lineH)));
  var fh = maxLines * lineH + 16, top = bottom - KEY_H - fh - 48;
  ctx.setColor('#000000'); ctx.fillRect(0, top, W, 4);
  ctx.setColor('#FFFFFF'); ctx.fillRect(0, top + 4, W, bottom - top - 4);
  ctx.setColor('#000000');
  var e = s.edit, bl = e.i >= 0 ? MD.blocks(d.text)[e.i] : null;
  ctx.setFont(FONT.small, 'bold');
  ctx.fillText(bl ? 'EDIT  ·  lines ' + (bl.line0 + 1) + '-' + (bl.line1 + 1) : 'NEW BLOCK', PAD, top + 14);
  inputField(ctx, env, s, 'draft', { id: 'blk', x: PAD, y: top + 40, w: W - PAD * 2, h: fh, focused: true, managed: true,
                                     multiline: true, maxLines: maxLines });
  H = bottom;
  // Ask hands this block to an agent (lib/_askagent.js).
  var keys = bl ? [['Cancel', 'cancel'], ['Ask', 'ask'], ['Delete', 'delete'], ['Save', 'save']] : [['Cancel', 'cancel'], ['Save', 'save']];
  var ky = H - KEY_H + 4, kw = (W - PAD * 2 - GAP * (keys.length - 1)) / keys.length;
  keys.forEach(function (k, i) { drawButton(ctx, env, k[0], PAD + i * (kw + GAP), ky, kw, KEY_H - 12, k[1], { filled: k[1] === 'save' }); });
}

// ---- input --------------------------------------------------------------

function finishEdit(env, d, s, mode) {
  var e = s.edit;
  if (mode !== 'cancel' && d.docx) {
    var DX = require('_docx'), src0 = mode === 'delete' ? '' : String(s.draft || ''), old = e.i >= 0 ? MD.blocks(d.text)[e.i] : null;
    try {
      if (old && old.src.replace(/^\u200B/, '') !== src0) writeDocx(env, d, DX.edit(d.docx.bytes, e.i, src0));
      else if (!old && src0.replace(/\s/g, '')) writeDocx(env, d, DX.insert(d.docx.bytes, d.docx.blocks.length - 1, src0));
    } catch (err) { d.note = String(err && err.message || err); }
    s.edit = null; s.draft = ''; s.focus = null;
    return;
  }
  if (mode !== 'cancel') {
    var bl = e.i >= 0 ? MD.blocks(d.text)[e.i] : null, src = mode === 'delete' ? '' : String(s.draft || '');
    if (bl && bl.src !== src) write(env, d, MD.replace(d.text, bl, src));
    else if (!bl && src.replace(/\s/g, '')) write(env, d, MD.append(d.text, src));
  }
  s.edit = null; s.draft = ''; s.focus = null;
}

function onDocInput(env, d, s) {
  var inp = env.input || {}, hit = inp.hit, key = inp.key;
  var P = lastPages[d.path] || { total: 1 };
  if (s.edit) {
    if (hit === 'cancel' || key === 'Escape') { finishEdit(env, d, s, 'cancel'); return claimed(); }
    if (hit === 'save') { finishEdit(env, d, s, 'save'); return claimed(); }
    if (hit === 'delete') { finishEdit(env, d, s, 'delete'); return claimed(); }
    if (hit === 'ask' && s.edit.i >= 0) {
      var ab = MD.blocks(d.text)[s.edit.i];
      var ref = '"vibe/data/' + d.path + '" ' + (d.docx ? 'block ' + s.edit.i + ' (vibe-data office read lists blocks)' : 'lines ' + (ab.line0 + 1) + '-' + (ab.line1 + 1));
      finishEdit(env, d, s, 'cancel');
      require('_askagent').ask(env, ref);
      return claimed();
    }
    var f = fieldInput(env, s, 'draft', { id: 'blk', focused: true, multiline: true });
    return f.changed ? claimed() : (hit ? claimed(false) : false);
  }
  d.note = null;
  if (hit === 'comments') { s.view = s.view === 'comments' ? null : 'comments'; s.cpage = 0; return claimed(); }
  if (s.view === 'comments') {
    var CP = lastPages[d.path + '#c'] || { total: 1 }, csw = inp.swipe && inp.swipe.active && inp.swipe.dir;
    if (hit === '_page_next' || csw === 'left') { s.cpage = Math.min(CP.total - 1, (s.cpage || 0) + 1); return claimed(); }
    if (hit === '_page_prev' || csw === 'right') { s.cpage = Math.max(0, (s.cpage || 0) - 1); return claimed(); }
    if (hit && hit.indexOf('cmt:') === 0) {
      var cm = d.docx.comments[+hit.slice(4)];
      s.view = null;
      if (cm && cm.block >= 0) { var cb = MD.blocks(d.text)[cm.block]; if (cb) s.gotoLine = cb.line0 + 1; }
      return claimed();
    }
    if (key === 'Escape') { s.view = null; return claimed(); }
    return false;
  }
  if (d.docx && (hit === 'accept' || hit === 'reject')) {
    var DXr = require('_docx');
    writeDocx(env, d, hit === 'accept' ? DXr.accept(d.docx.bytes) : DXr.reject(d.docx.bytes));
    return claimed();
  }
  if (hit === 'saveas') {
    var base = d.path.replace(/\.docx?$/i, ''), to = base + '.md', k = 2;
    while (env.fs.stat(to)) to = base + ' ' + k++ + '.md';
    if (env.fs.write(to, d.text) !== false) { env.back(); env.navigate('app.doc@full()', { path: to }); }
    return claimed();
  }
  if (hit === 'undo' && d.prev != null && !d.readOnly) {
    env.fs.write(d.path, d.prev);
    docs[d.path] = load(env, d.path);
    return claimed();
  }
  if (hit === 'seen') { d.base = d.text; d.changes = null; d.prev = null; return claimed(); }
  if (d.readOnly) {
    if (hit === 'seen' || hit === 'undo') { d.base = d.text; d.changes = null; d.prev = null; return claimed(); }
  } else if (hit === 'add') { s.edit = { i: -1 }; s.draft = ''; s.focus = 'blk'; return claimed(); }
  if (hit && hit.indexOf('blk:') === 0 && !d.readOnly) {
    var i = +hit.slice(4), bl = MD.blocks(d.text)[i];
    if (!bl) return false;
    if (bl.type === 'img') { d.note = 'Pictures are not editable here.'; return claimed(); }
    if (d.docx && d.docx.blocks[i] && d.docx.blocks[i].rev) { d.note = 'This paragraph has tracked changes: Accept or Reject them first.'; return claimed(); }
    s.edit = { i: i }; s.draft = bl.src.replace(/^\u200B/, ''); s.focus = 'blk';
    return claimed();
  }
  var sw = inp.swipe && inp.swipe.active && inp.swipe.dir;
  if (hit === '_page_next' || sw === 'left' || key === 'ArrowRight' || key === 'ArrowDown' || key === ' ') {
    if ((s.page || 0) < P.total - 1) { s.page = (s.page || 0) + 1; return claimed(); }
    return claimed(false);
  }
  if (hit === '_page_prev' || sw === 'right' || key === 'ArrowLeft' || key === 'ArrowUp') {
    if ((s.page || 0) > 0) { s.page--; return claimed(); }
    return claimed(false);
  }
  if (key === 'Enter' && !d.readOnly) { s.edit = { i: -1 }; s.draft = ''; s.focus = 'blk'; return claimed(); }
  return false;
}

function newDoc(env) {
  var names = (env.fs.readDir && env.fs.readDir(DIR)) || [];
  var n = 1;
  while (names.indexOf('Doc ' + n + '.md') >= 0) n++;
  var path = DIR + '/Doc ' + n + '.md';
  env.fs.write(path, '# Doc ' + n + '\n');
  env.navigate('app.doc@full()', { path: path });
}

function publish(env, d, s, pageRows) {
  if (!env.cacheShared) return;
  var lines = pageRows.filter(function (r) { return r.b && r.bi >= 0; });
  var e = s.edit, bl = e && e.i >= 0 ? MD.blocks(d.text)[e.i] : null;
  env.cacheShared('office_state', { app: 'doc', path: d.path, page: (s.page || 0) + 1,
    lines: lines.length ? [lines[0].b.line0 + 1, lines[lines.length - 1].b.line1 + 1] : null,
    editing: e ? (bl ? { lines: [bl.line0 + 1, bl.line1 + 1] } : { new: true }) : null,
    changed: changeCount(d), tracked: d.docx ? d.docx.rev.count : undefined, ts: Date.now() });
}

module.exports = {
  init: function (env) {
    var p = env.params || {}, s = env.state;
    if (!p.path) return;
    s.edit = null; s.focus = null;
    if (p.line) s.gotoLine = +p.line;
  },

  onInput: function (events, env) {
    scale();
    return eachInputEvent(env, events, function (env) {
      var hit = (env.input || {}).hit;
      if (!pathOf(env)) {
        if (hit === 'new') { newDoc(env); return claimed(); }
        if (hit && hit.indexOf('file:') === 0) { env.navigate('app.doc@full()', { path: DIR + '/' + hit.slice(5) }); return claimed(); }
        return false;
      }
      var d = doc(env);
      if (!d) return false;
      return onDocInput(env, d, env.state);
    });
  },

  render: function (ctx, env) {
    scale();
    if (!pathOf(env)) { drawList(ctx, env); return; }
    var s = env.state, d = doc(env), name = pathOf(env).split('/').pop().replace(/\.(md|markdown|txt|docx?)$/i, '');
    ctx.clear('#FFFFFF');
    var nCm = d && d.docx ? d.docx.comments.length : 0;
    var hdrActs = d && d.readOnly && !d.docx && !d.err ? [{ label: 'Save as .md', id: 'saveas', filled: true }]
                : nCm ? [{ label: s.view === 'comments' ? 'Text' : 'Comments ' + nCm, id: 'comments' }] : undefined;
    if (!nCm && s.view === 'comments') s.view = null;
    var y = drawHeader(ctx, env, name, hdrActs ? { actions: hdrActs } : undefined);
    if (!d || d.err) { drawEmptyState(ctx, env, y + PAD, { title: 'Cannot open ' + name, body: d && d.err ? d.err : 'The file is missing.' }); return; }
    if (d.readOnly) {
      ctx.setColor('#E0E0E0'); ctx.fillRect(0, y, env.w, u(56)); ctx.setColor('#000000');
      ctx.setFont(FONT.small, 'bold');
      ctx.fillText(d.docx ? 'Word file: shown read only (its layout does not map to blocks).' : 'Old Word file: read only. Save as .md to edit.', PAD, y + u(8), env.w - PAD * 2);
      ctx.setFont(FONT.small);
      ctx.fillText(d.kept.length ? 'Not shown, kept in the file: ' + d.kept.join(', ') : 'The original is never changed.', PAD, y + u(30), env.w - PAD * 2);
      y += u(56);
    }
    if (d.note) {
      ctx.setColor('#000000'); ctx.fillRect(0, y, env.w, u(40)); ctx.setColor('#FFFFFF');
      ctx.setFont(FONT.small, 'bold'); ctx.fillText(d.note, PAD, y + u(12), env.w - PAD * 2); ctx.setColor('#000000');
      y += u(40);
    }
    if (s.view === 'comments') { drawComments(ctx, env, d, s, y); publish(env, d, s, []); env.timer(2000); return; }
    var L = layoutDoc(ctx, env, d);
    var pages = paginate(L.rows, env.h - footerH(env, d) - y - GAP);
    if (s.gotoLine) {
      for (var pi = 0; pi < pages.length; pi++) if (pages[pi].some(function (r) { return r.b && r.bi >= 0 && r.b.line0 + 1 <= s.gotoLine && r.b.line1 + 1 >= s.gotoLine; })) { s.page = pi; break; }
      s.gotoLine = null;
    }
    // After an outside edit, jump to the first change once.
    if (d.changes && !d.jumped) {
      d.jumped = true;
      for (var pj = 0; pj < pages.length; pj++) if (pages[pj].some(function (r) { return r.added || r.removed; })) { s.page = pj; break; }
    }
    if (!d.changes) d.jumped = false;
    s.page = Math.max(0, Math.min(s.page || 0, pages.length - 1));
    lastPages[d.path] = { total: pages.length };
    var ry = y;
    (pages[s.page] || []).forEach(function (r) { drawRow(ctx, env, r, ry, L); ry += r.h; });
    drawFooter(ctx, env, d, s, s.page, pages.length);
    if (s.edit) drawEditor(ctx, env, d, s);
    publish(env, d, s, pages[s.page] || []);
    // Re-armed every frame (the engine keeps one timer per screen): poll the
    // file's mtime for outside edits. An unchanged frame is not redrawn on e-ink.
    env.timer(2000);
  }
};
