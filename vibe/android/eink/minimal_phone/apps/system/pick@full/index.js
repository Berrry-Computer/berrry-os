// Design-choice picker for the widget-in-Claude loop. Renders several option
// widgets one per page; the user swipes (or taps the pager arrows) between them
// and taps "Pick" to choose. The chosen label is emitted as a generic embed
// result; a terminal host adapts it into PTY input when needed.
//
// Opened as a modal, it drives the terminal's modal HEADER: it publishes a
// title + a "Pick" right-action via cacheShared('_modalHdr'); the terminal
// draws them next to Back and reports a tap via cacheShared('_modalActionFired').
// So the picker itself is pure content — full-height preview, no chrome.
//
//   +- berrry modal -+
//   | @ app.pick@full |
//   | ? q=Which layout? |
//   | ? o1=dev.preview_a@full |
//   | ? l1=Compact |
//   | ? o2=dev.preview_b@full |
//   | ? l2=Spacious |
//   +----------------+
//
// Params: q (header title), o1..o8 (option specs), l1..l8 (labels; the reply).

function reply(env, text) {
  if (!emitEmbedResult(env, { type: 'submit', value: text })) {
    env.log('pick: no _embedId (' + text + ')');
  }
}

// Option list from params. Shared by render and onInput so the two cannot drift
// on how o1..o8 / l1..l8 are interpreted.
function options(p) {
  var out = [];
  for (var i = 1; i <= 8; i++) {
    if (p['o' + i]) out.push({ spec: p['o' + i], label: p['l' + i] || ('Option ' + i) });
  }
  return out;
}

module.exports = {
  name: 'app.pick',

  // Input is handled here; render() is draw-only. The option list is rebuilt
  // from params exactly as render does, so no handoff is needed.
  onInput: function (events, env) {
    return eachInputEvent(env, events, function (env) {
      if (handleBack(env)) return true;
      var p = env.params || {};
      var opts = options(p);
      var n = opts.length;
      if (!n) return false;
      var page = env.state.page || 0;
      if (page >= n) page = n - 1;
      var before = page;
      var input = env.input || {};

      if (input.hit === 'pick') { reply(env, opts[page].label); return true; }

      if (input.swipe && input.swipe.active) {
        if (input.swipe.dir === 'left' && page < n - 1) page++;
        else if (input.swipe.dir === 'right' && page > 0) page--;
      }
      if (input.hit === '_page_next' && page < n - 1) page++;
      if (input.hit === '_page_prev' && page > 0) page--;
      env.state.page = page;
      return page !== before;
    });
  },

  render: function (ctx, env) {
    var p = env.params || {};
    var opts = options(p);

    var W = env.w, H = env.h;
    ctx.clear('#FFFFFF');
    ctx.setColor('#000000');
    if (!opts.length) { ctx.setFont(FONT.body); centerText(ctx, 'No options given', GAP * 2, W); return; }

    if (env.state.page == null) env.state.page = 0;
    var n = opts.length;
    var page = Math.max(0, Math.min(env.state.page | 0, n - 1));

    // Publish the modal header: title + the Pick right-action. The terminal
    // modal draws these beside Back and fires _modalActionFired on tap.
    if (env.cacheShared) {
      env.cacheShared('_modalHdr', { title: p.q || 'Pick one', action: 'Pick' });
      if (env.cacheShared('_modalActionFired')) {
        env.cacheShared('_modalActionFired', null);
        reply(env, opts[page].label);
        return;  // modal is closing; nothing more to draw
      }
    }

    env.state.page = page;

    // --- option label + page count (small caption) ---
    // Round 4: the option name in bold body on the left, the count as a plain
    // caption on the right margin.
    var y = GAP;
    var cap = (page + 1) + ' of ' + n;
    ctx.setFont(FONT.small);
    var capW = ctx.measureText(cap).width;
    ctx.setFont(FONT.body, 'bold');
    var lh = textHeight(ctx);
    ctx.fillText(truncateText(ctx, opts[page].label, W - PAD * 2 - capW - GAP * 2), PAD, y);
    ctx.setFont(FONT.small);
    ctx.fillText(cap, W - PAD - capW, y + lh - textHeight(ctx));
    y += lh + GAP * 2;

    // --- pager pinned flush to the bottom; a rule strip sits above it ---
    var pagerH = 48;
    var pagerY = H - pagerH;
    var bandTop = pagerY - GAP - RULE;

    // Draw the pager + separator rule FIRST, while our draw offset is still
    // correct. env.render() zeroes the bridge draw offset on return (it does not
    // restore the parent's), so anything drawn AFTER a child render lands at the
    // wrong y. Rendering the (clipped) option preview LAST sidesteps that — its
    // own offset is set correctly during its render, and the clip keeps it from
    // overdrawing the pager.
    ctx.setColor('#000000');
    ctx.fillRect(PAD, bandTop, W - PAD * 2, RULE);
    drawPageIndicator(ctx, env, page, n, PAD, pagerY, W - PAD * 2, pagerH);

    // --- option preview: fills the space above the rule, no border/chrome ---
    var cTop = y, cH = bandTop - GAP - cTop;
    if (cH > 32) {
      var spec = opts[page].spec.indexOf('(') >= 0 ? opts[page].spec : opts[page].spec + '()';
      ctx.clip(PAD, cTop, W - PAD * 2, cH);
      env.render(spec, { x: PAD, y: cTop, w: W - PAD * 2, h: cH, embedded: true });
      ctx.unclip();
    }
  }
};
