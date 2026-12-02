var smsProvider = require('./sms');
var contactsProvider = require('./contacts');
var intents = require('./_intents.js');
var placetext = require('./_placetext.js');

var _conversation = null;
var _loadingConvo = false;
var _sending = false;
var _sendErr = false;     // last send rejected; keep the text + show a notice
var _pinBottom = false;   // jump scroll to newest on next render
var _lastConvoPoll = 0;
var _convoPolling = false;
var CONVO_POLL_MS = 4000;     // poll fallback when no live observer
var IDLE_TIMER_MS = 15000;    // safety wake when the observer is driving

// Live ContentObserver state. When the native bridge supports observe() we
// drive refreshes off SMS-store change notifications (no e-ink polling churn);
// otherwise we fall back to the interval poll above.
var _obsHandle = -1;
var _obsActive = false;       // re-runs after hot reload (module re-eval)
var _useObserver = false;
var _atBottom = true;         // last-known scroll position, read by the observer

// Register the SMS-store observer once per load. Cleans any stale handle left
// in cache by a previous load (hot reload drops module vars but keeps cache),
// then subscribes. On -1 the build has no native observer -> stay on polling.
function ensureObserver(env, threadId) {
  if (_obsActive) return;
  _obsActive = true;
  var stale = env.cache('smsConvoObs');
  if (stale != null && stale >= 0) {
    smsProvider.unobserve(env, stale);
    env.cache('smsConvoObs', null);
  }
  var h = smsProvider.observe(env, function () {
    pollMessages(env, threadId, _atBottom);
  });
  _obsHandle = h;
  if (h >= 0) { _useObserver = true; env.cache('smsConvoObs', h); }
}

function dropObserver(env) {
  if (_obsHandle >= 0) smsProvider.unobserve(env, _obsHandle);
  else {
    var c = env.cache('smsConvoObs');
    if (c != null && c >= 0) smsProvider.unobserve(env, c);
  }
  env.cache('smsConvoObs', null);
  _obsHandle = -1;
  _obsActive = false;
  _useObserver = false;
}

// Contact name resolution for the header (matched by trailing phone digits).
var _contacts = null;
var _contactsLoading = false;

function digitsOf(s) { return String(s == null ? '' : s).replace(/\D/g, ''); }

function loadContacts(env) {
  if (_contacts || _contactsLoading) return;
  _contactsLoading = true;
  contactsProvider.list(env, { limit: 1000 }).then(function(c) {
    _contacts = c || [];
    _contactsLoading = false;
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

function formatTime(ts, env) {
  var d = new Date(ts);
  var now = Date.now();
  if (now - ts < 86400000) {
    return formatClockTime(env, d);
  }
  var months = ['Jan','Feb','Mar','Apr','May','Jun','Jul','Aug','Sep','Oct','Nov','Dec'];
  return months[d.getMonth()] + ' ' + d.getDate();
}

// Silent re-poll of the open thread so incoming texts appear without leaving.
// Replaces _conversation only when the tail actually changed, so a quiet poll
// doesn't churn the screen; re-pins to bottom when the user was already there.
function pollMessages(env, threadId, atBottom) {
  if (_convoPolling) return;
  _convoPolling = true;
  smsProvider.messages(env, threadId, { limit: 100 }).then(function(msgs) {
    _convoPolling = false;
    var n = msgs || [];
    if (!_conversation) { _conversation = n; if (atBottom) _pinBottom = true; return; }
    var a = _conversation;
    var la = a.length ? a[a.length - 1] : null;
    var ln = n.length ? n[n.length - 1] : null;
    var changed = n.length !== a.length ||
      (la && ln && (la.date !== ln.date || la.body !== ln.body));
    if (changed) {
      _conversation = n;
      if (atBottom) _pinBottom = true;
    }
  })['catch'](function() { _convoPolling = false; });
}

var LINE_H = FONT.body + 4;
var BUB_PADX = GAP;
var BUB_TOP = GAP;
var BUB_BOT = 6;
var BUB_GAP = GAP;

// A place in a message (address, maps link, geo:) gets a Directions key in
// its bubble. Memoised per body: render and onInput both ask.
var _placeMemo = {};
function placeOf(body) {
  body = String(body || '');
  if (!(body in _placeMemo)) _placeMemo[body] = placetext.findPlace(body);
  return _placeMemo[body];
}

// Call is offered for a dialable address (not a short code or an email).
function callable(env, addr) {
  return intents.canDial(env) && digitsOf(addr).length >= 7;
}

function dirKeyH(env) { return uiTouchSize(env, 48, { min: 48, max: 72 }); }

// Measure one message into a wrapped bubble. Returns {lines, w, h, place}.
// timeStr is included in the width so the timestamp never spills out of a
// bubble whose body is narrower than the time label. A bubble with a place
// runs full width so its Directions key is a real touch target.
function layoutBubble(ctx, env, body, timeStr, maxW) {
  ctx.setFont(FONT.body);
  var wrapW = maxW - BUB_PADX * 2;
  var lines = wrapText(ctx, body || '', wrapW);
  if (!lines.length) lines = [''];
  var longest = 0;
  for (var i = 0; i < lines.length; i++) {
    var lw = ctx.measureText(lines[i]).width;
    if (lw > longest) longest = lw;
  }
  ctx.setFont(FONT.small);
  var timeW = ctx.measureText(timeStr).width;
  var timeBlock = FONT.small + 4;
  var place = placeOf(body);
  var w = place ? maxW : Math.min(maxW, Math.max(longest, timeW) + BUB_PADX * 2);
  var h = BUB_TOP + lines.length * LINE_H + (place ? GAP + dirKeyH(env) : 0) + timeBlock + BUB_BOT;
  return { lines: lines, w: w, h: h, place: place };
}

// Send is a side effect, so it lives outside render and is only ever called
// from onInput.
function sendMsg(env, s, text) {
  // Keep the typed text until the send actually succeeds — on failure the
  // user gets it back to retry instead of silently losing it.
  _sending = true;
  _sendErr = false;
  smsProvider.send(env, s.address, text).then(function() {
    s.msgBuf = '';
    if (!_conversation) _conversation = [];
    _conversation.push({ address: s.address, body: text, date: Date.now(), type: 2 });
    _sending = false;
    _pinBottom = true;
  })['catch'](function() { _sending = false; _sendErr = true; });
}

module.exports = {
  name: 'view.sms.convo',

  init(env) {
    var p = env.params || {};
    initState(env, {
      threadId: p.threadId || 0,
      address: p.address || 'Unknown',
      name: p.name || '',
      msgBuf: '',
      convoScroll: 0
    });
    // Reached only by deep link on a host without the SMS provider; the
    // parent app.sms never navigates here there. Start nothing.
    if (!hasJni(env, 'contentProvider')) return;
    loadContacts(env);
    _loadingConvo = true;
    _pinBottom = true;
    _sendErr = false;
    smsProvider.messages(env, env.state.threadId, { limit: 100 }).then(function(msgs) {
      _conversation = msgs;
      _loadingConvo = false;
      _pinBottom = true;
    })['catch'](function() {
      _conversation = [];
      _loadingConvo = false;
    });
    // Clear the unread flag for this thread (inbox dot + system badge). This is
    // a write to content://sms, which the system only honors for the default
    // SMS app / WRITE_SMS holder — a no-op (0 rows) otherwise. Best-effort.
    smsProvider.markRead(env, env.state.threadId)['catch'](function() {});
  },

  // All input handling; render() draws only. Pixel scrolling needs the list
  // height, which only render can measure, so render publishes it in cache.
  onInput(events, env) {
    return eachInputEvent(env, events, function(env) {
      var s = env.state;
      if (handleBack(env)) return true;
      if (!hasJni(env, 'contentProvider')) return false;

      var input = env.input || {};

      var field = fieldInput(env, s, 'msgBuf', { id: 'msg_input', focused: true, prose: true });
      if (field.changed) _sendErr = false;
      if (field.submitted) {
        if (s.msgBuf.trim()) sendMsg(env, s, s.msgBuf.trim());
        return true;
      }
      if (input.hit === 'send_btn') {
        if (s.msgBuf.trim()) sendMsg(env, s, s.msgBuf.trim());
        return true;
      }
      if (field.changed) return true;

      if (input.hit === 'call_btn') {
        if (callable(env, s.address)) intents.openPhone(env, s.address, s.name || resolveName(s.address));
        return true;
      }

      var ph = typeof input.hit === 'string' && /^place_(\d+)$/.exec(input.hit);
      if (ph) {
        var pm = (_conversation || [])[+ph[1]];
        var place = pm && placeOf(pm.body);
        if (place) intents.openDirections(env, { lat: place.lat, lon: place.lon, query: place.query, name: place.label });
        return true;
      }

      var metrics = (env.cache && env.cache('_convoMetrics')) || { listH: 0, maxScroll: 0 };
      var listH = metrics.listH || 0;
      var maxScroll = metrics.maxScroll || 0;
      var before = s.convoScroll || 0;
      var scroll = before;
      var sw = input.swipe;
      if (sw && sw.active) {
        if (sw.dir === 'up') scroll += Math.floor(listH * 0.6);
        if (sw.dir === 'down') scroll -= Math.floor(listH * 0.6);
      }
      if (input.key === 'ArrowDown') scroll += 60;
      if (input.key === 'ArrowUp') scroll -= 60;
      if (input.key === 'PageDown') scroll += listH;
      if (input.key === 'PageUp') scroll -= listH;
      if (scroll > maxScroll) scroll = maxScroll;
      if (scroll < 0) scroll = 0;
      s.convoScroll = scroll;
      return scroll !== before;
    });
  },

  render(ctx, env) {
    var W = env.w, H = env.h;
    var s = env.state;

    if (!hasJni(env, 'contentProvider')) {
      drawUnavailable(ctx, env, 'Messages',
        'Messages need the Android SMS content provider, which this device does not provide.');
      return;
    }

    ctx.clear('#FFFFFF');
    ctx.setColor('#000000');

    var title = s.name || resolveName(s.address) || s.address;
    var y = drawHeader(ctx, env, title,
      callable(env, s.address) ? { action: { label: 'Call', id: 'call_btn' } } : undefined);
    y += GAP;

    if (_loadingConvo) {
      ctx.setFont(FONT.body);
      centerText(ctx, 'Loading...', y + 40, W);
      env.timer(300);
      return;
    }

    var inputH = 48;
    var sendBtnW = 72;
    var inputY = H - inputH - PAD;

    var msgs = _conversation || [];
    var listTop = y;
    var listH = inputY - y - GAP;
    var listBottom = listTop + listH;
    var margin = PAD;
    var contentW = W - margin * 2;
    var maxBubW = Math.floor(W * 0.72);

    // Layout pass: measure every wrapped bubble and stack them vertically.
    var layout = [];
    var contentH = 0;
    for (var i = 0; i < msgs.length; i++) {
      var b = layoutBubble(ctx, env, msgs[i].body, formatTime(msgs[i].date, env), maxBubW);
      layout.push({ top: contentH, lay: b });
      contentH += b.h + BUB_GAP;
    }
    if (contentH > 0) contentH -= BUB_GAP;

    var maxScroll = Math.max(0, contentH - listH);

    // Publish the geometry onInput needs for pixel scrolling.
    if (env.cache) env.cache('_convoMetrics', { listH: listH, maxScroll: maxScroll });

    if (_pinBottom) { s.convoScroll = maxScroll; _pinBottom = false; }
    if (s.convoScroll == null) s.convoScroll = 0;
    if (s.convoScroll > maxScroll) s.convoScroll = maxScroll;
    if (s.convoScroll < 0) s.convoScroll = 0;

    // Live refresh. Prefer the SMS-store ContentObserver (no e-ink churn);
    // fall back to interval polling when the native bridge lacks observe().
    // Skip while a send is in flight so we don't clobber the optimistic bubble.
    _atBottom = s.convoScroll >= maxScroll - 2;
    ensureObserver(env, s.threadId);
    if (!_useObserver) {
      var pollNow = Date.now();
      if (!_sending && pollNow - _lastConvoPoll >= CONVO_POLL_MS) {
        _lastConvoPoll = pollNow;
        pollMessages(env, s.threadId, _atBottom);
      }
    }

    if (msgs.length === 0) {
      ctx.setFont(FONT.body);
      centerText(ctx, 'No messages yet', listTop + 40, W);
    } else {
      ctx.clip(0, listTop, W, listH);
      for (var j = 0; j < msgs.length; j++) {
        var m = msgs[j];
        var lo = layout[j];
        var bubTop = listTop + lo.top - s.convoScroll;
        var bh = lo.lay.h, bw = lo.lay.w, lines = lo.lay.lines;
        if (bubTop + bh < listTop || bubTop > listBottom) continue;

        var isSent = m.type === 2;
        var bx = isSent ? (margin + contentW - bw) : margin;

        if (isSent) {
          ctx.setColor('#000000');
          ctx.fillRect(bx, bubTop, bw, bh);
          ctx.setColor('#FFFFFF');
        } else {
          ctx.setColor('#000000');
          ctx.setLineWidth(uiLine(env, 2));
          ctx.strokeRect(bx, bubTop, bw, bh);
          ctx.setLineWidth(1);
        }

        ctx.setFont(FONT.body);
        for (var k = 0; k < lines.length; k++) {
          ctx.fillText(lines[k], bx + BUB_PADX, bubTop + BUB_TOP + k * LINE_H);
        }

        if (lo.lay.place) {
          var kx = bx + BUB_PADX, kw = bw - BUB_PADX * 2, kh = dirKeyH(env);
          var ky = bubTop + BUB_TOP + lines.length * LINE_H + GAP;
          var kid = 'place_' + j;
          // Inverse of the bubble; a press flips it back.
          var keyDark = !isSent !== (env.input.pressed === kid);  // lint-render-input: allow
          ctx.setColor(keyDark ? '#000000' : '#FFFFFF');
          ctx.fillRect(kx, ky, kw, kh);
          ctx.setColor(keyDark ? '#FFFFFF' : '#000000');
          ctx.setFont(FONT.body, 'bold');
          ctx.fillText(truncateText(ctx, 'Directions \u2192 ' + lo.lay.place.label, kw - BUB_PADX * 2),
                       kx + BUB_PADX, ky + Math.floor((kh - FONT.body) / 2));
          ctx.setColor(isSent ? '#FFFFFF' : '#000000');
          if (ky >= listTop && ky + kh <= listBottom) env.hitZone(kx, ky, kw, kh, kid);
        }

        ctx.setFont(FONT.small);
        var tstr = formatTime(m.date, env);
        var tw = ctx.measureText(tstr).width;
        ctx.fillText(tstr, bx + bw - tw - BUB_PADX, bubTop + bh - FONT.small - 4);

        ctx.setColor('#000000');
      }
      ctx.unclip();
    }

    if (_sendErr) {
      ctx.setColor('#000000');
      ctx.setFont(FONT.small);
      ctx.fillText('Send failed — tap Send to retry', PAD, inputY - FONT.small - 4);
    }

    inputField(ctx, env, s, 'msgBuf', {
      id: 'msg_input',
      prose: true,
      x: PAD,
      y: inputY,
      w: W - PAD * 2 - sendBtnW - GAP,
      h: inputH,
      focused: true,
      managed: true,
      placeholder: 'Type message...'
    });
    drawButton(ctx, env, 'Send', W - PAD - sendBtnW, inputY, sendBtnW, inputH, 'send_btn', { filled: s.msgBuf.length > 0, size: FONT.body });

    // Mid-send we poll fast for the sent row; otherwise the observer wakes us
    // on change, so we only keep a slow safety timer (or the poll interval).
    env.timer(_sending ? 300 : (_useObserver ? IDLE_TIMER_MS : CONVO_POLL_MS));
  },

  destroy(env) {
    dropObserver(env);
    env.cancelTimers();
  }
};
