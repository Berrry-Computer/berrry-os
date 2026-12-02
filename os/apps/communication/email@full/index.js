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

// Physical keys? env.system.hardwareKeyboard when the host reports it (Android,
// iOS), else the capability (the Kindle runner: false). Key hints only then.
function hasKeys(env) {
  var sys = env.system;
  if (sys && typeof sys.hardwareKeyboard === 'boolean') return sys.hardwareKeyboard;
  return !(env.capabilities && env.capabilities.hardwareKeyboard === false);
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

  // ALL input lives here; render() is draw-only. Back has to be, because a
  // return value from render means nothing to the runtime: the sub-view used to
  // close AND the unclaimed Back popped the nav stack, so backing out of a
  // draft left the app. The rest followed so that a tap or keystroke is applied
  // exactly once -- the compose caret timer re-rendered every 500ms and replayed
  // whatever pulse was still sitting on env.input.
  //
  // The fields and the inbox list are drawn `managed`, so their input halves
  // (fieldInput / pageListInput) run here instead.
  onInput(events, env) {
    return eachInputEvent(env, events, function (env) {
      var s = env.state;
      if (!s.emails) s.emails = [];
      // `true` means repaint, never handled, so an unclaimed Back still pops.
      if (backPressed(env)) {
        if (s.view && s.view !== 'inbox') { s.view = 'inbox'; return claimed(); }
        return true;   // unclaimed: the runtime pops
      }

      var hit = env.input.hit;
      var key = env.input.key;

      if (s.view === 'setup') {
        var setupKeys = ['serverUrl', 'authToken'];
        if (key === 'Tab') s.setupField = (s.setupField + 1) % setupKeys.length;
        for (var si = 0; si < setupKeys.length; si++) {
          fieldInput(env, s, setupKeys[si], {
            id: 'setup_' + si,
            focusKey: 'setupField',
            focusValue: si,
            focused: s.setupField === si
          });
        }
        if (hit === 'test_btn' && s.serverUrl) {
          fetchEmails(env, function(emails) {
            if (emails) {
              mergeEmails(s, emails);
              s.lastSync = Date.now();
              s.view = 'inbox';
            }
          });
        }
        if (hit === 'save_btn') s.view = 'inbox';
        return true;
      }

      if (s.view === 'read') {
        var email = null;
        for (var ri = 0; ri < s.emails.length; ri++) {
          if (s.emails[ri].id === s.readId) { email = s.emails[ri]; break; }
        }
        if (!email) { s.view = 'inbox'; return true; }
        if (hit === 'del_btn') {
          for (var di = 0; di < s.emails.length; di++) {
            if (s.emails[di].id === s.readId) { s.emails.splice(di, 1); break; }
          }
          s.view = 'inbox';
          return true;
        }
        if (hit === 'reply_btn' || key === 'r') {
          s.view = 'compose'; s.composeTo = email.from;
          s.composeSubject = 'Re: ' + email.subject.replace(/^Re: /, '');
          s.composeBody = ''; s.composeFocus = 'body'; s.composeLines = [''];
          s.composeCursorLine = 0; s.composeCursorCol = 0; s.composeScrollY = 0;
          return true;
        }
        // render clamps readScroll against the line count it measures.
        var sw = env.input.swipe;
        if (sw && sw.active) {
          if (sw.dir === 'up') s.readScroll = (s.readScroll || 0) + 3;
          if (sw.dir === 'down') s.readScroll = (s.readScroll || 0) - 3;
        }
        if (key === 'ArrowDown') s.readScroll = (s.readScroll || 0) + 1;
        if (key === 'ArrowUp') s.readScroll = (s.readScroll || 0) - 1;
        return true;
      }

      if (s.view === 'compose') {
        if (key === 'Tab') {
          if (s.composeFocus === 'to') s.composeFocus = 'subject';
          else if (s.composeFocus === 'subject') s.composeFocus = 'body';
          else s.composeFocus = 'to';
        }

        if (hit === 'field_to') s.composeFocus = 'to';
        if (hit === 'field_subject') s.composeFocus = 'subject';
        if (hit === 'field_body') s.composeFocus = 'body';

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

        // Same order as the old render pass: the body branch above, then the
        // two managed fields, so a keystroke reaches exactly one of them.
        var toRes = fieldInput(env, s, 'composeTo', {
          id: 'field_to', focusKey: 'composeFocus', focusValue: 'to'
        });
        var advanced = false;
        if (toRes.submitted) { s.composeFocus = 'subject'; advanced = true; }
        var subjRes = fieldInput(env, s, 'composeSubject', {
          id: 'field_subject', focusKey: 'composeFocus', focusValue: 'subject'
        });
        if (subjRes.submitted && !advanced) s.composeFocus = 'body';

        if (hit === 'send_btn' && s.composeTo.length > 0 && s.composeSubject.length > 0) {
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
        }
        return true;
      }

      // Inbox
      if (hit === 'tab_inbox') { s.folder = 'inbox'; s.scrollY = 0; }
      if (hit === 'tab_sent') { s.folder = 'sent'; s.scrollY = 0; }

      if (hit === 'compose_btn' || key === 'n') {
        s.view = 'compose';
        s.composeTo = ''; s.composeSubject = ''; s.composeBody = '';
        s.composeFocus = 'to'; s.composeLines = ['']; s.composeCursorLine = 0;
        s.composeCursorCol = 0; s.composeScrollY = 0;
        return true;
      }

      if (hit === 'setup_btn') { s.view = 'setup'; return true; }

      if (hit === 'refresh_btn' && s.serverUrl && !_fetching) {
        fetchEmails(env, function(emails) {
          if (emails) { mergeEmails(s, emails); s.lastSync = Date.now(); }
        });
        return true;
      }

      if (hit && hit.indexOf('email_') === 0) {
        var wantId = hit.slice(6);
        for (var ei = 0; ei < s.emails.length; ei++) {
          if (String(s.emails[ei].id) === wantId) {
            s.view = 'read'; s.readId = s.emails[ei].id; s.readScroll = 0;
            s.emails[ei].read = true;
            break;
          }
        }
        return true;
      }

      pageListInput(env, {});
      return true;
    });
  },

  // Retained tree (uiTreeMode) for the inbox and the reader; the setup form
  // and compose (text fields, a blinking caret) stay immediate.
  layout(env) {
    var v = env.state.view;
    if (v === 'setup' || v === 'compose' || !uiTreeMode(env)) return null;
    return this._tree(env);
  },

  render(ctx, env) {
    var s = env.state;
    if (!s.emails) s.emails = [];

    if (s.view === 'setup') {
      this._renderSetup(ctx, env);
    } else if (s.view === 'compose') {
      this._renderCompose(ctx, env);
    } else {
      ctx.clear('#FFFFFF');
      if (!uiTreeMode(env)) uiPaintTree(ctx, env, this._tree(env));
    }
  },

  _tree: function(env) {
    var s = env.state;
    if (!s.emails) s.emails = [];
    if (s.view === 'read') {
      var t = this._readTree(env);
      if (t) return t;
    }
    return this._inboxTree(env);
  },

  _renderSetup: function(ctx, env) {
    var W = env.w, H = env.h;
    var s = env.state;

    // Back -> inbox is handled in onInput (only a claim there stops the pop).

    ctx.clear('#FFFFFF');
    ctx.setColor('#000000');

    var ly = layoutY(drawHeader(ctx, env, 'Email setup'));

    var fields = [
      { key: 'serverUrl', label: 'Server URL', placeholder: 'https://your-email-proxy.com' },
      { key: 'authToken', label: 'Auth Token', placeholder: 'optional bearer token' }
    ];

    var fieldH = uiTouchSize(env, 48);
    for (var i = 0; i < fields.length; i++) {
      var f = fields[i];
      var focused = s.setupField === i;

      ly.y = sectionLabel(ctx, env, f.label, ly.y);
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
        managed: true,
        placeholder: f.placeholder
      });
      ly.advance(fieldH + GAP * 2);
    }

    ctx.setFont(FONT.small);
    var infoLH = textHeight(ctx) + uiPx(env, 4);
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
      ly.advance(infoLH);
    }

    ly.gap(GAP * 2);
    var setupBtnH = Math.max(uiPx(env, 48), uiMinTouchPx(env) - GAP);
    drawButton(ctx, env, 'Test connection', PAD, ly.y, W - PAD * 2, setupBtnH, 'test_btn', { size: FONT.body });
    ly.advance(Math.max(48, setupBtnH) + GAP);
    drawButton(ctx, env, 'Save', PAD, ly.y, W - PAD * 2, setupBtnH, 'save_btn', { filled: true, size: FONT.body });
  },

  _inboxTree: function(env) {
    var W = env.w, H = env.h;
    var s = env.state;

    // Folder tabs, Compose, Setup, Sync and the row taps are handled in onInput.

    // Setup (+ Sync when connected) as header actions, so they stay inside the
    // header band and clear the rule (were hand-drawn 48px tall and straddled
    // it). actions[0] is rightmost, so Setup sits at the far right.
    var acts = [{ label: 'Setup', id: 'setup_btn' }];
    if (s.serverUrl) acts.push({ label: _fetching ? '...' : 'Sync', id: 'refresh_btn' });
    var hopts = { actions: acts };
    var kids = [ui.header(env, 'Email', hopts)];
    var y = uiHeaderHeight(env, hopts);

    // Status bar
    var statusText = s.serverUrl
      ? (_fetching ? 'Syncing...' : (_fetchError ? 'Error: ' + _fetchError : 'Connected'))
      : 'Local mode - tap Setup to connect';
    var stY = y;
    kids.push(card('status', 0, stY, W, FONT.small + GAP, [statusText, W, stY], function(ctx) {
      ctx.setColor('#000000');
      ctx.setFont(FONT.small);
      ctx.fillText(statusText, PAD, stY);
    }));
    y += FONT.small + GAP;

    // Folder tabs: joined plain keys, the open folder on (round 4).
    y += GAP;
    var tabH = uiPx(env, 44);
    var inboxCount = 0;
    for (var i = 0; i < s.emails.length; i++) {
      if (s.emails[i].folder === 'inbox' && !s.emails[i].read) inboxCount++;
    }
    var inboxLabel = 'Inbox' + (inboxCount > 0 ? ' (' + inboxCount + ')' : '');
    var tabY = y, sel = s.folder === 'sent' ? 1 : 0;
    kids.push(card('tabs', PAD, tabY, W - PAD * 2, tabH,
      [inboxLabel, sel, W, tabY, tabH, env.input.pressed], function(ctx) {  // lint-render-input: allow
        ctx.setColor('#000000');
        drawSegmented(ctx, env, [inboxLabel, 'Sent'], PAD, tabY, W - PAD * 2, tabH,
                      sel, ['tab_inbox', 'tab_sent']);
      }));
    y += tabH + GAP * 2;

    var emails = [];
    for (var i = 0; i < s.emails.length; i++) {
      if (s.emails[i].folder === s.folder) emails.push(s.emails[i]);
    }
    emails.sort(function(a, b) { return b.date - a.date; });

    // Compose button
    var btnH = Math.max(uiPx(env, 56), uiMinTouchPx(env));
    var btnY = H - btnH - PAD;
    var composeLabel = hasKeys(env) ? 'Compose (N)' : 'Compose';
    kids.push(card('compose', PAD, btnY, W - PAD * 2, btnH,
      [composeLabel, W, btnY, btnH, pressing(env, PAD, btnY, W - PAD * 2, btnH)], function(ctx) {
        drawButton(ctx, env, composeLabel, PAD, btnY, W - PAD * 2, btnH, 'compose_btn', { filled: true, size: FONT.body });
      }));

    var listH = btnY - y - GAP - uiPagerHeight(env);
    // Round 4: sender (bold when unread) + date caption, subject, a plain
    // first-line caption; line heights measured so the row scales.
    var mc = env._ctx;
    mc.save();
    mc.setFont(FONT.body);
    var lineB = textHeight(mc);
    mc.setFont(FONT.small);
    var lineS = textHeight(mc);
    mc.restore();
    var rowH = Math.max(lineB * 2 + lineS + GAP * 4, uiMinTouchPx(env));

    if (emails.length === 0) {
      var ey = y;
      kids.push(card('empty', 0, ey, W, btnY - ey, [W, ey], function(ctx) {
        ctx.setColor('#000000');
        ctx.setFont(FONT.body);
        centerText(ctx, 'No emails', ey + 40, W);
      }));
    } else {
      var folder = s.folder;
      kids.push(ui.pageList(env, {
        items: emails, y: y, h: listH, rowH: rowH, stateKey: 'page',
        // The rows' emails, and the hour (a stamp turns from a clock time into
        // a date after a day).
        version: [folder, emails.map(function(e) {
          return [e.id, e.read, e.from, e.to, e.subject, (e.body || '').split('\n')[0], e.date];
        }), Math.floor(Date.now() / 3600000), lineB, lineS],
        renderItem: function(i, x, iy, w, ctx) {
          var email = emails[i];
          var hitId = 'email_' + email.id;
          var pressed = env.input.pressed === hitId;  // lint-render-input: allow
          if (pressed) { ctx.fillRect(x - PAD, iy, w + PAD * 2, rowH); ctx.setColor('#FFFFFF'); }

          var top = iy + GAP + Math.floor(GAP / 2);
          if (!email.read) ctx.fillCircle(x - Math.floor(PAD / 2), top + Math.floor(lineB / 2), Math.max(3, Math.round(FONT.small * 0.28)));
          var dateStr = _formatDate(email.date);
          ctx.setFont(FONT.small);
          var dm = ctx.measureText(dateStr);
          ctx.fillText(dateStr, x + w - dm.width, top + Math.floor((lineB - lineS) / 2));
          ctx.setFont(FONT.body, email.read ? undefined : 'bold');
          var sender = folder === 'sent' ? 'To: ' + email.to : email.from;
          ctx.fillText(truncateText(ctx, sender, w - dm.width - GAP * 2), x, top);
          ctx.setFont(FONT.body);
          ctx.fillText(truncateText(ctx, email.subject, w), x, top + lineB + Math.floor(GAP / 2));
          ctx.setFont(FONT.small);
          ctx.fillText(truncateText(ctx, (email.body || '').split('\n')[0], w), x, top + lineB * 2 + GAP);
          if (pressed) ctx.setColor('#000000');
          ctx.fillRect(x, iy + rowH - RULE, w, RULE);
          env.hitZone(x - PAD, iy, w + PAD * 2, rowH, hitId);
        }
      }));
    }

    if (_fetching) env.timer(300);
    return ui.zstack({ key: 'inbox' }, kids);
  },

  _readTree: function(env) {
    var W = env.w, H = env.h;
    var s = env.state;
    var email = null;
    for (var i = 0; i < s.emails.length; i++) {
      if (s.emails[i].id === s.readId) { email = s.emails[i]; break; }
    }
    if (!email) { s.view = 'inbox'; return null; }

    // Back, Reply, Del and body scrolling are handled in onInput.

    // Round 4: Reply and Delete are header actions (they used to be 48px keys
    // hand-drawn over the header band, truncating to "Re...").
    var hopts = { actions: [{ label: 'Delete', id: 'del_btn' }, { label: 'Reply', id: 'reply_btn' }] };
    var top = uiHeaderHeight(env, hopts);
    var self = this;

    // Measure first so readScroll is clamped before it becomes a dep.
    var mc = env._ctx;
    mc.save();
    mc.setFont(FONT.title, 'bold');
    var bodyTop = top + this._wrapText(mc, email.subject, W - PAD * 2).length * (textHeight(mc) + uiPx(env, 4)) + GAP;
    mc.setFont(FONT.small);
    bodyTop += (textHeight(mc) + GAP) * 3 + RULE + GAP + GAP;
    mc.setFont(FONT.body);
    var nLines = 0;
    var rawLines = (email.body || '').split('\n');
    for (var r = 0; r < rawLines.length; r++) nLines += this._wrapText(mc, rawLines[r], W - PAD * 2).length;
    var visible = Math.floor((H - bodyTop - PAD) / (mc.measureText('Mg').height + 6));
    mc.restore();
    var maxScroll = Math.max(0, nLines - visible);
    if (s.readScroll == null || s.readScroll < 0) s.readScroll = 0;
    if (s.readScroll > maxScroll) s.readScroll = maxScroll;

    var body = card('body', 0, top, W, H - top,
      [email.id, email.subject, email.from, email.to, email.date, email.body || '', s.readScroll,
       Math.floor(Date.now() / 3600000), W, H, top], function(ctx) {
      ctx.setColor('#000000');
      var ly = layoutY(top);

      ctx.setFont(FONT.title, 'bold');
      var subjLines = self._wrapText(ctx, email.subject, W - PAD * 2);
      for (var i = 0; i < subjLines.length; i++) {
        ctx.fillText(subjLines[i], PAD, ly.y);
        ly.advance(textHeight(ctx) + uiPx(env, 4));
      }
      ly.gap();

      ctx.setFont(FONT.small);
      var metaLH = textHeight(ctx) + GAP;
      ctx.fillText('From: ' + email.from, PAD, ly.y); ly.advance(metaLH);
      ctx.fillText('To: ' + email.to, PAD, ly.y); ly.advance(metaLH);
      ctx.fillText(_formatDate(email.date), PAD, ly.y); ly.advance(metaLH);
      ly.rule(ctx, W - PAD * 2, PAD);
      ly.gap();

      var bodyTop = ly.y;
      var bodyH = H - bodyTop - PAD;
      ctx.setFont(FONT.body);
      var bodyLines = [];
      var rawLines = (email.body || '').split('\n');
      for (var i = 0; i < rawLines.length; i++) {
        var wrapped = self._wrapText(ctx, rawLines[i], W - PAD * 2);
        for (var j = 0; j < wrapped.length; j++) bodyLines.push(wrapped[j]);
      }
      var lm = ctx.measureText('Mg');
      var lineH = lm.height + 6;
      var visibleLines = Math.floor(bodyH / lineH);

      ctx.clip(0, bodyTop, W, bodyH);
      for (var i = s.readScroll; i < bodyLines.length && i < s.readScroll + visibleLines + 1; i++) {
        ctx.fillText(bodyLines[i], PAD, bodyTop + (i - s.readScroll) * lineH);
      }
      ctx.unclip();
    });
    return ui.zstack({ key: 'read' }, [ui.header(env, 'Email', hopts), body]);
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

    // Back, focus changes, body editing and Send are handled in onInput.

    ctx.clear('#FFFFFF');
    ctx.setColor('#000000');

    var ly = layoutY(drawHeader(ctx, env, 'Compose'));

    if (_sending) {
      ctx.setFont(FONT.small);
      rightText(ctx, 'Sending...', ly.y - GAP * 2 - textHeight(ctx), W - PAD);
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
    inputField(ctx, env, s, 'composeTo', {
      id: 'field_to',
      focusKey: 'composeFocus',
      focusValue: 'to',
      x: fieldX,
      y: ly.y,
      w: fieldW,
      h: fieldH,
      managed: true,
      placeholder: 'recipient'
    });
    ly.advance(fieldH + GAP);

    ctx.setFont(FONT.body);
    ctx.fillText('Subj:', PAD, ly.y + Math.floor((fieldH - lm.height) / 2));
    inputField(ctx, env, s, 'composeSubject', {
      id: 'field_subject',
      focusKey: 'composeFocus',
      focusValue: 'subject',
      x: fieldX,
      y: ly.y,
      w: fieldW,
      h: fieldH,
      managed: true,
      placeholder: 'subject'
    });
    ly.advance(fieldH + GAP * 2);

    var sendBtnH = Math.max(uiPx(env, 56), uiMinTouchPx(env));
    var bodyTop = ly.y;
    var bodyH = H - ly.y - sendBtnH - PAD * 2;

    ctx.setLineWidth(uiLine(env, 2));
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
      if (s.composeFocus === 'body' && i === cl && (!layersAnimate(env) || Math.floor(Date.now() / 500) % 2 === 0)) {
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
    var sendLabel = s.serverUrl ? 'Send' : 'Save draft';
    drawButton(ctx, env, sendLabel, PAD, sendY, W - PAD * 2, sendBtnH, 'send_btn', { filled: canSend, size: FONT.body });

    if (layersAnimate(env)) env.timer(500 - (Date.now() % 500) + 10);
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

// One retained block: the old immediate draw code in widget coordinates, its
// hit zones kept as layer hits, repainted only when deps change.
function card(key, x, y, w, h, deps, draw) {
  return ui.canvas({ key: key, x: x, y: y, w: w, h: h, origin: 'widget', zones: true,
                     deps: deps, transition: _UI_CUT, draw: draw }).enter({ opacity: 1, scale: 1 });
}
