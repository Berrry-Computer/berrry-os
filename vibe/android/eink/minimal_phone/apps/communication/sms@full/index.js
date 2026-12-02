var smsProvider = require('./sms');
var contactsProvider = require('./contacts');

var _threads = null;
var _threadsSig = '';  // what the list rows show, from each load: page version
var _loading = false;
var _loadError = null;
var _dirty = false;
var _lastListPoll = 0;
var LIST_POLL_MS = 5000;     // poll fallback when no live observer
var IDLE_TIMER_MS = 20000;   // safety wake when the observer is driving

// Live ContentObserver state (see widgets/view/sms_convo for the same pattern).
var _obsHandle = -1;
var _obsActive = false;
var _useObserver = false;

// Default-SMS-app state. null = unknown; re-checked on a slow cadence while not
// default (the rare transitional state), so the banner clears once the user
// grants the role. Stops checking once true.
var _isDefault = null;
var _lastDefChk = 0;

// Everything here reads the host SMS store through data/providers/sms (Android:
// the SMS content provider). Without it there is nothing to load, and the
// "Loading messages..." screen would sit there forever.
function smsAvailable(env) {
  return smsProvider.available(env);
}

// iOS gives apps no message store, only the system compose sheet: the user
// writes here, reviews in Messages and sends from there. A host that has the
// sheet but cannot send right now (no iMessage, the simulator) still gets this
// screen, with a note in place of a working Send -- never "Needs Android".
function composeOnly(env) {
  return smsProvider.composeHost(env);
}

var COMPOSE_FIELDS = {
  to: { key: 'composeTo', mode: 'email' },
  body: { key: 'composeBody', multiline: true, mode: 'prose' }
};

function composeInput(env) {
  var s = env.state;
  var hit = (env.input || {}).hit;
  if (hit === 'compose_send') {
    if (!smsProvider.composeAvailable(env)) { s.composeNote = ''; return true; }
    var to = String(s.composeTo || '').trim();
    if (!to && !String(s.composeBody || '').trim()) { s.composeNote = 'Add a recipient or a message.'; return true; }
    s.composeNote = smsProvider.compose(env, to, String(s.composeBody || ''))
      ? '' : 'Messages could not open.';
    return true;
  }
  var repaint = false;
  for (var id in COMPOSE_FIELDS) {
    var f = COMPOSE_FIELDS[id];
    var res = fieldInput(env, s, f.key, {
      id: 'compose_' + id, focusKey: 'composeFocus', focusValue: id,
      multiline: !!f.multiline, keyboard: f.mode
    });
    if (res.repaint || res.handled) repaint = true;
  }
  return repaint;
}

function renderCompose(ctx, env) {
  var W = env.w, s = env.state;
  ctx.clear('#FFFFFF');
  ctx.setColor('#000000');
  var y = drawHeader(ctx, env, 'Messages');

  y = sectionLabel(ctx, env, 'To', y);
  var fieldH = uiTouchSize(env, 56, { min: 48, max: 82 });
  inputField(ctx, env, s, 'composeTo', {
    id: 'compose_to', focusKey: 'composeFocus', focusValue: 'to', managed: true,
    keyboard: 'email', x: PAD, y: y, w: W - PAD * 2, h: fieldH, placeholder: 'Phone number or email'
  });
  y += fieldH + GAP * 2;

  y = sectionLabel(ctx, env, 'Message', y);
  var bodyH = Math.max(fieldH * 3, Math.floor((env.h - y) / 3));
  inputField(ctx, env, s, 'composeBody', {
    id: 'compose_body', focusKey: 'composeFocus', focusValue: 'body', managed: true,
    multiline: true, prose: true, x: PAD, y: y, w: W - PAD * 2, h: bodyH, placeholder: 'Message'
  });
  y += bodyH + GAP * 2;

  var canSend = smsProvider.composeAvailable(env);
  var btnH = uiTouchSize(env, 56, { min: 48, max: 84 });
  drawButton(ctx, env, 'Open in Messages', PAD, y, W - PAD * 2, btnH, 'compose_send', { filled: canSend, size: FONT.body });
  y += btnH + GAP * 2;

  ctx.setFont(FONT.small);
  var result = smsProvider.composeResult(env);
  var note = !canSend ? 'This device cannot send messages yet. Turn on iMessage in Settings > Messages, then come back.' :
    s.composeNote ||
    (result === 'sent' ? 'Sent.' : result === 'failed' ? 'Messages could not send it.' : '') ||
    'You review and send it in Messages. Conversations stay in Messages.';
  var lines = wrapText(ctx, note, W - PAD * 2);
  for (var i = 0; i < lines.length; i++) { ctx.fillText(lines[i], PAD, y); y += FONT.small + GAP; }
}

function ensureObserver(env) {
  if (!smsAvailable(env)) return;
  if (_obsActive) return;
  _obsActive = true;
  var stale = env.cache('smsListObs');
  if (stale != null && stale >= 0) {
    smsProvider.unobserve(env, stale);
    env.cache('smsListObs', null);
  }
  var h = smsProvider.observe(env, function () {
    if (!_loading) loadThreads(env);
  });
  _obsHandle = h;
  if (h >= 0) { _useObserver = true; env.cache('smsListObs', h); }
}

function dropObserver(env) {
  if (_obsHandle >= 0) smsProvider.unobserve(env, _obsHandle);
  else {
    var c = env.cache('smsListObs');
    if (c != null && c >= 0) smsProvider.unobserve(env, c);
  }
  env.cache('smsListObs', null);
  _obsHandle = -1;
  _obsActive = false;
  _useObserver = false;
}

// Contact name resolution (loaded once, matched by trailing phone digits).
var _contacts = null;
var _contactsLoading = false;

function digitsOf(s) { return String(s == null ? '' : s).replace(/\D/g, ''); }

function loadContacts(env) {
  if (!smsAvailable(env)) return;
  if (_contacts || _contactsLoading) return;
  _contactsLoading = true;
  contactsProvider.list(env, { limit: 1000 }).then(function(c) {
    _contacts = c || [];
    _contactsLoading = false;
    _threadsSig += '+c';
  })['catch'](function() { _contacts = []; _contactsLoading = false; });
}

function resolveName(addr) {
  if (!_contacts || !_contacts.length) return null;
  var d = digitsOf(addr);
  if (d.length < 6) return null;
  var tail = d.slice(-10);
  for (var i = 0; i < _contacts.length; i++) {
    var p = digitsOf(_contacts[i].phone);
    if (p.length < 6) continue;
    if (p === d || p.slice(-10) === tail) return _contacts[i].name;
  }
  return null;
}

function loadThreads(env) {
  if (!smsAvailable(env)) return;
  if (_loading) return;
  _loading = true;
  _loadError = null;

  smsProvider.threads(env, { limit: 200 }).then(function(threads) {
    _threads = threads;
    _threadsSig = JSON.stringify((threads || []).map(function(t) {
      return [t.threadId, t.address, t.lastDate, t.unread, t.lastBody];
    })) + (_contacts ? '+c' : '');
    _loading = false;
  })['catch'](function(err) {
    _loadError = err;
    _loading = false;
  });
}

function formatTime(ts, env) {
  var d = new Date(ts);
  var now = Date.now();
  if (now - ts < 86400000) {
    return formatClockTime(env, d);
  }
  var months = ['Jan','Feb','Mar','Apr','May','Jun','Jul','Aug','Sep','Oct','Nov','Dec'];
  return months[d.getMonth()] + ' ' + d.getDate();
}

// Physical keys? env.system.hardwareKeyboard when the host reports it (Android,
// iOS), else the capability (the Kindle runner: false). Key hints only then.
function hasKeys(env) {
  var sys = env.system;
  if (sys && typeof sys.hardwareKeyboard === 'boolean') return sys.hardwareKeyboard;
  return !(env.capabilities && env.capabilities.hardwareKeyboard === false);
}

module.exports = {
  name: 'app.sms',
  params: {},

  init(env) {
    initState(env, { scrollY: 0 });
    loadContacts(env);
    loadThreads(env);
  },

  // All input lives here; render() only draws (plus press feedback).
  onInput(events, env) {
    return eachInputEvent(env, events, function(env) {
      if (handleBack(env)) return true;
      if (composeOnly(env)) return composeInput(env);
      if (!smsAvailable(env)) return false;

      var input = env.input || {};
      var hit = input.hit;

      if (hit === 'new_btn' || input.key === 'n') {
        _dirty = true;
        env.cancelTimers();  // stop polling while backgrounded
        env.navigate('view.sms.compose@full()');
        return true;
      }

      if (hit === 'set_default') { smsProvider.requestDefault(env); return true; }

      if (hit && hit.indexOf('thread_') === 0 && _threads) {
        var t = _threads[parseInt(hit.slice(7), 10)];
        if (t) {
          var nm = resolveName(t.address) || t.address;
          _dirty = true;
          env.cancelTimers();  // stop polling while backgrounded
          env.navigate('view.sms.convo@full()', { threadId: t.threadId, address: t.address, name: nm });
        }
        return true;
      }

      return pageListInput(env, { stateKey: 'scrollY' });
    });
  },

  // Retained tree (uiTreeMode): header, default-app banner, the thread list
  // (ui.pageList, one kept canvas per page) or a message card, and the New
  // key. The compose screen (iOS: text fields) stays immediate.
  layout(env) {
    if (composeOnly(env) || !smsAvailable(env) || !uiTreeMode(env)) return null;
    return listTree(env);
  },

  render(ctx, env) {
    if (composeOnly(env)) { renderCompose(ctx, env); return; }
    if (!smsAvailable(env)) {
      drawUnavailable(ctx, env, 'Messages',
        'Messages need the Android SMS content provider, which this device does not provide.');
      return;
    }
    ctx.clear('#FFFFFF');
    if (!uiTreeMode(env)) uiPaintTree(ctx, env, listTree(env));
  },

  destroy(env) {
    if (smsAvailable(env)) dropObserver(env);
    env.cancelTimers();
  }
};

// One retained block: the old immediate draw code in widget coordinates, its
// hit zones kept as layer hits, repainted only when deps change.
function card(key, x, y, w, h, deps, draw) {
  return ui.canvas({ key: key, x: x, y: y, w: w, h: h, origin: 'widget', zones: true,
                     deps: deps, transition: _UI_CUT, draw: draw }).enter({ opacity: 1, scale: 1 });
}

// The thread list screen. Runs once per frame (layout, or render without a
// layer engine), so the refresh side effects live here.
function listTree(env) {
  var W = env.w, H = env.h;

  // Refresh after returning from a conversation / compose so newly sent or
  // received messages show up without a process restart.
  if (_dirty && !_loading) { _dirty = false; loadThreads(env); }

  // Live refresh. Prefer the SMS-store ContentObserver (no e-ink churn);
  // loadThreads keeps the current list visible (the loading screen only
  // shows when _threads is null). Fall back to interval polling on -1.
  ensureObserver(env);
  if (!_useObserver) {
    var nowMs = Date.now();
    if (!_loading && nowMs - _lastListPoll >= LIST_POLL_MS) {
      _lastListPoll = nowMs;
      loadThreads(env);
    }
  }

  // Re-check default-app status while unknown/not-default (cheap JNI call,
  // throttled). Once we're default, sent rows persist + mark-read works.
  var nowD = Date.now();
  if (_isDefault !== true && nowD - _lastDefChk > 2000) {
    _lastDefChk = nowD;
    smsProvider.isDefault(env).then(function(v) { _isDefault = v; });
  }

  var kids = [ui.header(env, 'Messages')];
  var y = uiHeaderHeight(env);

  if (_isDefault === false) {
    var bnH = uiTouchSize(env, 48, { min: 48, max: 84 });
    var bnY = y;
    kids.push(card('banner', PAD, bnY, W - PAD * 2, bnH,
      [W, bnY, bnH, pressing(env, PAD, bnY, W - PAD * 2, bnH)], function(ctx) {
        ctx.setColor('#000000');
        drawButton(ctx, env, 'Set Berrry as default SMS app', PAD, bnY, W - PAD * 2, bnH, 'set_default', { size: FONT.body });
      }));
    y += bnH + GAP * 2;
  }

  // Empty and loading states sit in the optical centre of the list area
  // instead of hanging off the bottom of the default-app button.
  // Round 4: the New message key keeps its natural height at the bottom.
  var newH = Math.max(uiPx(env, 56), uiMinTouchPx(env));
  var newY = H - newH - PAD;
  var emptyMid = y + Math.floor((newY - y) / 2);
  var listY = y;

  if (_loading && !_threads) {
    env.timer(300);
    kids.push(card('msg', 0, listY, W, newY - listY, ['loading', W, listY, emptyMid], function(ctx) {
      ctx.setColor('#000000');
      ctx.setFont(FONT.body);
      centerText(ctx, 'Loading messages...', emptyMid, W);
    }));
    return ui.zstack({ key: 'sms' }, kids);
  }

  if (!_threads || _threads.length === 0) {
    var def = _isDefault === false;
    kids.push(card('msg', 0, listY, W, newY - listY, ['empty', def, W, listY, emptyMid], function(ctx) {
      ctx.setColor('#000000');
      ctx.setFont(FONT.body);
      var emptyY = centerLines(ctx, ['No messages'], emptyMid - FONT.body, W);
      ctx.setFont(FONT.small);
      centerLines(ctx, def
        ? 'Berrry can only read the inbox once it is the default SMS app.'
        : 'New conversations show up here.', emptyY + GAP, W, { maxW: W - PAD * 4 });
    }));
  } else {
    var mc = env._ctx;
    mc.save();
    mc.setFont(FONT.body);
    var nameLH = textHeight(mc);
    mc.setFont(FONT.small);
    var capLH = textHeight(mc);
    mc.restore();
    var rowH = Math.max(nameLH + capLH + GAP * 4, uiPx(env, 64), uiMinTouchPx(env));
    var listH = newY - GAP - y - uiPagerHeight(env);
    kids.push(ui.pageList(env, {
      items: _threads.length, y: y, h: listH, rowH: rowH, stateKey: 'scrollY',
      // Kept pages: the threads, the names, and the hour (a stamp turns from
      // a clock time into a date after a day).
      version: [_threadsSig, Math.floor(Date.now() / 3600000), clockUses24h(env), nameLH, capLH],
      renderItem: function(i, ix, iy, iw, ctx) {
        var t = _threads[i];
        var hitId = 'thread_' + i;
        var pressed = env.input.pressed === hitId;  // lint-render-input: allow
        if (pressed) { ctx.fillRect(ix, iy, iw, rowH); ctx.setColor('#FFFFFF'); }

        // Round 4: name over a plain caption (the last message), time on the
        // right. Unread = bold name plus a dot in the left gutter.
        var top = iy + Math.floor((rowH - nameLH - capLH - GAP) / 2);
        var dotR = Math.max(3, Math.round(FONT.small * 0.28));
        if (t.unread > 0) ctx.fillCircle(ix - Math.floor(PAD / 2), top + Math.floor(nameLH / 2), dotR);

        var stamp = formatTime(t.lastDate, env);
        ctx.setFont(FONT.small);
        var stampW = ctx.measureText(stamp).width + GAP * 2;
        rightText(ctx, stamp, top + Math.floor((nameLH - capLH) / 2), ix + iw);

        var name = resolveName(t.address) || t.address;
        ctx.setFont(FONT.body, t.unread > 0 ? 'bold' : undefined);
        ctx.fillText(truncateText(ctx, name, iw - stampW), ix, top);

        ctx.setFont(FONT.small);
        ctx.fillText(truncateText(ctx, t.lastBody, iw), ix, top + nameLH + GAP);

        if (pressed) {
          ctx.setColor('#000000');
        } else {
          ctx.fillRect(ix, iy + rowH - RULE, iw, RULE);
        }
        env.hitZone(ix, iy, iw, rowH, hitId);
      }
    }));
  }

  var newLabel = hasKeys(env) ? 'New message (N)' : 'New message';
  kids.push(card('new', PAD, newY, W - PAD * 2, newH,
    [newLabel, W, newY, newH, pressing(env, PAD, newY, W - PAD * 2, newH)], function(ctx) {
      drawButton(ctx, env, newLabel, PAD, newY, W - PAD * 2, newH, 'new_btn', { filled: true, size: FONT.body });
    }));

  // Observer wakes us on change; keep only a slow safety timer when it's live.
  env.timer(_useObserver ? IDLE_TIMER_MS : LIST_POLL_MS);
  return ui.zstack({ key: 'sms' }, kids);
}
