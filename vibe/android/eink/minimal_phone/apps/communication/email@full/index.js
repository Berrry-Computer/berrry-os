var _fetching = false;
var _fetchError = null;
var _sending = false;
var _sendError = null;

function fetchEmails(env, callback) {
  var s = env.state;
  if (!s.serverUrl || _fetching) { callback(null); return; }
  _fetching = true;
  _fetchError = null;
  var url = s.serverUrl + '/inbox?limit=50';
  var headers = {};
  if (s.authToken) headers['Authorization'] = 'Bearer ' + s.authToken;
  env.http(url, { headers: headers }, function(res) {
    _fetching = false;
    if (res.error) { _fetchError = res.error; callback(null); return; }
    if (res.json && res.json.emails) {
      callback(res.json.emails);
    } else if (res.json && Array.isArray(res.json)) {
      callback(res.json);
    } else {
      _fetchError = 'Invalid response';
      callback(null);
    }
  });
}

function sendEmail(env, to, subject, body, callback) {
  var s = env.state;
  if (!s.serverUrl) { callback('No server configured'); return; }
  _sending = true;
  _sendError = null;
  var url = s.serverUrl + '/send';
  var headers = { 'Content-Type': 'application/json' };
  if (s.authToken) headers['Authorization'] = 'Bearer ' + s.authToken;
  env.http(url, {
    method: 'POST',
    headers: headers,
    body: JSON.stringify({ to: to, subject: subject, body: body })
  }, function(res) {
    _sending = false;
    if (res.error) { _sendError = res.error; callback(res.error); return; }
    callback(null);
  });
}

function _formatDate(ts) {
  var d = new Date(ts);
  var now = new Date();
  var diff = now.getTime() - ts;
  if (diff < 86400000) {
    var h = d.getHours();
    var m = d.getMinutes();
    var ampm = h < 12 ? 'AM' : 'PM';
    return (h % 12 || 12) + ':' + pad2(m) + ' ' + ampm;
  }
  var months = ['Jan','Feb','Mar','Apr','May','Jun','Jul','Aug','Sep','Oct','Nov','Dec'];
  return months[d.getMonth()] + ' ' + d.getDate();
}

module.exports = {
  name: 'app.email',

  init(env) {
    var s = env.state;
    if (!s.emails || !Array.isArray(s.emails)) s.emails = [];
    initState(env, {
      view: 'inbox',
      folder: 'inbox',
      readId: null,
      scrollY: 0,
      nextId: 100,
      composeTo: '',
      composeSubject: '',
      composeBody: '',
      composeFocus: 'to',
      composeLines: null,
      composeCursorLine: 0,
      composeCursorCol: 0,
      composeScrollY: 0,
      serverUrl: '',
      authToken: '',
      setupField: 0,
      lastSync: 0
    });

    if (s.serverUrl && Date.now() - (s.lastSync || 0) > 60000) {
      fetchEmails(env, function(emails) {
        if (emails) {
          mergeEmails(s, emails);
          s.lastSync = Date.now();
        }
      });
    }
  },

  // Back only. setup / read / compose are sub-views of the inbox, and each one
  // used to handle Back inside render -- where a return value means nothing to
  // the runtime, so the view changed AND the unclaimed Back popped the nav
  // stack: backing out of a draft left the app instead of the draft. The rest
  // of this app's input still runs in render, which keeps reading env.input.
  onInput(events, env) {
    return eachInputEvent(env, events, function (env) {
      var s = env.state;
      // Not Back: repaint anyway. The runtime renders after onInput only
      // when something asked it to, and the rest of this app's input runs
      // during render -- declining here skipped the frame that would have
      // handled the tap. `true` means repaint, never handled, so an
      // unclaimed Back still pops.
      if (!backPressed(env)) return true;
      if (s.view && s.view !== 'inbox') { s.view = 'inbox'; return claimed(); }
      return true;   // unclaimed: the runtime pops
    });
  },

  render(ctx, env) {
    var s = env.state;
    if (!s.emails) s.emails = [];

    if (s.view === 'setup') {
      this._renderSetup(ctx, env);
    } else if (s.view === 'read') {
      this._renderRead(ctx, env);
    } else if (s.view === 'compose') {
      this._renderCompose(ctx, env);
    } else {
      this._renderInbox(ctx, env);
    }
  },

  _renderSetup: function(ctx, env) {
    var W = env.w, H = env.h;
    var s = env.state;

    // Back -> inbox is handled in onInput (only a claim there stops the pop).

    ctx.clear('#FFFFFF');
    ctx.setColor('#000000');

    var ly = layoutY(drawHeader(ctx, env, 'Email Setup'));
    ly.gap(GAP);

    var fields = [
      { key: 'serverUrl', label: 'Server URL', placeholder: 'https://your-email-proxy.com' },
      { key: 'authToken', label: 'Auth Token', placeholder: 'optional bearer token' }
    ];

    if (env.input.key === 'Tab') {
      s.setupField = (s.setupField + 1) % fields.length;
    }

    var fieldH = uiTouchSize(env, 48);
    for (var i = 0; i < fields.length; i++) {
      var f = fields[i];
      var focused = s.setupField === i;

      ctx.setFont(FONT.label);
      ctx.fillText(f.label.toUpperCase(), PAD, ly.y);
      ly.advance(FONT.label + GAP);
      ctx.setFont(FONT.body);
      inputField(ctx, env, s, f.key, {
        id: 'setup_' + i,
        focusKey: 'setupField',
        focusValue: i,
        x: PAD,
        y: ly.y,
        w: W - PAD * 2,
        h: fieldH,
        focused: focused,
        placeholder: f.placeholder
      });
      ly.advance(fieldH + GAP * 2);
    }

    ly.gap();
    ctx.setFont(FONT.small);
    var info = [
      'The email proxy bridges IMAP/SMTP over HTTP.',
      'Deploy your own proxy or use a compatible service.',
      'API: GET /inbox, POST /send {to,subject,body}',
      '',
      'Without a server, email works in local-only mode',
      '(compose saves locally, no send/receive).'
    ];
    for (var i = 0; i < info.length; i++) {
      ctx.fillText(info[i], PAD, ly.y);
      ly.advance(FONT.small + 4);
    }

    ly.gap(GAP * 2);
    drawButton(ctx, env, 'Test Connection', PAD, ly.y, W - PAD * 2, 48, 'test_btn');
    if (env.input.hit === 'test_btn' && s.serverUrl) {
      fetchEmails(env, function(emails) {
        if (emails) {
          mergeEmails(s, emails);
          s.lastSync = Date.now();
          s.view = 'inbox';
        }
      });
    }

    ly.advance(48 + GAP);
    drawButton(ctx, env, 'Save', PAD, ly.y, W - PAD * 2, 48, 'save_btn', { filled: true });
    if (env.input.hit === 'save_btn') {
      s.view = 'inbox';
    }
  },

  _renderInbox: function(ctx, env) {
    var W = env.w, H = env.h;
    var s = env.state;

    if (handleBack(env)) return;

    if (env.input.hit === 'tab_inbox') { s.folder = 'inbox'; s.scrollY = 0; }
    if (env.input.hit === 'tab_sent') { s.folder = 'sent'; s.scrollY = 0; }

    if (env.input.hit === 'compose_btn' || env.input.key === 'n') {
      s.view = 'compose';
      s.composeTo = ''; s.composeSubject = ''; s.composeBody = '';
      s.composeFocus = 'to'; s.composeLines = ['']; s.composeCursorLine = 0;
      s.composeCursorCol = 0; s.composeScrollY = 0;
      return;
    }

    if (env.input.hit === 'setup_btn') { s.view = 'setup'; return; }

    if (env.input.hit === 'refresh_btn' && s.serverUrl && !_fetching) {
      fetchEmails(env, function(emails) {
        if (emails) { mergeEmails(s, emails); s.lastSync = Date.now(); }
      });
    }

    ctx.clear('#FFFFFF');
    ctx.setColor('#000000');

    // Setup (+ Sync when connected) as header actions, so they stay inside the
    // header band and clear the rule (were hand-drawn 48px tall and straddled
    // it). actions[0] is rightmost, so Setup sits at the far right.
    var acts = [{ label: 'Setup', id: 'setup_btn' }];
    if (s.serverUrl) acts.push({ label: _fetching ? '...' : 'Sync', id: 'refresh_btn' });
    var ly = layoutY(drawHeader(ctx, env, 'Email', { actions: acts }));

    var y = ly.y;

    // Status bar
    if (s.serverUrl) {
      ctx.setFont(FONT.small);
      var statusText = _fetching ? 'Syncing...' : (_fetchError ? 'Error: ' + _fetchError : 'Connected');
      ctx.fillText(statusText, PAD, y);
      y += FONT.small + GAP;
    } else {
      ctx.setFont(FONT.small);
      ctx.fillText('Local mode - tap Setup to connect', PAD, y);
      y += FONT.small + GAP;
    }

    // Folder tabs
    var tabH = 48;
    var lxTabs = layoutX(PAD, W - PAD * 2);
    var tabCols = lxTabs.cols(2, GAP);
    var inboxCount = 0;
    for (var i = 0; i < s.emails.length; i++) {
      if (s.emails[i].folder === 'inbox' && !s.emails[i].read) inboxCount++;
    }
    var inboxLabel = 'Inbox' + (inboxCount > 0 ? ' (' + inboxCount + ')' : '');
    drawButton(ctx, env, inboxLabel, tabCols[0].x, y, tabCols[0].w, tabH, 'tab_inbox', { filled: s.folder === 'inbox' });
    drawButton(ctx, env, 'Sent', tabCols[1].x, y, tabCols[1].w, tabH, 'tab_sent', { filled: s.folder === 'sent' });
    y += tabH + GAP * 2;

    var emails = [];
    for (var i = 0; i < s.emails.length; i++) {
      if (s.emails[i].folder === s.folder) emails.push(s.emails[i]);
    }
    emails.sort(function(a, b) { return b.date - a.date; });

    // Compose button
    var btnH = 48;
    var btnY = H - btnH - PAD;
    drawButton(ctx, env, 'Compose (N)', PAD, btnY, W - PAD * 2, btnH, 'compose_btn', { filled: true });

    var listH = btnY - y - GAP - uiPagerHeight(env);
    var rowH = 72;

    if (emails.length === 0) {
      ctx.setFont(FONT.body);
      centerText(ctx, 'No emails', y + 40, W);
    } else {
      pageList(ctx, env, {
        items: emails, y: y, h: listH, rowH: rowH,
        renderItem: function(i, x, iy, w) {
          var email = emails[i];
          var hitId = 'email_' + email.id;
          var pressed = env.input.pressed === hitId;
          if (pressed) { ctx.fillRect(x - PAD, iy, w + PAD * 2, rowH); ctx.setColor('#FFFFFF'); }

          if (!email.read) ctx.fillCircle(x + 6, iy + 20, 4);
          ctx.setFont(email.read ? FONT.body : FONT.title);
          var sender = s.folder === 'sent' ? 'To: ' + email.to : email.from;
          ctx.fillText(truncateText(ctx, sender, w - 100), x + PAD, iy + 6);
          ctx.setFont(FONT.small);
          var dm = ctx.measureText(_formatDate(email.date));
          ctx.fillText(_formatDate(email.date), x + w - dm.width, iy + 10);
          ctx.setFont(FONT.body);
          ctx.fillText(truncateText(ctx, email.subject, w - PAD), x + PAD, iy + 30);
          ctx.setFont(FONT.small);
          ctx.fillText(truncateText(ctx, (email.body || '').split('\n')[0], w - PAD), x + PAD, iy + 50);
          if (pressed) ctx.setColor('#000000');
          ctx.fillRect(x + PAD, iy + rowH - RULE, w - PAD, RULE);
          env.hitZone(x - PAD, iy, w + PAD * 2, rowH, hitId);

          if (env.input.hit === hitId) {
            s.view = 'read'; s.readId = email.id; s.readScroll = 0;
            email.read = true;
          }
        }
      });
    }

    if (_fetching) env.timer(300);
  },

  _renderRead: function(ctx, env) {
    var W = env.w, H = env.h;
    var s = env.state;
    var email = null;
    for (var i = 0; i < s.emails.length; i++) {
      if (s.emails[i].id === s.readId) { email = s.emails[i]; break; }
    }
    if (!email) { s.view = 'inbox'; return; }

    // Back -> inbox is handled in onInput (only a claim there stops the pop).
    if (env.input.hit === 'del_btn') {
      for (var i = 0; i < s.emails.length; i++) {
        if (s.emails[i].id === s.readId) { s.emails.splice(i, 1); break; }
      }
      s.view = 'inbox'; return;
    }
    if (env.input.hit === 'reply_btn' || env.input.key === 'r') {
      s.view = 'compose'; s.composeTo = email.from;
      s.composeSubject = 'Re: ' + email.subject.replace(/^Re: /, '');
      s.composeBody = ''; s.composeFocus = 'body'; s.composeLines = [''];
      s.composeCursorLine = 0; s.composeCursorCol = 0; s.composeScrollY = 0;
      return;
    }

    ctx.clear('#FFFFFF');
    ctx.setColor('#000000');

    var ly = layoutY(drawHeader(ctx, env, 'Read'));

    // Reply + Del buttons in header area
    var headerBtnY = PAD - 4;
    var lx = layoutX(W - PAD - 130, 130);
    var hcols = lx.cols(2, GAP);
    drawButton(ctx, env, 'Reply', hcols[0].x, headerBtnY, hcols[0].w, 48, 'reply_btn');
    drawButton(ctx, env, 'Del', hcols[1].x, headerBtnY, hcols[1].w, 48, 'del_btn');

    ly.gap();

    ctx.setFont(FONT.title);
    var subjLines = this._wrapText(ctx, email.subject, W - PAD * 2);
    for (var i = 0; i < subjLines.length; i++) {
      ctx.fillText(subjLines[i], PAD, ly.y);
      ly.advance(ctx.measureText(subjLines[i]).height + 4);
    }
    ly.gap();

    ctx.setFont(FONT.small);
    ctx.fillText('From: ' + email.from, PAD, ly.y); ly.advance(FONT.small + GAP);
    ctx.fillText('To: ' + email.to, PAD, ly.y); ly.advance(FONT.small + GAP);
    ctx.fillText(_formatDate(email.date), PAD, ly.y); ly.advance(FONT.small + GAP);
    ly.rule(ctx, W - PAD * 2, PAD);
    ly.gap();

    var bodyTop = ly.y;
    var bodyH = H - bodyTop - PAD;
    var sw = env.input.swipe;
    if (sw && sw.active) {
      if (sw.dir === 'up') s.readScroll = (s.readScroll || 0) + 3;
      if (sw.dir === 'down') s.readScroll = (s.readScroll || 0) - 3;
    }
    if (env.input.key === 'ArrowDown') s.readScroll = (s.readScroll || 0) + 1;
    if (env.input.key === 'ArrowUp') s.readScroll = (s.readScroll || 0) - 1;

    ctx.setFont(FONT.body);
    var bodyLines = [];
    var rawLines = (email.body || '').split('\n');
    for (var i = 0; i < rawLines.length; i++) {
      var wrapped = this._wrapText(ctx, rawLines[i], W - PAD * 2);
      for (var j = 0; j < wrapped.length; j++) bodyLines.push(wrapped[j]);
    }
    var lm = ctx.measureText('Mg');
    var lineH = lm.height + 6;
    var visibleLines = Math.floor(bodyH / lineH);
    var maxScroll = Math.max(0, bodyLines.length - visibleLines);
    if (s.readScroll == null) s.readScroll = 0;
    if (s.readScroll < 0) s.readScroll = 0;
    if (s.readScroll > maxScroll) s.readScroll = maxScroll;

    ctx.clip(0, bodyTop, W, bodyH);
    for (var i = s.readScroll; i < bodyLines.length && i < s.readScroll + visibleLines + 1; i++) {
      ctx.fillText(bodyLines[i], PAD, bodyTop + (i - s.readScroll) * lineH);
    }
    ctx.unclip();
  },

  _renderCompose: function(ctx, env) {
    var W = env.w, H = env.h;
    var s = env.state;
    // A soft keyboard eats the bottom of the screen on touch-only devices; keep
    // the body box and the Send button above it (same rule as notes/habits).
    var keyboardInset = (env.system && env.system.keyboardInset) || 0;
    if (!keyboardInset && env.system && env.system.keyboardVisible &&
        env.system.hardwareKeyboard === false) {
      keyboardInset = Math.floor(H * 0.4);
    }
    H -= Math.max(0, Math.min(Math.floor(H * 0.6), keyboardInset));

    // Back -> inbox is handled in onInput (only a claim there stops the pop).

    if (env.input.key === 'Tab') {
      if (s.composeFocus === 'to') s.composeFocus = 'subject';
      else if (s.composeFocus === 'subject') s.composeFocus = 'body';
      else s.composeFocus = 'to';
    }

    if (env.input.hit === 'field_to') s.composeFocus = 'to';
    if (env.input.hit === 'field_subject') s.composeFocus = 'subject';
    if (env.input.hit === 'field_body') s.composeFocus = 'body';

    var key = env.input.key;
    var text = env.input.text;

    if (s.composeFocus === 'body') {
      var lines = s.composeLines;
      if (!lines) { lines = ['']; s.composeLines = lines; }
      var cl = s.composeCursorLine;
      var cc = s.composeCursorCol;

      if (key === 'Backspace') {
        if (cc > 0) { lines[cl] = lines[cl].slice(0, cc - 1) + lines[cl].slice(cc); cc--; }
        else if (cl > 0) { cc = lines[cl - 1].length; lines[cl - 1] += lines[cl]; lines.splice(cl, 1); cl--; }
      } else if (key === 'Enter') {
        lines.splice(cl + 1, 0, lines[cl].slice(cc)); lines[cl] = lines[cl].slice(0, cc); cl++; cc = 0;
      } else if (key === 'ArrowUp' && cl > 0) { cl--; cc = Math.min(cc, lines[cl].length); }
      else if (key === 'ArrowDown' && cl < lines.length - 1) { cl++; cc = Math.min(cc, lines[cl].length); }
      else if (key === 'ArrowLeft') { if (cc > 0) cc--; else if (cl > 0) { cl--; cc = lines[cl].length; } }
      else if (key === 'ArrowRight') { if (cc < lines[cl].length) cc++; else if (cl < lines.length - 1) { cl++; cc = 0; } }
      else if (text && key !== 'Escape' && key !== 'Tab') { lines[cl] = lines[cl].slice(0, cc) + text + lines[cl].slice(cc); cc += text.length; }

      s.composeCursorLine = cl;
      s.composeCursorCol = cc;
      s.composeBody = lines.join('\n');
    }

    // Send
    if (env.input.hit === 'send_btn') {
      if (s.composeTo.length > 0 && s.composeSubject.length > 0) {
        var newEmail = {
          id: s.nextId++, from: 'me', to: s.composeTo, subject: s.composeSubject,
          body: s.composeBody, date: Date.now(), read: true, folder: 'sent'
        };
        s.emails.push(newEmail);

        if (s.serverUrl) {
          sendEmail(env, s.composeTo, s.composeSubject, s.composeBody, function(err) {
            if (err) newEmail.sendError = err;
          });
        }

        s.view = 'inbox'; s.folder = 'sent';
        return;
      }
    }

    ctx.clear('#FFFFFF');
    ctx.setColor('#000000');

    var ly = layoutY(drawHeader(ctx, env, 'Compose'));

    if (_sending) {
      ctx.setFont(FONT.small);
      ctx.fillText('Sending...', W - PAD - 80, ly.y - GAP);
    }

    // Touch-sized fields: a flat 48 stayed 48 raw pixels while PAD/GAP/FONT
    // were dpi-scaled, so on a 1084x2412 panel the boxes were ~15px slivers.
    var fieldH = uiTouchSize(env, 48);
    ctx.setFont(FONT.body);
    var lm = ctx.measureText('Mg');
    // One label column: To: and Subj: share the widest label's width so the
    // two field boxes start at the same x.
    var labelW = Math.max(ctx.measureText('To:').width, ctx.measureText('Subj:').width) + GAP;
    var fieldX = PAD + labelW;
    var fieldW = W - PAD * 2 - labelW;

    ctx.fillText('To:', PAD, ly.y + Math.floor((fieldH - lm.height) / 2));
    var toField = inputField(ctx, env, s, 'composeTo', {
      id: 'field_to',
      focusKey: 'composeFocus',
      focusValue: 'to',
      x: fieldX,
      y: ly.y,
      w: fieldW,
      h: fieldH,
      lineWidth: RULE,
      placeholder: 'recipient'
    });
    // Advance one field per Enter: setting focus here used to let the subject
    // field consume the same keypress and jump straight past it to the body.
    var advanced = false;
    if (toField.submitted) { s.composeFocus = 'subject'; advanced = true; }
    ly.advance(fieldH + GAP);

    ctx.setFont(FONT.body);
    ctx.fillText('Subj:', PAD, ly.y + Math.floor((fieldH - lm.height) / 2));
    var subjectField = inputField(ctx, env, s, 'composeSubject', {
      id: 'field_subject',
      focusKey: 'composeFocus',
      focusValue: 'subject',
      x: fieldX,
      y: ly.y,
      w: fieldW,
      h: fieldH,
      lineWidth: RULE,
      placeholder: 'subject'
    });
    if (subjectField.submitted && !advanced) s.composeFocus = 'body';
    ly.advance(fieldH + GAP);

    ly.rule(ctx, W - PAD * 2, PAD);

    var sendBtnH = uiTouchSize(env, 48);
    var bodyTop = ly.y;
    var bodyH = H - ly.y - sendBtnH - PAD * 2;

    ctx.setLineWidth(RULE);
    ctx.strokeRect(PAD, bodyTop, W - PAD * 2, bodyH);
    ctx.setLineWidth(1);
    env.hitZone(PAD, bodyTop, W - PAD * 2, bodyH, 'field_body');

    var lines = s.composeLines || [''];
    ctx.setFont(FONT.body);
    var lineH = lm.height + 4;
    var visLines = Math.floor((bodyH - GAP * 2) / lineH);

    var cl = s.composeCursorLine;
    if (cl < s.composeScrollY) s.composeScrollY = cl;
    if (cl >= s.composeScrollY + visLines) s.composeScrollY = cl - visLines + 1;
    var scrollY = s.composeScrollY || 0;

    ctx.clip(PAD + 2, bodyTop + 2, W - PAD * 2 - 4, bodyH - 4);
    for (var i = scrollY; i < lines.length && i < scrollY + visLines + 1; i++) {
      var curLineY = bodyTop + GAP + (i - scrollY) * lineH;
      ctx.fillText(lines[i], PAD + GAP, curLineY);
      if (s.composeFocus === 'body' && i === cl && Math.floor(Date.now() / 500) % 2 === 0) {
        var cc2 = Math.min(s.composeCursorCol, lines[i].length);
        ctx.fillRect(PAD + GAP + ctx.measureText(lines[i].slice(0, cc2)).width, curLineY, 2, lm.height);
      }
    }
    if (lines.length <= 1 && lines[0] === '' && s.composeFocus !== 'body') {
      ctx.fillText('Write your message...', PAD + GAP, bodyTop + GAP);
    }
    ctx.unclip();

    var sendY = H - sendBtnH - PAD;
    var canSend = s.composeTo.length > 0 && s.composeSubject.length > 0;
    var sendLabel = s.serverUrl ? 'Send' : 'Save Draft';
    drawButton(ctx, env, sendLabel, PAD, sendY, W - PAD * 2, sendBtnH, 'send_btn', { filled: canSend });

    env.timer(500 - (Date.now() % 500) + 10);
  },

  _wrapText: function(ctx, text, maxW) {
    if (!text || text.length === 0) return [''];
    var words = text.split(' ');
    var lines = [];
    var line = '';
    for (var i = 0; i < words.length; i++) {
      var test = line.length > 0 ? line + ' ' + words[i] : words[i];
      if (ctx.measureText(test).width > maxW && line.length > 0) {
        lines.push(line); line = words[i];
      } else { line = test; }
    }
    if (line.length > 0) lines.push(line);
    if (lines.length === 0) lines.push('');
    return lines;
  },

  destroy(env) { env.cancelTimers(); }
};

function mergeEmails(s, incoming) {
  var existing = {};
  for (var i = 0; i < s.emails.length; i++) {
    var e = s.emails[i];
    existing[e.from + '|' + e.subject + '|' + e.date] = true;
  }
  for (var i = 0; i < incoming.length; i++) {
    var e = incoming[i];
    if (!e.id) e.id = s.nextId++;
    if (!e.folder) e.folder = 'inbox';
    if (!e.date) e.date = Date.now();
    var key = e.from + '|' + e.subject + '|' + e.date;
    if (!existing[key]) {
      s.emails.push(e);
    }
  }
}
