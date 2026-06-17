// Generic ask-the-user widget for the widget-in-Claude loop.
// Claude (or any program in the PTY) prints a lone line:
//   vibe://app.ask@full?q=<question>&a=<c1>&b=<c2>...&_rows=N
// and reads one line back. On tap/Enter the answer is written into the PTY
// that printed it (env.params._replyTab) so it lands as the next input turn.
//
// Params (all URL-encoded):
//   q           question text (wraps)
//   a..f        up to 6 choice labels (omit for a free-text-only prompt)
//   multi=1     multi-select: choices toggle, [Send] submits comma-joined
//   free=0      hide the free-text "Other" field (choices only)
//   placeholder placeholder for the text field
// Reply is the tapped label, the typed text, or (multi) the joined selection.

var CHOICE_KEYS = ['a', 'b', 'c', 'd', 'e', 'f'];

function choices(p) {
  var out = [];
  for (var i = 0; i < CHOICE_KEYS.length; i++) {
    var v = p[CHOICE_KEYS[i]];
    if (v != null && v !== '') out.push(v);
  }
  return out;
}

function reply(env, text) {
  var tab = env.params && env.params._replyTab;
  env.state.draft = '';
  env.state.sel = {};
  if (tab == null) { env.log('ask: no _replyTab (got: ' + text + ')'); return; }
  env.termWrite(text + '\r', tab);   // \r submits the line to the reader
  // Signal a host modal to auto-close — the widget can't dismiss itself.
  if (env.cacheShared) env.cacheShared('_inlineReplied', 1);
}

module.exports = {
  name: 'app.ask',
  params: {},

  render: function (ctx, env) {
    var p = env.params || {};
    var opts = choices(p);
    var multi = p.multi === '1' || p.multi === 'true';
    var showField = p.free !== '0' && p.free !== 'false';
    if (env.state.draft == null) env.state.draft = '';
    if (env.state.sel == null) env.state.sel = {};

    // Auto-height: when the inline host renders with _rows=auto it sets this
    // shared flag and renders us once to learn our natural height. Publish the
    // pixel height and return before drawing/handling input. Keep this in sync
    // with the layout below (question band + choice grid + field).
    var measuring = env.cacheShared('_inlineMeasuring');
    if (measuring) {
      ctx.setFont(FONT.body);
      var mlines = wrapText(ctx, p.q || 'Choose:', env.w - GAP * 2);
      var mh = GAP + mlines.length * (FONT.body + 6) + GAP;     // question band
      if (opts.length) {
        var mRows = Math.ceil(opts.length / 2);
        mh += mRows * 56 + GAP * (mRows - 1) + GAP;             // choice grid (~56px/btn)
      }
      if (showField || multi) mh += 52 + GAP;                  // text field + Send
      mh += GAP;                                               // bottom breathing room
      env.cacheShared(measuring, mh);
      return;
    }

    // Inline (in-terminal) instances own the keyboard only when the terminal has
    // handed us focus (user tapped this widget); otherwise typed keys belong to
    // the PTY. Full-screen instances (no _replyTab) always take keys. Taps on
    // choice buttons still work regardless of focus (handled below).
    var inline = p._replyTab != null;
    var focused = !inline || p._focused === true;

    var W = env.w, H = env.h, pad = GAP;
    ctx.clear('#FFFFFF');
    ctx.setColor('#000000');

    // --- question (wrapped) ---
    ctx.setFont(FONT.body);
    var qlines = wrapText(ctx, p.q || 'Choose:', W - pad * 2);
    var lineH = FONT.body + 6, qy = pad;
    for (var i = 0; i < qlines.length; i++) ctx.fillText(qlines[i], pad, qy + i * lineH);
    var top = qy + qlines.length * lineH + GAP;

    // --- bottom: free-text field + Send (Send also needed for multi) ---
    var ih = 52, bottomTop = H;
    if (showField || multi) {
      bottomTop = H - pad - ih;
      var sw = 96;
      var fw = W - pad * 2 - (showField ? GAP + sw : 0);
      if (showField) {
        var draftField = inputField(ctx, env, env.state, 'draft', {
          id: 'fld',
          x: pad,
          y: bottomTop,
          w: fw,
          h: ih,
          focused: focused,
          placeholder: p.placeholder || 'Other...'
        });
        if (draftField.submitted) {
          var d = env.state.draft;
          if (multi) {
            var picked = opts.filter(function (_, i) { return env.state.sel[i]; });
            if (d) picked.push(d);
            if (picked.length) reply(env, picked.join(', '));
          } else if (d) {
            reply(env, d);
          }
        }
      }
      if (!showField && focused && env.input.key === 'Enter') {
        var picked0 = opts.filter(function (_, k) { return env.state.sel[k]; });
        if (picked0.length) reply(env, picked0.join(', '));
      }
      var bx = showField ? pad + fw + GAP : pad;
      var bwSend = showField ? sw : W - pad * 2;
      if (drawButton(ctx, env, multi ? 'Send' : 'Send', bx, bottomTop, bwSend, ih, 'send', { filled: true })) {
        var picked2 = multi ? opts.filter(function (_, j) { return env.state.sel[j]; }) : [];
        if (env.state.draft) picked2.push(env.state.draft);
        if (picked2.length) reply(env, picked2.join(', '));
        else if (!multi && env.state.draft) reply(env, env.state.draft);
      }
    }

    // --- choices grid (fills the gap between question and field) ---
    if (opts.length) {
      var gridBottom = bottomTop - (showField || multi ? GAP : 0);
      // Two columns by default, but drop to a single full-width column when any
      // label is too long for a half-width button — full width fits most
      // answers without ellipsizing (uses the space instead of cutting text).
      ctx.setFont(FONT.body);
      var halfBw = Math.floor((W - pad * 2 - GAP) / 2);
      var anyLong = false;
      for (var li = 0; li < opts.length; li++) {
        var lbl = (multi ? '[x] ' : '') + opts[li];
        if (ctx.measureText(lbl).width > halfBw - GAP * 2) { anyLong = true; break; }
      }
      var cols = anyLong ? 1 : 2, rows = Math.ceil(opts.length / cols);
      var bw = Math.floor((W - pad * 2 - GAP * (cols - 1)) / cols);
      // Fit the grid into the band between question and field, but CAP the
      // button height so a tall (fullscreen modal) instance doesn't blow the
      // choices up into giant slabs. Shrink below 48 only when the box is short
      // so the grid can't overflow into the field/Send and overlap it.
      var fit = Math.floor((gridBottom - top - GAP * (rows - 1)) / rows);
      var bh = Math.max(1, Math.min(fit, 64));
      for (var n = 0; n < opts.length; n++) {
        var c = n % cols, r = Math.floor(n / cols);
        var x = pad + c * (bw + GAP), y = top + r * (bh + GAP);
        var sel = multi && env.state.sel[n];
        var label = (multi ? (sel ? '[x] ' : '[ ] ') : '') + opts[n];
        // Clip the label to the button so a shrunk (cramped) button can never
        // bleed its text over the neighbouring row / field.
        ctx.clip(x, y, bw, bh);
        var hitBtn = drawButton(ctx, env, label, x, y, bw, bh, 'opt:' + n, { filled: sel });
        ctx.unclip();
        if (hitBtn) {
          if (multi) { env.state.sel[n] = !env.state.sel[n]; }
          else { reply(env, opts[n]); }
        }
      }
    }
  }
};
