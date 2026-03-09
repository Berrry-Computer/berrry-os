export default {
  name: 'app.settings',
  params: {},

  init(env) {
    var s = env.state;
    if (!s.settings) {
      s.settings = {
        clockFormat: '12h',
        refreshRate: 'normal',
        fontSize: 'medium',
        theme: 'light',
      };
    }
    if (s.selected == null) s.selected = -1;
  },

  render(ctx, env) {
    var W = env.w;
    var H = env.h;
    var s = env.state;

    if (env.input.key === 'Escape') { env.back(); return; }
    if (env.input.hit === 'back_btn') { env.back(); return; }

    ctx.clear('#FFFFFF');
    ctx.setColor('#000000');

    // Header
    ctx.setFont(18);
    ctx.fillText('< Back', 12, 28);
    env.hitZone(0, 0, 120, 48, 'back_btn');
    var title = 'Settings';
    var ttm = ctx.measureText(title);
    ctx.fillText(title, Math.floor((W - ttm.w) / 2), 28);

    // Settings items
    var items = [
      { key: 'clockFormat', label: 'Clock Format', options: ['12h', '24h'] },
      { key: 'refreshRate', label: 'E-Ink Refresh', options: ['fast', 'normal', 'quality'] },
      { key: 'fontSize', label: 'Font Size', options: ['small', 'medium', 'large'] },
      { key: 'theme', label: 'Theme', options: ['light', 'dark'] },
    ];

    var itemY = 60;
    var rowH = 80;

    for (var i = 0; i < items.length; i++) {
      var item = items[i];
      var y = itemY + i * rowH;
      var val = s.settings[item.key];

      // Label
      ctx.setFont(18);
      ctx.fillText(item.label, 24, y + 26);

      // Current value
      ctx.setFont(14);
      ctx.setAlpha(0.5);
      ctx.fillText(val, 24, y + 46);
      ctx.setAlpha(1);

      // Option pills
      var pillX = W - 16;
      for (var j = item.options.length - 1; j >= 0; j--) {
        var opt = item.options[j];
        ctx.setFont(14);
        var om = ctx.measureText(opt);
        var pw = om.w + 24;
        var ph = 36;
        pillX -= pw + 8;

        if (opt === val) {
          ctx.fillRect(pillX, y + 18, pw, ph);
          ctx.setColor('#FFFFFF');
          ctx.fillText(opt, pillX + 12, y + 28);
          ctx.setColor('#000000');
        } else {
          ctx.strokeRect(pillX, y + 18, pw, ph);
          ctx.fillText(opt, pillX + 12, y + 28);
        }
        env.hitZone(pillX, y + 14, pw, ph + 8, 'set:' + item.key + ':' + opt);
      }

      // Divider
      if (i < items.length - 1) {
        ctx.setAlpha(0.1);
        ctx.drawLine(24, y + rowH - 1, W - 24, y + rowH - 1);
        ctx.setAlpha(1);
      }
    }

    // Handle setting changes
    if (env.input.hit && env.input.hit.startsWith('set:')) {
      var parts = env.input.hit.split(':');
      s.settings[parts[1]] = parts[2];
    }

    // System info section
    var infoY = itemY + items.length * rowH + 20;
    ctx.setAlpha(0.15);
    ctx.drawLine(16, infoY, W - 16, infoY);
    ctx.setAlpha(1);
    infoY += 20;

    ctx.setFont(16);
    ctx.setAlpha(0.5);
    ctx.fillText('About', 24, infoY);
    ctx.setAlpha(1);
    infoY += 30;

    ctx.setFont(14);
    var infoLines = [
      'Vibe OS v0.1',
      'Display: 600 x 800 e-ink',
      'Battery: ' + (env.battery != null ? env.battery + '%' : 'N/A'),
      'Widgets loaded: ' + (env.widgetCount || '?'),
    ];
    for (var i = 0; i < infoLines.length; i++) {
      ctx.setAlpha(0.6);
      ctx.fillText(infoLines[i], 24, infoY + i * 24);
    }
    ctx.setAlpha(1);
  },

  destroy(env) {
    env.cancelTimers();
  }
};
