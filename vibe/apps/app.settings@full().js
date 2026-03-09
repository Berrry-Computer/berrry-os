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
    initState(env, { selected: -1 });
  },

  render(ctx, env) {
    var W = env.w;
    var H = env.h;
    var s = env.state;

    if (handleBack(env)) return;

    ctx.clear('#FFFFFF');
    ctx.setColor('#000000');

    var y = drawHeader(ctx, env, 'SETTINGS');
    y += GAP;

    // Settings items
    var items = [
      { key: 'clockFormat', label: 'Clock Format', options: ['12h', '24h'] },
      { key: 'refreshRate', label: 'E-Ink Refresh', options: ['fast', 'normal', 'quality'] },
      { key: 'fontSize', label: 'Font Size', options: ['small', 'medium', 'large'] },
      { key: 'theme', label: 'Theme', options: ['light', 'dark'] },
    ];

    // Measure row height from label + value text
    ctx.setFont(FONT.body);
    var labelM = ctx.measureText('Mg');
    ctx.setFont(FONT.label);
    var valueM = ctx.measureText('Mg');
    var ph = valueM.h + PAD;
    var rowH = labelM.h + valueM.h + GAP * 3 + GAP;
    if (rowH < ph + GAP * 2) rowH = ph + GAP * 2;

    for (var i = 0; i < items.length; i++) {
      var item = items[i];
      var ry = y + i * rowH;
      var val = s.settings[item.key];

      // Label
      ctx.setFont(FONT.body);
      var labM = ctx.measureText(item.label);
      ctx.fillText(item.label, PAD, ry + Math.floor(rowH / 2) - labM.h);

      // Current value
      ctx.setFont(FONT.label);
      ctx.fillText(val, PAD, ry + Math.floor(rowH / 2) + GAP);

      // Option pills — right aligned, vertically centered in row
      var pillY = ry + Math.floor((rowH - ph) / 2);
      var pillX = W - PAD;
      for (var j = item.options.length - 1; j >= 0; j--) {
        var opt = item.options[j];
        ctx.setFont(FONT.label);
        var om = ctx.measureText(opt);
        var pw = om.w + PAD;
        pillX -= pw + GAP;

        var pillId = 'set:' + item.key + ':' + opt;
        var pillPressed = env.input.pressed === pillId;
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

    ctx.setFont(FONT.body);
    var aboutM = ctx.measureText('ABOUT');
    ctx.fillText('ABOUT', PAD, infoY);
    infoY += aboutM.h + GAP;
    ctx.fillRect(PAD, infoY, W - PAD * 2, 1);
    infoY += 1 + GAP * 2;

    ctx.setFont(FONT.body);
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

  icon(ctx, env) {
    var w = env.w, h = env.h;
    var cx = Math.floor(w / 2), cy = Math.floor(h / 2);
    var ri = Math.floor(Math.min(w, h) * 0.12);
    ctx.drawCircle(cx, cy, ri);
    // Gear teeth
    var t1 = Math.floor(Math.min(w, h) * 0.2);
    var t2 = Math.floor(Math.min(w, h) * 0.34);
    for (var i = 0; i < 8; i++) {
      var a = i * Math.PI / 4;
      var cos = Math.cos(a), sin = Math.sin(a);
      ctx.drawLine(cx + Math.floor(cos * t1), cy + Math.floor(sin * t1),
                   cx + Math.floor(cos * t2), cy + Math.floor(sin * t2));
      // Widen teeth
      var pa = a + Math.PI / 2;
      var dx = Math.floor(Math.cos(pa) * 2), dy = Math.floor(Math.sin(pa) * 2);
      ctx.drawLine(cx + Math.floor(cos * t1) + dx, cy + Math.floor(sin * t1) + dy,
                   cx + Math.floor(cos * t2) + dx, cy + Math.floor(sin * t2) + dy);
      ctx.drawLine(cx + Math.floor(cos * t1) - dx, cy + Math.floor(sin * t1) - dy,
                   cx + Math.floor(cos * t2) - dx, cy + Math.floor(sin * t2) - dy);
    }
  },

  destroy(env) {
    env.cancelTimers();
  }
};
