// Live, interactive API reference. Every page exercises the real ctx/env/stdlib
// APIs so you can both read the signature and see/tap the result.
var android = require('./_android.js');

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
      fsReadResult: null,
      stateCount: 0,
      clipResult: null
    });
  },

  render(ctx, env) {
    if (handleBack(env)) return;

    var s = env.state;
    var W = env.w;
    var H = env.h;

    var pages = [
      'Typography', 'Spacing & Color', 'Components', 'Shapes',
      'Text', 'Alpha & Clip', 'Input & Identity', 'State',
      'HTTP & FS', 'Compose', 'Lists & Layout', 'Icons & Patterns',
      'Clipboard & Keys', 'Android & Audio', 'Timers & Log'
    ];
    var renderers = [
      pgTypography, pgSpacing, pgComponents, pgShapes,
      pgText, pgAlphaClip, pgInputSystem, pgState,
      pgHttpFs, pgCompose, pgLists, pgIcons,
      pgClipboard, pgAndroid, pgTimers
    ];

    // Digit jump (Alt+W=1 .. Alt+C=9, Alt+0=10). Pages 11+ via swipe / arrows.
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

  // drawHeader / handleBack / buttonWidth
  ctx.setFont(FONT.small);
  ctx.fillText('drawHeader(ctx,env,title) — see top of page', ox, y); y += 20;
  ctx.fillText('handleBack(env) — Escape + back_btn', ox, y); y += 20;
  ctx.fillText('buttonWidth(ctx,label) = ' + buttonWidth(ctx, 'Save') + ' for "Save"', ox, y); y += 26;

  // Formatters
  ctx.setFont(FONT.section);
  ctx.fillText('Formatters', ox, y); y += 24;
  ctx.setFont(FONT.body);
  ctx.fillText('pad2(7) = "' + pad2(7) + '"', ox, y); y += 24;
  ctx.fillText('formatMs(125000) = "' + formatMs(125000) + '"', ox, y); y += 24;
  ctx.fillText('formatHMS(3725000) = "' + formatHMS(3725000) + '"', ox, y); y += 24;
  ctx.fillText('formatSec(3661) = "' + formatSec(3661) + '"', ox, y);
}

// === PAGE 4: SHAPES ===
function pgShapes(ctx, env, s, ox, y, aw, ah) {
  ctx.setColor('#000000');
  ctx.setFont(FONT.small);

  // fillRect / strokeRect
  ctx.fillText('ctx.fillRect / strokeRect(x,y,w,h)', ox, y); y += 20;
  ctx.fillRect(ox, y, 110, 34);
  ctx.strokeRect(ox + 130, y, 110, 34);
  y += 44;

  // fillRoundRect
  ctx.fillText('ctx.fillRoundRect(x,y,w,h,r)', ox, y); y += 20;
  ctx.fillRoundRect(ox, y, 110, 34, 6);
  ctx.fillRoundRect(ox + 130, y, 110, 34, 16);
  y += 44;

  // setLineWidth + drawLine
  ctx.fillText('ctx.setLineWidth(w) + drawLine(x1,y1,x2,y2)', ox, y); y += 20;
  var widths = [1, 3, 6];
  for (var i = 0; i < widths.length; i++) {
    ctx.setLineWidth(widths[i]);
    var lx = ox + i * 90;
    ctx.drawLine(lx, y, lx + 70, y + 30);
    ctx.setFont(FONT.label);
    ctx.fillText('w=' + widths[i], lx, y + 34);
    ctx.setFont(FONT.small);
  }
  ctx.setLineWidth(1);
  y += 56;

  // fillCircle / drawCircle
  ctx.fillText('ctx.fillCircle / drawCircle(cx,cy,r)', ox, y); y += 20;
  ctx.fillCircle(ox + 20, y + 18, 18);
  ctx.fillCircle(ox + 60, y + 18, 12);
  ctx.drawCircle(ox + 130, y + 18, 18);
  ctx.drawCircle(ox + 170, y + 18, 12);
  y += 50;

  // fillPolygon
  ctx.fillText('ctx.fillPolygon([x1,y1,x2,y2,...])', ox, y); y += 20;
  // triangle
  ctx.fillPolygon([ox, y + 36, ox + 50, y, ox + 100, y + 36]);
  // right arrow
  var ax = ox + 140;
  ctx.fillPolygon([ax, y + 8, ax + 40, y + 8, ax + 40, y, ax + 70, y + 18,
                   ax + 40, y + 36, ax + 40, y + 28, ax, y + 28]);
  ctx.setFont(FONT.label);
  ctx.fillText('triangle + arrow (flat coord pairs)', ox, y + 44);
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

  // ctx.setAlpha — exists but discouraged on e-ink (dithering eats it)
  ctx.fillText('ctx.setAlpha — avoid on e-ink', ox, y); y += 22;
  ctx.fillText('Use stipple/hatch for distinct fills instead:', ox, y); y += 22;
  fillStipple(ctx, ox, y, 80, 50);
  ctx.strokeRect(ox, y, 80, 50);
  fillHatch(ctx, ox + 100, y, 80, 50);
  ctx.strokeRect(ox + 100, y, 80, 50);
  ctx.fillRect(ox + 200, y, 80, 50);
  y += 70;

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

// === PAGE 7: INPUT & IDENTITY ===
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

  // Touch + swipe
  var t = inp.touch || {};
  ctx.setFont(FONT.small);
  ctx.fillText('touch: x=' + Math.floor(t.x || 0) + ' y=' + Math.floor(t.y || 0) + ' type=' + (t.type || 'null') + ' active=' + (t.active || false), ox, y);
  y += 20;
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
  ctx.fillText('Last tapped: ' + (s.lastHit || '(none)'), ox, y); y += 26;

  // Separator
  ctx.fillRect(ox, y, aw, RULE); y += RULE + GAP;

  // System time + battery (compact)
  ctx.setFont(FONT.small);
  var tm = env.system.time;
  ctx.fillText('env.system.time = ' + pad2(tm.getHours()) + ':' + pad2(tm.getMinutes()) + ':' + pad2(tm.getSeconds()), ox, y);
  ctx.fillText('env.system.battery = ' + env.system.battery + '%', ox + 280, y);
  y += 24;

  // Identity + geometry
  ctx.fillText('env.spec = ' + env.spec, ox, y); y += 20;
  ctx.fillText('env.instanceId = ' + (env.instanceId || '(singleton)'), ox, y); y += 20;
  ctx.fillText('env.embedded = ' + (env.embedded || false) + '   isEmbedded(env) = ' + isEmbedded(env), ox, y); y += 20;
  ctx.fillText('env.x=' + env.x + ' y=' + env.y + ' w=' + env.w + ' h=' + env.h, ox, y); y += 20;
  var scr = env.screen || {};
  ctx.fillText('env.screen = ' + scr.w + 'x' + scr.h + ' @' + scr.dpi + 'dpi   env.scale = ' + env.scale, ox, y);

  env.timer(100);
}

// === PAGE 8: STATE ===
function pgState(ctx, env, s, ox, y, aw, ah) {
  ctx.setColor('#000000');
  ctx.setFont(FONT.small);
  ctx.fillText('Four tiers — pick by lifetime + scope:', ox, y); y += 22;

  var rows = [
    'env.state    persisted to disk (survives restart)',
    'env.cache    process-life, survives hot reload',
    'env.scratch  transient, dies on widget reload',
    'local var    one render call'
  ];
  for (var i = 0; i < rows.length; i++) { ctx.fillText(rows[i], ox, y); y += 20; }
  y += 8;

  // Handle taps first, then read fresh values for display
  if (env.input.hit === 'st_state') s.stateCount = (s.stateCount || 0) + 1;
  if (env.input.hit === 'st_cache') env.cache('demoCount', (env.cache('demoCount') || 0) + 1);
  if (env.input.hit === 'st_scratch') env.scratch('demoCount', (env.scratch('demoCount') || 0) + 1);

  var stateCount = s.stateCount || 0;
  var cacheCount = env.cache('demoCount') || 0;
  var scratchCount = env.scratch('demoCount') || 0;

  ctx.setFont(FONT.body);
  drawButton(ctx, env, 'state +1', ox, y, 150, 42, 'st_state');
  drawButton(ctx, env, 'cache +1', ox + 160, y, 150, 42, 'st_cache');
  drawButton(ctx, env, 'scratch +1', ox + 320, y, 150, 42, 'st_scratch', { ghost: true });
  y += 52;

  ctx.setFont(FONT.small);
  ctx.fillText('state=' + stateCount + '   cache=' + cacheCount + '   scratch=' + scratchCount, ox, y); y += 26;

  ctx.fillText('Save this file -> scratch resets to 0;', ox, y); y += 18;
  ctx.fillText('cache + state survive. Restart app -> only state survives.', ox, y); y += 26;

  ctx.fillRect(ox, y, aw, RULE); y += RULE + GAP;
  ctx.fillText('env.cache(key,[val])        per-widget, JSON values', ox, y); y += 18;
  ctx.fillText('env.cacheShared(key,[val])  cross-widget namespace', ox, y); y += 18;
  ctx.fillText('env.scratch(key,[val])      transient per-widget', ox, y); y += 18;
  ctx.fillText('initState(env, defaults)    set keys only if null', ox, y);
}

// === PAGE 9: HTTP & FS ===
function pgHttpFs(ctx, env, s, ox, y, aw, ah) {
  ctx.setColor('#000000');

  // env.http
  ctx.setFont(FONT.small);
  ctx.fillText('env.http(url, opts, cb) -> {status, body, json, error}', ox, y); y += 20;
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
  ctx.setFont(FONT.small);
  ctx.fillText((s.httpStatus || '(not fetched)') + '  ' + (s.httpResult || ''), ox + 150, y + 12);
  y += 50;

  // env.fs.write / read
  ctx.fillText('env.fs.write(path,data) / read(path)', ox, y); y += 20;
  ctx.setFont(FONT.body);
  drawButton(ctx, env, 'Write', ox, y, 110, 40, 'do_write');
  drawButton(ctx, env, 'Read', ox + 120, y, 110, 40, 'do_read');
  if (env.input.hit === 'do_write') {
    var ok = env.fs.write('manual_test.txt', 'Hello from the manual!');
    s.fsWriteStatus = ok ? 'wrote data/manual_test.txt' : 'write failed';
  }
  if (env.input.hit === 'do_read') {
    var data = env.fs.read('manual_test.txt');
    s.fsReadResult = data !== null ? ('"' + data + '"') : '(null — not found)';
  }
  ctx.setFont(FONT.small);
  ctx.fillText(s.fsWriteStatus || '', ox + 240, y + 4);
  ctx.fillText(s.fsReadResult || '', ox + 240, y + 24);
  y += 52;

  // Live stat/readDir
  var st = env.fs.stat('manual_test.txt');
  var dir = env.fs.readDir(VIBE_DATA) || [];
  ctx.fillText('stat(manual_test.txt) = ' + (st ? (st.size + 'b, isDir=' + st.isDir) : 'null'), ox, y); y += 18;
  ctx.fillText('readDir(VIBE_DATA) -> ' + dir.length + ' entries', ox, y); y += 26;

  // Full FS surface
  ctx.fillRect(ox, y, aw, RULE); y += RULE + GAP;
  var fns = [
    'readDirStat(p)  [{name,size,mtime,isDir}] (one pass)',
    'readHead(p,n) / readTail(p,n)  first/last n bytes',
    'readAbs(p) / fileExists(p)  absolute paths',
    'writeBytes(p, uint8Array)  binary write',
    'unlink(p)  delete a file'
  ];
  for (var i = 0; i < fns.length; i++) { ctx.fillText('env.fs.' + fns[i], ox, y); y += 18; }
}

// === PAGE 10: COMPOSE ===
function pgCompose(ctx, env, s, ox, y, aw, ah) {
  ctx.setColor('#000000');

  // env.render
  ctx.setFont(FONT.small);
  ctx.fillText('env.render(spec, {x,y,w,h,params,embedded})', ox, y); y += 20;
  ctx.fillText('Renders a child widget inline:', ox, y); y += 24;

  env.render('display.clock@small', { x: ox, y: y, w: 280, h: 60 });
  ctx.setColor('#000000');
  ctx.setFont(FONT.small);
  ctx.fillText('display.clock@small', ox + 290, y + 20);
  y += 72;

  env.render('display.clock@small', { x: ox, y: y, w: 200, h: 50 });
  ctx.setColor('#000000');
  ctx.setFont(FONT.small);
  ctx.fillText('(same singleton instance)', ox + 210, y + 16);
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

  // nav + lifecycle
  ctx.setFont(FONT.small);
  ctx.fillText('env.navigate(spec) — push (max depth 8)', ox, y); y += 18;
  ctx.fillText('env.back() — pop nav stack', ox, y); y += 18;
  ctx.fillText('env.close(spec, params) — destroy instance + del state', ox, y); y += 18;
  ctx.fillText('Pass embedded:true so the child drops chrome.', ox, y); y += 24;

  // env.params
  ctx.fillText('env.params (' + Object.keys(env.params).length + ' from parent render call)', ox, y);
}

// === PAGE 11: LISTS & LAYOUT ===
function pgLists(ctx, env, s, ox, y, aw, ah) {
  ctx.setColor('#000000');
  ctx.setFont(FONT.small);

  // wrapText (live)
  ctx.fillText('wrapText(ctx, text, maxW) -> [lines]', ox, y); y += 20;
  ctx.setFont(FONT.body);
  var para = 'wrapText breaks a paragraph into lines that fit a given pixel width, splitting long words too.';
  var lines = wrapText(ctx, para, aw - 8);
  ctx.strokeRect(ox, y, aw, lines.length * 24 + 8);
  for (var i = 0; i < lines.length; i++) ctx.fillText(lines[i], ox + 4, y + 6 + i * 24);
  y += lines.length * 24 + 18;

  // flowRow (live)
  ctx.setFont(FONT.small);
  ctx.fillText('flowRow(ctx, env, {items,x,y,w}) — wrapping pills', ox, y); y += 22;
  ctx.setFont(FONT.body);
  var used = flowRow(ctx, env, {
    items: ['One', 'Two', 'Three', 'Four', 'Five', 'Six', 'Seven'],
    x: ox, y: y, w: aw, rowH: 36
  });
  y += used + 14;

  // Signatures for stateful list helpers (not live — they own swipe/arrows)
  ctx.setFont(FONT.small);
  ctx.fillRect(ox, y, aw, RULE); y += RULE + GAP;
  ctx.fillText('scrollList(ctx,env,{items,y,h,rowH,renderItem,stateKey})', ox, y); y += 18;
  ctx.fillText('  vertical scroll via swipe / arrows', ox, y); y += 18;
  ctx.fillText('pageList(ctx,env,{items,y,h,rowH,cols,renderItem,...})', ox, y); y += 18;
  ctx.fillText('  paged grid + indicator (this manual uses it)', ox, y); y += 18;
  ctx.fillText('clampScroll(y,count,visible) = ' + clampScroll(99, 20, 6) + ' (y=99,n=20,vis=6)', ox, y);
}

// === PAGE 12: ICONS & PATTERNS ===
function pgIcons(ctx, env, s, ox, y, aw, ah) {
  ctx.setColor('#000000');
  ctx.setFont(FONT.small);

  // drawIcon gallery
  ctx.fillText('drawIcon(ctx, name, x, y, w, h)', ox, y); y += 22;
  var names = ['back', 'chevron_right', 'close', 'plus', 'minus', 'up',
               'down', 'play', 'stop', 'pause', 'prev', 'next', 'search', 'menu'];
  var cols = 6, cellW = Math.floor(aw / cols), icoS = 40;
  for (var i = 0; i < names.length; i++) {
    var cx = ox + (i % cols) * cellW;
    var cy = y + Math.floor(i / cols) * (icoS + 22);
    drawIcon(ctx, names[i], cx, cy, icoS, icoS);
    ctx.setFont(FONT.label);
    ctx.fillText(truncateText(ctx, names[i], cellW - 4), cx, cy + icoS + 2);
  }
  y += Math.ceil(names.length / cols) * (icoS + 22) + 6;

  // fill patterns
  ctx.setFont(FONT.small);
  ctx.fillText('fillStipple / fillHatch(ctx, x, y, w, h)', ox, y); y += 22;
  fillStipple(ctx, ox, y, 110, 44); ctx.strokeRect(ox, y, 110, 44);
  fillHatch(ctx, ox + 130, y, 110, 44); ctx.strokeRect(ox + 130, y, 110, 44);
  y += 58;

  // images
  ctx.fillRect(ox, y, aw, RULE); y += RULE + GAP;
  ctx.fillText('env.image(absPath, x, y, w, h) -> bool  (draws PNG/JPEG)', ox, y); y += 18;
  ctx.fillText('env.imageInfo(absPath) -> {width, height} | null', ox, y); y += 18;
  ctx.fillText('ctx.blitLuma(u8, sw, sh, dx, dy, dw, dh, {dither})', ox, y); y += 18;
  ctx.fillText('  dither: "atkinson" | "bayer" — 8-bit gray buffer', ox, y);
}

// === PAGE 13: CLIPBOARD & KEYS ===
function pgClipboard(ctx, env, s, ox, y, aw, ah) {
  ctx.setColor('#000000');
  ctx.setFont(FONT.small);

  ctx.fillText('env.clipboard.set(text) / get() -> string|null', ox, y); y += 22;
  ctx.setFont(FONT.body);
  drawButton(ctx, env, 'Copy sample', ox, y, 160, 42, 'cb_set');
  drawButton(ctx, env, 'Paste', ox + 170, y, 120, 42, 'cb_get');
  if (env.input.hit === 'cb_set') {
    env.clipboard.set('Copied from the manual @ ' + pad2(env.system.time.getHours()) + ':' + pad2(env.system.time.getMinutes()));
    s.clipResult = '(copied)';
  }
  if (env.input.hit === 'cb_get') {
    var c = env.clipboard.get();
    s.clipResult = c !== null ? ('"' + c + '"') : '(empty)';
  }
  y += 52;
  ctx.setFont(FONT.small);
  ctx.fillText('clipboard: ' + (s.clipResult || '(none)'), ox, y); y += 30;

  // soft keyboard
  ctx.fillText('env.showKeyboard() / hideKeyboard()', ox, y); y += 22;
  ctx.setFont(FONT.body);
  drawButton(ctx, env, 'Show KB', ox, y, 150, 42, 'kb_show');
  drawButton(ctx, env, 'Hide KB', ox + 160, y, 150, 42, 'kb_hide', { ghost: true });
  if (env.input.hit === 'kb_show') env.showKeyboard();
  if (env.input.hit === 'kb_hide') env.hideKeyboard();
  y += 52;
  ctx.setFont(FONT.small);
  ctx.fillText('(toggles the on-screen IME; physical QWERTY always works)', ox, y);
}

// === PAGE 14: ANDROID & AUDIO ===
function pgAndroid(ctx, env, s, ox, y, aw, ah) {
  ctx.setColor('#000000');
  ctx.setFont(FONT.small);
  ctx.fillText("var android = require('./_android.js');", ox, y); y += 26;

  // vibrate
  ctx.fillText('android.vibrate(env, ms)', ox, y); y += 20;
  ctx.setFont(FONT.body);
  drawButton(ctx, env, '50ms', ox, y, 80, 40, 'vib50');
  drawButton(ctx, env, '100ms', ox + 90, y, 90, 40, 'vib100');
  drawButton(ctx, env, '200ms', ox + 190, y, 90, 40, 'vib200');
  if (android) {
    if (env.input.hit === 'vib50') android.vibrate(env, 50);
    if (env.input.hit === 'vib100') android.vibrate(env, 100);
    if (env.input.hit === 'vib200') android.vibrate(env, 200);
  }
  y += 50;

  // vibratePattern
  ctx.setFont(FONT.small);
  ctx.fillText('android.vibratePattern(env, [wait,vibe,...])', ox, y); y += 20;
  ctx.setFont(FONT.body);
  drawButton(ctx, env, 'SOS', ox, y, 110, 40, 'vib_sos');
  drawButton(ctx, env, 'Heartbeat', ox + 120, y, 150, 40, 'vib_heart');
  if (android) {
    if (env.input.hit === 'vib_sos') android.vibratePattern(env, [0,100,100,100,100,100,200,300,100,300,100,300,200,100,100,100,100,100]);
    if (env.input.hit === 'vib_heart') android.vibratePattern(env, [0,80,120,80,400]);
  }
  y += 52;

  // remaining android.* surface
  ctx.setFont(FONT.small);
  ctx.fillRect(ox, y, aw, RULE); y += RULE + GAP;
  var lines = [
    'radioPlay(env, state, url, cb) / radioStop(env, state)',
    'radioIsPlaying(env, state, cb) / radioSetVolume(env, state, v)',
    'openUrl(env, url)   clipboardSet/Get(env[, text])',
    'scheduleAlarm / cancelAlarm   deviceTimezone(env, cb)',
    'has/request CameraPermission, AudioPermission,',
    '  ContactsPermission, CalendarPermission(env[, cb])'
  ];
  for (var i = 0; i < lines.length; i++) { ctx.fillText('android.' + lines[i], ox, y); y += 18; }
  y += 6;
  ctx.fillText('env.jni.{findClass,newObject,call,callStatic,getField,...}', ox, y); y += 16;
  ctx.fillText('  low-level JNI under all of the above', ox, y);
}

// === PAGE 15: TIMERS & LOG ===
function pgTimers(ctx, env, s, ox, y, aw, ah) {
  ctx.setColor('#000000');

  // env.timer (live)
  ctx.setFont(FONT.small);
  ctx.fillText('env.timer(ms) — recurring render interval', ox, y); y += 20;
  ctx.setFont(FONT.body);
  ctx.fillText('Ticks: ' + (s.timerTicks || 0), ox, y); y += 28;
  drawButton(ctx, env, s.timerRunning ? 'Stop Timer' : 'Start Timer', ox, y, 160, 42, 'toggle_timer');
  if (env.input.hit === 'toggle_timer') {
    s.timerRunning = !s.timerRunning;
    if (!s.timerRunning) env.cancelTimers();
  }
  if (s.timerRunning) {
    s.timerTicks = (s.timerTicks || 0) + 1;
    env.timer(500);
  }
  y += 54;

  ctx.setFont(FONT.small);
  ctx.fillText('env.timeout(ms) — one-shot delayed render', ox, y); y += 20;
  ctx.fillText('env.cancelTimers() — stop timer + timeout', ox, y); y += 30;

  // env.log (live)
  ctx.fillText('env.log(msg) — writes to logcat (tag Vibe/JSC)', ox, y); y += 20;
  ctx.setFont(FONT.body);
  drawButton(ctx, env, 'Log Message', ox, y, 180, 42, 'do_log');
  if (env.input.hit === 'do_log') {
    env.log('Manual app log test at ' + new Date().toISOString());
  }
  y += 54;
  ctx.setFont(FONT.small);
  ctx.fillText('Tail it: ./scripts/logs.sh   (or adb logcat | grep Vibe)', ox, y);
}
