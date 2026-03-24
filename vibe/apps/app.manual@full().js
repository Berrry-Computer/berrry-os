module.exports = {
  name: 'app.manual',
  params: {},

  init(env) {
    initState(env, {
      page: 0,
      lastHit: null,
      timerTicks: 0,
      timerRunning: false,
      httpStatus: null,
      httpResult: null,
      fsWriteStatus: null,
      fsReadResult: null
    });
  },

  render(ctx, env) {
    if (handleBack(env)) return;

    var s = env.state;
    var W = env.w;
    var H = env.h;

    var pages = [
      'Typography', 'Spacing & Color', 'Components', 'Drawing',
      'Text', 'Alpha & Clip', 'Input & System', 'HTTP & FS',
      'Compose', 'Timers & Haptics'
    ];
    var renderers = [
      pgTypography, pgSpacing, pgComponents, pgDrawing,
      pgText, pgAlphaClip, pgInputSystem, pgHttpFs,
      pgCompose, pgTimersHaptics
    ];

    // Digit jump (Alt+W=1 .. Alt+C=9, Alt+0=10)
    var digit = env.input.text;
    if (digit >= '1' && digit <= '9' && parseInt(digit) <= pages.length) s.page = parseInt(digit) - 1;
    if (digit === '0' && pages.length >= 10) s.page = 9;

    ctx.clear('#FFFFFF');

    var indH = 44 + GAP;
    var contentH = H - indH;

    pageList(ctx, env, {
      items: pages.length, y: 0, h: contentH, rowH: contentH,
      stateKey: 'page', wrap: true,
      renderItem: function(i, ix, iy, iw) {
        var py = drawHeader(ctx, env, pages[i]);
        py += GAP;
        renderers[i](ctx, env, s, PAD, py, W - PAD * 2, contentH - py);
      }
    });
  },

  destroy(env) {
    env.cancelTimers();
  }
};

// === PAGE 1: TYPOGRAPHY ===
function pgTypography(ctx, env, s, ox, y, aw, ah) {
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
    ctx.fillText(f.name, ox, y);
    ctx.setFont(FONT.small);
    var dm = ctx.measureText(f.desc);
    ctx.fillText(f.desc, env.w - dm.width - PAD, y);
    y += Math.max(f.size, 20) + GAP;
  }
}

// === PAGE 2: SPACING & COLOR ===
function pgSpacing(ctx, env, s, ox, y, aw, ah) {
  ctx.setColor('#000000');

  var items = [
    { name: 'PAD', val: PAD, desc: 'Page padding' },
    { name: 'GAP', val: GAP, desc: 'Element spacing' },
    { name: 'RULE', val: RULE, desc: 'Divider thickness' }
  ];

  for (var i = 0; i < items.length; i++) {
    var it = items[i];
    ctx.setFont(FONT.body);
    ctx.fillText(it.name + ' = ' + it.val + 'px', ox, y);
    ctx.setFont(FONT.small);
    ctx.fillText(it.desc, ox + 200, y);
    y += 28;
    ctx.fillRect(ox, y, it.val * 4, 8);
    y += 20;
  }

  y += GAP;
  ctx.setFont(FONT.section);
  ctx.fillText('Colors', ox, y);
  y += 28;
  ctx.setFont(FONT.body);
  ctx.fillText('ctx.setColor(hex)', ox, y); y += 24;
  ctx.setFont(FONT.small);
  ctx.fillText('#000000 = black   #FFFFFF = white', ox, y); y += 22;
  ctx.fillText('Grayscale strip:', ox, y); y += 22;

  var swatchW = Math.floor(aw / 8);
  for (var g = 0; g < 8; g++) {
    var hex = Math.floor(g * 255 / 7);
    var h = hex < 16 ? '0' + hex.toString(16) : hex.toString(16);
    ctx.setColor('#' + h + h + h);
    ctx.fillRect(ox + g * swatchW, y, swatchW - 2, 24);
  }
  ctx.setColor('#000000');
  y += 36;

  // Labels under swatches
  ctx.setFont(FONT.label);
  ctx.fillText('#000', ox, y);
  ctx.fillText('#FFF', ox + 7 * swatchW, y);
}

// === PAGE 3: COMPONENTS ===
function pgComponents(ctx, env, s, ox, y, aw, ah) {
  ctx.setColor('#000000');

  // drawButton
  ctx.setFont(FONT.small);
  ctx.fillText('drawButton(ctx,env,label,x,y,w,h,id,opts)', ox, y); y += 22;
  ctx.setFont(FONT.body);
  drawButton(ctx, env, 'Default', ox, y, 120, 36, 'demo_btn1');
  drawButton(ctx, env, 'Filled', ox + 130, y, 120, 36, 'demo_btn2', { filled: true });
  drawButton(ctx, env, 'Ghost', ox + 260, y, 120, 36, 'demo_btn3', { ghost: true });
  y += 46;

  // drawIconButton
  ctx.setFont(FONT.small);
  ctx.fillText('drawIconButton(ctx,env,icon,x,y,w,h,id,opts)', ox, y); y += 22;
  ctx.setFont(FONT.body);
  drawIconButton(ctx, env, 'play', ox, y, 44, 44, 'ib_play');
  drawIconButton(ctx, env, 'stop', ox + 54, y, 44, 44, 'ib_stop');
  drawIconButton(ctx, env, 'search', ox + 108, y, 44, 44, 'ib_search');
  drawIconButton(ctx, env, 'plus', ox + 162, y, 44, 44, 'ib_plus', { filled: true });
  drawIconButton(ctx, env, 'close', ox + 216, y, 44, 44, 'ib_close', { ghost: true });
  y += 54;

  // drawTextField
  ctx.setFont(FONT.small);
  ctx.fillText('drawTextField(ctx,env,text,x,y,w,h,id,opts)', ox, y); y += 22;
  ctx.setFont(FONT.body);
  drawTextField(ctx, env, '', ox, y, aw, 36, 'demo_field', { placeholder: 'Placeholder text...' });
  y += 46;

  // drawHeader / handleBack
  ctx.setFont(FONT.small);
  ctx.fillText('drawHeader(ctx,env,title) — see top of page', ox, y); y += 22;
  ctx.fillText('handleBack(env) — Escape + back_btn', ox, y); y += 28;

  // Formatters
  ctx.setFont(FONT.section);
  ctx.fillText('Formatters', ox, y); y += 24;
  ctx.setFont(FONT.body);
  ctx.fillText('pad2(7) = "' + pad2(7) + '"', ox, y); y += 24;
  ctx.fillText('formatMs(125000) = "' + formatMs(125000) + '"', ox, y); y += 24;
  ctx.fillText('formatHMS(3725000) = "' + formatHMS(3725000) + '"', ox, y); y += 24;
  ctx.fillText('formatSec(3661) = "' + formatSec(3661) + '"', ox, y);
}

// === PAGE 4: DRAWING ===
function pgDrawing(ctx, env, s, ox, y, aw, ah) {
  ctx.setColor('#000000');
  ctx.setFont(FONT.small);

  // ctx.clear
  ctx.fillText('ctx.clear(color)', ox, y); y += 20;
  ctx.setColor('#CCCCCC');
  ctx.fillRect(ox, y, aw, 24);
  ctx.setColor('#000000');
  ctx.setFont(FONT.label);
  ctx.fillText('(clears entire widget)', ox + 4, y + 5);
  ctx.setFont(FONT.small);
  y += 32;

  // ctx.setColor
  ctx.fillText('ctx.setColor(hex)', ox, y); y += 20;
  var colors = ['#000000', '#FF0000', '#00AA00', '#0000FF', '#FF8800'];
  for (var i = 0; i < colors.length; i++) {
    ctx.setColor(colors[i]);
    ctx.fillRect(ox + i * 50, y, 40, 20);
  }
  ctx.setColor('#000000');
  y += 28;

  // ctx.fillRect
  ctx.fillText('ctx.fillRect(x,y,w,h)', ox, y); y += 20;
  ctx.fillRect(ox, y, 80, 36);
  ctx.fillRect(ox + 100, y, 50, 36);
  ctx.fillRect(ox + 170, y, 120, 18);
  y += 44;

  // ctx.strokeRect
  ctx.fillText('ctx.strokeRect(x,y,w,h)', ox, y); y += 20;
  ctx.strokeRect(ox, y, 80, 36);
  ctx.strokeRect(ox + 100, y, 50, 36);
  ctx.strokeRect(ox + 170, y, 120, 18);
  y += 44;

  // ctx.drawLine
  ctx.fillText('ctx.drawLine(x1,y1,x2,y2)', ox, y); y += 20;
  ctx.drawLine(ox, y, ox + 100, y + 36);
  ctx.drawLine(ox + 50, y, ox + 150, y + 36);
  ctx.drawLine(ox + 100, y, ox + 200, y + 36);
  ctx.drawLine(ox + 200, y, ox + 250, y + 36);
  y += 44;

  // ctx.fillCircle
  ctx.fillText('ctx.fillCircle(cx,cy,r)', ox, y); y += 20;
  ctx.fillCircle(ox + 20, y + 18, 18);
  ctx.fillCircle(ox + 65, y + 18, 14);
  ctx.fillCircle(ox + 105, y + 18, 10);
  ctx.fillCircle(ox + 135, y + 18, 6);
  y += 44;

  // ctx.drawCircle
  ctx.fillText('ctx.drawCircle(cx,cy,r)', ox, y); y += 20;
  ctx.drawCircle(ox + 20, y + 18, 18);
  ctx.drawCircle(ox + 65, y + 18, 14);
  ctx.drawCircle(ox + 105, y + 18, 10);
  ctx.drawCircle(ox + 135, y + 18, 6);
}

// === PAGE 5: TEXT ===
function pgText(ctx, env, s, ox, y, aw, ah) {
  ctx.setColor('#000000');

  // ctx.setFont
  ctx.setFont(FONT.small);
  ctx.fillText('ctx.setFont(size, [fontName])', ox, y); y += 20;
  ctx.fillText('Set font size in points. "mono" for monospace.', ox, y); y += 28;

  // ctx.fillText
  ctx.fillText('ctx.fillText(text, x, y)', ox, y); y += 20;
  ctx.setFont(FONT.body);
  ctx.fillText('Hello from fillText!', ox, y); y += 28;

  // ctx.measureText
  ctx.setFont(FONT.small);
  ctx.fillText('ctx.measureText(text) -> {width, height}', ox, y); y += 20;
  ctx.setFont(FONT.body);
  var sample = 'Measured text';
  var m = ctx.measureText(sample);
  ctx.fillText(sample, ox, y);
  ctx.strokeRect(ox, y, m.width, m.height);
  ctx.setFont(FONT.small);
  ctx.fillText('w=' + m.width + ' h=' + m.height, ox + m.width + GAP, y + 4);
  y += m.height + 20;

  // centerText
  ctx.fillText('centerText(ctx, text, y, w)', ox, y); y += 20;
  ctx.setFont(FONT.body);
  ctx.strokeRect(ox, y, aw, 24);
  centerText(ctx, 'Centered!', y + 2, aw + ox * 2);
  y += 34;

  // rightText
  ctx.setFont(FONT.small);
  ctx.fillText('rightText(ctx, text, y, w)', ox, y); y += 20;
  ctx.setFont(FONT.body);
  ctx.strokeRect(ox, y, aw, 24);
  rightText(ctx, 'Right-aligned!', y + 2, ox + aw);
  y += 34;

  // truncateText
  ctx.setFont(FONT.small);
  ctx.fillText('truncateText(ctx, text, maxW)', ox, y); y += 20;
  ctx.setFont(FONT.body);
  var longText = 'This is a very long piece of text that should be truncated with ellipsis';
  var truncated = truncateText(ctx, longText, 280);
  ctx.fillText(truncated, ox, y);
}

// === PAGE 6: ALPHA & CLIP ===
function pgAlphaClip(ctx, env, s, ox, y, aw, ah) {
  ctx.setColor('#000000');
  ctx.setFont(FONT.small);

  // ctx.setAlpha
  ctx.fillText('ctx.setAlpha(0.0-1.0)', ox, y); y += 22;
  var alphas = [1.0, 0.8, 0.6, 0.4, 0.2];
  var boxW = Math.floor(aw / alphas.length) - 4;
  for (var i = 0; i < alphas.length; i++) {
    ctx.setAlpha(alphas[i]);
    ctx.setColor('#000000');
    ctx.fillRect(ox + i * (boxW + 4), y, boxW, 50);
    ctx.setAlpha(1.0);
    ctx.setColor('#000000');
    ctx.setFont(FONT.label);
    ctx.fillText('' + alphas[i], ox + i * (boxW + 4) + 4, y + 56);
  }
  y += 76;

  // Overlapping alpha circles
  ctx.setFont(FONT.small);
  ctx.fillText('Overlapping with alpha:', ox, y); y += 22;
  ctx.setAlpha(0.5);
  ctx.setColor('#000000');
  ctx.fillCircle(ox + 60, y + 45, 45);
  ctx.fillCircle(ox + 115, y + 45, 45);
  ctx.fillCircle(ox + 88, y + 15, 45);
  ctx.setAlpha(1.0);
  y += 100;

  // ctx.clip / ctx.unclip
  ctx.setColor('#000000');
  ctx.setFont(FONT.small);
  ctx.fillText('ctx.clip(x,y,w,h) / ctx.unclip()', ox, y); y += 22;

  var clipX = ox + 20;
  var clipY = y;
  var clipW = 200;
  var clipH = 140;
  ctx.strokeRect(clipX - 1, clipY - 1, clipW + 2, clipH + 2);
  ctx.setFont(FONT.small);
  ctx.fillText('clip rect', clipX + clipW + GAP, clipY + 4);

  ctx.clip(clipX, clipY, clipW, clipH);
  ctx.setColor('#000000');
  ctx.fillCircle(clipX + 100, clipY + 70, 100);
  ctx.setColor('#FFFFFF');
  ctx.setFont(FONT.body);
  ctx.fillText('Clipped!', clipX + 40, clipY + 62);
  ctx.unclip();

  ctx.setColor('#000000');
  ctx.setFont(FONT.small);
  ctx.fillText('Circle r=100 clipped to 200x140', clipX, clipY + clipH + GAP);
}

// === PAGE 7: INPUT & SYSTEM ===
function pgInputSystem(ctx, env, s, ox, y, aw, ah) {
  ctx.setColor('#000000');
  var inp = env.input;

  // Live input display
  ctx.setFont(FONT.small);
  ctx.fillText('env.input — live state', ox, y); y += 22;
  ctx.setFont(FONT.body);
  ctx.fillText('key: ' + (inp.key || '(none)'), ox, y);
  ctx.fillText('text: ' + (inp.text || '(none)'), ox + 240, y); y += 24;
  ctx.fillText('hit: ' + (inp.hit || '(none)'), ox, y);
  ctx.fillText('pressed: ' + (inp.pressed || '(none)'), ox + 240, y); y += 24;

  // Touch
  var t = inp.touch || {};
  ctx.setFont(FONT.small);
  ctx.fillText('touch: x=' + Math.floor(t.x || 0) + ' y=' + Math.floor(t.y || 0) + ' type=' + (t.type || 'null') + ' active=' + (t.active || false), ox, y);
  y += 20;

  // Swipe
  var sw = inp.swipe || {};
  ctx.fillText('swipe: dir=' + (sw.dir || 'null') + ' active=' + (sw.active || false), ox, y);
  y += 26;

  // Hit zone buttons
  ctx.fillText('env.hitZone — tap buttons:', ox, y); y += 22;
  ctx.setFont(FONT.body);
  drawButton(ctx, env, 'A', ox, y, 100, 40, 'btn_a');
  drawButton(ctx, env, 'B', ox + 110, y, 100, 40, 'btn_b');
  drawButton(ctx, env, 'C', ox + 220, y, 100, 40, 'btn_c');
  y += 48;
  if (inp.hit === 'btn_a' || inp.hit === 'btn_b' || inp.hit === 'btn_c') s.lastHit = inp.hit;
  ctx.setFont(FONT.small);
  ctx.fillText('Last tapped: ' + (s.lastHit || '(none)'), ox, y); y += 28;

  // Separator
  ctx.fillRect(ox, y, aw, RULE); y += RULE + GAP;

  // System
  ctx.setFont(FONT.small);
  ctx.fillText('env.system.time', ox, y); y += 20;
  ctx.setFont(FONT.body);
  var tm = env.system.time;
  ctx.fillText(pad2(tm.getHours()) + ':' + pad2(tm.getMinutes()) + ':' + pad2(tm.getSeconds()), ox, y);
  ctx.setFont(FONT.small);
  ctx.fillText(tm.getFullYear() + '-' + pad2(tm.getMonth() + 1) + '-' + pad2(tm.getDate()), ox + 140, y);
  y += 26;

  // Battery
  ctx.fillText('env.system.battery', ox, y); y += 20;
  ctx.setFont(FONT.body);
  var bat = env.system.battery;
  ctx.fillText(bat + '%', ox, y);
  var barX = ox + 60;
  ctx.strokeRect(barX, y, 200, 18);
  ctx.fillRect(barX, y, Math.floor(200 * bat / 100), 18);
  y += 28;

  // Dimensions
  ctx.setFont(FONT.small);
  ctx.fillText('env.w=' + env.w + '  env.h=' + env.h + '  env.x=' + env.x + '  env.y=' + env.y, ox, y);

  env.timer(100);
}

// === PAGE 8: HTTP & FS ===
function pgHttpFs(ctx, env, s, ox, y, aw, ah) {
  ctx.setColor('#000000');

  // env.http
  ctx.setFont(FONT.small);
  ctx.fillText('env.http(url, opts, callback)', ox, y); y += 20;
  ctx.setFont(FONT.body);
  drawButton(ctx, env, 'Fetch IP', ox, y, 140, 40, 'do_http');
  if (env.input.hit === 'do_http') {
    s.httpStatus = 'Loading...';
    env.http('https://api.ipify.org?format=json', {}, function(resp) {
      if (resp && resp.json) {
        s.httpResult = 'IP: ' + resp.json.ip;
        s.httpStatus = 'Status: ' + resp.status;
      } else if (resp && resp.body) {
        s.httpResult = resp.body.substring(0, 80);
        s.httpStatus = 'Status: ' + resp.status;
      } else {
        s.httpResult = 'Error: ' + ((resp && resp.error) || 'no response');
        s.httpStatus = 'Failed';
      }
    });
  }
  y += 48;
  ctx.setFont(FONT.small);
  ctx.fillText(s.httpStatus || '(not fetched)', ox, y); y += 18;
  ctx.fillText(s.httpResult || '', ox, y); y += 32;

  // env.fs.write
  ctx.fillText('env.fs.write(path, data)', ox, y); y += 20;
  ctx.setFont(FONT.body);
  drawButton(ctx, env, 'Write File', ox, y, 140, 40, 'do_write');
  if (env.input.hit === 'do_write') {
    var ok = env.fs.write('manual_test.txt', 'Hello from the manual!');
    s.fsWriteStatus = ok ? 'Written OK' : 'Write failed';
  }
  y += 48;
  ctx.setFont(FONT.small);
  ctx.fillText('Path: data/manual_test.txt', ox, y); y += 18;
  ctx.fillText(s.fsWriteStatus || '', ox, y); y += 32;

  // env.fs.read
  ctx.fillText('env.fs.read(path)', ox, y); y += 20;
  ctx.setFont(FONT.body);
  drawButton(ctx, env, 'Read File', ox, y, 140, 40, 'do_read');
  if (env.input.hit === 'do_read') {
    var data = env.fs.read('manual_test.txt');
    s.fsReadResult = data !== null ? ('"' + data + '"') : '(null — file not found)';
  }
  y += 48;
  ctx.setFont(FONT.small);
  ctx.fillText(s.fsReadResult || '(not read yet)', ox, y); y += 32;

  // env.fileExists
  ctx.fillText('env.fileExists(absolutePath)', ox, y); y += 20;
  ctx.fillText('Returns bool for absolute paths', ox, y);
}

// === PAGE 9: COMPOSE ===
function pgCompose(ctx, env, s, ox, y, aw, ah) {
  ctx.setColor('#000000');

  // env.render
  ctx.setFont(FONT.small);
  ctx.fillText('env.render(spec, {x,y,w,h,params})', ox, y); y += 20;
  ctx.fillText('Renders a child widget inline:', ox, y); y += 24;

  env.render('display.clock@small', { x: ox, y: y, w: 280, h: 60 });
  ctx.setColor('#000000');
  ctx.setFont(FONT.small);
  ctx.fillText('display.clock@small', ox + 290, y + 20);
  y += 72;

  env.render('display.clock@small', { x: ox, y: y, w: 200, h: 50 });
  ctx.setColor('#000000');
  ctx.setFont(FONT.small);
  ctx.fillText('(another instance)', ox + 210, y + 16);
  y += 62;

  // env.renderIcon
  ctx.fillText('env.renderIcon(spec, {x,y,w,h})', ox, y); y += 20;
  ctx.fillText('Renders cached app icon:', ox, y); y += 24;

  var iconSize = 48;
  var iconSpecs = ['app.techdemo@full()', 'app.weather@full()', 'app.notes@full()'];
  for (var i = 0; i < iconSpecs.length; i++) {
    var ix = ox + i * (iconSize + GAP * 2);
    env.renderIcon(iconSpecs[i], { x: ix, y: y, w: iconSize, h: iconSize });
    ctx.setColor('#000000');
    ctx.setFont(FONT.small);
    var short = iconSpecs[i].split('.')[1].split('@')[0];
    ctx.fillText(short, ix, y + iconSize + 4);
  }
  y += iconSize + 28;

  // env.navigate / env.back
  ctx.setFont(FONT.small);
  ctx.fillText('env.navigate(spec) — push widget to nav stack', ox, y); y += 20;
  ctx.fillText('env.back() — pop nav stack (max depth 8)', ox, y); y += 28;

  // env.params
  ctx.fillText('env.params — from parent render call:', ox, y); y += 20;
  var paramKeys = Object.keys(env.params);
  if (paramKeys.length === 0) {
    ctx.fillText('  (no params — launched directly)', ox, y);
  } else {
    for (var i = 0; i < paramKeys.length; i++) {
      ctx.fillText('  ' + paramKeys[i] + ': ' + env.params[paramKeys[i]], ox, y);
      y += 18;
    }
  }
}

// === PAGE 10: TIMERS & HAPTICS ===
function pgTimersHaptics(ctx, env, s, ox, y, aw, ah) {
  ctx.setColor('#000000');

  // env.timer
  ctx.setFont(FONT.small);
  ctx.fillText('env.timer(ms) — recurring render interval', ox, y); y += 20;
  ctx.setFont(FONT.body);
  ctx.fillText('Ticks: ' + (s.timerTicks || 0), ox, y); y += 28;
  drawButton(ctx, env, s.timerRunning ? 'Stop Timer' : 'Start Timer', ox, y, 160, 40, 'toggle_timer');
  if (env.input.hit === 'toggle_timer') {
    s.timerRunning = !s.timerRunning;
    if (!s.timerRunning) env.cancelTimers();
  }
  if (s.timerRunning) {
    s.timerTicks = (s.timerTicks || 0) + 1;
    env.timer(500);
  }
  y += 52;

  // env.timeout
  ctx.setFont(FONT.small);
  ctx.fillText('env.timeout(ms) — one-shot delayed render', ox, y); y += 28;

  // env.cancelTimers
  ctx.fillText('env.cancelTimers() — stop all timers', ox, y); y += 28;

  // env.vibrate single
  ctx.fillText('env.vibrate(ms) — single pulse', ox, y); y += 20;
  ctx.setFont(FONT.body);
  drawButton(ctx, env, '50ms', ox, y, 80, 40, 'vib50');
  drawButton(ctx, env, '100ms', ox + 90, y, 80, 40, 'vib100');
  drawButton(ctx, env, '200ms', ox + 180, y, 80, 40, 'vib200');
  if (env.input.hit === 'vib50') env.vibrate(50);
  if (env.input.hit === 'vib100') env.vibrate(100);
  if (env.input.hit === 'vib200') env.vibrate(200);
  y += 52;

  // env.vibrate pattern
  ctx.setFont(FONT.small);
  ctx.fillText('env.vibrate([wait,vibe,...]) — pattern', ox, y); y += 20;
  ctx.setFont(FONT.body);
  drawButton(ctx, env, 'SOS', ox, y, 100, 40, 'vib_sos');
  drawButton(ctx, env, 'Heartbeat', ox + 110, y, 130, 40, 'vib_heart');
  if (env.input.hit === 'vib_sos') {
    env.vibrate([0,100,100,100,100,100,200,300,100,300,100,300,200,100,100,100,100,100]);
  }
  if (env.input.hit === 'vib_heart') {
    env.vibrate([0,80,120,80,400]);
  }
  y += 52;

  // env.radio
  ctx.setFont(FONT.small);
  ctx.fillText('env.radio.play(url) / .stop() / .isPlaying()', ox, y); y += 20;
  ctx.fillText('(available for audio streaming)', ox, y); y += 28;

  // env.log
  ctx.fillText('env.log(msg) — writes to logcat', ox, y); y += 20;
  ctx.setFont(FONT.body);
  drawButton(ctx, env, 'Log Message', ox, y, 160, 40, 'do_log');
  if (env.input.hit === 'do_log') {
    env.log('Manual app log test at ' + new Date().toISOString());
  }
}
