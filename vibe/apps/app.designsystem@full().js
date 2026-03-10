export default {
  name: 'app.designsystem',
  params: {},

  init(env) {
    initState(env, {
      page: 0,
      scroll: 0
    });
  },

  render(ctx, env) {
    if (handleBack(env)) return;

    var s = env.state;
    var W = env.w;
    var H = env.h;

    if (s.page == null) s.page = 0;

    var pages = ['Typography', 'Spacing', 'Components', 'Drawing API', 'Env API'];
    var lastPage = pages.length - 1;

    // Page navigation — keyboard: Space/Enter=next, Backspace=prev, or digit 1-5
    var k = env.input.key;
    if (k === ' ' || k === 'Enter' || env.input.hit === 'next') {
      s.page = Math.min(s.page + 1, lastPage);
    }
    if (k === 'Backspace' || env.input.hit === 'prev') {
      s.page = Math.max(s.page - 1, 0);
    }
    // Direct page jump with digits (Alt+W=1 .. Alt+D=5)
    var digit = env.input.text;
    if (digit >= '1' && digit <= '5') s.page = parseInt(digit) - 1;

    ctx.clear('#FFFFFF');
    var y = drawHeader(ctx, env, pages[s.page]);
    y += GAP;

    if (s.page === 0) y = renderTypography(ctx, env, y, W);
    else if (s.page === 1) y = renderSpacing(ctx, env, y, W);
    else if (s.page === 2) y = renderComponents(ctx, env, y, W);
    else if (s.page === 3) y = renderDrawingAPI(ctx, env, y, W);
    else if (s.page === 4) y = renderEnvAPI(ctx, env, y, W);

    // Bottom nav bar with proper 44px touch targets
    var btnH = 44;
    var btnW = 140;
    var navY = H - btnH - GAP;

    ctx.setColor('#000000');
    ctx.fillRect(PAD, navY - GAP, W - PAD * 2, RULE);

    ctx.setFont(FONT.body);
    if (s.page > 0) {
      drawButton(ctx, env, '< Prev', PAD, navY, btnW, btnH, 'prev');
    }
    if (s.page < lastPage) {
      drawButton(ctx, env, 'Next >', W - PAD - btnW, navY, btnW, btnH, 'next');
    }

    // Page dots centered
    var dotR = 4;
    var dotGap = 10;
    var dotsW = pages.length * (dotR * 2) + (pages.length - 1) * dotGap;
    var dotX = Math.floor((W - dotsW) / 2);
    var dotY = navY + Math.floor(btnH / 2) - dotR;
    for (var p = 0; p < pages.length; p++) {
      var dx = dotX + p * (dotR * 2 + dotGap);
      if (p === s.page) {
        ctx.fillRect(dx, dotY, dotR * 2, dotR * 2);
      } else {
        ctx.strokeRect(dx, dotY, dotR * 2, dotR * 2);
      }
    }
  },

  icon(ctx, env) {
    var w = env.w;
    var h = env.h;
    ctx.clear('#FFFFFF');
    ctx.setColor('#000000');

    // Ruler icon
    ctx.strokeRect(6, 6, w - 12, h - 12);
    // Tick marks
    for (var i = 0; i < 4; i++) {
      var tx = 6 + (i + 1) * Math.floor((w - 12) / 5);
      ctx.fillRect(tx, 6, 1, 8);
    }
    // "Ds" text
    ctx.setFont(FONT.body);
    var m = ctx.measureText('Ds');
    ctx.fillText('Ds', Math.floor((w - m.width) / 2), Math.floor((h - m.height) / 2) + 4);
  },

  destroy(env) {}
};

function renderTypography(ctx, env, y, W) {
  var fonts = [
    { name: 'FONT.jumbo', size: FONT.jumbo, desc: '64px' },
    { name: 'FONT.hero', size: FONT.hero, desc: '42px' },
    { name: 'FONT.heading', size: FONT.heading, desc: '28px' },
    { name: 'FONT.title', size: FONT.title, desc: '22px' },
    { name: 'FONT.section', size: FONT.section, desc: '20px' },
    { name: 'FONT.body', size: FONT.body, desc: '18px' },
    { name: 'FONT.small', size: FONT.small, desc: '16px' },
    { name: 'FONT.label', size: FONT.label, desc: '15px' },
    { name: 'FONT.back', size: FONT.back, desc: '18px (back btn)' }
  ];

  for (var i = 0; i < fonts.length; i++) {
    var f = fonts[i];
    if (y > 740) break;
    ctx.setFont(f.size);
    ctx.setColor('#000000');
    ctx.fillText(f.name, PAD, y);
    ctx.setFont(FONT.small);
    var dm = ctx.measureText(f.desc);
    ctx.fillText(f.desc, W - dm.width - PAD, y);
    y += Math.max(f.size, 20) + GAP;
  }
  return y;
}

function renderSpacing(ctx, env, y, W) {
  ctx.setFont(FONT.body);
  ctx.setColor('#000000');

  var items = [
    { name: 'PAD', val: PAD, desc: 'Page padding' },
    { name: 'GAP', val: GAP, desc: 'Element spacing' },
    { name: 'RULE', val: RULE, desc: 'Divider thickness' }
  ];

  for (var i = 0; i < items.length; i++) {
    var it = items[i];
    ctx.setFont(FONT.body);
    ctx.fillText(it.name + ' = ' + it.val + 'px', PAD, y);
    ctx.setFont(FONT.small);
    ctx.fillText(it.desc, PAD + 200, y);
    y += 28;

    // Visual indicator
    ctx.fillRect(PAD, y, it.val * 4, 8);
    y += 20;
  }

  y += GAP;
  ctx.setFont(FONT.section);
  ctx.fillText('Screen', PAD, y);
  y += 28;
  ctx.setFont(FONT.body);
  ctx.fillText('Width: 600px', PAD, y); y += 24;
  ctx.fillText('Height: 800px', PAD, y); y += 24;
  ctx.fillText('Color: ABGR (e-ink B&W)', PAD, y); y += 24;

  y += GAP;
  ctx.setFont(FONT.section);
  ctx.fillText('Colors', PAD, y);
  y += 28;
  ctx.setFont(FONT.body);
  ctx.fillText('ctx.setColor(hex)', PAD, y); y += 24;
  ctx.fillText('#000000 = black (default)', PAD, y); y += 24;
  ctx.fillText('#FFFFFF = white', PAD, y); y += 24;
  ctx.fillText('Grayscale: #808080 etc', PAD, y); y += 24;

  y += GAP;
  // Show gray scale
  var swatchW = Math.floor((W - PAD * 2) / 8);
  for (var g = 0; g < 8; g++) {
    var hex = Math.floor(g * 255 / 7);
    var h = hex < 16 ? '0' + hex.toString(16) : hex.toString(16);
    ctx.setColor('#' + h + h + h);
    ctx.fillRect(PAD + g * swatchW, y, swatchW - 2, 24);
  }
  ctx.setColor('#000000');
  y += 36;

  return y;
}

function renderComponents(ctx, env, y, W) {
  ctx.setFont(FONT.section);
  ctx.setColor('#000000');
  ctx.fillText('drawHeader(ctx, env, title)', PAD, y);
  y += 24;
  ctx.setFont(FONT.small);
  ctx.fillText('Back button + centered title + rule', PAD, y);
  y += 28;

  ctx.setFont(FONT.section);
  ctx.fillText('drawButton()', PAD, y);
  y += 24;
  ctx.setFont(FONT.small);
  ctx.fillText('(ctx,env,label,x,y,w,h,id,opts)', PAD, y);
  y += 24;

  // Demo buttons
  ctx.setFont(FONT.body);
  drawButton(ctx, env, 'Default', PAD, y, 120, 36, 'demo_btn1');
  drawButton(ctx, env, 'Filled', PAD + 130, y, 120, 36, 'demo_btn2', { filled: true });
  drawButton(ctx, env, 'Ghost', PAD + 260, y, 120, 36, 'demo_btn3', { ghost: true });
  y += 48;

  ctx.setFont(FONT.small);
  ctx.fillText('opts: {filled:bool, ghost:bool}', PAD, y);
  y += 28;

  ctx.setFont(FONT.section);
  ctx.fillText('drawTextField()', PAD, y);
  y += 24;
  ctx.setFont(FONT.small);
  ctx.fillText('(ctx,env,text,x,y,w,h,id,opts)', PAD, y);
  y += 24;

  ctx.setFont(FONT.body);
  drawTextField(ctx, env, '', PAD, y, W - PAD * 2, 36, 'demo_field', { placeholder: 'Placeholder text...' });
  y += 48;

  ctx.setFont(FONT.section);
  ctx.fillText('handleBack(env)', PAD, y);
  y += 24;
  ctx.setFont(FONT.small);
  ctx.fillText('Escape key + back_btn hitZone', PAD, y);
  y += 28;

  ctx.setFont(FONT.section);
  ctx.fillText('centerText / rightText', PAD, y);
  y += 24;
  ctx.setFont(FONT.small);
  ctx.fillText('(ctx, text, y, w) -> metrics', PAD, y);
  y += 28;

  ctx.setFont(FONT.section);
  ctx.fillText('initState(env, defaults)', PAD, y);
  y += 24;
  ctx.setFont(FONT.small);
  ctx.fillText('Bulk init: sets keys only if null', PAD, y);
  y += 28;

  ctx.setFont(FONT.section);
  ctx.fillText('Formatters', PAD, y);
  y += 24;
  ctx.setFont(FONT.small);
  ctx.fillText('pad2(n)  formatMs(ms)  formatHMS(ms)', PAD, y);
  y += 20;

  return y;
}

function renderDrawingAPI(ctx, env, y, W) {
  var apis = [
    ['ctx.clear(color)', 'Fill entire widget area'],
    ['ctx.setColor(hex)', 'Set draw color (#RRGGBB)'],
    ['ctx.setFont(size)', 'Set font size (number)'],
    ['ctx.fillText(str, x, y)', 'Draw text at position'],
    ['ctx.measureText(str)', 'Returns {width, height}'],
    ['ctx.fillRect(x,y,w,h)', 'Filled rectangle'],
    ['ctx.strokeRect(x,y,w,h)', 'Outlined rectangle'],
    ['ctx.drawLine(x1,y1,x2,y2)', 'Line between points'],
    ['ctx.drawCircle(x,y,r)', 'Circle outline'],
    ['ctx.fillCircle(x,y,r)', 'Filled circle']
  ];

  for (var i = 0; i < apis.length; i++) {
    if (y > 740) break;
    ctx.setFont(FONT.body);
    ctx.setColor('#000000');
    ctx.fillText(apis[i][0], PAD, y);
    y += 22;
    ctx.setFont(FONT.small);
    ctx.fillText(apis[i][1], PAD + 16, y);
    y += 24;
  }

  // Visual demos
  if (y < 680) {
    y += GAP;
    ctx.setFont(FONT.section);
    ctx.fillText('Demo', PAD, y);
    y += 28;

    ctx.fillRect(PAD, y, 60, 30);
    ctx.strokeRect(PAD + 80, y, 60, 30);
    ctx.drawLine(PAD + 160, y + 15, PAD + 220, y + 15);
    ctx.drawCircle(PAD + 260, y + 15, 14);
    ctx.fillCircle(PAD + 310, y + 15, 14);
    y += 44;
  }

  return y;
}

function renderEnvAPI(ctx, env, y, W) {
  var apis = [
    ['env.w / env.h', 'Widget dimensions'],
    ['env.state', 'Persistent state object (auto-saved)'],
    ['env.input.key', 'Key name (Enter, Backspace, a...)'],
    ['env.input.text', 'Resolved char (respects Alt)'],
    ['env.input.hit', 'Tapped hitZone id'],
    ['env.input.pressed', 'Currently pressed hitZone'],
    ['env.hitZone(x,y,w,h,id)', 'Register touch target'],
    ['env.navigate(spec)', 'Open widget by spec'],
    ['env.back()', 'Go to previous widget'],
    ['env.render(spec, rect)', 'Compose child widget'],
    ['env.renderIcon(spec, rect)', 'Render widget icon'],
    ['env.timer(ms)', 'Re-render after ms'],
    ['env.timeout(ms)', 'One-shot re-render'],
    ['env.cancelTimers()', 'Stop all timers'],
    ['env.log(msg)', 'Log to logcat'],
    ['env.vibrate(ms)', 'Vibrate device'],
    ['env.http(url, opts, cb)', 'HTTP request'],
    ['env.fs.read(path)', 'Read file string'],
    ['env.fs.write(path, data)', 'Write file string'],
    ['env.system.battery', 'Battery % (number)'],
    ['env.system.time', 'Date object (now)'],
    ['env.params', 'Widget parameters']
  ];

  for (var i = 0; i < apis.length; i++) {
    if (y > 750) break;
    ctx.setFont(FONT.body);
    ctx.setColor('#000000');
    ctx.fillText(apis[i][0], PAD, y);
    ctx.setFont(FONT.small);
    var dm = ctx.measureText(apis[i][1]);
    ctx.fillText(apis[i][1], W - dm.width - PAD, y);
    y += 26;
  }

  return y;
}
