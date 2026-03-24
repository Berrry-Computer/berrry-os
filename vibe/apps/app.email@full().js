var _mockEmails = [
  { id: 1, from: 'Alice Chen', to: 'me', subject: 'Project update', body: 'Hey! Just wanted to let you know the new build is ready for testing. I pushed the changes to the staging branch.\n\nLet me know if you run into any issues.', date: Date.now() - 3600000, read: false, folder: 'inbox' },
  { id: 2, from: 'Bob Martinez', to: 'me', subject: 'Lunch tomorrow?', body: 'Are you free for lunch tomorrow around noon? There is a new ramen place downtown I have been wanting to try.', date: Date.now() - 7200000, read: false, folder: 'inbox' },
  { id: 3, from: 'GitHub', to: 'me', subject: 'New pull request #42', body: 'vgrichina opened a new pull request:\n\nFix hot reload for inactive widgets\n\nThis PR addresses the issue where widgets that are not currently visible would not properly reload when their source files change.', date: Date.now() - 86400000, read: true, folder: 'inbox' },
  { id: 4, from: 'Clara Wong', to: 'me', subject: 'Design feedback', body: 'Hi,\n\nI reviewed the mockups you sent over. Overall they look great! A few suggestions:\n\n1. The header font could be a bit larger\n2. Add more padding between sections\n3. The icon set is clean, nice work\n\nLet me know when the next iteration is ready.\n\nBest,\nClara', date: Date.now() - 172800000, read: true, folder: 'inbox' },
  { id: 5, from: 'Newsletter', to: 'me', subject: 'Weekly digest: Top stories', body: 'Here are this week\'s top stories:\n\n- New e-ink display technology promises 60fps refresh\n- Open source project reaches 10k stars\n- Interview with the creator of Minimal Phone\n\nRead more at our website.', date: Date.now() - 259200000, read: true, folder: 'inbox' },
  { id: 6, from: 'me', to: 'Alice Chen', subject: 'Re: Project update', body: 'Thanks Alice! I will check it out this afternoon and report back.', date: Date.now() - 3000000, read: true, folder: 'sent' },
];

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
    if (!s.emails || !Array.isArray(s.emails)) {
      s.emails = _mockEmails;
    }
    initState(env, {
      view: 'inbox',
      folder: 'inbox',
      readId: null,
      scrollY: 0,
      nextId: 100,
      // compose fields
      composeTo: '',
      composeSubject: '',
      composeBody: '',
      composeFocus: 'to',
      composeLines: null,
      composeCursorLine: 0,
      composeCursorCol: 0,
      composeScrollY: 0,
    });
  },

  render(ctx, env) {
    var s = env.state;
    if (!s.emails) { s.emails = _mockEmails; s.view = 'inbox'; s.nextId = 100; }

    if (s.view === 'read') {
      this._renderRead(ctx, env);
    } else if (s.view === 'compose') {
      this._renderCompose(ctx, env);
    } else {
      this._renderInbox(ctx, env);
    }
  },

  _renderInbox: function(ctx, env) {
    var W = env.w, H = env.h;
    var s = env.state;

    if (handleBack(env)) return;

    // Handle folder switch
    if (env.input.hit === 'tab_inbox') { s.folder = 'inbox'; s.scrollY = 0; }
    if (env.input.hit === 'tab_sent') { s.folder = 'sent'; s.scrollY = 0; }

    // Handle compose button
    if (env.input.hit === 'compose_btn' || env.input.key === 'n') {
      s.view = 'compose';
      s.composeTo = '';
      s.composeSubject = '';
      s.composeBody = '';
      s.composeFocus = 'to';
      s.composeLines = [''];
      s.composeCursorLine = 0;
      s.composeCursorCol = 0;
      s.composeScrollY = 0;
      return;
    }

    ctx.clear('#FFFFFF');
    ctx.setColor('#000000');

    // Header
    var y = drawHeader(ctx, env, 'EMAIL');
    y += GAP;

    // Folder tabs
    var tabW = Math.floor((W - PAD * 2) / 2);
    var tabH = 36;
    var inboxCount = 0;
    for (var i = 0; i < s.emails.length; i++) {
      if (s.emails[i].folder === 'inbox' && !s.emails[i].read) inboxCount++;
    }
    var inboxLabel = 'Inbox' + (inboxCount > 0 ? ' (' + inboxCount + ')' : '');
    drawButton(ctx, env, inboxLabel, PAD, y, tabW - GAP / 2, tabH, 'tab_inbox', { filled: s.folder === 'inbox' });
    drawButton(ctx, env, 'Sent', PAD + tabW + GAP / 2, y, tabW - GAP / 2, tabH, 'tab_sent', { filled: s.folder === 'sent' });
    y += tabH + GAP * 2;

    // Filter emails by folder
    var emails = [];
    for (var i = 0; i < s.emails.length; i++) {
      if (s.emails[i].folder === s.folder) emails.push(s.emails[i]);
    }
    emails.sort(function(a, b) { return b.date - a.date; });

    // Compose button (bottom)
    var btnH = 48;
    var btnY = H - btnH - PAD;
    drawButton(ctx, env, 'Compose (N)', PAD, btnY, W - PAD * 2, btnH, 'compose_btn', { filled: true });

    // Email list
    var listH = btnY - y - GAP;
    var rowH = 72;

    if (emails.length === 0) {
      ctx.setFont(FONT.body);
      centerText(ctx, 'No emails', y + 40, W);
    } else {
      var self = this;
      scrollList(ctx, env, {
        items: emails, y: y, h: listH, rowH: rowH,
        renderItem: function(i, x, iy, w) {
          var email = emails[i];
          var hitId = 'email_' + email.id;
          var pressed = env.input.pressed === hitId;

          if (pressed) {
            ctx.fillRect(x - PAD, iy, w + PAD * 2, rowH);
            ctx.setColor('#FFFFFF');
          }

          // Unread indicator
          if (!email.read) {
            ctx.fillCircle(x + 6, iy + 20, 4);
          }

          // Sender
          ctx.setFont(email.read ? FONT.body : FONT.title);
          var sender = s.folder === 'sent' ? 'To: ' + email.to : email.from;
          var senderTrunc = truncateText(ctx, sender, w - 100);
          ctx.fillText(senderTrunc, x + 20, iy + 6);

          // Date (right-aligned)
          ctx.setFont(FONT.small);
          var dateStr = _formatDate(email.date);
          var dm = ctx.measureText(dateStr);
          ctx.fillText(dateStr, x + w - dm.width, iy + 10);

          // Subject
          ctx.setFont(FONT.body);
          var subjTrunc = truncateText(ctx, email.subject, w - 20);
          ctx.fillText(subjTrunc, x + 20, iy + 30);

          // Preview
          ctx.setFont(FONT.small);
          if (!pressed) ctx.setColor('#666666');
          var preview = email.body.split('\n')[0];
          var prevTrunc = truncateText(ctx, preview, w - 20);
          ctx.fillText(prevTrunc, x + 20, iy + 50);

          if (pressed) ctx.setColor('#000000');
          else ctx.setColor('#000000');

          // Separator
          ctx.fillRect(x + 20, iy + rowH - 1, w - 20, 1);
          env.hitZone(x - PAD, iy, w + PAD * 2, rowH, hitId);

          if (env.input.hit === hitId) {
            s.view = 'read';
            s.readId = email.id;
            s.readScroll = 0;
            email.read = true;
          }
        }
      });
    }
  },

  _renderRead: function(ctx, env) {
    var W = env.w, H = env.h;
    var s = env.state;

    var email = null;
    for (var i = 0; i < s.emails.length; i++) {
      if (s.emails[i].id === s.readId) { email = s.emails[i]; break; }
    }
    if (!email) { s.view = 'inbox'; return; }

    // Back
    if (env.input.key === 'Escape' || env.input.hit === 'back_btn') {
      s.view = 'inbox';
      return;
    }

    // Delete
    if (env.input.hit === 'del_btn') {
      for (var i = 0; i < s.emails.length; i++) {
        if (s.emails[i].id === s.readId) { s.emails.splice(i, 1); break; }
      }
      s.view = 'inbox';
      return;
    }

    // Reply
    if (env.input.hit === 'reply_btn' || env.input.key === 'r') {
      s.view = 'compose';
      s.composeTo = email.from;
      s.composeSubject = 'Re: ' + email.subject.replace(/^Re: /, '');
      s.composeBody = '';
      s.composeFocus = 'body';
      s.composeLines = [''];
      s.composeCursorLine = 0;
      s.composeCursorCol = 0;
      s.composeScrollY = 0;
      return;
    }

    ctx.clear('#FFFFFF');
    ctx.setColor('#000000');

    // Header
    var y = PAD;
    ctx.setFont(FONT.back);
    var backPressed = env.input.pressed === 'back_btn';
    if (backPressed) {
      ctx.fillRect(0, 0, PAD + 100, PAD * 2 + GAP);
      ctx.setColor('#FFFFFF');
    }
    drawIcon(ctx, 'back', PAD, y - 2, 16, 20);
    ctx.fillText('Back', PAD + 18, y);
    if (backPressed) ctx.setColor('#000000');
    env.hitZone(0, 0, PAD + 100, PAD * 2 + GAP, 'back_btn');

    // Action buttons top-right
    ctx.setFont(FONT.small);
    drawButton(ctx, env, 'Reply', W - PAD - 130, y - 4, 60, 28, 'reply_btn');
    drawButton(ctx, env, 'Del', W - PAD - 60, y - 4, 60, 28, 'del_btn');

    y += 24 + GAP;
    ctx.fillRect(PAD, y, W - PAD * 2, RULE);
    y += RULE + GAP * 2;

    // Subject
    ctx.setFont(FONT.title);
    var subjLines = this._wrapText(ctx, email.subject, W - PAD * 2);
    for (var i = 0; i < subjLines.length; i++) {
      ctx.fillText(subjLines[i], PAD, y);
      y += ctx.measureText(subjLines[i]).height + 4;
    }
    y += GAP;

    // From / To / Date
    ctx.setFont(FONT.small);
    ctx.fillText('From: ' + email.from, PAD, y);
    y += 20;
    ctx.fillText('To: ' + email.to, PAD, y);
    y += 20;
    ctx.fillText(_formatDate(email.date), PAD, y);
    y += 20 + GAP;

    // Separator
    ctx.fillRect(PAD, y, W - PAD * 2, 1);
    y += 1 + GAP * 2;

    // Body with scroll
    var bodyTop = y;
    var bodyH = H - bodyTop - PAD;

    // Scroll handling
    var sw = env.input.swipe;
    if (sw && sw.active) {
      if (sw.dir === 'up') s.readScroll = (s.readScroll || 0) + 3;
      if (sw.dir === 'down') s.readScroll = (s.readScroll || 0) - 3;
    }
    if (env.input.key === 'ArrowDown') s.readScroll = (s.readScroll || 0) + 1;
    if (env.input.key === 'ArrowUp') s.readScroll = (s.readScroll || 0) - 1;

    ctx.setFont(FONT.body);
    var bodyLines = [];
    var rawLines = email.body.split('\n');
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
      var ly = bodyTop + (i - s.readScroll) * lineH;
      ctx.fillText(bodyLines[i], PAD, ly);
    }
    ctx.unclip();
  },

  _renderCompose: function(ctx, env) {
    var W = env.w, H = env.h;
    var s = env.state;

    // Back / cancel
    if (env.input.key === 'Escape' || env.input.hit === 'back_btn') {
      s.view = 'inbox';
      return;
    }

    // Tab between fields
    if (env.input.key === 'Tab') {
      if (s.composeFocus === 'to') s.composeFocus = 'subject';
      else if (s.composeFocus === 'subject') s.composeFocus = 'body';
      else s.composeFocus = 'to';
    }

    // Focus tap
    if (env.input.hit === 'field_to') s.composeFocus = 'to';
    if (env.input.hit === 'field_subject') s.composeFocus = 'subject';
    if (env.input.hit === 'field_body') s.composeFocus = 'body';

    // Text input for focused field
    var key = env.input.key;
    var text = env.input.text;

    if (s.composeFocus === 'to' || s.composeFocus === 'subject') {
      var field = s.composeFocus === 'to' ? 'composeTo' : 'composeSubject';
      if (key === 'Backspace') {
        s[field] = s[field].slice(0, -1);
      } else if (key === 'Enter') {
        // Move to next field
        s.composeFocus = s.composeFocus === 'to' ? 'subject' : 'body';
      } else if (text && key !== 'Escape' && key !== 'Tab') {
        s[field] += text;
      }
    } else if (s.composeFocus === 'body') {
      var lines = s.composeLines;
      if (!lines) { lines = ['']; s.composeLines = lines; }
      var cl = s.composeCursorLine;
      var cc = s.composeCursorCol;

      if (key === 'Backspace') {
        if (cc > 0) {
          lines[cl] = lines[cl].slice(0, cc - 1) + lines[cl].slice(cc);
          cc--;
        } else if (cl > 0) {
          cc = lines[cl - 1].length;
          lines[cl - 1] += lines[cl];
          lines.splice(cl, 1);
          cl--;
        }
      } else if (key === 'Enter') {
        var before = lines[cl].slice(0, cc);
        var after = lines[cl].slice(cc);
        lines[cl] = before;
        lines.splice(cl + 1, 0, after);
        cl++;
        cc = 0;
      } else if (key === 'ArrowUp' && cl > 0) {
        cl--;
        cc = Math.min(cc, lines[cl].length);
      } else if (key === 'ArrowDown' && cl < lines.length - 1) {
        cl++;
        cc = Math.min(cc, lines[cl].length);
      } else if (key === 'ArrowLeft') {
        if (cc > 0) cc--;
        else if (cl > 0) { cl--; cc = lines[cl].length; }
      } else if (key === 'ArrowRight') {
        if (cc < lines[cl].length) cc++;
        else if (cl < lines.length - 1) { cl++; cc = 0; }
      } else if (text && key !== 'Escape' && key !== 'Tab') {
        lines[cl] = lines[cl].slice(0, cc) + text + lines[cl].slice(cc);
        cc += text.length;
      }

      s.composeCursorLine = cl;
      s.composeCursorCol = cc;
      s.composeBody = lines.join('\n');
    }

    // Send
    if (env.input.hit === 'send_btn') {
      if (s.composeTo.length > 0 && s.composeSubject.length > 0) {
        var newEmail = {
          id: s.nextId++,
          from: 'me',
          to: s.composeTo,
          subject: s.composeSubject,
          body: s.composeBody,
          date: Date.now(),
          read: true,
          folder: 'sent'
        };
        s.emails.push(newEmail);
        env.vibrate(50);
        s.view = 'inbox';
        s.folder = 'sent';
        return;
      }
    }

    ctx.clear('#FFFFFF');
    ctx.setColor('#000000');

    // Header
    var y = PAD;
    ctx.setFont(FONT.back);
    var backPressed = env.input.pressed === 'back_btn';
    if (backPressed) {
      ctx.fillRect(0, 0, PAD + 100, PAD * 2 + GAP);
      ctx.setColor('#FFFFFF');
    }
    drawIcon(ctx, 'back', PAD, y - 2, 16, 20);
    ctx.fillText('Cancel', PAD + 18, y);
    if (backPressed) ctx.setColor('#000000');
    env.hitZone(0, 0, PAD + 100, PAD * 2 + GAP, 'back_btn');

    ctx.setFont(FONT.title);
    var ttm = ctx.measureText('Compose');
    ctx.fillText('Compose', Math.floor((W - ttm.width) / 2), y);
    y += ttm.height + GAP;
    ctx.fillRect(PAD, y, W - PAD * 2, RULE);
    y += RULE + GAP * 2;

    // To field
    var fieldH = 36;
    ctx.setFont(FONT.body);
    ctx.fillText('To:', PAD, y + 8);
    var labelW = ctx.measureText('To:').width + GAP;
    drawTextField(ctx, env, s.composeTo, PAD + labelW, y, W - PAD * 2 - labelW, fieldH, 'field_to', {
      focused: s.composeFocus === 'to', placeholder: 'recipient'
    });
    y += fieldH + GAP;

    // Subject field
    ctx.fillText('Subj:', PAD, y + 8);
    labelW = ctx.measureText('Subj:').width + GAP;
    drawTextField(ctx, env, s.composeSubject, PAD + labelW, y, W - PAD * 2 - labelW, fieldH, 'field_subject', {
      focused: s.composeFocus === 'subject', placeholder: 'subject'
    });
    y += fieldH + GAP;

    // Separator
    ctx.fillRect(PAD, y, W - PAD * 2, 1);
    y += 1 + GAP;

    // Body area
    var sendBtnH = 48;
    var bodyTop = y;
    var bodyH = H - y - sendBtnH - PAD * 2;

    // Body text editing area
    ctx.strokeRect(PAD, bodyTop, W - PAD * 2, bodyH);
    env.hitZone(PAD, bodyTop, W - PAD * 2, bodyH, 'field_body');

    var lines = s.composeLines || [''];
    ctx.setFont(FONT.body);
    var lm = ctx.measureText('Mg');
    var lineH = lm.height + 4;
    var visLines = Math.floor((bodyH - GAP * 2) / lineH);

    // Auto-scroll
    var cl = s.composeCursorLine;
    if (cl < s.composeScrollY) s.composeScrollY = cl;
    if (cl >= s.composeScrollY + visLines) s.composeScrollY = cl - visLines + 1;
    var scrollY = s.composeScrollY || 0;

    ctx.clip(PAD + 2, bodyTop + 2, W - PAD * 2 - 4, bodyH - 4);
    for (var i = scrollY; i < lines.length && i < scrollY + visLines + 1; i++) {
      var ly = bodyTop + GAP + (i - scrollY) * lineH;
      ctx.fillText(lines[i], PAD + GAP, ly);

      // Cursor
      if (s.composeFocus === 'body' && i === cl && Math.floor(Date.now() / 500) % 2 === 0) {
        var cc = Math.min(s.composeCursorCol, lines[i].length);
        var cxPos = PAD + GAP + ctx.measureText(lines[i].slice(0, cc)).width;
        ctx.fillRect(cxPos, ly, 2, lm.height);
      }
    }

    if (lines.length <= 1 && lines[0] === '' && s.composeFocus !== 'body') {
      ctx.setColor('#666666');
      ctx.fillText('Write your message...', PAD + GAP, bodyTop + GAP);
      ctx.setColor('#000000');
    }
    ctx.unclip();

    // Send button
    var sendY = H - sendBtnH - PAD;
    var canSend = s.composeTo.length > 0 && s.composeSubject.length > 0;
    drawButton(ctx, env, 'Send', PAD, sendY, W - PAD * 2, sendBtnH, 'send_btn', { filled: canSend });

    if (s.composeFocus === 'to' || s.composeFocus === 'subject') {
      env.timer(500 - (Date.now() % 500) + 10);
    }
    if (s.composeFocus === 'body') {
      env.timer(500 - (Date.now() % 500) + 10);
    }
  },

  _wrapText: function(ctx, text, maxW) {
    if (!text || text.length === 0) return [''];
    var words = text.split(' ');
    var lines = [];
    var line = '';
    for (var i = 0; i < words.length; i++) {
      var test = line.length > 0 ? line + ' ' + words[i] : words[i];
      if (ctx.measureText(test).width > maxW && line.length > 0) {
        lines.push(line);
        line = words[i];
      } else {
        line = test;
      }
    }
    if (line.length > 0) lines.push(line);
    if (lines.length === 0) lines.push('');
    return lines;
  },

  destroy(env) {
    env.cancelTimers();
  }
};
