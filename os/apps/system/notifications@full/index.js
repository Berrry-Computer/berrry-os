// app.notifications@full -- the shade: other apps' notifications on paper.
//
// Reads the snapshot service.notif keeps in cacheShared (lib/_notif.js); acts
// through the same lib. Four views, all in env.state.view:
//   list   grouped by day, paged; tap a row to open it      (default)
//   open   one notification: messages, other ones from the same app, actions
//   reply  quoted message, a field, quick replies, Send (RemoteInput)
//   (first run / not bound / unavailable are drawn instead of list)
// Design: dev/nui_a..e (data/pick/notif-ui.json), docs/notification-access.md.

var N = require('./_notif.js');

var QUICK = ['On my way', 'Thank you!', 'Call you later'];
var DAY_MS = 86400000;

function compact(env) { return env.h < 640; }

function find(env, key) {
  var all = N.list(env);
  for (var i = 0; i < all.length; i++) if (all[i].key === key) return all[i];
  return null;
}

function replyAction(n) {
  var a = n && n.actions || [];
  for (var i = 0; i < a.length; i++) if (a[i].remoteInput) return a[i];
  return null;
}

// "now", "12m", a clock time today, then a weekday, then a date.
function when(env, t) {
  var now = Date.now(), d = now - t;
  if (d < 60000) return 'now';
  if (d < 3600000) return Math.floor(d / 60000) + 'm';
  var a = new Date(t), b = new Date(now);
  if (a.toDateString() === b.toDateString() || dayOf(t) === 'Yesterday') return formatClockTime(env, a);
  if (d < 6 * DAY_MS) return ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'][a.getDay()];
  return (a.getMonth() + 1) + '/' + a.getDate();
}

function dayOf(t) {
  var a = new Date(t), b = new Date();
  if (a.toDateString() === b.toDateString()) return 'Today';
  b.setDate(b.getDate() - 1);
  if (a.toDateString() === b.toDateString()) return 'Yesterday';
  return 'Earlier';
}

// ---- list paging: section labels + rows, greedily filled per page ----

function geom(env) {
  var c = compact(env);
  // Scales with the fonts beside it (a fixed 40px was a speck at 420 dpi).
  var mark = uiSize(c ? 32 : 40, env, { min: c ? 32 : 40, max: c ? 64 : 88 });
  return {
    c: c, mark: mark, tx: PAD + mark + uiSize(16, env, { min: 16, max: 36 }),
    gap: c ? 10 : 16,
    secH: FONT.label + GAP + 4,
    pagerH: uiCompactPagerHeight(env)
  };
}

// Body lines a row shows (1 or 2), measured with the widget's own ctx so
// onInput (no ctx) pages exactly like render.
function bodyLines(env, g, n) {
  var mc = env._ctx;
  if (!mc) return 2;
  mc.save();
  mc.setFont(FONT.body);
  var k = wrapText(mc, N.bodyText(n), env.w - PAD - g.tx).length;
  mc.restore();
  return Math.max(1, Math.min(2, k));
}

function rowH(env, g, n) {
  return Math.max(g.mark + 4, FONT.small + 6 + FONT.body + 4 + (FONT.body + 6) * bodyLines(env, g, n)) +
         g.gap + 2 + g.gap;
}

function paginate(env, items, top) {
  var g = geom(env);
  var bottom = env.h - g.pagerH - GAP;
  var pages = [], cur = [], y = top, day = null;
  for (var i = 0; i < items.length; i++) {
    var d = dayOf(items[i].when);
    var h = rowH(env, g, items[i]);
    var need = h + (d !== day ? g.secH : 0);
    if (cur.length && y + need > bottom) { pages.push(cur); cur = []; y = top; day = null; }
    if (d !== day) { cur.push({ sec: d }); y += g.secH; day = d; }
    cur.push({ n: items[i], h: h });
    y += h;
  }
  if (cur.length) pages.push(cur);
  return pages;
}

// Header height without drawing (onInput needs the page count).
function listTop(env) { return uiHeaderHeight(env, null) + (compact(env) ? 4 : 12); }

function pageCount(env) {
  return Math.max(1, paginate(env, N.list(env), listTop(env)).length);
}

// ---- drawing pieces ----

function mark(ctx, ch, x, y, s) {
  ctx.setColor(THEME.ink);
  ctx.setLineWidth(2); ctx.strokeRect(x, y, s, s); ctx.setLineWidth(1);
  ctx.setFont(Math.round(s * 0.55), 'bold');
  var tw = ctx.measureText(ch).width;
  ctx.fillText(ch, x + (s - tw) / 2, midTextY(ctx, y, s));
}

function para(ctx, text, x, y, w, size, lead, maxLines) {
  ctx.setFont(size);
  var lines = wrapText(ctx, String(text || ''), w);
  if (maxLines && lines.length > maxLines) {
    lines = lines.slice(0, maxLines);
    lines[maxLines - 1] = truncateText(ctx, lines[maxLines - 1] + ' …', w);
  }
  for (var i = 0; i < lines.length; i++) { ctx.fillText(lines[i], x, y); y += size + lead; }
  return y;
}

function initial(n) { return String(n.app || n.pkg || '?').charAt(0).toUpperCase(); }

function drawRow(ctx, env, g, n, y, h) {
  var tw = env.w - PAD - g.tx;
  mark(ctx, initial(n), PAD, y + 2, g.mark);
  ctx.setColor(THEME.ink);
  ctx.setFont(FONT.small);
  var t = when(env, n.when);
  var tW = ctx.measureText(t).width;
  ctx.fillText(t, env.w - PAD - tW, y);
  ctx.fillText(truncateText(ctx, n.app || n.pkg, tw - tW - GAP), g.tx, y);
  var ly = y + FONT.small + 6;
  ctx.setFont(FONT.body, 'bold');
  var head = truncateText(ctx, N.headline(n), tw);
  ctx.fillText(head, g.tx, ly);
  var msgs = n.messages && n.messages.length;
  if (msgs > 1) {
    var hw = ctx.measureText(head).width;
    ctx.setFont(FONT.small);
    ctx.fillText(msgs + ' messages', g.tx + hw + 10, ly + 2);
  }
  ly += FONT.body + 4;
  ctx.setFont(FONT.body);
  para(ctx, N.bodyText(n), g.tx, ly, tw, FONT.body, 6, 2);
  var ry = y + h - g.gap - 2;
  ctx.fillRect(g.tx, ry, tw, 2);
  env.hitZone(0, y - 4, env.w, h, 'n:' + n.key);
}

function drawList(ctx, env, s) {
  var items = N.list(env);
  var y = drawHeader(ctx, env, 'Notifications',
                     items.some(function (n) { return n.clearable; })
                       ? { actions: [{ label: 'Clear all', id: 'clear_all' }] } : null);
  if (!items.length) {
    drawEmptyState(ctx, env, y, { title: 'All clear',
      body: 'New notifications from your apps land here.' });
    return;
  }
  var g = geom(env);
  var top = listTop(env);
  var pages = paginate(env, items, top);
  var page = Math.max(0, Math.min(s.page || 0, pages.length - 1));
  s.page = page;
  y = top;
  var list = pages[page];
  for (var i = 0; i < list.length; i++) {
    if (list[i].sec) {
      var count = list[i].sec === 'Today' && page === 0
        ? String(items.filter(function (n) { return dayOf(n.when) === 'Today'; }).length) : null;
      y = sectionLabel(ctx, env, list[i].sec, y, count ? { right: count } : null) + 4;
      continue;
    }
    drawRow(ctx, env, g, list[i].n, y, list[i].h);
    y += list[i].h;
  }
  if (pages.length > 1) {
    drawPageIndicator(ctx, env, page, pages.length, PAD, env.h - g.pagerH, env.w - PAD * 2, g.pagerH);
  }
}

// Buttons for one notification: primary first (Reply, or Open), then the
// app's own plain actions, Open <app>, Dismiss. At most four, two per row.
function buttons(n) {
  var out = [], ra = replyAction(n);
  if (ra) out.push({ label: 'Reply', id: 'reply', filled: true });
  else if (n.canOpen) out.push({ label: 'Open', id: 'openapp', filled: true });
  var acts = n.actions || [];
  for (var i = 0; i < acts.length && out.length < 3; i++) {
    if (!acts[i].remoteInput && acts[i].label) out.push({ label: acts[i].label, id: 'act:' + acts[i].idx });
  }
  if (ra && n.canOpen && out.length < 4) out.push({ label: 'Open ' + (n.app || 'app'), id: 'openapp' });
  if (n.clearable && out.length < 4) out.push({ label: 'Dismiss', id: 'dismiss' });
  return out;
}

function drawOpen(ctx, env, s, n) {
  var c = compact(env), W = env.w - PAD * 2;
  var y = drawHeader(ctx, env, n.app || 'Notification') + (c ? 6 : 16);
  var ms = c ? 40 : 52;
  mark(ctx, initial(n), PAD, y, ms);
  ctx.setColor(THEME.ink);
  ctx.setFont(FONT.heading, 'bold');
  ctx.fillText(truncateText(ctx, N.headline(n), W - ms - 16), PAD + ms + 16, y - 2);
  ctx.setFont(FONT.small);
  var msgs = n.messages || [];
  ctx.fillText((msgs.length > 1 ? msgs.length + ' messages · ' : '') + when(env, n.when),
               PAD + ms + 16, y + FONT.heading + 4);
  y += ms + (c ? 14 : 24);

  var bs = buttons(n);
  var bh = c ? 48 : 56, rows = Math.ceil(bs.length / 2);
  var btnTop = env.h - (c ? GAP : PAD) - rows * bh - (rows - 1) * GAP;

  // The body: messages with times in the margin, or the text
  var size = c ? FONT.body : FONT.title;
  if (msgs.length) {
    ctx.setFont(FONT.small);
    var col = ctx.measureText('00:00 PM').width + 12;
    for (var i = Math.max(0, msgs.length - 6); i < msgs.length; i++) {
      if (y + size > btnTop - 16) break;
      ctx.setFont(FONT.small);
      var t = msgs[i].t ? formatClockTime(env, new Date(msgs[i].t)) : '';
      ctx.fillText(t, PAD, y + 3);
      var lines = Math.max(1, Math.floor((btnTop - 16 - y) / (size + 10)));
      y = para(ctx, msgs[i].text, PAD + col, y, W - col, size, 10, Math.min(3, lines)) + (c ? 4 : 10);
    }
  } else {
    var body = n.big || n.text || (n.lines || []).join('\n') || n.sub || '';
    var room = Math.max(1, Math.floor((btnTop - 16 - y) / (size + 10)));
    y = para(ctx, body, PAD, y, W, size, 10, room);
  }

  // Also waiting from the same app, if there is room above the buttons
  var also = N.list(env).filter(function (o) { return o.pkg === n.pkg && o.key !== n.key; }).slice(0, 2);
  var need = FONT.label + GAP + 4 + also.length * (FONT.body + 14);
  if (also.length && y + (c ? 12 : 24) + need < btnTop - 12) {
    var ay = btnTop - 12 - need;
    ay = sectionLabel(ctx, env, 'Also from ' + (n.app || 'this app'), ay) + 4;
    for (var a = 0; a < also.length; a++) {
      ctx.setFont(FONT.body, 'bold');
      var h = truncateText(ctx, N.headline(also[a]), W * 0.4);
      ctx.fillText(h, PAD, ay);
      var hw = ctx.measureText(h).width;
      ctx.setFont(FONT.body);
      ctx.fillText(truncateText(ctx, N.bodyText(also[a]), W - hw - 12), PAD + hw + 12, ay);
      env.hitZone(0, ay - 7, env.w, FONT.body + 14, 'n:' + also[a].key);
      ay += FONT.body + 14;
    }
  }

  var bw = (W - GAP) / 2;
  for (var b = 0; b < bs.length; b++) {
    var bx = PAD + (b % 2) * (bw + GAP), by = btnTop + Math.floor(b / 2) * (bh + GAP);
    var wide = b === bs.length - 1 && bs.length % 2 === 1;
    drawButton(ctx, env, bs[b].label, bx, by, wide ? W : bw, bh, bs[b].id,
               { filled: !!bs[b].filled, size: FONT.body });
  }
}

function drawReply(ctx, env, s, n) {
  var c = compact(env), W = env.w - PAD * 2;
  var y = drawHeader(ctx, env, 'Reply to ' + N.headline(n)) + (c ? 6 : 16);

  // The message being answered, quoted with a margin bar
  var msgs = n.messages || [];
  var last = msgs.length ? msgs[msgs.length - 1] : null;
  var qy = y;
  ctx.setColor(THEME.ink);
  ctx.setFont(FONT.small);
  ctx.fillText(N.headline(n) + ' · ' + when(env, last && last.t || n.when), PAD + 18, y);
  y += FONT.small + 8;
  y = para(ctx, last ? last.text : N.bodyText(n), PAD + 18, y, W - 18, FONT.body, 8, 3);
  ctx.fillRect(PAD, qy, 4, y - qy - 8);
  y += c ? 12 : 24;

  var fh = c ? 88 : 120;
  ctx.setFont(FONT.body);
  inputField(ctx, env, s, 'draft', { id: 'draft', managed: true, focused: true,
    x: PAD, y: y, w: W, h: fh, multiline: true, prose: true, maxLines: 4, placeholder: 'Write a reply' });
  y += fh + 12;

  var bh = c ? 48 : 56, bw = 150;
  ctx.setColor(THEME.ink);
  ctx.setFont(FONT.small);
  ctx.fillText(truncateText(ctx, 'Sent with ' + (n.app || 'the app') + '’s reply', W - bw - GAP),
               PAD, y + (bh - FONT.small) / 2);
  drawButton(ctx, env, 'Send', env.w - PAD - bw, y, bw, bh, 'send', { filled: true, size: FONT.body });
  y += bh + (c ? 16 : 32);

  var qh = c ? 44 : 52;
  if (y + FONT.label + GAP + 4 + qh > env.h - GAP - ((env.system && env.system.keyboardInset) || 0)) return;
  y = sectionLabel(ctx, env, 'Quick replies', y) + 4;
  var qx = PAD;
  for (var i = 0; i < QUICK.length; i++) {
    ctx.setFont(FONT.body);
    var qw = ctx.measureText(QUICK[i]).width + 32;
    if (qx + qw > env.w - PAD) { qx = PAD; y += qh + GAP; }
    if (y + qh > env.h - GAP) break;
    drawButton(ctx, env, QUICK[i], qx, y, qw, qh, 'q:' + i, { size: FONT.body });
    qx += qw + GAP;
  }
}

// First run: a small pile of paper slips, one sentence, one button.
function drawFirstRun(ctx, env, bound) {
  var c = compact(env), W = env.w - PAD * 2, cx = env.w / 2;
  var top = drawHeader(ctx, env, 'Notifications');
  var sw = c ? 150 : 200, sh = c ? 46 : 60, step = c ? 12 : 16, artH = sh + step * 2;
  var title = bound ? 'Connecting…' : 'Your notifications, on paper';
  var body = bound
    ? 'Access is on. Android is still connecting Berrry; this usually takes a moment.'
    : 'Berrry lists what your apps post, so you can read, answer or clear it here. Nothing leaves the phone.';
  ctx.setFont(FONT.heading, 'bold');
  var tl = wrapText(ctx, title, W - PAD * 2);
  ctx.setFont(FONT.body);
  var bl = wrapText(ctx, body, W - PAD * 2);
  var bh = uiTouchSize(env, c ? 52 : 60, { min: c ? 52 : 56, max: 104 });
  var hintH = (ctx.setFont(FONT.small), ctx.measureText('Mg').height);
  var blockH = artH + (c ? 18 : 32) + tl.length * (FONT.heading + 6) + 10 +
               bl.length * (FONT.body + 8) + (bound ? 0 : (c ? 16 : 28) + bh + 14 + hintH);
  var y = top + Math.max(c ? 10 : 20, (env.h - top - blockH) / 2);

  for (var i = 2; i >= 0; i--) {
    var x = cx - sw / 2 + (i - 1) * step, yy = y + (2 - i) * step;
    ctx.setColor(THEME.bg); ctx.fillRect(x, yy, sw, sh);
    ctx.setColor(THEME.ink); ctx.setLineWidth(2); ctx.strokeRect(x, yy, sw, sh); ctx.setLineWidth(1);
    if (i === 0) {
      ctx.fillRect(x + 14, yy + sh * 0.32, sw * 0.45, 4);
      ctx.fillRect(x + 14, yy + sh * 0.58, sw * 0.7, 3);
    }
  }
  y += artH + (c ? 18 : 32);
  ctx.setFont(FONT.heading, 'bold');
  for (var t = 0; t < tl.length; t++) { centerText(ctx, tl[t], y, env.w); y += FONT.heading + 6; }
  y += 10;
  ctx.setFont(FONT.body);
  for (var b = 0; b < bl.length; b++) { centerText(ctx, bl[b], y, env.w); y += FONT.body + 8; }
  if (bound) return;
  y += c ? 16 : 28;
  ctx.setFont(FONT.body);
  var bw = Math.min(W, Math.max(buttonWidth(ctx, 'Turn on access') + PAD * 2, uiTouchSize(env, 300, { min: 220, max: 600 })));
  drawButton(ctx, env, 'Turn on access', cx - bw / 2, y, bw, bh, 'enable', { filled: true, size: FONT.body });
  y += bh + 14;
  ctx.setFont(FONT.small);
  centerText(ctx, 'Settings › Notification access › Berrry', y, env.w);
}

// ---- input ----

function pageStep(env, input) {
  var dr = input.drag;
  if (input.swipe && input.swipe.active) {
    if (input.swipe.dir === 'left') return 1;
    if (input.swipe.dir === 'right') return -1;
  } else if (dr && dr.ended) {
    var dx = (dr.x || 0) - (dr.startX || 0), dy = (dr.y || 0) - (dr.startY || 0);
    if (Math.abs(dx) >= Math.max(72, Math.round(env.w * 0.16)) && Math.abs(dx) > Math.abs(dy) * 1.15) {
      return dx < 0 ? 1 : -1;
    }
  }
  var k = input.key;
  if (k === 'ArrowRight' || k === 'ArrowDown') return 1;
  if (k === 'ArrowLeft' || k === 'ArrowUp') return -1;
  if (input.hit === '_page_next') return 1;
  if (input.hit === '_page_prev') return -1;
  return 0;
}

function send(env, s, n) {
  var ra = replyAction(n), text = String(s.draft || '').trim();
  if (!ra || !text) return false;
  var ok = N.reply(env, n.key, ra.idx, text);
  s.flash = ok ? 'Sent to ' + N.headline(n) : 'Could not send';
  s.flashAt = Date.now();
  if (ok) { viewSlide(env, -1); s.draft = ''; s.view = 'list'; s.key = null; }
  return true;
}

module.exports = {
  init: function (env) {
    initState(env, { view: 'list', page: 0, key: null, draft: '' });
    if (N.available(env)) N.refresh(env, true);
  },

  onInput: function (events, env) {
    return eachInputEvent(env, events, function (env) {
      var s = env.state, input = env.input || {}, hit = input.hit;
      var n = s.key ? find(env, s.key) : null;
      if (s.view !== 'list' && !n) { s.view = 'list'; s.key = null; }

      if (handleBack(env)) {
        if (s.view === 'reply') { viewSlide(env, -1); s.view = 'open'; return claimed(); }
        if (s.view === 'open') { viewSlide(env, -1); s.view = 'list'; s.key = null; return claimed(); }
        return true;
      }
      if (hit === 'enable') { N.requestEnable(env); return true; }

      if (s.view === 'reply') {
        if (hit && hit.indexOf('q:') === 0) { s.draft = QUICK[+hit.slice(2)] || ''; return true; }
        if (hit === 'send') return send(env, s, n);
        var f = fieldInput(env, s, 'draft', { id: 'draft', focused: true, multiline: true, prose: true });
        if (f.submitted) return send(env, s, n);
        return f;
      }

      if (hit && hit.indexOf('n:') === 0) {
        viewSlide(env, 1); s.key = hit.slice(2); s.view = 'open'; return true;
      }

      if (s.view === 'open') {
        if (hit === 'reply') { viewSlide(env, 1); s.view = 'reply'; return true; }
        if (hit === 'openapp') { N.open(env, n.key); return true; }
        if (hit === 'dismiss') { N.cancel(env, n.key); viewSlide(env, -1); s.view = 'list'; s.key = null; return true; }
        if (hit && hit.indexOf('act:') === 0) { N.action(env, n.key, +hit.slice(4)); return true; }
        return false;
      }

      if (hit === 'clear_all') { N.cancelAll(env); s.page = 0; return true; }
      var step = pageStep(env, input);
      if (step && !gestureSpent(env)) {
        if (input.drag || input.swipe) spendGesture(env);
        var before = s.page || 0;
        s.page = Math.max(0, Math.min(pageCount(env) - 1, before + step));
        return { handled: true, repaint: s.page !== before };
      }
      return false;
    });
  },

  render: function (ctx, env) {
    ctx.clear(THEME.bg);
    ctx.setColor(THEME.ink);
    var s = env.state;
    if (!N.available(env)) {
      drawUnavailable(ctx, env, 'Notifications',
                      'Reading notifications needs the Android app with notification access.');
      return;
    }
    N.refresh(env);   // cheap when nothing moved; catches a grant made in Settings
    var st = N.status(env);
    if (!st.connected) {
      drawFirstRun(ctx, env, st.granted);
      env.timer(2000);   // notice the grant / the bind as soon as it lands
      return;
    }
    env.cancelTimers();
    var n = s.key ? find(env, s.key) : null;
    if (s.view === 'reply' && n) drawReply(ctx, env, s, n);
    else if (s.view === 'open' && n) drawOpen(ctx, env, s, n);
    else drawList(ctx, env, s);

    if (s.flash && Date.now() - (s.flashAt || 0) < 4000 && s.view === 'list') {
      ctx.setFont(FONT.small);
      var fw = ctx.measureText(s.flash).width + 24, fh = FONT.small + 16;
      var fx = (env.w - fw) / 2, fy = env.h - uiCompactPagerHeight(env) - fh - GAP;
      ctx.setColor(THEME.ink); ctx.fillRect(fx, fy, fw, fh);
      ctx.setColor(THEME.bg); ctx.fillText(s.flash, fx + 12, fy + 8);
      ctx.setColor(THEME.ink);
    }
  }
};
