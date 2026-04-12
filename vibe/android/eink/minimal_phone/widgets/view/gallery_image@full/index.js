module.exports = {
  name: 'view.gallery.image',

  init(env) {
    var p = env.params || {};
    initState(env, {
      path: p.path || '',
      name: p.name || ''
    });
  },

  render(ctx, env) {
    var W = env.w, H = env.h;
    var s = env.state;

    if (handleBack(env)) return;

    if (!s.path) { env.back(); return; }

    ctx.clear('#FFFFFF');
    ctx.setColor('#000000');

    ctx.setFont(FONT.back);
    var bp = pressing(env, 0, 0, 120, 48);
    if (bp) { ctx.fillRect(0, 0, 120, 48); ctx.setColor('#FFFFFF'); }
    drawIcon(ctx, 'back', PAD, PAD - 2, 16, 20);
    ctx.fillText('Back', PAD + 18, PAD);
    if (bp) ctx.setColor('#000000');
    env.hitZone(0, 0, 120, 48, 'back_btn');

    var imgY = 52;
    var imgH = H - 52 - 60;
    env.image(s.path, 0, imgY, W, imgH);

    var infoY = H - 50;
    ctx.setFont(FONT.small);
    centerText(ctx, truncateText(ctx, s.name, W - PAD * 2), infoY, W);

    var info = env.imageInfo(s.path);
    if (info) {
      centerText(ctx, info.width + ' x ' + info.height, infoY + FONT.small + 4, W);
    }
  },

  destroy(env) {}
};
