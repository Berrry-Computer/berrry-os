// app.openin@full -- "Open in Berrry": what to do with something another app
// handed over. Shows the pending inbox entries (lib/_inbox.js) and offers:
//
//   New <agent> session   start Claude / Codex / ... with the item paths in
//                         the prompt (lib/_agents.js handoff -> terminal)
//   Attach to a session   pick a recent session (the merged list app.claude
//                         shows); resume it with the same prompt, or, when
//                         it is live in a terminal tab, paste the prompt
//                         there (terminal teleports by provider:id)
//   Save to Files         copy the files into Documents/Shared (iOS) or
//                         the shared Documents folder
//   Dismiss
//
// Host-agnostic JS over env.fs. Producers:
//   iOS      hosts/ios/OpenIn.m: a document opened in Berrry (openURL, also
//            open-in-place) and the share extension (hosts/ios/ShareExtension)
//            write inbox/<id>/manifest.json, then berrry://app.openin@full.
//   Android  hosts/android/java/com/vibe/os/InboxIntake.java, from
//            VibeNativeActivity.onCreate / onNewIntent for ACTION_SEND /
//            ACTION_SEND_MULTIPLE / ACTION_VIEW: navigates here at once and
//            copies each EXTRA_STREAM / getData() stream into
//            vibe/data/inbox/<id>/ with the same manifest (the screen says
//            "Receiving" until it lands).
//   Kindle   no other apps; the `openIn` capability is absent there.

var AGENTS = require('_agents');
var Inbox = require('_inbox');
var Sessions = require('../claude@full/index.js');

function uuid() {
  return 'xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx'.replace(/[xy]/g, function(c) {
    var r = Math.random() * 16 | 0;
    return (c === 'x' ? r : (r & 0x3 | 0x8)).toString(16);
  });
}

function supported(env) {
  return !env.capabilities || !!env.capabilities.openIn || !!env.inbox;
}

// What the screen is about: every pending entry, flattened. Cached for the
// frame pair (onInput rebuilds it the same way).
function pendingNow(env) {
  var entries = Inbox.pending(env);
  var items = [];
  entries.forEach(function(e) { e.items.forEach(function(it) { items.push(it); }); });
  return { entries: entries, items: items, ids: entries.map(function(e) { return e.id; }) };
}

// A path cut from the left: the file name is the part worth reading.
function tailText(ctx, text, maxW) {
  if (ctx.measureText(text).width <= maxW) return text;
  var lo = 0, hi = text.length;
  while (lo < hi) {
    var mid = (lo + hi) >> 1;
    if (ctx.measureText('…' + text.slice(mid)).width <= maxW) hi = mid; else lo = mid + 1;
  }
  return '…' + text.slice(lo);
}

function itemLabel(it) {
  if (it.kind === 'url') return it.title || it.url;
  if (it.kind === 'text') return '"' + String(it.text || '').replace(/\s+/g, ' ').slice(0, 80) + '"';
  return it.name || (it.abs || '').split('/').pop();
}

// Where "Save to Files" puts things: what the Files app shows as Berrry's
// folder on iOS (Documents), the shared Documents on Android.
function sharedDir(env) {
  var base = env.documents ? env.documents.directory() : '/sdcard/Documents';
  return base + '/Shared';
}

function saveToFiles(env, items) {
  var dir = sharedDir(env), n = 0;
  items.forEach(function(it) {
    if (!it.abs || it.inPlace) return;      // an in-place original already lives in Files
    var bytes = env.fs.readBytes(it.abs);
    if (!bytes) return;
    var name = (it.name || it.abs.split('/').pop()).replace(/[\/\0]/g, '_');
    var target = dir + '/' + name;
    for (var k = 2; env.fs.stat(target) && k < 100; k++) target = dir + '/' + name.replace(/(\.[^.]*)?$/, ' ' + k + '$1');
    if (env.fs.writeBytes(target, bytes)) n++;
  });
  return { dir: dir, count: n };
}

function startAgent(env, s, provider, sessionId, items, ids) {
  var resume = !!sessionId;
  var id = sessionId || (provider === 'claude' ? uuid() : '');
  AGENTS.handoff(env, {
    provider: provider,
    action: resume ? 'resume' : 'new',
    sessionId: id,
    prompt: Inbox.prompt(env, items),
    cwd: AGENTS.agentCwd(env, provider)
  });
  Inbox.setStatus(env, ids, 'agent');
  s.view = 'main';
  env.navigate('app.terminal@full()');
}

function liveMap(env) {
  var map = env.cacheShared('sessionTabs') || {}, live = {};
  for (var k in map) if (typeof map[k] === 'number' && env.termAlive && env.termAlive(map[k])) live[k] = true;
  return live;
}

module.exports = {
  name: 'app.openin',
  params: {},

  init(env) {
    initState(env, { view: 'main', page: 0, note: '' });
    env.state.view = 'main';
    env.state.note = '';
    Inbox.collect(env);
  },

  onInput(events, env) {
    var s = env.state;
    return eachInputEvent(env, events, function(env) {
      var input = env.input || {};
      var hit = input.hit;
      if (s.view === 'attach' && (hit === 'back_btn' || input.key === 'Escape')) {
        s.view = 'main';
        return claimed();
      }
      if (handleBack(env)) return true;
      if (!supported(env)) return false;
      var p = pendingNow(env);
      if (!hit) {
        if (s.view === 'attach' && (input.key === 'ArrowDown' || input.key === 'ArrowUp')) {
          s.page = Math.max(0, (s.page || 0) + (input.key === 'ArrowDown' ? 1 : -1));
          return true;
        }
        return false;
      }
      if (hit.indexOf('new:') === 0 && p.items.length) { startAgent(env, s, hit.slice(4), '', p.items, p.ids); return true; }
      if (hit === 'attach') { s.view = 'attach'; s.page = 0; return true; }
      if (hit === 'save' && p.items.length) {
        var r = saveToFiles(env, p.items);
        Inbox.setStatus(env, p.ids, 'saved');
        s.note = r.count ? 'Saved ' + r.count + ' to ' + r.dir.split('/').slice(-2).join('/') : 'Nothing to copy';
        return true;
      }
      if (hit === 'dismiss') { Inbox.setStatus(env, p.ids, 'dismissed'); s.note = ''; env.back(); return true; }
      if (hit === 'pg_prev') { s.page = Math.max(0, (s.page || 0) - 1); return true; }
      if (hit === 'pg_next') { s.page = (s.page || 0) + 1; return true; }
      if (hit.indexOf('sess:') === 0 && p.items.length) {
        var key = hit.slice(5), ci = key.indexOf(':');
        startAgent(env, s, key.slice(0, ci), key.slice(ci + 1), p.items, p.ids);
        return true;
      }
      return false;
    });
  },

  render(ctx, env) {
    if (!supported(env)) {
      drawUnavailable(ctx, env, 'Open in Berrry', 'Nothing can hand files to Berrry on this device.', 'Not on this device');
      return;
    }
    ctx.clear(THEME.bg);
    ctx.setColor(THEME.ink);
    if (env.state.view === 'attach') { renderAttach(ctx, env); return; }
    renderMain(ctx, env);
  },

  destroy(env) { env.cancelTimers(); }
};

function renderMain(ctx, env) {
  var s = env.state, W = env.w, H = env.h;
  var y = drawHeader(ctx, env, 'Open in Berrry');
  var p = pendingNow(env);
  if (!p.items.length && Inbox.receiving(env)) {
    // Android copies a share in the background: look again shortly.
    drawEmptyState(ctx, env, y + PAD, { title: 'Receiving…', body: 'Copying what was shared into Berrry.' });
    env.timeout(500);
    return;
  }
  if (!p.items.length) {
    drawEmptyState(ctx, env, y + PAD, {
      title: s.note || 'Nothing shared yet',
      body: 'Share a file, photo or link to Berrry from another app (or "Open in Berrry" in Files), then choose an agent for it here.'
    });
    return;
  }

  // What arrived: up to 5 lines, then "+N more".
  ctx.setFont(FONT.small);
  ctx.fillText(p.items.length === 1 ? '1 item' : p.items.length + ' items', PAD, y);
  y += FONT.small + GAP;
  ctx.setFont(FONT.body);
  var shown = Math.min(p.items.length, 5);
  for (var i = 0; i < shown; i++) {
    ctx.fillText(truncateText(ctx, itemLabel(p.items[i]), W - PAD * 2), PAD, y);
    y += FONT.body + GAP;
    if (p.items[i].abs) {
      ctx.setFont(FONT.small);
      ctx.fillText(tailText(ctx, Inbox.agentPath(env, p.items[i].abs), W - PAD * 2), PAD, y);
      ctx.setFont(FONT.body);
      y += FONT.small + GAP;
    }
  }
  if (p.items.length > shown) {
    ctx.setFont(FONT.small);
    ctx.fillText('+' + (p.items.length - shown) + ' more', PAD, y);
    y += FONT.small + GAP;
  }
  y += GAP;
  ctx.fillRect(PAD, y, W - PAD * 2, RULE);
  y += RULE + GAP * 2;

  var bh = uiTouchSize(env, 60, { min: 56, max: 84 });
  var bw = W - PAD * 2;
  var provs = AGENTS.launchable ? AGENTS.launchable(env) : ['claude'];
  for (var pi = 0; pi < provs.length && y + bh < H - PAD; pi++) {
    drawButton(ctx, env, 'New ' + AGENTS.label(provs[pi]) + ' session', PAD, y, bw, bh, 'new:' + provs[pi], { filled: pi === 0 });
    y += bh + GAP;
  }
  if (y + bh < H - PAD) { drawButton(ctx, env, 'Attach to a session...', PAD, y, bw, bh, 'attach'); y += bh + GAP; }
  var half = (bw - GAP) / 2;
  if (y + bh < H - PAD) {
    drawButton(ctx, env, 'Save to Files', PAD, y, half, bh, 'save');
    drawButton(ctx, env, 'Dismiss', PAD + half + GAP, y, half, bh, 'dismiss', { ghost: true });
    y += bh + GAP;
  }
  if (s.note) {
    ctx.setFont(FONT.small);
    ctx.fillText(truncateText(ctx, s.note, bw), PAD, y);
  }
}

function renderAttach(ctx, env) {
  var s = env.state, W = env.w, H = env.h;
  var y = drawHeader(ctx, env, 'Attach to');
  var sessions = Sessions._sessions(env);
  var live = liveMap(env);
  if (!sessions.length) {
    drawEmptyState(ctx, env, y + PAD, { title: 'No sessions yet', body: 'Start a new session instead.' });
    return;
  }
  var rowH = uiTouchSize(env, 64, { min: 60, max: 96 });
  var pagerH = uiTouchSize(env, 56, { min: 52, max: 80 });
  var per = Math.max(1, Math.floor((H - y - pagerH - PAD) / rowH));
  var pages = Math.max(1, Math.ceil(sessions.length / per));
  if (s.page >= pages) s.page = pages - 1;
  var start = (s.page || 0) * per;
  for (var i = start; i < Math.min(sessions.length, start + per); i++) {
    var it = sessions[i];
    var key = it.provider + ':' + it.id;
    env.hitZone(0, y, W, rowH, 'sess:' + key);
    ctx.setFont(FONT.body);
    ctx.fillText(truncateText(ctx, it.title || it.id, W - PAD * 2), PAD, y + GAP);
    ctx.setFont(FONT.small);
    var meta = AGENTS.label(it.provider) + (live[key] ? '  - live in a tab' : '') +
      (it.mtime ? '  - ' + formatWhen(env, it.mtime) : '');
    ctx.fillText(truncateText(ctx, meta, W - PAD * 2), PAD, y + GAP + FONT.body + 4);
    y += rowH;
    ctx.fillRect(PAD, y - RULE, W - PAD * 2, RULE);
  }
  var py = H - pagerH - PAD / 2;
  var pw = uiTouchSize(env, 96, { min: 90, max: 140 });
  ctx.setFont(FONT.body);
  if (s.page > 0) drawButton(ctx, env, 'Prev', PAD, py, pw, pagerH, 'pg_prev');
  if (s.page < pages - 1) drawButton(ctx, env, 'Next', W - PAD - pw, py, pw, pagerH, 'pg_next');
  ctx.setFont(FONT.small);
  centerText(ctx, (s.page + 1) + ' / ' + pages, py + Math.floor((pagerH - FONT.small) / 2), W);
}
