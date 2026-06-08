// view.gallery.image — fullscreen photo viewer with swipe/arrow navigation
// across the whole roll (published by the gallery via cacheShared) and an
// in-place delete with a confirm overlay. Falls back to a single-photo view
// from {path,name} params if opened without a roll.

function rightText2(ctx, text, xRight, y) {
  var m = ctx.measureText(text);
  ctx.fillText(text, xRight - m.width, y);
}

module.exports = {
  name: 'view.gallery.image',

  init(env) {
    var p = env.params || {};
    initState(env, { index: (typeof p.index === 'number' ? p.index : 0) });
  },

  render(ctx, env) {
    var W = env.w, H = env.h;
    var s = env.state;
    var p = env.params || {};

    var roll = env.cacheShared('galleryRoll') || [];
    // Cold-open fallback: synthesize a one-item roll from legacy params.
    if (roll.length === 0 && p.path) { roll = [{ path: p.path, name: p.name || '' }]; s.index = 0; }
    if (roll.length === 0) { env.back(); return; }

    if (s.index < 0) s.index = 0;
    if (s.index >= roll.length) s.index = roll.length - 1;

    var confirm = !!env.scratch('confirm');

    // ---- input (resolved against last frame's hitZones) ----
    if (confirm) {
      // Back or Cancel both dismiss the confirm.
      if (backPressed(env) || env.input.hit === 'cancel') { env.scratch('confirm', false); confirm = false; }
      else if (env.input.hit === 'confirmdel') {
        var victim = roll[s.index];
        if (victim) env.fs.unlink(victim.path);
        roll.splice(s.index, 1);
        env.cacheShared('galleryRoll', roll);   // republish trimmed roll
        env.scratch('confirm', false);
        if (roll.length === 0) { env.back(); return; }
        if (s.index >= roll.length) s.index = roll.length - 1;
        confirm = false;
      }
    } else {
      if (handleBack(env)) return;
      var sw = env.input.swipe;
      if (sw && sw.active) {
        if (sw.dir === 'left') s.index = Math.min(s.index + 1, roll.length - 1);
        if (sw.dir === 'right') s.index = Math.max(s.index - 1, 0);
      }
      if (env.input.key === 'ArrowRight') s.index = Math.min(s.index + 1, roll.length - 1);
      if (env.input.key === 'ArrowLeft') s.index = Math.max(s.index - 1, 0);
      if (env.input.hit === 'nav_next') s.index = Math.min(s.index + 1, roll.length - 1);
      if (env.input.hit === 'nav_prev') s.index = Math.max(s.index - 1, 0);
      if (env.input.hit === 'del') { env.scratch('confirm', true); confirm = true; }
    }

    var cur = roll[s.index];
    if (!cur || !cur.path) { env.back(); return; }

    // ---- draw ----
    ctx.clear('#FFFFFF');
    ctx.setColor('#000000');

    // Unified navbar: Back + "i / n" title + Delete action (hidden while the
    // confirm overlay is up so nothing is tappable behind it).
    var imgY = drawHeader(ctx, env, (s.index + 1) + ' / ' + roll.length,
                          confirm ? null : { action: { label: 'Delete', id: 'del' } });

    var botH = 70;
    var imgH = H - imgY - botH;

    // Photo
    env.image(cur.path, 0, imgY, W, imgH);

    // Bottom strip: < Prev | name | Next >, then dimensions.
    var stripY = H - botH;
    ctx.setColor('#000000');
    ctx.fillRect(0, stripY, W, RULE);
    var line1 = stripY + 10, line2 = line1 + FONT.body + 6;
    ctx.setFont(FONT.body);
    if (s.index > 0) ctx.fillText('< Prev', PAD, line1);
    centerText(ctx, truncateText(ctx, cur.name || '', W * 0.5), line1, W);
    if (s.index < roll.length - 1) rightText2(ctx, 'Next >', W - PAD, line1);

    var info = env.imageInfo(cur.path);
    if (info) { ctx.setFont(FONT.small); centerText(ctx, info.width + ' x ' + info.height, line2, W); }

    if (confirm) {
      // Dim the photo, then an opaque confirm card.
      ctx.setColor('#FFFFFF'); ctx.setAlpha(0.82); ctx.fillRect(0, 0, W, H); ctx.setAlpha(1);
      var cw = 340, ch = 190, cxb = (W - cw) / 2, cyb = (H - ch) / 2;
      ctx.setColor('#FFFFFF'); ctx.fillRect(cxb, cyb, cw, ch);
      ctx.setColor('#000000'); ctx.setLineWidth(RULE); ctx.strokeRect(cxb, cyb, cw, ch);
      ctx.setFont(FONT.body);
      centerText(ctx, 'Delete this photo?', cyb + 26, W);
      ctx.setFont(FONT.small);
      centerText(ctx, truncateText(ctx, cur.name || '', cw - 40), cyb + 58, W);
      var bbw = 130, bbh = 50, bby = cyb + ch - 66;
      drawButton(ctx, env, 'Cancel', cxb + 22, bby, bbw, bbh, 'cancel');
      drawButton(ctx, env, 'Delete', cxb + cw - 22 - bbw, bby, bbw, bbh, 'confirmdel', { filled: true });
    } else {
      // Side tap-bands over the image double as prev/next (Back + Delete are
      // registered by drawHeader). Start below the header so they don't steal
      // Back taps.
      var bandW = Math.floor(W * 0.30);
      if (s.index > 0) env.hitZone(0, imgY, bandW, imgH + botH, 'nav_prev');
      if (s.index < roll.length - 1) env.hitZone(W - bandW, imgY, bandW, imgH + botH, 'nav_next');
    }
  },

  destroy(env) {}
};
