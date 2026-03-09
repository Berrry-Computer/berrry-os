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
    var PAD = 20;
    var GAP = 8;

    if (env.input.key === 'Escape') { env.back(); return; }
    if (env.input.hit === 'back_btn') { env.back(); return; }

    ctx.clear('#FFFFFF');
    ctx.setColor('#000000');
    ctx.setAlpha(1);

    // Header
    var y = PAD;
    ctx.setFont(18);
    ctx.fillText('< Back', PAD, y);
    env.hitZone(0, 0, PAD + 100, PAD * 2 + GAP, 'back_btn');
    ctx.setFont(22);
    var ttm = ctx.measureText('SETTINGS');
    ctx.fillText('SETTINGS', Math.floor((W - ttm.w) / 2), y);
    y += ttm.h + GAP;
    ctx.fillRect(PAD, y, W - PAD * 2, 2);
    y += 2 + GAP * 2;

    // Settings items
    var items = [
      { key: 'clockFormat', label: 'Clock Format', options: ['12h', '24h'] },
      { key: 'refreshRate', label: 'E-Ink Refresh', options: ['fast', 'normal', 'quality'] },
      { key: 'fontSize', label: 'Font Size', options: ['small', 'medium', 'large'] },
      { key: 'theme', label: 'Theme', options: ['light', 'dark'] },
    ];

    // Measure row height from label + value text
    ctx.setFont(18);
    var labelM = ctx.measureText('Mg');
    ctx.setFont(15);
    var valueM = ctx.measureText('Mg');
    var ph = valueM.h + PAD;  // pill height based on text
    var rowH = labelM.h + valueM.h + GAP * 3 + GAP;
    if (rowH < ph + GAP * 2) rowH = ph + GAP * 2;

    for (var i = 0; i < items.length; i++) {
      var item = items[i];
      var ry = y + i * rowH;
      var val = s.settings[item.key];

      // Label
      ctx.setFont(18);
      var labM = ctx.measureText(item.label);
      ctx.fillText(item.label, PAD, ry + Math.floor(rowH / 2) - labM.h);

      // Current value
      ctx.setFont(15);
      ctx.setAlpha(0.7);
      var valM = ctx.measureText(val);
      ctx.fillText(val, PAD, ry + Math.floor(rowH / 2) + GAP);
      ctx.setAlpha(1);

      // Option pills — right aligned, vertically centered in row
      var pillY = ry + Math.floor((rowH - ph) / 2);
      var pillX = W - PAD;
      for (var j = item.options.length - 1; j >= 0; j--) {
        var opt = item.options[j];
        ctx.setFont(15);
        var om = ctx.measureText(opt);
        var pw = om.w + PAD;
        pillX -= pw + GAP;

        var pillId = 'set:' + item.key + ':' + opt;
        var pillPressed = (env.input.pressed || env.input.hit) === pillId;
        // Active = selected or just pressed; invert if pressed while already active
        var pillFilled = (opt === val) ? !pillPressed : pillPressed;
        if (pillFilled) {
          ctx.fillRect(pillX, pillY, pw, ph);
          ctx.setColor('#FFFFFF');
        } else {
          ctx.strokeRect(pillX, pillY, pw, ph);
        }
        ctx.fillText(opt, pillX + Math.floor(PAD / 2), pillY + Math.floor((ph - om.h) / 2));
        if (pillFilled) ctx.setColor('#000000');
        env.hitZone(pillX, pillY - GAP, pw, ph + GAP * 2, pillId);
      }

      // Row separator
      if (i < items.length - 1) {
        ctx.fillRect(PAD, ry + rowH - 1, W - PAD * 2, 1);
      }
    }

    // Handle setting changes
    if (env.input.hit && env.input.hit.indexOf('set:') === 0) {
      var parts = env.input.hit.split(':');
      s.settings[parts[1]] = parts[2];
    }

    // About section
    var infoY = y + items.length * rowH + GAP * 2;
    ctx.fillRect(PAD, infoY, W - PAD * 2, 2);
    infoY += 2 + GAP * 2;

    ctx.setFont(18);
    var aboutM = ctx.measureText('ABOUT');
    ctx.fillText('ABOUT', PAD, infoY);
    infoY += aboutM.h + GAP;
    ctx.fillRect(PAD, infoY, W - PAD * 2, 1);
    infoY += 1 + GAP * 2;

    ctx.setFont(16);
    var infoLines = [
      'Vibe OS v0.1',
      'Display: 600 x 800 e-ink',
      'Battery: ' + (env.battery != null ? env.battery + '%' : 'N/A'),
    ];
    var infoLineM = ctx.measureText(infoLines[0]);
    for (var i = 0; i < infoLines.length; i++) {
      ctx.fillText(infoLines[i], PAD, infoY + i * (infoLineM.h + GAP));
    }
  },

  destroy(env) {
    env.cancelTimers();
  }
};
