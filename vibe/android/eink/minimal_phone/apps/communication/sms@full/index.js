var smsProvider = require('./sms');
var contactsProvider = require('./contacts');

var _threads = null;
var _loading = false;
var _loadError = null;
var _dirty = false;
var _lastListPoll = 0;
var LIST_POLL_MS = 5000;  // live refresh while the list is open

// Contact name resolution (loaded once, matched by trailing phone digits).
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

function loadThreads(env) {
  if (_loading) return;
  _loading = true;
  _loadError = null;

  smsProvider.threads(env, { limit: 200 }).then(function(threads) {
    _threads = threads;
    _loading = false;
  })['catch'](function(err) {
    _loadError = err;
    _loading = false;
  });
}

function formatTime(ts) {
  var d = new Date(ts);
  var now = Date.now();
  if (now - ts < 86400000) {
    return pad2(d.getHours()) + ':' + pad2(d.getMinutes());
  }
  var months = ['Jan','Feb','Mar','Apr','May','Jun','Jul','Aug','Sep','Oct','Nov','Dec'];
  return months[d.getMonth()] + ' ' + d.getDate();
}

module.exports = {
  name: 'app.sms',
  params: {},

  init(env) {
    initState(env, { scrollY: 0 });
    loadContacts(env);
    loadThreads(env);
  },

  render(ctx, env) {
    var W = env.w, H = env.h;
    var s = env.state;

    if (handleBack(env)) return;

    // Refresh after returning from a conversation / compose so newly sent or
    // received messages show up without a process restart.
    if (_dirty && !_loading) { _dirty = false; loadThreads(env); }

    // Live refresh: silently re-poll threads on an interval so incoming
    // messages bump the list without navigating away. loadThreads keeps the
    // current list visible (the loading screen only shows when _threads null).
    var nowMs = Date.now();
    if (!_loading && nowMs - _lastListPoll >= LIST_POLL_MS) {
      _lastListPoll = nowMs;
      loadThreads(env);
    }

    if (env.input.hit === 'new_btn' || env.input.key === 'n') {
      _dirty = true;
      env.cancelTimers();  // stop polling while backgrounded
      env.navigate('view.sms.compose@full()');
      return;
    }

    ctx.clear('#FFFFFF');
    ctx.setColor('#000000');

    var y = drawHeader(ctx, env, 'MESSAGES');
    y += GAP;

    if (_loading && !_threads) {
      ctx.setFont(FONT.body);
      centerText(ctx, 'Loading messages...', y + 40, W);
      env.timer(300);
      return;
    }

    if (!_threads || _threads.length === 0) {
      ctx.setFont(FONT.body);
      centerText(ctx, 'No messages', y + 40, W);
    } else {
      var rowH = 72;
      var listH = H - y - 72 - GAP;
      scrollList(ctx, env, {
        items: _threads.length, y: y, h: listH, rowH: rowH, stateKey: 'scrollY',
        renderItem: function(i, ix, iy, iw) {
          var t = _threads[i];
          var hitId = 'thread_' + i;
          var pressed = env.input.pressed === hitId;
          if (pressed) { ctx.fillRect(ix, iy, iw, rowH); ctx.setColor('#FFFFFF'); }

          if (t.unread > 0) ctx.fillCircle(ix + 10, iy + 18, 4);

          var nameFont = t.unread > 0 ? FONT.title : FONT.body;
          var name = resolveName(t.address) || t.address;
          ctx.setFont(nameFont);
          ctx.fillText(truncateText(ctx, name, iw - 100), ix + 24, iy + GAP);

          // Baseline-align the timestamp with the name line.
          ctx.setFont(FONT.small);
          rightText(ctx, formatTime(t.lastDate), iy + GAP + (nameFont - FONT.small) / 2, ix + iw);

          ctx.setFont(FONT.small);
          ctx.fillText(truncateText(ctx, t.lastBody, iw - 24), ix + 24, iy + GAP + nameFont + 6);

          if (pressed) {
            ctx.setColor('#000000');
          } else {
            ctx.fillRect(ix + 24, iy + rowH - RULE, iw - 24, RULE);
          }
          env.hitZone(ix, iy, iw, rowH, hitId);
        }
      });

      for (var i = 0; i < _threads.length; i++) {
        if (env.input.hit === 'thread_' + i) {
          var t = _threads[i];
          var nm = resolveName(t.address) || t.address;
          _dirty = true;
          env.cancelTimers();  // stop polling while backgrounded
          env.navigate('view.sms.convo@full()', { threadId: t.threadId, address: t.address, name: nm });
          break;
        }
      }
    }

    var btnY = H - 52 - PAD;
    drawButton(ctx, env, 'New Message (N)', PAD, btnY, W - PAD * 2, 52, 'new_btn', { filled: true });

    env.timer(LIST_POLL_MS);  // wake periodically to re-poll
  },

  destroy(env) { env.cancelTimers(); }
};
