// view.gallery.image — fullscreen photo viewer with swipe/arrow navigation
// across the whole roll (published by the gallery via cacheShared) and an
// in-place delete with a confirm overlay. Falls back to a single-photo view
// from {path,name} params if opened without a roll.

module.exports = {
  name: 'view.gallery.image',

  init(env) {
    // The tapped index is authoritative on every open. Don't use initState /
    // persisted state here: the instance is param-keyed by index, so reopening
    // the same tapped photo would otherwise restore the *last swiped-to*
    // position saved from a previous session (opening the wrong photo).
    var p = env.params || {};
    env.state.index = (typeof p.index === 'number' ? p.index : 0);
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

    // Normal viewing has no bottom strip; cover the available image area while
    // preserving aspect ratio, cropping overflow instead of letterboxing.
    // Delete confirmation still reserves a temporary control bar.
    var botH = confirm ? 140 : 0;
    var imgX = 0;
    var imgH = H - imgY - botH;
    var info = env.imageInfo(cur.path);
    ctx.clip(imgX, imgY, W, imgH);
    if (info && info.width > 0 && info.height > 0) {
      var cover = Math.max(W / info.width, imgH / info.height);
      var drawW = Math.round(info.width * cover);
      var drawH = Math.round(info.height * cover);
      env.image(cur.path,
        imgX + Math.floor((W - drawW) / 2),
        imgY + Math.floor((imgH - drawH) / 2),
        drawW,
        drawH,
        { dither: 'bayer', levels: 8 });
    } else {
      env.image(cur.path, imgX, imgY, W, imgH, { dither: 'bayer', levels: 8 });
    }
    ctx.unclip();

    var stripY = H - botH;

    if (confirm) {
      ctx.setColor('#000000');
      ctx.fillRect(0, stripY, W, RULE);
      var qy = stripY + 16;
      ctx.setFont(FONT.body);
      centerText(ctx, 'Delete this photo?', qy, W);
      ctx.setFont(FONT.small);
      centerText(ctx, truncateText(ctx, cur.name || '', W - PAD * 2), qy + FONT.body + 8, W);
      var bbh = 50, bby = H - bbh - 14, bbw = Math.floor((W - PAD * 3) / 2);
      drawButton(ctx, env, 'Cancel', PAD, bby, bbw, bbh, 'cancel');
      drawButton(ctx, env, 'Delete', W - PAD - bbw, bby, bbw, bbh, 'confirmdel', { filled: true });
    } else {
      // Side tap-bands over the image area double as prev/next (Back +
      // Delete are registered by drawHeader). Start below the header so they
      // don't steal Back taps.
      var bandW = Math.floor(W * 0.30);
      if (s.index > 0) env.hitZone(imgX, imgY, bandW, imgH, 'nav_prev');
      if (s.index < roll.length - 1) env.hitZone(W - bandW, imgY, bandW, imgH, 'nav_next');
    }
  },

  destroy(env) {}
};
