// view.gallery.image — fullscreen photo viewer with swipe/arrow navigation
// across the whole roll (published by the gallery via cacheShared) and an
// in-place delete with a confirm overlay. Falls back to a single-photo view
// from {path,name} params if opened without a roll.

// The roll published by the gallery, or a one-item roll from legacy params on
// a cold open. onInput and render must agree on it, or a cold-opened image
// draws but ignores every tap.
function galleryRoll(env) {
  var roll = env.cacheShared('galleryRoll') || [];
  var p = env.params || {};
  if (roll.length === 0 && p.path) {
    roll = [{ path: p.path, name: p.name || '' }];
    env.state.index = 0;
  }
  return roll;
}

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

  // Input is handled here; render() is draw-only. The roll lives in
  // cacheShared, so this handler can resolve everything it needs on its own.
  onInput(events, env) {
    var self = this;
    return eachInputEvent(env, events, function() {
      return self._handleInput(env);
    });
  },

  _handleInput: function(env) {
    var s = env.state;
    var input = env.input || {};
    var hit = input.hit;
    var roll = galleryRoll(env);
    // render() pops an empty roll; claim Back so the runtime does not pop too.
    if (roll.length === 0) return backPressed(env) ? claimed() : false;
    if (s.index < 0) s.index = 0;
    if (s.index >= roll.length) s.index = roll.length - 1;

    if (env.scratch('confirm')) {
      // Back or Cancel both dismiss the confirm.
      if (backPressed(env) || hit === 'cancel') { env.scratch('confirm', false); return claimed(); }
      if (hit === 'confirmdel') {
        var victim = roll[s.index];
        if (victim) env.fs.unlink(victim.path);
        roll.splice(s.index, 1);
        env.cacheShared('galleryRoll', roll);   // republish trimmed roll
        env.scratch('confirm', false);
        if (roll.length === 0) { env.back(); return true; }
        if (s.index >= roll.length) s.index = roll.length - 1;
        return true;
      }
      return false;
    }

    if (handleBack(env)) return true;
    var before = s.index;
    var sw = input.swipe;
    if (sw && sw.active) {
      if (sw.dir === 'left') s.index++;
      if (sw.dir === 'right') s.index--;
    }
    if (input.key === 'ArrowRight' || hit === 'nav_next') s.index++;
    if (input.key === 'ArrowLeft' || hit === 'nav_prev') s.index--;
    s.index = Math.max(0, Math.min(s.index, roll.length - 1));
    if (hit === 'del') { env.scratch('confirm', true); return true; }
    return s.index !== before;
  },

  render(ctx, env) {
    var W = env.w, H = env.h;
    var s = env.state;
    var roll = galleryRoll(env);
    if (roll.length === 0) { env.back(); return; }

    if (s.index < 0) s.index = 0;
    if (s.index >= roll.length) s.index = roll.length - 1;

    var confirm = !!env.scratch('confirm');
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
    var btnH = uiTouchSize(env, 50, { min: 48, max: 76 });
    var botH = confirm ? uiTouchSize(env, 140, { min: 132, max: 210 }) : 0;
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
      ctx.fillRect(0, stripY, W, uiControlStroke(env));
      var qy = stripY + GAP;
      ctx.setFont(FONT.body, 'bold');
      var qm = centerText(ctx, 'Delete this photo?', qy, W);
      ctx.setFont(FONT.small);
      centerText(ctx, truncateText(ctx, cur.name || '', W - PAD * 2), qy + qm.height + GAP, W);
      var bbh = btnH, bby = H - bbh - GAP, bbw = Math.floor((W - PAD * 3) / 2);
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
