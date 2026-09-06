// Jobs -- everything working in the background (docs/background-jobs.md):
// playback, downloads, agent tabs, a countdown. Reached from Settings, from
// the launcher's Jobs tile, and from the home strip's "+N more" row.
//
// Every job is a block: icon + label, detail line, an optional progress bar
// and a row of actions. Blocks are packed into pages (a section label rides
// with the first block of its kind) so nothing scrolls on e-ink.

var jobs = require('./_jobs.js');

var SECTIONS = [
  { kind: 'media', label: 'MEDIA' },
  { kind: 'download', label: 'DOWNLOADS' },
  { kind: 'agent', label: 'AGENTS' },
  { kind: 'timer', label: 'TIMERS' }
];

// Optional peers, loaded lazily: _player.js is written in parallel and the
// Kindle host has neither; a missing module must not take this screen down.
function optionalModule(name) {
  try { return require(name); } catch (e) { return null; }
}

function jobDetail(j) {
  if (j.kind === 'download' && j.progress != null && j.state !== 'done' && j.state !== 'failed') {
    return Math.round(j.progress * 100) + '%' + (j.detail ? '  ' + j.detail : '');
  }
  return j.detail || '';
}

// Actions per kind and state. ids are 'act:<action>:<jobId>' -- the job id
// itself may hold ':' so onInput splits at the second colon only.
function jobActions(env, j) {
  if (!jobs.isActive(j)) return [{ id: 'dismiss', label: 'Dismiss' }, { id: 'open', label: 'Open' }];
  if (j.kind === 'media') {
    return [
      { id: 'toggle', label: j.state === 'paused' ? 'Resume' : 'Pause', filled: true },
      { id: 'stop', label: 'Stop' },
      { id: 'open', label: 'Open' }
    ];
  }
  if (j.kind === 'download') return [{ id: 'cancel', label: 'Cancel' }, { id: 'open', label: 'Open' }];
  if (j.kind === 'agent') return [{ id: 'open', label: 'Open tab', filled: true }, { id: 'stop', label: 'Stop' }];
  return [{ id: 'open', label: 'Open', filled: true }];
}

function runAction(env, action, j) {
  if (!j) return false;
  if (action === 'open') {
    if (j.owner) env.navigate(j.owner);
    return true;
  }
  if (action === 'dismiss') { jobs.remove(env, j.id); return true; }
  if (j.kind === 'media') {
    var player = optionalModule('./_player.js');
    try {
      if (action === 'toggle' && player && player.toggle) player.toggle(env);
      else if (action === 'stop') {
        if (player && player.stop) player.stop(env);
        else jobs.remove(env, j.id);
      }
    } catch (e) { env.log('jobs: player ' + action + ' failed: ' + e); }
    return true;
  }
  if (j.kind === 'download' && action === 'cancel') {
    var android = optionalModule('./_android.js');
    var items = (j.meta && j.meta.downloads) || [];
    if (android && android.downloadCancel) {
      for (var i = 0; i < items.length; i++) {
        if (items[i].done || items[i].dmId == null) continue;
        try { android.downloadCancel(env, items[i].dmId); } catch (e) { env.log('jobs: cancel ' + items[i].dmId + ': ' + e); }
      }
    }
    jobs.remove(env, j.id);
    return true;
  }
  if (j.kind === 'agent' && action === 'stop') { jobs.remove(env, j.id); return true; }
  return false;
}

// "Keepalive: ON (wake lock)" -- the same rule service.jobs applies.
function keepaliveLine(env) {
  var act = jobs.active(env);
  var foreground = false, wake = false;
  for (var i = 0; i < act.length; i++) {
    if (act[i].kind === 'media' || act[i].kind === 'download' || act[i].kind === 'agent') foreground = true;
    if (act[i].wake) wake = true;
  }
  if (!foreground) return 'Keepalive: off';
  return wake ? 'Keepalive: ON (wake lock)' : 'Keepalive: ON';
}

// Block metrics shared by layout and drawing.
function metrics(ctx, env) {
  ctx.setFont(FONT.body);
  var bodyH = ctx.measureText('Mg').height;
  ctx.setFont(FONT.small);
  var smallH = ctx.measureText('Mg').height;
  ctx.setFont(FONT.section);
  var sectionH = ctx.measureText('Mg').height;
  return {
    bodyH: bodyH, smallH: smallH, sectionH: sectionH,
    barH: 10,
    btnH: uiTouchSize(env, 48),
    sectionBlockH: sectionH + GAP * 2 + RULE,
    // icon+label / detail / [bar] / buttons, with gaps and a bottom rule
    jobBlockH: function(j) {
      var h = GAP + bodyH + GAP + smallH + GAP;
      if (j.progress != null) h += this.barH + GAP;
      h += this.btnH + GAP * 2 + RULE;
      return h;
    }
  };
}

// Flatten the table into blocks and pack them into pages of `areaH`.
function paginate(env, m, all, areaH) {
  var blocks = [];
  for (var si = 0; si < SECTIONS.length; si++) {
    var sec = SECTIONS[si];
    var first = true;
    for (var i = 0; i < all.length; i++) {
      if (all[i].kind !== sec.kind) continue;
      if (first) { blocks.push({ section: sec.label, h: m.sectionBlockH }); first = false; }
      blocks.push({ job: all[i], h: m.jobBlockH(all[i]) });
    }
  }
  var pages = [], cur = [], used = 0;
  for (var b = 0; b < blocks.length; b++) {
    var blk = blocks[b];
    // Keep a section label with its first job when both fit on a fresh page.
    var need = blk.h + (blk.section && blocks[b + 1] ? blocks[b + 1].h : 0);
    if (cur.length && used + (blk.section ? need : blk.h) > areaH) { pages.push(cur); cur = []; used = 0; }
    cur.push(blk);
    used += blk.h;
  }
  if (cur.length) pages.push(cur);
  return pages.length ? pages : [[]];
}

function drawJobBlock(ctx, env, m, j, y) {
  var W = env.w;
  var x = PAD, w = W - PAD * 2;
  y += GAP;
  ctx.setColor('#000000');
  ctx.setFont(FONT.body);
  var icon = jobs.icon(j.kind);
  var iconW = ctx.measureText('(o)').width + GAP;
  ctx.fillText(icon, x, y);
  ctx.fillText(truncateText(ctx, String(j.label || j.kind), w - iconW), x + iconW, y);
  y += m.bodyH + GAP;

  ctx.setFont(FONT.small);
  var stateTxt = j.state === 'done' ? 'Done' : j.state === 'failed' ? 'Failed'
               : j.state === 'paused' ? 'Paused' : j.state === 'waiting' ? 'Waiting' : 'Running';
  var detail = jobDetail(j);
  var sm = ctx.measureText(stateTxt);
  ctx.fillText(stateTxt, x + w - sm.width, y);
  ctx.fillText(truncateText(ctx, detail, w - sm.width - GAP * 2), x + iconW, y);
  y += m.smallH + GAP;

  if (j.progress != null) {
    var p = Math.max(0, Math.min(1, j.progress));
    ctx.fillRect(x, y, w, RULE);
    ctx.fillRect(x, y + m.barH - RULE, w, RULE);
    ctx.fillRect(x, y, RULE, m.barH);
    ctx.fillRect(x + w - RULE, y, RULE, m.barH);
    if (p > 0) ctx.fillRect(x, y, Math.max(RULE, Math.floor(w * p)), m.barH);
    y += m.barH + GAP;
  }

  var acts = jobActions(env, j);
  var btnW = Math.floor((w - GAP * (acts.length - 1)) / acts.length);
  ctx.setFont(FONT.body);
  for (var a = 0; a < acts.length; a++) {
    drawButton(ctx, env, acts[a].label, x + a * (btnW + GAP), y, btnW, m.btnH,
               'act:' + acts[a].id + ':' + j.id, { filled: !!acts[a].filled });
  }
  y += m.btnH + GAP * 2;
  ctx.setColor('#000000');
  ctx.fillRect(x, y, w, RULE);
  return y + RULE;
}

function drawSectionBlock(ctx, env, m, label, y) {
  ctx.setColor('#000000');
  ctx.setFont(FONT.section);
  ctx.fillText(label, PAD, y + GAP);
  y += m.sectionH + GAP * 2;
  ctx.fillRect(PAD, y, env.w - PAD * 2, RULE);
  return y + RULE;
}

module.exports = {
  name: 'app.jobs',
  params: {},

  init(env) {
    initState(env, { page: 0 });
  },

  onInput(events, env) {
    return eachInputEvent(env, events, function() {
      if (handleBack(env)) return true;
      var hit = env.input.hit;
      if (hit && hit.indexOf('act:') === 0) {
        var rest = hit.slice(4);
        var c = rest.indexOf(':');
        if (c > 0) return runAction(env, rest.slice(0, c), jobs.get(env, rest.slice(c + 1)));
        return false;
      }
      var pg = pageListInput(env, { stateKey: 'page' });
      return pg.repaint || pg.handled;
    });
  },

  render(ctx, env) {
    var W = env.w, H = env.h, s = env.state;
    ctx.clear('#FFFFFF');
    ctx.setColor('#000000');

    var y = drawHeader(ctx, env, 'Jobs');
    var all = jobs.list(env);

    // Footer: keepalive line docked above the rounded-corner safe area.
    ctx.setFont(FONT.small);
    var footH = ctx.measureText('Mg').height;
    var footY = H - uiFooterBottomPad(env) - footH;
    centerText(ctx, keepaliveLine(env), footY, W);
    ctx.fillRect(PAD, footY - GAP, W - PAD * 2, RULE);

    if (!all.length) {
      env.cancelTimers();
      drawEmptyState(ctx, env, y, {
        title: 'Nothing running',
        body: 'Music, radio, downloads, agent tabs and a countdown timer show up here while they work in the background.'
      });
      return;
    }

    var m = metrics(ctx, env);
    var pagerH = uiPagerHeight(env);
    var listY = y + GAP;
    var listBottom = footY - GAP * 2 - pagerH;
    var pages = paginate(env, m, all, Math.max(1, listBottom - listY));
    var total = pages.length;
    if (env.cache) env.cache('_pageList:page', { totalPages: total, perPage: 1, wrap: false });
    if (s.page == null || s.page < 0) s.page = 0;
    if (s.page >= total) s.page = total - 1;

    var blocks = pages[s.page];
    var by = listY;
    for (var i = 0; i < blocks.length; i++) {
      if (blocks[i].section) by = drawSectionBlock(ctx, env, m, blocks[i].section, by);
      else by = drawJobBlock(ctx, env, m, blocks[i].job, by);
    }
    if (total > 1) drawPageIndicator(ctx, env, s.page, total, PAD, listBottom, W - PAD * 2, pagerH, {});

    // Positions, countdowns and agent ages move every second.
    if (jobs.active(env).length) env.timer(1000); else env.cancelTimers();
  },

  destroy(env) { env.cancelTimers(); }
};
