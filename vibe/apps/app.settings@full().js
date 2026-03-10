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
    var pillPad = 4;
    var ph = valueM.height + PAD + pillPad * 2;
    var rowH = labelM.height + valueM.height + GAP * 3 + GAP;
    if (rowH < ph + GAP * 2) rowH = ph + GAP * 2;

    for (var i = 0; i < items.length; i++) {
      var item = items[i];
      var ry = y + i * rowH;
      var val = s.settings[item.key];

      // Label
      ctx.setFont(FONT.body);
      var labM = ctx.measureText(item.label);
      ctx.fillText(item.label, PAD, ry + Math.floor(rowH / 2) - labM.height);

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
        var pw = om.width + PAD + pillPad * 2;
        pillX -= pw + GAP;

        var pillId = 'set:' + item.key + ':' + opt;
        var pillPressed = env.input.pressed === pillId;
        var pillFilled = (opt === val) ? !pillPressed : pillPressed;
        var bw = 2;
        if (pillFilled) {
          ctx.fillRect(pillX, pillY, pw, ph);
          ctx.setColor('#FFFFFF');
        } else {
          // 2px border via four filled rects
          ctx.fillRect(pillX, pillY, pw, bw);
          ctx.fillRect(pillX, pillY + ph - bw, pw, bw);
          ctx.fillRect(pillX, pillY, bw, ph);
          ctx.fillRect(pillX + pw - bw, pillY, bw, ph);
        }
        ctx.fillText(opt, pillX + Math.floor((pw - om.width) / 2), pillY + Math.floor((ph - om.height) / 2));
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
    infoY += aboutM.height + GAP;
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
      ctx.fillText(infoLines[i], PAD, infoY + i * (infoLineM.height + GAP));
    }
  },

  icon(ctx, env) {
    var w = env.w, h = env.h;
    var cx = Math.floor(w / 2), cy = Math.floor(h / 2);
    var s = Math.min(w, h);
    // Center hub (double circle)
    var ri = Math.floor(s * 0.11);
    ctx.drawCircle(cx, cy, ri);
    ctx.drawCircle(cx, cy, ri + 1);
    // Gear teeth as thick rectangular notches
    var teeth = 6;
    var inner = Math.floor(s * 0.20);
    var outer = Math.floor(s * 0.35);
    var tw = 5; // tooth half-width
    for (var i = 0; i < teeth; i++) {
      var a = i * Math.PI / 3;
      var cos = Math.cos(a), sin = Math.sin(a);
      var px = Math.floor(cos * inner), py = Math.floor(sin * inner);
      var qx = Math.floor(cos * outer), qy = Math.floor(sin * outer);
      // Perpendicular offset for width
      var dx = Math.floor(-sin * tw), dy = Math.floor(cos * tw);
      // Draw tooth as 4-sided shape (two thick lines)
      ctx.drawLine(cx + px + dx, cy + py + dy, cx + qx + dx, cy + qy + dy);
      ctx.drawLine(cx + px - dx, cy + py - dy, cx + qx - dx, cy + qy - dy);
      ctx.drawLine(cx + qx + dx, cy + qy + dy, cx + qx - dx, cy + qy - dy);
      ctx.drawLine(cx + px + dx, cy + py + dy, cx + px - dx, cy + py - dy);
    }
  },

  destroy(env) {
    env.cancelTimers();
  }
};
