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

    // Unified navbar: Back + "i / n" title + Delete action (hidden while
    // confirming so nothing is tappable behind the confirm bar).
    var imgY = drawHeader(ctx, env, (s.index + 1) + ' / ' + roll.length,
                          confirm ? null : { action: { label: 'Delete', id: 'del' } });

    // The bottom strip grows into a confirm bar when deleting; the photo
    // resizes to sit fully above it (no full-screen dim — the photo stays
    // visible the whole time).
    var botH = confirm ? 140 : 70;
    var imgH = H - imgY - botH;
    env.image(cur.path, 0, imgY, W, imgH);

    var stripY = H - botH;
    ctx.setColor('#000000');
    ctx.fillRect(0, stripY, W, RULE);

    if (confirm) {
      var qy = stripY + 16;
      ctx.setFont(FONT.body);
      centerText(ctx, 'Delete this photo?', qy, W);
      ctx.setFont(FONT.small);
      centerText(ctx, truncateText(ctx, cur.name || '', W - PAD * 2), qy + FONT.body + 8, W);
      var bbh = 50, bby = H - bbh - 14, bbw = Math.floor((W - PAD * 3) / 2);
      drawButton(ctx, env, 'Cancel', PAD, bby, bbw, bbh, 'cancel');
      drawButton(ctx, env, 'Delete', W - PAD - bbw, bby, bbw, bbh, 'confirmdel', { filled: true });
    } else {
      // Nav strip: < Prev | name | Next >, then dimensions.
      var line1 = stripY + 10, line2 = line1 + FONT.body + 6;
      ctx.setFont(FONT.body);
      if (s.index > 0) ctx.fillText('< Prev', PAD, line1);
      centerText(ctx, truncateText(ctx, cur.name || '', W * 0.5), line1, W);
      if (s.index < roll.length - 1) rightText2(ctx, 'Next >', W - PAD, line1);
      var info = env.imageInfo(cur.path);
      if (info) { ctx.setFont(FONT.small); centerText(ctx, info.width + ' x ' + info.height, line2, W); }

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
