// engine/rescue/rescue.js -- the built-in rescue screen and first-launch
// chooser (docs/security-modes.md).
//
// Compiled into every engine binary by scripts/gen-rescue.sh (engine/rescue_js.h),
// so a broken, half-pulled or deleted code tree cannot take it down. Rules:
//   - ctx + env only. No lib/_stdlib.js (not loaded in rescue), no require().
//   - ES5, no globals: it runs on the input-kernel snapshot built in beside it.
//   - Everything it changes on disk goes through env.rescue.act (the host,
//     in C) or through a visible terminal (git), never hidden JS.
//
// env.rescue (from the host): screen 'rescue'|'choose', reason, error, mode,
// canSwitch, canReset, retry, starts, home, codeRoot, otherHome, repo,
// codeSubdir, lastGood, lastGoodAt, shipped, shell, logsDir, rollbackBackup,
// storage ('ok'|'missing'|null: the Dev home's storage permission), notice
// (a footer line), auto ('dev': storage was just granted, go on with Dev),
// act(name, arg). rollbackBackup set: the host's git has no path-limited
// stash (iOS lg2), so rollback moves the code subdir into that directory
// instead of stashing it, then restores it from the last good commit.

var TERM_TAB = 15;   // the last PTY slot: never the terminal app's tabs

function S(env) { var s = env.scale || 1; return s > 0 ? s : 1; }
function R(env) { return env.rescue || {}; }

function short(sha) { return sha ? String(sha).slice(0, 8) : ''; }

function when(sec) {
  if (!sec) return '';
  var d = new Date(sec * 1000);
  function p(n) { return n < 10 ? '0' + n : '' + n; }
  return d.getFullYear() + '-' + p(d.getMonth() + 1) + '-' + p(d.getDate()) + ' ' +
         p(d.getHours()) + ':' + p(d.getMinutes());
}

// Word wrap to maxW with the current font; returns lines.
function wrap(ctx, text, maxW, maxLines) {
  var out = [];
  var paras = String(text || '').split('\n');
  for (var p = 0; p < paras.length; p++) {
    var words = paras[p].split(' '), line = '';
    for (var i = 0; i < words.length; i++) {
      var w = words[i];
      var t = line ? line + ' ' + w : w;
      if (ctx.measureText(t).width <= maxW) { line = t; continue; }
      if (line) out.push(line);
      // a word wider than the line (a path, a stack frame): cut it
      while (ctx.measureText(w).width > maxW && w.length > 1) {
        var cut = w.length - 1;
        while (cut > 1 && ctx.measureText(w.slice(0, cut)).width > maxW) cut--;
        out.push(w.slice(0, cut));
        w = w.slice(cut);
      }
      line = w;
    }
    out.push(line);
  }
  if (maxLines && out.length > maxLines) {
    out = out.slice(0, maxLines);
    out[maxLines - 1] = out[maxLines - 1] + ' …';
  }
  return out;
}

function text(ctx, str, x, y, size, bold) {
  ctx.setFont(size, bold ? 'bold' : undefined);
  ctx.fillText(str, x, y);
}

function drawLines(ctx, lines, x, y, size, lh) {
  ctx.setFont(size);
  for (var i = 0; i < lines.length; i++) ctx.fillText(lines[i], x, y + i * lh);
  return y + lines.length * lh;
}

// ---- actions ----------------------------------------------------------------

function act(env, name, arg) {
  var res = env.rescue && env.rescue.act ? env.rescue.act(name, arg || null) : null;
  if (!res) res = { ok: false, message: 'not on this host' };
  env.state.msg = (res.ok ? '' : 'Failed: ') + (res.message || (res.ok ? 'Done' : ''));
  return res;
}

// Long actions draw a "working" frame first and run on the next timeout, so
// an e-ink panel shows something while the copy runs.
function later(env, label, name, arg) {
  env.state.busy = label;
  env.state.pending = { name: name, arg: arg || null };
  env.state.pendingDrawn = false;
}

function stamp(sec) {
  var d = new Date(sec * 1000);
  function p(n) { return n < 10 ? '0' + n : '' + n; }
  return d.getFullYear() + p(d.getMonth() + 1) + p(d.getDate()) + '-' +
         p(d.getHours()) + p(d.getMinutes()) + p(d.getSeconds());
}

function q(s) { return "'" + String(s).replace(/'/g, "'\\''") + "'"; }

// The code tree moved from vibe/android/eink/minimal_phone to os/ (December
// 2026). A last good commit from the other side of the move has it at the
// other path: restore that one and drop this one, and the host's path
// fallback (paths.c, Runtime.m) boots it.
var OLD_TREE = 'vibe/android/eink/minimal_phone';

function restoreCommand(git, r) {
  var sub = r.codeSubdir, lg = r.lastGood;
  var one = git + ' restore --source=' + lg + ' --staged --worktree -- ' + q(sub);
  var other = sub === 'os' ? OLD_TREE : sub === OLD_TREE ? 'os' : '';
  if (!other) return one;
  return 'if ' + git + ' cat-file -e ' + lg + ':' + sub + ' 2>/dev/null; then ' + one + '; else ' +
         git + ' rm -r -q --ignore-unmatch -- ' + q(sub) + ' && ' +
         git + ' restore --source=' + lg + ' --staged --worktree -- ' + q(other) + '; fi';
}

function rollbackCommand(r) {
  var tag = 'berrry-rescue ' + when(Date.now() / 1000);
  var done = ' && echo && echo "Rolled back to ' + short(r.lastGood) + '." && ';
  if (r.rollbackBackup) {
    // Move the whole subdir aside (tracked, staged and untracked files alike),
    // then check the last good tree out into its place.
    var base = String(r.codeSubdir).split('/').pop();
    var dest = r.rollbackBackup + '/' + stamp(Date.now() / 1000) + '-' + base;
    // Absolute paths and git -C, no `cd`: nothing depends on the list
    // runner carrying a directory change between items.
    return 'mkdir -p ' + q(r.rollbackBackup) + ' && ' +
           'echo "Moving ' + r.codeSubdir + ' aside..." && ' +
           'mv ' + q(r.repo + '/' + r.codeSubdir) + ' ' + q(dest) + ' && ' +
           restoreCommand('git -C ' + q(r.repo), r) + done +
           'echo "Your files are in ' + dest + '." && ' +
           'echo "Tap Close, then Start Berrry OS."\r';
  }
  return 'cd ' + q(r.repo) + ' && echo "Stashing local changes under ' + r.codeSubdir + '..." && ' +
         'git stash push -u -m ' + q(tag) + ' -- ' + q(r.codeSubdir) + ' && ' + restoreCommand('git', r) + done +
         'echo "Your changes are in: git stash list (' + tag + ')." && ' +
         'echo "Tap Close, then Start Berrry OS."\r';
}

function openTerminal(env, cmd) {
  var r = R(env), s = env.state;
  if (!env.termStart) { s.msg = 'No terminal on this host'; return; }
  if (!env.termAlive(TERM_TAB)) {
    if (!env.termStart(r.shell || '/system/bin/sh', TERM_TAB)) { s.msg = 'Could not start a shell'; return; }
  }
  s.view = 'term';
  s.termCmd = cmd || null;
  s.termCmdAt = Date.now() + 400;   // let the shell print its prompt first
  env.timeout(450);
}

// ---- rows ---------------------------------------------------------------------

function needsStorage(r) { return r.storage === 'missing' && r.mode !== 'normal'; }

function rescueRows(env) {
  var r = R(env), rows = [];
  if (needsStorage(r))
    rows.push({ id: 'storage', title: 'Grant storage access',
      body: 'Allow it, and Berrry OS starts by itself.' });
  rows.push({ id: 'restart', title: 'Start Berrry OS', body: 'Load the code tree again.' });
  var canRoll = !!(r.repo && r.lastGood && r.codeSubdir);
  rows.push({ id: 'rollback', confirm: true, enabled: canRoll,
    title: 'Roll back to last good',
    body: canRoll ? short(r.lastGood) + ' from ' + when(r.lastGoodAt) +
                    (r.rollbackBackup ? '. The current tree is moved aside first, never lost.'
                                      : '. Local changes are stashed first, never lost.')
                  : 'No healthy start recorded in a git checkout yet.' });
  rows.push({ id: 'reset', confirm: true, enabled: !!r.canReset,
    title: 'Reset code to shipped version',
    body: r.canReset ? 'Replace the code tree with ' + (r.shipped || 'the copy in the app') +
                       '. The old tree is moved aside, not deleted.'
                     : 'No shipped copy on this host.' });
  if (r.canSwitch) {
    var to = r.mode === 'dev' ? 'normal' : 'dev';
    rows.push({ id: 'mode', arg: to, confirm: true, enabled: true,
      title: to === 'normal' ? 'Switch to Normal mode' : 'Switch to Dev mode',
      body: to === 'normal' ? 'Copy the code into app-private storage. Dev tools off.'
                            : 'Copy the code to ' + (r.otherHome || '/sdcard') +
                              ', editable by other apps. Dev tools on.' });
  }
  rows.push({ id: 'term', title: 'Open terminal', body: 'A plain shell in ' + (r.home || '~') + '.' });
  rows.push({ id: 'logs', title: 'Save logs', body: 'Write a report to ' + (r.logsDir || 'the data dir') + '.' });
  return rows;
}

function reasonText(r) {
  if (needsStorage(r)) return 'Dev mode needs storage access to load the code from ' + (r.home || '/sdcard') + '.';
  if (r.reason === 'crash-loop') return 'Berrry OS stopped ' + (r.starts || 3) + ' times in 2 minutes.';
  if (r.reason === 'load-failed') return 'The code tree failed to load.' +
                                         (r.retry ? ' Saving a fix retries it.' : '');
  return 'Rescue was opened on request.';
}

// ---- screens --------------------------------------------------------------------

function header(ctx, env, title, sub) {
  var s = S(env), W = env.w, pad = Math.round(20 * s);
  var y = Math.round(16 * s);
  text(ctx, title, pad, y, Math.round(26 * s), true);
  y += Math.round(34 * s);
  if (sub) {
    ctx.setFont(Math.round(16 * s));
    y = drawLines(ctx, wrap(ctx, sub, W - pad * 2, 3), pad, y, Math.round(16 * s), Math.round(21 * s));
  }
  y += Math.round(8 * s);
  ctx.fillRect(pad, y, W - pad * 2, Math.max(2, Math.round(2 * s)));
  return y + Math.round(10 * s);
}

function drawRescue(ctx, env) {
  var r = R(env), st = env.state, s = S(env), W = env.w, H = env.h;
  var pad = Math.round(20 * s);
  var mode = r.mode === 'normal' ? 'Normal' : 'Dev';
  var y = header(ctx, env, 'Rescue', reasonText(r) + ' Mode: ' + mode + '.');

  if (r.error) {
    var es = Math.round(14 * s), elh = Math.round(18 * s);
    ctx.setFont(es, 'mono');
    var el = wrap(ctx, r.error, W - pad * 2 - Math.round(16 * s), 4);
    var bh = el.length * elh + Math.round(14 * s);
    ctx.setColor('#000000');
    ctx.setLineWidth(Math.max(2, Math.round(2 * s)));
    ctx.strokeRect(pad, y, W - pad * 2, bh);
    ctx.setFont(es, 'mono');
    for (var i = 0; i < el.length; i++) ctx.fillText(el[i], pad + Math.round(8 * s), y + Math.round(7 * s) + i * elh);
    y += bh + Math.round(10 * s);
  }

  var rows = rescueRows(env);
  var foot = Math.round(56 * s);
  var avail = H - y - foot;
  var rowH = Math.max(Math.round(72 * s), Math.min(Math.round(96 * s), Math.floor(avail / rows.length)));
  var ts = Math.round(20 * s), bs = Math.round(15 * s), blh = Math.round(19 * s);
  for (var k = 0; k < rows.length; k++) {
    var row = rows[k], ry = y + k * rowH;
    if (ry + rowH > H - foot + Math.round(8 * s)) break;
    var on = row.enabled !== false;
    var armed = st.armed === row.id;
    if (armed) { ctx.setColor('#000000'); ctx.fillRect(pad, ry, W - pad * 2, rowH - Math.round(6 * s)); ctx.setColor('#ffffff'); }
    else ctx.setColor('#000000');
    text(ctx, (armed ? 'Tap again: ' : '') + row.title, pad + Math.round(10 * s), ry + Math.round(10 * s), ts, true);
    ctx.setFont(bs);
    var bl = wrap(ctx, row.body, W - pad * 2 - Math.round(20 * s), Math.max(1, Math.floor((rowH - Math.round(44 * s)) / blh)));
    if (!on && !armed) ctx.setColor('#000000');
    drawLines(ctx, bl, pad + Math.round(10 * s), ry + Math.round(10 * s) + ts + Math.round(6 * s), bs, blh);
    ctx.setColor('#000000');
    if (!on) {   // struck through: still readable, clearly off
      ctx.setLineWidth(Math.max(2, Math.round(2 * s)));
      ctx.setFont(ts, 'bold');
      var mw = ctx.measureText(row.title).width;
      ctx.drawLine(pad + Math.round(10 * s), ry + Math.round(10 * s) + Math.round(ts / 2),
                   pad + Math.round(10 * s) + mw, ry + Math.round(10 * s) + Math.round(ts / 2));
    }
    if (!armed) ctx.fillRect(pad, ry + rowH - Math.round(6 * s) - 2, W - pad * 2, Math.max(1, Math.round(1 * s)));
    if (on) env.hitZone(pad, ry, W - pad * 2, rowH - Math.round(6 * s), 'r:' + row.id);
  }

  ctx.setColor('#000000');
  ctx.setFont(Math.round(15 * s));
  var msg = st.busy ? st.busy + '…' : (st.msg || ('Code: ' + (r.codeRoot || '?')));
  var ml = wrap(ctx, msg, W - pad * 2, 2);
  var fy = Math.min(H - foot + Math.round(8 * s), y + rows.length * rowH + Math.round(12 * s));
  drawLines(ctx, ml, pad, fy, Math.round(15 * s), Math.round(19 * s));
}

function drawChoose(ctx, env) {
  var r = R(env), st = env.state, s = S(env), W = env.w, H = env.h;
  var pad = Math.round(20 * s);
  var y = header(ctx, env, 'Welcome to Berrry OS', 'Where should the code that runs this phone live? You can change this later in Settings or Rescue.');
  var cards = [
    { id: 'normal', title: 'Normal (recommended)',
      lines: ['Code is stored in app-private storage.',
              'Other apps cannot read or change it.',
              'Coding agents in the terminal still edit it.',
              'Dev tools, extra logging and the LAN bridge are off.'] },
    { id: 'dev', title: 'Dev',
      lines: ['Code is stored in /sdcard/berry-os.',
              'Edit it over USB, from a Mac with adb, or with any file manager.',
              'Any app with storage access can change it too.',
              'Dev widgets, the testbed and verbose logs are on.'] }
  ];
  if (r.storage === 'missing') cards[1].lines.push('Asks for storage access first.');
  var gap = Math.round(16 * s);
  var ts = Math.round(22 * s), bs = Math.round(16 * s), blh = Math.round(21 * s);
  var btnH = Math.round(64 * s), ip = Math.round(16 * s);
  var cy = y;
  for (var i = 0; i < cards.length; i++) {
    var c = cards[i], ix = pad + ip, iw = W - pad * 2 - ip * 2;
    // measure: title, bullets, button
    ctx.setFont(bs);
    var wrapped = [], nl = 0;
    for (var j = 0; j < c.lines.length; j++) { wrapped.push(wrap(ctx, '• ' + c.lines[j], iw, 3)); nl += wrapped[j].length; }
    var ch = ip + ts + Math.round(12 * s) + nl * blh + c.lines.length * Math.round(4 * s) + Math.round(8 * s) + btnH + ip;
    ctx.setColor('#000000');
    ctx.setLineWidth(Math.max(2, Math.round((i === 0 ? 4 : 2) * s)));
    ctx.strokeRect(pad, cy, W - pad * 2, ch);
    text(ctx, c.title, ix, cy + ip, ts, true);
    var ly = cy + ip + ts + Math.round(12 * s);
    for (j = 0; j < wrapped.length; j++) ly = drawLines(ctx, wrapped[j], ix, ly, bs, blh) + Math.round(4 * s);
    var by = cy + ch - ip - btnH, label = i === 0 ? 'Use Normal mode' : 'Use Dev mode';
    ctx.setFont(Math.round(20 * s), 'bold');
    var lw = ctx.measureText(label).width;
    if (i === 0) { ctx.fillRect(ix, by, iw, btnH); ctx.setColor('#ffffff'); }
    else ctx.strokeRect(ix, by, iw, btnH);
    ctx.fillText(label, ix + Math.round((iw - lw) / 2), by + Math.round((btnH - 20 * s) / 2));
    ctx.setColor('#000000');
    env.hitZone(pad, cy, W - pad * 2, ch, 'c:' + c.id);
    cy += ch + gap;
  }
  ctx.setFont(Math.round(15 * s));
  var msg = st.busy ? st.busy + '…' : (st.msg || '');
  if (msg) drawLines(ctx, wrap(ctx, msg, W - pad * 2, 2), pad, Math.min(cy, H - Math.round(44 * s)), Math.round(15 * s), Math.round(19 * s));
}

function drawTerm(ctx, env) {
  var s = S(env), W = env.w, H = env.h, pad = Math.round(12 * s);
  var bh = Math.round(64 * s);
  ctx.setColor('#000000');
  text(ctx, 'Terminal', pad, Math.round((bh - 22 * s) / 2), Math.round(22 * s), true);
  ctx.setFont(Math.round(18 * s), 'bold');
  var cw = ctx.measureText('Close').width + Math.round(32 * s);
  ctx.setLineWidth(Math.max(2, Math.round(2 * s)));
  ctx.strokeRect(W - pad - cw, Math.round(8 * s), cw, bh - Math.round(16 * s));
  ctx.fillText('Close', W - pad - cw + Math.round(16 * s), Math.round((bh - 18 * s) / 2));
  env.hitZone(W - pad - cw, 0, cw + pad, bh, 'term:close');
  ctx.fillRect(0, bh, W, Math.max(2, Math.round(2 * s)));

  var fs = Math.round(15 * s), lh = Math.round(19 * s);
  ctx.setFont(fs, 'mono');
  var cwid = ctx.measureText('M').width || fs * 0.6;
  var inset = env.system && env.system.keyboardInset > 0 ? env.system.keyboardInset : 0;
  var cols = Math.max(20, Math.floor((W - pad * 2) / cwid));
  var rows = Math.max(5, Math.floor((H - bh - pad - inset) / lh));
  if (env.state.cols !== cols || env.state.rows !== rows) {
    env.termResize(cols, rows, TERM_TAB);
    env.state.cols = cols; env.state.rows = rows;
  }
  var got = env.termGetLines(TERM_TAB) || {};
  var lines = got.lines || [];
  for (var i = 0; i < lines.length && i < rows; i++) ctx.fillText(lines[i], pad, bh + pad / 2 + i * lh);
  env.hitZone(0, bh + 2, W, H - bh - 2, 'term:body');
  env.keyboardVisible = true;   // soft-keyboard hosts raise theirs
  if (!env.termAlive(TERM_TAB)) {
    ctx.setFont(Math.round(15 * s));
    ctx.fillText('(shell exited: tap Close)', pad, H - inset - lh - pad);
  }
}

module.exports = {
  init: function (env) {
    env.state.view = R(env).screen === 'choose' ? 'choose' : 'rescue';
    env.state.msg = '';
    env.state.busy = null;
    env.state.armed = null;
    var r = R(env);
    if (r.notice) env.state.msg = r.notice;
    // Storage was just granted for Dev (chooser pick or rescue Grant): go on.
    if (r.auto === 'dev') later(env, 'Setting up Dev mode', 'choose', 'dev');
  },

  onInput: function (events, env) {
    var st = env.state, r = R(env), dirty = false;
    for (var i = 0; i < events.length; i++) {
      var ev = events[i] || {};
      if (st.busy) continue;
      if (st.view === 'term') {
        if (ev.hit === 'term:close') { st.view = 'rescue'; dirty = true; continue; }
        if (ev.kind === 'key' || ev.key) {
          var k = ev.key;
          if (k === 'Enter') env.termWrite('\r', TERM_TAB);
          else if (k === 'Backspace') env.termWrite('\x7f', TERM_TAB);
          else if (k === 'Tab') env.termKey('tab', TERM_TAB);
          else if (k === 'ArrowUp' || k === 'Up') env.termKey('up', TERM_TAB);
          else if (k === 'ArrowDown' || k === 'Down') env.termKey('down', TERM_TAB);
          else if (k === 'ArrowLeft' || k === 'Left') env.termKey('left', TERM_TAB);
          else if (k === 'ArrowRight' || k === 'Right') env.termKey('right', TERM_TAB);
          else if (ev.ctrl && ev.text && ev.text.length === 1) env.termCtrl(ev.text, TERM_TAB);
          else if (ev.text) env.termWrite(ev.text, TERM_TAB);
          dirty = true;
        }
        continue;
      }
      var hit = ev.hit;
      if (!hit) continue;
      if (hit.indexOf('c:') === 0) {
        var m = hit.slice(2);
        // Dev lives on /sdcard: ask first; the answer reopens this screen.
        if (m === 'dev' && r.storage === 'missing') { act(env, 'storage'); dirty = true; continue; }
        later(env, m === 'normal' ? 'Setting up Normal mode' : 'Setting up Dev mode', 'choose', m);
        dirty = true;
        continue;
      }
      if (hit.indexOf('r:') !== 0) continue;
      var id = hit.slice(2), rows = rescueRows(env), row = null;
      for (var j = 0; j < rows.length; j++) if (rows[j].id === id) row = rows[j];
      if (!row || row.enabled === false) continue;
      if (row.confirm && st.armed !== id) { st.armed = id; st.msg = ''; dirty = true; continue; }
      st.armed = null;
      if (id === 'storage') act(env, 'storage');
      else if (id === 'restart') later(env, 'Starting', 'restart');
      else if (id === 'rollback') openTerminal(env, rollbackCommand(r));
      else if (id === 'reset') later(env, 'Copying the shipped code', 'reset');
      else if (id === 'mode') later(env, 'Copying the code tree', 'mode', row.arg);
      else if (id === 'term') openTerminal(env, null);
      else if (id === 'logs') act(env, 'logs');
      dirty = true;
    }
    return dirty;
  },

  render: function (ctx, env) {
    var st = env.state;
    // Deferred work: the first frame only shows "busy"; the timeout's frame
    // runs it, so the panel says what is happening during a long copy.
    if (st.pending && st.pendingDrawn) {
      var p = st.pending;
      st.pending = null;
      st.pendingDrawn = false;
      var res = act(env, p.name, p.arg);
      st.busy = null;
      if (res.ok && (p.name === 'restart' || p.name === 'choose' || p.name === 'mode' || p.name === 'reset'))
        st.busy = 'Restarting';   // the host replaces this context on its next tick
    }
    if (st.view === 'term' && st.termCmd && Date.now() >= (st.termCmdAt || 0)) {
      env.termWrite(st.termCmd, TERM_TAB);
      st.termCmd = null;
    }
    if (st.view === 'term') env.timeout(500);   // poll shell output

    ctx.clear('#ffffff');
    ctx.setColor('#000000');
    if (st.view === 'term') drawTerm(ctx, env);
    else if (st.view === 'choose') drawChoose(ctx, env);
    else drawRescue(ctx, env);
    if (st.pending && !st.pendingDrawn) { st.pendingDrawn = true; env.timeout(50); }
  }
};
