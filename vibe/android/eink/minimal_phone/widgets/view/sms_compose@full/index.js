var smsProvider = require('./sms');
var contactsProvider = require('./contacts');

var _sending = false;
var _sendErr = false;     // last send rejected; keep the text + show a notice

// Contacts loaded once; autocomplete filters locally by name or number.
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

function matchContacts(query, limit) {
  if (!_contacts || !_contacts.length) return [];
  var qLower = String(query || '').trim().toLowerCase();
  var qDigits = digitsOf(query);
  if (!qLower) return [];
  var out = [];
  for (var i = 0; i < _contacts.length && out.length < limit; i++) {
    var c = _contacts[i];
    if (!c.phone) continue;
    var nameHit = c.name && c.name.toLowerCase().indexOf(qLower) >= 0;
    var phoneHit = qDigits.length >= 2 && digitsOf(c.phone).indexOf(qDigits) >= 0;
    if (nameHit || phoneHit) out.push(c);
  }
  return out;
}

module.exports = {
  name: 'view.sms.compose',

  init(env) {
    initState(env, {
      composeNumber: '',
      composeName: '',
      picked: '',        // composeNumber value that was chosen from a suggestion
      msgBuf: '',
      composeFocus: 'number'
    });
    // Reached only by deep link on a host without the SMS provider; the
    // parent app.sms never navigates here there. Start nothing.
    if (!hasJni(env, 'contentProvider')) return;
    loadContacts(env);
  },

  render(ctx, env) {
    var W = env.w, H = env.h;
    var s = env.state;

    if (handleBack(env)) return;

    if (!hasJni(env, 'contentProvider')) {
      drawUnavailable(ctx, env, 'New Message',
        'Messages need the Android SMS content provider, which this device does not provide.');
      return;
    }

    ctx.clear('#FFFFFF');
    ctx.setColor('#000000');

    var y = drawHeader(ctx, env, 'New Message');
    y += GAP * 2;

    if (env.input.key === 'Tab') {
      s.composeFocus = s.composeFocus === 'number' ? 'message' : 'number';
    }

    ctx.setFont(FONT.label);
    ctx.fillText('TO', PAD, y);
    y += FONT.label + GAP;

    var toField = inputField(ctx, env, s, 'composeNumber', {
      id: 'to_field',
      focusKey: 'composeFocus',
      focusValue: 'number',
      x: PAD,
      y: y,
      w: W - PAD * 2,
      h: 48,
      placeholder: 'Name or number'
    });
    if (toField.changed) s.composeName = '';
    if (toField.submitted) s.composeFocus = 'message';
    y += 48 + GAP;

    // Resolved-contact hint, or live autocomplete suggestions while typing.
    var suggestions = (s.composeFocus === 'number' && s.composeNumber !== s.picked)
      ? matchContacts(s.composeNumber, 4) : [];

    if (s.composeName) {
      ctx.setColor('#000000');
      ctx.setFont(FONT.small);
      ctx.fillText('-> ' + s.composeName, PAD, y);
      y += FONT.small + GAP;
    } else if (suggestions.length) {
      var sugH = 44;
      for (var i = 0; i < suggestions.length; i++) {
        var c = suggestions[i];
        var sid = 'sug_' + i;
        var pressed = env.input.pressed === sid;
        if (pressed) { ctx.fillRect(PAD, y, W - PAD * 2, sugH); ctx.setColor('#FFFFFF'); }
        else { ctx.setColor('#000000'); }
        ctx.setFont(FONT.body);
        ctx.fillText(truncateText(ctx, c.name || c.phone, W - PAD * 2 - 140), PAD + GAP, y + 4);
        ctx.setFont(FONT.small);
        rightText(ctx, c.phone, y + 8, W - PAD);
        if (!pressed) { ctx.fillRect(PAD, y + sugH - RULE, W - PAD * 2, RULE); }
        ctx.setColor('#000000');
        env.hitZone(PAD, y, W - PAD * 2, sugH, sid);
        y += sugH;
      }
      y += GAP;

      for (var j = 0; j < suggestions.length; j++) {
        if (env.input.hit === 'sug_' + j) {
          var pick = suggestions[j];
          s.composeNumber = pick.phone;
          s.composeName = pick.name || '';
          s.picked = pick.phone;
          s.composeFocus = 'message';
          break;
        }
      }
    } else {
      y += GAP;
    }

    ctx.setFont(FONT.label);
    ctx.fillText('MESSAGE', PAD, y);
    y += FONT.label + GAP;

    var msgField = inputField(ctx, env, s, 'msgBuf', {
      id: 'msg_field',
      focusKey: 'composeFocus',
      focusValue: 'message',
      x: PAD,
      y: y,
      w: W - PAD * 2,
      h: 120,
      placeholder: 'Type message...'
    });
    if (msgField.changed) _sendErr = false;
    y += 120 + GAP * 2;

    var canSend = s.composeNumber.trim().length > 0 && s.msgBuf.trim().length > 0;
    var sendLabel = _sending ? 'Sending...' : (_sendErr ? 'Retry' : 'Send');
    drawButton(ctx, env, sendLabel, PAD, y, W - PAD * 2, 52, 'send_btn', { filled: canSend });

    if (_sendErr) {
      ctx.setColor('#000000');
      ctx.setFont(FONT.small);
      ctx.fillText('Send failed — message kept, tap Retry', PAD, y + 52 + GAP);
    }

    // Leave the typed text in place until the send resolves; only navigate away
    // on success. A failure keeps the draft so the user can retry.
    function doSend(number, message) {
      _sending = true;
      _sendErr = false;
      smsProvider.send(env, number, message).then(function() {
        _sending = false;
        s.msgBuf = '';
        env.back();
      })['catch'](function() { _sending = false; _sendErr = true; });
    }

    if (env.input.hit === 'send_btn' && canSend) {
      doSend(s.composeNumber.trim(), s.msgBuf.trim());
    }

    if (msgField.submitted && canSend) {
      doSend(s.composeNumber.trim(), s.msgBuf.trim());
    }
  },

  destroy(env) { env.cancelTimers(); }
};
