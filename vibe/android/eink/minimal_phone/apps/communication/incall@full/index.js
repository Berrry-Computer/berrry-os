// In-call screen while Berrry is the default phone app. VibeInCallService
// (lib/_calls.js) opens it for every call, incoming or outgoing; it polls the
// call state once a second and drives answer / end / mute / speaker / keypad.
// Back leaves the call running; the Phone app shows a "Return to call" bar.
//
//   ringing   who is calling, Decline + Answer
//   dialing   who, "Calling...", the controls, End call
//   active    who, the duration, the controls, End call
//   ended     "Call ended", then back to where the user was

var calls = require('./_calls.js');
var android = require('./_android.js');
var contactsProvider = require('./contacts');

var _contacts = null, _contactsLoading = false;
var _keypad = false, _typed = '';
var _endedAt = 0, _hadCall = false;

var DIGITS = [['1', '2', '3'], ['4', '5', '6'], ['7', '8', '9'], ['*', '0', '#']];

function digitsOf(s) { return String(s == null ? '' : s).replace(/\D/g, ''); }

function loadContacts(env) {
  if (_contacts || _contactsLoading || !contactsProvider.available(env)) return;
  _contactsLoading = true;
  contactsProvider.list(env, { limit: 1000 }).then(function(c) {
    _contacts = c || []; _contactsLoading = false;
  })['catch'](function() { _contacts = []; _contactsLoading = false; });
}

function nameFor(c) {
  if (c.name) return c.name;
  var d = digitsOf(c.number);
  if (!_contacts || d.length < 6) return '';
  for (var i = 0; i < _contacts.length; i++) {
    var p = digitsOf(_contacts[i].phone);
    if (p.length >= 6 && (p === d || p.slice(-10) === d.slice(-10))) return _contacts[i].name;
  }
  return '';
}

// The call this screen is about: a ringing one first (call waiting), else
// the first live one.
function current(st) {
  if (!st || !st.calls || !st.calls.length) return null;
  for (var i = 0; i < st.calls.length; i++) if (st.calls[i].state === 'ringing') return st.calls[i];
  return st.calls[0];
}

function duration(ms) {
  var s = Math.max(0, Math.floor(ms / 1000));
  return s >= 3600 ? formatHMS(s * 1000) : Math.floor(s / 60) + ':' + pad2(s % 60);
}

function finish(env) {
  android.clearAlarmMode(env);
  _keypad = false; _typed = '';
}

module.exports = {
  name: 'app.incall',

  init(env) {
    _endedAt = 0; _hadCall = false; _keypad = false; _typed = '';
    if (!calls.available(env)) return;
    loadContacts(env);
  },

  onInput(events, env) {
    return eachInputEvent(env, events, function(env) {
      if (handleBack(env)) return true;
      var st = calls.state(env), c = current(st);
      if (!c) return false;
      var input = env.input || {}, hit = input.hit;
      if (c.state === 'ringing') {
        if (hit === 'answer' || input.key === 'Enter') { calls.answer(env, c.i); return true; }
        if (hit === 'decline') { calls.hangup(env, c.i); return true; }
        return false;
      }
      if (hit === 'end') { calls.hangup(env, c.i); return true; }
      if (hit === 'mute') { calls.mute(env, !st.muted); return true; }
      if (hit === 'speaker') { calls.speaker(env, !st.speaker); return true; }
      if (hit === 'keypad') { _keypad = !_keypad; return true; }
      var d = null;
      if (hit && hit.indexOf('dtmf_') === 0) d = hit.slice(5);
      else if (input.text && /^[0-9*#]$/.test(input.text)) d = input.text;
      if (d) { calls.dtmf(env, c.i, d); _typed = (_typed + d).slice(-24); _keypad = true; return true; }
      return false;
    });
  },

  render(ctx, env) {
    var W = env.w, H = env.h;
    if (!calls.available(env)) {
      drawUnavailable(ctx, env, 'Call', 'Calls show here once Berrry is the default phone app on Android.');
      return;
    }
    ctx.clear('#FFFFFF');
    ctx.setColor('#000000');
    var y = drawHeader(ctx, env, 'Call');
    var st = calls.state(env), c = current(st);

    if (c) { _hadCall = true; _endedAt = 0; }
    if (!c || c.state === 'ended' || c.state === 'disconnecting') {
      // Why it ended (Telecom's DisconnectCause). A failed call (ERROR, BUSY,
      // RESTRICTED, OTHER) stays up with the reason; a plain hang-up goes back.
      var le = st && st.lastEnded, failed = le && [1, 7, 8, 9].indexOf(le.code) >= 0;
      var why = le ? (le.description || le.label || (failed ? le.reason : '')) : '';
      var midY = y + Math.floor((H - y) / 2) - FONT.heading;
      ctx.setFont(FONT.heading, 'bold');
      centerText(ctx, failed ? 'Call failed' : _hadCall || le ? 'Call ended' : 'No call', midY, W);
      if (why) {
        ctx.setFont(FONT.body);
        centerLines(ctx, String(why), midY + FONT.heading + GAP * 3, W, { maxW: W - PAD * 4 });
      }
      if (!_endedAt) { _endedAt = Date.now(); finish(env); env.log('incall: ended ' + JSON.stringify(le)); }
      if (failed) return;
      if (Date.now() - _endedAt > 1500) { env.back(); return; }
      env.timeout(1600);
      return;
    }
    env.timer(1000);

    var inner = W - PAD * 2;
    var keyH = Math.max(uiPx(env, 64), uiMinTouchPx(env));
    var name = nameFor(c), number = c.number || 'Unknown';
    var status = c.state === 'ringing' ? 'Incoming call'
      : c.state === 'active' ? (c.connectMs ? duration(Date.now() - c.connectMs) : 'Connected')
      : c.state === 'holding' ? 'On hold'
      : 'Calling...';

    // Who + status, centred in the room above the controls.
    var ctrlTop;
    if (c.state === 'ringing') ctrlTop = H - PAD - keyH;
    else if (_keypad) {
      // Six rows of keys under one line of text; a short screen shrinks them.
      ctx.setFont(FONT.title, 'bold');
      var fit = Math.floor((H - PAD - y - textHeight(ctx) - GAP * 4 - GAP * 5) / 6);
      if (keyH > fit) keyH = Math.max(uiPx(env, 48), fit);
      ctrlTop = H - PAD - keyH * 6 - GAP * 5;
    }
    else ctrlTop = H - PAD - keyH * 2 - GAP;

    var lines = [];
    if (_keypad) {
      // The pad takes the room: one line, who and the status or tones sent.
      lines.push({ t: (name || number) + '  \u00b7  ' + (_typed || status), f: FONT.title, b: 'bold' });
    } else {
      if (name) lines.push({ t: name, f: FONT.hero, b: 'bold' });
      lines.push({ t: number, f: name ? FONT.heading : FONT.hero, b: name ? undefined : 'bold' });
      lines.push({ t: status, f: FONT.title });
    }
    var total = 0, i;
    for (i = 0; i < lines.length; i++) {
      ctx.setFont(lines[i].f, lines[i].b);
      while (lines[i].f > FONT.body && ctx.measureText(lines[i].t).width > inner) {
        lines[i].f -= 2; ctx.setFont(lines[i].f, lines[i].b);
      }
      lines[i].h = textHeight(ctx);
      total += lines[i].h + (i ? GAP * (_keypad ? 1 : 2) : 0);
    }
    var ty = y + Math.max(GAP, Math.floor((ctrlTop - y - total) / 2));
    for (i = 0; i < lines.length; i++) {
      ctx.setFont(lines[i].f, lines[i].b);
      centerText(ctx, truncateText(ctx, lines[i].t, inner), ty, W);
      ty += lines[i].h + GAP * (_keypad ? 1 : 2);
    }

    if (c.state === 'ringing') {
      var hw = Math.floor((inner - GAP) / 2);
      drawButton(ctx, env, 'Decline', PAD, ctrlTop, hw, keyH, 'decline', { size: FONT.body });
      drawButton(ctx, env, 'Answer', PAD + hw + GAP, ctrlTop, inner - hw - GAP, keyH, 'answer', { filled: true, size: FONT.body });
      return;
    }

    var ky = ctrlTop;
    if (_keypad) {
      var cw = Math.floor((inner - GAP * 2) / 3);
      for (var r = 0; r < 4; r++) {
        for (var col = 0; col < 3; col++) {
          var dg = DIGITS[r][col];
          drawButton(ctx, env, dg, PAD + col * (cw + GAP), ky, col === 2 ? inner - 2 * (cw + GAP) : cw, keyH,
                     'dtmf_' + dg, { size: FONT.key });
        }
        ky += keyH + GAP;
      }
    }
    var tw = Math.floor((inner - GAP * 2) / 3);
    drawButton(ctx, env, st.muted ? 'Muted' : 'Mute', PAD, ky, tw, keyH, 'mute', { filled: !!st.muted, size: FONT.body });
    drawButton(ctx, env, 'Speaker', PAD + tw + GAP, ky, tw, keyH, 'speaker', { filled: !!st.speaker, size: FONT.body });
    drawButton(ctx, env, _keypad ? 'Hide' : 'Keypad', PAD + 2 * (tw + GAP), ky, inner - 2 * (tw + GAP), keyH, 'keypad', { filled: _keypad, size: FONT.body });
    ky += keyH + GAP;
    drawButton(ctx, env, 'End call', PAD, ky, inner, keyH, 'end', { filled: true, size: FONT.body });
  },

  destroy(env) { env.cancelTimers(); }
};
