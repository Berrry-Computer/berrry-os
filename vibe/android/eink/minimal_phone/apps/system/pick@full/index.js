// Design-choice picker for the widget-in-Claude loop. Renders several option
// widgets one per page; the user swipes (or taps the pager arrows) between them
// and taps "Pick" to choose. The chosen label is written back to the PTY that
// launched it (env.params._replyTab), so it arrives as the next input turn.
//
// Meant to be opened as a modal:
//   +- berrry modal -+
//   | @ app.pick@full |
//   | ? q=Which layout? |
//   | ? o1=dev.preview_a@full |
//   | ? l1=Compact |
//   | ? o2=dev.preview_b@full |
//   | ? l2=Spacious |
//   +----------------+
//
// Params:
//   q          optional prompt shown at the top
//   o1..o8     option widget specs (rendered embedded as the preview)
//   l1..l8     optional labels (default "Option k"); the label is the reply

function reply(env, text) {
  var tab = env.params && env.params._replyTab;
  if (tab == null) { env.log('pick: no _replyTab (' + text + ')'); return; }
  env.termWrite(text + '\r', tab);          // \r submits the line to the reader
  if (env.cacheShared) env.cacheShared('_inlineReplied', 1);  // auto-close the modal
}

module.exports = {
  name: 'app.pick',

  render: function (ctx, env) {
    var p = env.params || {};
    var opts = [];
    for (var i = 1; i <= 8; i++) {
      if (p['o' + i]) opts.push({ spec: p['o' + i], label: p['l' + i] || ('Option ' + i) });
    }

    var W = env.w, H = env.h;
    ctx.clear('#FFFFFF');
    ctx.setColor('#000000');
    if (!opts.length) { ctx.setFont(FONT.body); centerText(ctx, 'No options given', GAP * 2, W); return; }

    if (env.state.page == null) env.state.page = 0;
    var n = opts.length;
    var page = Math.max(0, Math.min(env.state.page | 0, n - 1));

    // --- navigation: swipe + pager arrow taps ---
    if (env.input.swipe && env.input.swipe.active) {
      if (env.input.swipe.dir === 'left' && page < n - 1) page++;
      else if (env.input.swipe.dir === 'right' && page > 0) page--;
    }
    if (env.input.hit === '_page_next' && page < n - 1) page++;
    if (env.input.hit === '_page_prev' && page > 0) page--;
    env.state.page = page;

    // --- header row: optional prompt, the current label, and the Pick action
    // (kept up here so the preview gets nearly the whole screen). ---
    var y = GAP;
    if (p.q) {
      ctx.setFont(FONT.body);
      var ql = wrapText(ctx, p.q, W - PAD * 2);
      for (var qi = 0; qi < ql.length; qi++) { ctx.fillText(ql[qi], PAD, y); y += FONT.body + 4; }
      y += GAP - 4;
    }
    var hRowH = 48, pickW = 110;
    // Pick action, right-aligned.
    if (drawButton(ctx, env, 'Pick', W - PAD - pickW, y, pickW, hRowH, 'pk_pick', { filled: true })) {
      reply(env, opts[page].label);
    }
    // Label + page count on the left, truncated so it can't reach the button.
    ctx.setColor('#000000');
    ctx.setFont(FONT.section);
    var lbl = truncateText(ctx, opts[page].label + '  (' + (page + 1) + '/' + n + ')', W - PAD * 2 - pickW - GAP);
    ctx.fillText(lbl, PAD, y + Math.floor((hRowH - FONT.section) / 2));
    y += hRowH + GAP;
    ctx.setLineWidth(RULE);
    ctx.fillRect(PAD, y, W - PAD * 2, RULE);
    y += RULE + GAP;

    // --- pager pinned to the bottom ---
    var pagerH = 44;
    var pagerY = H - GAP - pagerH;

    // --- option preview (fills the space between header and pager) ---
    var cTop = y, cH = pagerY - GAP - cTop;
    if (cH > 32) {
      var spec = opts[page].spec.indexOf('(') >= 0 ? opts[page].spec : opts[page].spec + '()';
      ctx.clip(PAD, cTop, W - PAD * 2, cH);          // option can't bleed out of its frame
      env.render(spec, { x: PAD, y: cTop, w: W - PAD * 2, h: cH, embedded: true });
      ctx.unclip();
      ctx.setColor('#000000');
      ctx.setLineWidth(RULE);
      ctx.strokeRect(PAD, cTop, W - PAD * 2, cH);
    }

    drawPageIndicator(ctx, env, page, n, PAD, pagerY, W - PAD * 2, pagerH);
  }
};
