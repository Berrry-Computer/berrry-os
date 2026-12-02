// Generic ask-the-user widget for the widget-in-Claude loop.
// Claude (or any program in the PTY) prints a lone line:
//   vibe://app.ask@full?q=<question>&a=<c1>&b=<c2>...
// (then reserves height by printing blank rows below it — the widget fills them)
// and reads one line back. On tap/Enter the widget emits an embed result; the
// terminal adapter writes that value into the PTY as the next input turn.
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

// Instances whose box was too short for the free-text field (askTree hid it),
// keyed per instance, so onInput does not type into a field nobody can see.
var _noField = {};
function instKey(env) { return env.spec + '|' + JSON.stringify(env.instanceId || null); }

function reply(env, text) {
  env.state.draft = '';
  env.state.sel = {};
  if (!emitEmbedResult(env, { type: 'submit', value: text })) {
    env.log('ask: no _embedId' + (verboseLogs(env) ? ' (got: ' + text + ')' : ''));
  }
}

module.exports = {
  name: 'app.ask',
  // Shown by agents and apps in app.modal_host or inline in the terminal,
  // which draw the way out; not a launcher app (tools/audit-back.sh).
  modalChild: true,
  params: {},

  // Input is handled here; render() is draw-only. Choice ids carry their index
  // into the params-derived option list, which this handler rebuilds the same
  // way render does.
  onInput: function (events, env) {
    return eachInputEvent(env, events, function (env) {
      var p = env.params || {};
      var opts = choices(p);
      var multi = p.multi === '1' || p.multi === 'true';
      var showField = p.free !== '0' && p.free !== 'false' && !_noField[instKey(env)];
      var focused = hasFocus(env);
      var s = env.state;
      if (s.draft == null) s.draft = '';
      if (s.sel == null) s.sel = {};
      var hit = (env.input || {}).hit;

      function submit() {
        var picked = multi ? opts.filter(function (_, i) { return s.sel[i]; }) : [];
        if (s.draft) picked.push(s.draft);
        if (picked.length) { reply(env, picked.join(', ')); return true; }
        return false;
      }

      if (hit && hit.indexOf('opt:') === 0) {
        var n = parseInt(hit.slice(4), 10);
        if (!(n >= 0 && n < opts.length)) return false;
        if (multi) { s.sel[n] = !s.sel[n]; return true; }
        reply(env, opts[n]);
        return true;
      }

      if (hit === 'send') return submit() || true;

      if (showField) {
        var field = fieldInput(env, s, 'draft', { id: 'fld', focused: focused, prose: true });
        if (field.submitted) return submit() || true;
        if (field.changed) return true;
      } else if (focused && (env.input || {}).key === 'Enter') {
        return submit() || true;
      }
      return false;
    });
  },

  // Retained tree (uiTreeMode): question, choices and the field + Send row
  // as three cards. Embedded (terminal inline / modal, the usual case) and
  // hosts without a layer engine paint the same tree from render().
  layout: function (env) { return uiTreeMode(env) ? askTree(env) : null; },

  render: function (ctx, env) {
    ctx.clear('#FFFFFF');
    if (!uiTreeMode(env)) uiPaintTree(ctx, env, askTree(env));
  }
};

function askTree(env) {
  var p = env.params || {};
  var opts = choices(p);
  var multi = p.multi === '1' || p.multi === 'true';
  var showField = p.free !== '0' && p.free !== 'false';
  if (env.state.draft == null) env.state.draft = '';
  if (env.state.sel == null) env.state.sel = {};

  // Draw the caret only when the keyboard actually points here. The runtime
  // decides that -- an inline instance takes focus when the user taps it --
  // and it will not deliver a key to an unfocused widget, so this is purely
  // about what the field looks like. Taps work regardless of focus.
  var focused = hasFocus(env);

  var W = env.w, H = env.h, pad = GAP;
  var pr = env.input.pressed || null;  // lint-render-input: allow
  var mc = env._ctx;
  mc.save();

  // --- question (wrapped) ---
  // The question is this screen's title: bold body (round 4).
  mc.setFont(FONT.body, 'bold');
  var qlines = wrapText(mc, p.q || 'Choose:', W - pad * 2);
  var lineH = FONT.body + 6, qy = pad;
  var top = qy + qlines.length * lineH + GAP;

  // --- bottom: free-text field + Send (Send also needed for multi) ---
  var ih = uiTouchSize(env, 52, { min: 52, max: 88 });
  // Cramped box (a script's 7-line box is ~140px): a choice row shorter than
  // one line of text would clip its label away. Give the choices the room:
  // drop the free-text field (multi keeps a short Send), and if that is still
  // not enough, draw them as one wrapped line of chips.
  var minBh = FONT.body + 14;
  var rowsNeed = Math.max(1, Math.ceil(opts.length / 2));
  var gridNeed = rowsNeed * minBh + (rowsNeed - 1) * GAP;
  if (opts.length && (showField || multi) && H - pad - ih - GAP - top < gridNeed) {
    if (multi) ih = minBh;
    showField = false;
  }
  _noField[instKey(env)] = (p.free !== '0' && p.free !== 'false') && !showField || undefined;
  var bottomTop = H, sw = 0, fw = 0;
  if (showField || multi) {
    bottomTop = H - pad - ih;
    mc.setFont(FONT.body);
    sw = Math.max(uiTouchSize(env, 96, { min: 96, max: 160 }), buttonWidth(mc, 'Send'));
    fw = W - pad * 2 - (showField ? GAP + sw : 0);
  }

  // Two columns by default, but drop to a single full-width column when any
  // label is too long for a half-width button — full width fits most
  // answers without ellipsizing (uses the space instead of cutting text).
  mc.setFont(FONT.body);
  var halfBw = Math.floor((W - pad * 2 - GAP) / 2);
  var anyLong = false;
  for (var li = 0; li < opts.length; li++) {
    var lbl = (multi ? '[x] ' : '') + opts[li];
    if (mc.measureText(lbl).width > halfBw - GAP * 2) { anyLong = true; break; }
  }
  mc.restore();

  var kids = [ui.canvas({
    key: 'q', x: 0, y: 0, w: W, h: Math.min(H, top), origin: 'widget', zones: true,
    deps: [W, qlines], transition: _UI_CUT,
    draw: function (ctx) {
      ctx.setColor('#FFFFFF'); ctx.fillRect(0, 0, W, top);   // opaque card
      ctx.setColor('#000000');
      ctx.setFont(FONT.body, 'bold');
      for (var i = 0; i < qlines.length; i++) ctx.fillText(qlines[i], pad, qy + i * lineH);
    }
  }).enter({ opacity: 1, scale: 1 })];

  if (showField || multi) {
    var fieldId = 'fld';
    // Keyboard visibility is a per-frame assertion (inputField makes it while
    // drawing); a retained card does not draw every frame, so make it here.
    if (showField && focused && env.showKeyboard) env.showKeyboard('prose');
    kids.push(ui.canvas({
      key: 'field', x: 0, y: bottomTop, w: W, h: H - bottomTop, origin: 'widget', zones: true,
      deps: [W, H, bottomTop, ih, sw, fw, showField, env.state.draft, focused, p.placeholder || '',
             JSON.stringify(env.cache('_fieldCursor:' + fieldId) || null),
             JSON.stringify(env.cache('_fieldSelection:' + fieldId) || null),
             pr === fieldId || pr === 'send' ? pr : null],
      transition: _UI_CUT,
      draw: function (ctx) {
        ctx.setColor('#FFFFFF'); ctx.fillRect(0, bottomTop, W, H - bottomTop);   // opaque card
        ctx.setColor('#000000');
        ctx.setFont(FONT.body);
        if (showField) {
          inputField(ctx, env, env.state, 'draft', {
            id: fieldId,
            managed: true,
            prose: true,
            x: pad,
            y: bottomTop,
            w: fw,
            h: ih,
            focused: focused,
            placeholder: p.placeholder || 'Other...'
          });
        }
        var bx = showField ? pad + fw + GAP : pad;
        var bwSend = showField ? sw : W - pad * 2;
        drawButton(ctx, env, 'Send', bx, bottomTop, bwSend, ih, 'send', { filled: true });
      }
    }).enter({ opacity: 1, scale: 1 }));
  }

  // --- choices grid (fills the gap between question and field) ---
  if (opts.length) {
    var gridBottom = bottomTop - (showField || multi ? GAP : 0);
    var cols = anyLong ? 1 : 2, rows = Math.ceil(opts.length / cols);
    var bw = Math.floor((W - pad * 2 - GAP * (cols - 1)) / cols);
    // Fit the grid into the band between question and field, but CAP the
    // button height so a tall (fullscreen modal) instance doesn't blow the
    // choices up into giant slabs. Shrink below 48 only when the box is short
    // so the grid can't overflow into the field/Send and overlap it.
    var fit = Math.floor((gridBottom - top - GAP * (rows - 1)) / rows);
    var bh = Math.max(1, Math.min(fit, Math.max(64, uiPx(env, 64))));
    var gridH = Math.max(1, rows * bh + (rows - 1) * GAP);
    if (fit < minBh) {
      kids.push(chipsCard(env, opts, multi, top, Math.max(1, gridBottom - top), pad, pr));
      return ui.zstack({ key: 'ask' }, kids);
    }
    kids.push(ui.canvas({
      key: 'grid', x: 0, y: top, w: W, h: gridH, origin: 'widget', zones: true,
      deps: [W, top, opts, multi, cols, bw, bh, multi ? JSON.stringify(env.state.sel) : null,
             pr && pr.indexOf('opt:') === 0 ? pr : null],
      transition: _UI_CUT,
      draw: function (ctx) {
        ctx.setColor('#FFFFFF'); ctx.fillRect(0, top, W, gridH);   // opaque card
        ctx.setColor('#000000');
        ctx.setFont(FONT.body);
        for (var n = 0; n < opts.length; n++) {
          var c = n % cols, r = Math.floor(n / cols);
          var x = pad + c * (bw + GAP), y = top + r * (bh + GAP);
          var sel = multi && env.state.sel[n];
          // Clip the label to the button so a shrunk (cramped) button can never
          // bleed its text over the neighbouring row / field.
          ctx.clip(x, y, bw, bh);
          if (multi) {
            // Round 4: a real checkbox at the left of the key, label after it.
            drawButton(ctx, env, '', x, y, bw, bh, 'opt:' + n);
            var prs = pressing(env, x, y, bw, bh);
            ctx.setColor(prs ? '#FFFFFF' : '#000000');
            ctx.setFont(FONT.body);
            var cs = Math.min(uiPx(env, 24), bh - GAP);
            var cx = x + GAP * 2;
            if (prs && !sel) { ctx.setLineWidth(uiLine(env, 2)); ctx.strokeRect(cx, y + Math.floor((bh - cs) / 2), cs, cs); ctx.setLineWidth(1); }
            else drawCheckbox(ctx, env, cx, y + Math.floor((bh - cs) / 2), cs, sel);
            ctx.setColor(prs ? '#FFFFFF' : '#000000');
            var tx = cx + cs + GAP * 2;
            ctx.fillText(truncateText(ctx, opts[n], x + bw - GAP - tx), tx, midTextY(ctx, y, bh));
            ctx.setColor('#000000');
          } else {
            drawButton(ctx, env, opts[n], x, y, bw, bh, 'opt:' + n);
          }
          ctx.unclip();
        }
      }
    }).enter({ opacity: 1, scale: 1 }));
  }
  return ui.zstack({ key: 'ask' }, kids);
}

// Choices as wrapped chips (label + padding wide, one text line tall) for a
// box too short for the button grid. Same 'opt:<n>' zones as the grid.
function chipsCard(env, opts, multi, top, h, pad, pr) {
  var W = env.w, ch = FONT.body + 10;
  return ui.canvas({
    key: 'chips', x: 0, y: top, w: W, h: h, origin: 'widget', zones: true,
    deps: [W, top, h, opts, multi, multi ? JSON.stringify(env.state.sel) : null,
           pr && pr.indexOf('opt:') === 0 ? pr : null],
    transition: _UI_CUT,
    draw: function (ctx) {
      ctx.setColor('#FFFFFF'); ctx.fillRect(0, top, W, h);   // opaque card
      ctx.clip(0, top, W, h);
      ctx.setFont(FONT.body);
      var x = pad, y = top;
      for (var n = 0; n < opts.length; n++) {
        var label = (multi && env.state.sel[n] ? '✓ ' : '') + opts[n];
        var cw = Math.min(W - pad * 2, ctx.measureText(label).width + GAP * 3);
        if (x > pad && x + cw > W - pad) { x = pad; y += ch + GAP / 2; }
        var on = pressing(env, x, y, cw, ch) || (multi && env.state.sel[n]);
        ctx.setColor('#000000');
        if (on) ctx.fillRect(x, y, cw, ch);
        else { ctx.setLineWidth(RULE); ctx.strokeRect(x, y, cw, ch); ctx.setLineWidth(1); }
        ctx.setColor(on ? '#FFFFFF' : '#000000');
        ctx.fillText(truncateText(ctx, label, cw - GAP * 2), x + GAP * 3 / 2, y + 5);
        env.hitZone(x, y, cw, ch, 'opt:' + n);
        x += cw + GAP;
      }
      ctx.setColor('#000000');
      ctx.unclip();
    }
  }).enter({ opacity: 1, scale: 1 });
}
