// Live, interactive API reference, set like a small book: proportional prose
// for description, monospace for code/API signatures, a steady vertical rhythm.
// Every page exercises the real ctx/env/stdlib APIs so you can read the
// signature and see/tap the result.
var android = require('./_android.js');

// ── Book type system ────────────────────────────────────────────────────────
var MARGIN = 28;            // text block left/right margin
var FP = 'DroidSans';       // prose (proportional)
var FB = 'DroidSans-Bold';  // headings (proportional bold)
// code/API tokens use the default font (Droid Sans Mono) via setFont(size)

function lineH(size) { return Math.ceil(size * 1.16); }
function controlH() { return Math.max(76, lineH(FONT.body) + GAP); }

// Page-local layout cursor. Keeps every page on the same baseline grid.
function Doc(ctx, env, y) {
  this.c = ctx; this.x = MARGIN; this.y = y; this.w = env.w - MARGIN * 2;
}
Doc.prototype.sp = function (n) { this.y += n; return this; };
Doc.prototype.rule = function () {
  this.y += 6; this.c.setColor('#000000');
  this.c.fillRect(this.x, this.y, this.w, RULE); this.y += RULE + 12; return this;
};
Doc.prototype.section = function (t) {
  this.y += GAP; this.c.setColor('#000000'); this.c.setFont(FONT.section, FB);
  this.c.fillText(t, this.x, this.y); this.y += lineH(FONT.section); return this;
};
Doc.prototype.code = function (t) {
  this.c.setColor('#000000');
  var avail = this.w - 12;
  var size = FONT.small;
  this.c.setFont(size);
  var lines = wrapText(this.c, t, avail);
  var lh = lineH(size);
  this.c.fillRect(this.x, this.y, 3, Math.max(22, lines.length * lh - GAP)); // blockquote rule
  for (var i = 0; i < lines.length; i++) {
    this.c.fillText(lines[i], this.x + 12, this.y + i * lh);
  }
  this.y += lines.length * lh + GAP;
  return this;
};
Doc.prototype.prose = function (t) {
  this.c.setColor('#000000'); this.c.setFont(FONT.body);   // mono body, like every app
  var L = wrapText(this.c, t, this.w);
  for (var i = 0; i < L.length; i++) { this.c.fillText(L[i], this.x, this.y); this.y += lineH(FONT.body); }
  return this;
};
Doc.prototype.note = function (t) {
  this.c.setColor('#000000'); this.c.setFont(FONT.small);
  var L = wrapText(this.c, t, this.w);
  for (var i = 0; i < L.length; i++) { this.c.fillText(L[i], this.x, this.y); this.y += lineH(FONT.small); }
  return this;
};

// Chapter-opener header: Back + proportional title + rule. handleBack() (called
// in render) owns the actual tap/Escape; this only draws.
function bookHeader(ctx, env, title) {
  var y = drawHeader(ctx, env, title);
  setAppTask(env, 'Manual');
  return y;
}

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
      clipResult: null,
      demoInput: ''
    });
  },

  render(ctx, env) {
    if (handleBack(env)) return;

    var s = env.state;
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

    var NAV_BOTTOM_PAD = uiFooterBottomPad(env);
    var STRIP_H = RULE + uiCompactPagerHeight(env);
    var navTop = H - NAV_BOTTOM_PAD - STRIP_H;
    var contentH = navTop;

    var pg = pageList(ctx, env, {
      items: pages.length, y: 0, h: contentH, rowH: contentH,
      stateKey: 'page', wrap: true, indicator: false,
      renderItem: function (i, ix, iy, iw) {
        var py = bookHeader(ctx, env, pages[i]);
        renderers[i](ctx, env, s, py);
      }
    });

    ctx.setColor('#000000');
    var pagerX = uiFooterHorizontalInset(env);
    var pagerW = env.w - pagerX * 2;
    ctx.fillRect(pagerX, navTop, pagerW, RULE);
    drawPageIndicator(ctx, env, pg.page, pg.totalPages, pagerX, navTop + RULE, pagerW, STRIP_H - RULE);
  },

  destroy(env) {
    env.cancelTimers();
  }
};

// === 1. TYPOGRAPHY — type specimen ===
function pgTypography(ctx, env, s, y) {
  var d = new Doc(ctx, env, y);
  d.prose('The scale, FONT.*, applied to the default monospace face.').sp(6);

  var fonts = [
    { name: 'jumbo', size: FONT.jumbo }, { name: 'hero', size: FONT.hero },
    { name: 'heading', size: FONT.heading }, { name: 'title', size: FONT.title },
    { name: 'section', size: FONT.section }, { name: 'body', size: FONT.body },
    { name: 'small', size: FONT.small }, { name: 'label', size: FONT.label },
    { name: 'back', size: FONT.back }
  ];
  for (var i = 0; i < fonts.length; i++) {
    var f = fonts[i];
    var rowH = Math.max(f.size, 22);
    ctx.setColor('#000000');
    ctx.setFont(f.size);
    ctx.fillText('FONT.' + f.name, MARGIN, d.y);
    ctx.setFont(FONT.label);
    var cap = f.size + 'px';
    var cm = ctx.measureText(cap);
    ctx.fillText(cap, env.w - MARGIN - cm.width, d.y + Math.floor((rowH - FONT.label) / 2));
    d.y += rowH + GAP;
  }
}

// === 2. SPACING & COLOR ===
function pgSpacing(ctx, env, s, y) {
  var d = new Doc(ctx, env, y);
  d.section('Metrics');
  var items = [
    { name: 'PAD', val: PAD, desc: 'page padding' },
    { name: 'GAP', val: GAP, desc: 'element spacing' },
    { name: 'RULE', val: RULE, desc: 'divider thickness' }
  ];
  for (var i = 0; i < items.length; i++) {
    var it = items[i];
    ctx.setColor('#000000'); ctx.setFont(FONT.small);
    ctx.fillText(it.name + ' = ' + it.val, MARGIN, d.y);
    ctx.setFont(FONT.label);
    var barW = Math.max(24, it.val * 4);
    var barX = env.w - MARGIN - barW;
    ctx.fillText(truncateText(ctx, it.desc, barX - MARGIN - GAP), MARGIN, d.y + lineH(FONT.small));
    ctx.fillRect(barX, d.y + lineH(FONT.small) - Math.floor(FONT.label / 2), barW, Math.max(8, Math.floor(FONT.label / 3)));
    d.y += lineH(FONT.small) + lineH(FONT.label) + GAP;
  }

  d.section('Color — ctx.setColor(hex)');
  d.prose('Black on white only for meaning. Greys dither badly on e-ink; use them for decoration, never text.');
  d.sp(4);
  var swatchW = Math.floor(d.w / 8);
  for (var g = 0; g < 8; g++) {
    var hex = Math.floor(g * 255 / 7);
    var h = hex < 16 ? '0' + hex.toString(16) : hex.toString(16);
    ctx.setColor('#' + h + h + h);
    ctx.fillRect(MARGIN + g * swatchW, d.y, swatchW - 2, 30);
  }
  ctx.setColor('#000000');
  d.y += 36;
  ctx.setFont(FONT.label);
  ctx.fillText('#000000', MARGIN, d.y);
  var wm = ctx.measureText('#FFFFFF');
  ctx.fillText('#FFFFFF', MARGIN + 8 * swatchW - 2 - wm.width, d.y);
}

// === 3. COMPONENTS ===
function pgComponents(ctx, env, s, y) {
  var d = new Doc(ctx, env, y);
  var controlH = Math.max(72, FONT.body + PAD);
  var buttonGap = GAP;
  var buttonW = Math.floor((d.w - buttonGap * 2) / 3);
  var iconSize = Math.max(58, FONT.body + Math.floor(GAP / 2));

  d.code('drawButton(ctx,env,label,x,y,w,h,id,opts)');
  ctx.setFont(FONT.body);
  drawButton(ctx, env, 'Default', MARGIN, d.y, buttonW, controlH, 'demo_btn1');
  drawButton(ctx, env, 'Filled', MARGIN + buttonW + buttonGap, d.y, buttonW, controlH, 'demo_btn2', { filled: true });
  drawButton(ctx, env, 'Ghost', MARGIN + (buttonW + buttonGap) * 2, d.y, buttonW, controlH, 'demo_btn3', { ghost: true });
  d.y += controlH + GAP;

  d.code('drawIconButton(ctx,env,icon,x,y,w,h,id,opts)');
  var bx = MARGIN;
  var icons = [['play', null], ['stop', null], ['search', null], ['plus', { filled: true }], ['close', { ghost: true }]];
  for (var i = 0; i < icons.length; i++) { drawIconButton(ctx, env, icons[i][0], bx, d.y, iconSize, iconSize, 'ib_' + i, icons[i][1]); bx += iconSize + GAP; }
  d.y += iconSize + GAP;

  d.code('drawTextField(ctx,env,text,x,y,w,h,id,opts)');
  ctx.setFont(FONT.body);
  drawTextField(ctx, env, '', MARGIN, d.y, d.w, controlH, 'demo_field', { placeholder: 'Placeholder text...' });
  d.y += controlH + GAP;
  d.code('inputField(ctx,env,state,key,opts)');
  inputField(ctx, env, env.state, 'demoInput', {
    id: 'demo_input',
    x: MARGIN,
    y: d.y,
    w: d.w,
    h: controlH,
    placeholder: 'Tap to type...'
  });
  d.y += controlH + GAP;

  d.section('Formatters');
  d.code('pad2(7) = "' + pad2(7) + '"');
  d.code('formatMs(125000) = "' + formatMs(125000) + '"');
  d.code('formatHMS(3725000) = "' + formatHMS(3725000) + '"');
  d.code('formatSec(3661) = "' + formatSec(3661) + '"');
  d.code('buttonWidth(ctx,"Save") = ' + buttonWidth(ctx, 'Save'));
  d.sp(8);
  d.note('drawHeader / handleBack draw the navbar shown above.');
}

// === 4. SHAPES ===
function pgShapes(ctx, env, s, y) {
  var d = new Doc(ctx, env, y);

  d.code('ctx.fillRect / strokeRect(x,y,w,h)');
  ctx.setColor('#000000');
  ctx.fillRect(MARGIN, d.y, 120, 34);
  ctx.strokeRect(MARGIN + 140, d.y, 120, 34);
  d.y += 46;

  d.code('ctx.fillRoundRect(x,y,w,h,r)');
  ctx.fillRoundRect(MARGIN, d.y, 120, 34, 6);
  ctx.fillRoundRect(MARGIN + 140, d.y, 120, 34, 16);
  d.y += 46;

  d.code('ctx.setLineWidth(w) + drawLine(x1,y1,x2,y2)');
  var widths = [1, 3, 6];
  for (var i = 0; i < widths.length; i++) {
    ctx.setLineWidth(widths[i]);
    var lx = MARGIN + i * 100;
    ctx.drawLine(lx, d.y, lx + 76, d.y + 30);
    ctx.setFont(FONT.label);
    ctx.fillText('w=' + widths[i], lx, d.y + 36);
  }
  ctx.setLineWidth(1);
  d.y += 36 + lineH(FONT.label) + GAP;

  d.code('ctx.fillCircle / drawCircle(cx,cy,r)');
  ctx.fillCircle(MARGIN + 20, d.y + 18, 18);
  ctx.fillCircle(MARGIN + 62, d.y + 18, 12);
  ctx.drawCircle(MARGIN + 140, d.y + 18, 18);
  ctx.drawCircle(MARGIN + 182, d.y + 18, 12);
  d.y += 52;

  d.code('ctx.fillPolygon([x1,y1,x2,y2,...])');
  ctx.fillPolygon([MARGIN, d.y + 36, MARGIN + 50, d.y, MARGIN + 100, d.y + 36]);
  var ax = MARGIN + 150;
  ctx.fillPolygon([ax, d.y + 8, ax + 40, d.y + 8, ax + 40, d.y, ax + 70, d.y + 18,
                   ax + 40, d.y + 36, ax + 40, d.y + 28, ax, d.y + 28]);
  d.y += 44;
  d.note('Flat array of coordinate pairs — diagonals, arrows, any silhouette.');
}

// === 5. TEXT ===
function pgText(ctx, env, s, y) {
  var d = new Doc(ctx, env, y);

  d.code('ctx.setFont(size, [name])  ctx.fillText(text, x, y)');
  d.note('Default face is monospace; pass "mono" or a /system/fonts name.');
  d.sp(4);

  d.code('ctx.measureText(text) -> {width, height}');
  ctx.setFont(FONT.body);
  var sample = 'Measured text';
  var m = ctx.measureText(sample);
  ctx.fillText(sample, MARGIN, d.y);
  ctx.strokeRect(MARGIN, d.y, m.width, m.height);
  ctx.setFont(FONT.label);
  ctx.fillText('w=' + m.width + ' h=' + m.height, MARGIN + m.width + GAP, d.y + 4);
  d.y += m.height + 18;

  d.code('centerText(ctx, text, y, w)');
  ctx.setFont(FONT.body);
  var boxH = Math.max(58, lineH(FONT.body) + GAP);
  ctx.strokeRect(MARGIN, d.y, d.w, boxH);
  centerText(ctx, 'Centered', d.y + Math.floor((boxH - FONT.body) / 2), env.w);
  d.y += boxH + GAP;

  d.code('rightText(ctx, text, y, w)');
  ctx.setFont(FONT.body);
  ctx.strokeRect(MARGIN, d.y, d.w, boxH);
  rightText(ctx, 'Right-aligned', d.y + Math.floor((boxH - FONT.body) / 2), MARGIN + d.w);
  d.y += boxH + GAP;

  d.code('truncateText(ctx, text, maxW)');
  ctx.setFont(FONT.body);
  var longText = 'This long sentence is clipped with an ellipsis to fit its column';
  ctx.fillText(truncateText(ctx, longText, d.w), MARGIN, d.y);
  d.y += lineH(FONT.body) + GAP;

  d.code('wrapText(ctx, text, maxW) -> [lines]  (see Lists)');
}

// === 6. ALPHA & CLIP ===
function pgAlphaClip(ctx, env, s, y) {
  var d = new Doc(ctx, env, y);

  d.section('ctx.setAlpha — avoid on e-ink');
  d.prose('Dithering eats partial opacity. Use stipple or hatch fills for distinct tones instead:');
  d.sp(4);
  fillStipple(ctx, MARGIN, d.y, 90, 54); ctx.strokeRect(MARGIN, d.y, 90, 54);
  fillHatch(ctx, MARGIN + 110, d.y, 90, 54); ctx.strokeRect(MARGIN + 110, d.y, 90, 54);
  ctx.setColor('#000000'); ctx.fillRect(MARGIN + 220, d.y, 90, 54);
  d.y += 74;
  d.code('fillPolygonStipple(ctx, poly, {clip})');
  d.code('fillPolygonHatch(ctx, poly, {spacing, sample, lineWidth, clip})');
  d.note('poly accepts [x1,y1,...] or {x,y} points; curves must be flattened first.');

  d.section('ctx.clip(x,y,w,h) / ctx.unclip()');
  var clipX = MARGIN, clipY = d.y, clipW = 220, clipH = 130;
  ctx.setColor('#000000');
  ctx.strokeRect(clipX - 1, clipY - 1, clipW + 2, clipH + 2);
  ctx.clip(clipX, clipY, clipW, clipH);
  ctx.fillCircle(clipX + 110, clipY + 65, 95);
  ctx.setColor('#FFFFFF');
  ctx.setFont(FONT.body);
  ctx.fillText('Clipped', clipX + 56, clipY + 56);
  ctx.unclip();
  ctx.setColor('#000000');
  d.y += clipH + 10;
  d.note('Circle r=95 clipped to a ' + clipW + '×' + clipH + ' rect.');
}

// === 7. INPUT & IDENTITY ===
function pgInputSystem(ctx, env, s, y) {
  var d = new Doc(ctx, env, y);
  var inp = env.input;

  d.section('env.input — live');
  d.code('key=' + (inp.key || '-') + '   text=' + (inp.text || '-'));
  d.code('hit=' + (inp.hit || '-') + '   pressed=' + (inp.pressed || '-'));
  var t = inp.touch || {}, sw = inp.swipe || {};
  d.code('touch ' + Math.floor(t.x || 0) + ',' + Math.floor(t.y || 0) + ' ' + (t.type || 'null') + '   swipe ' + (sw.dir || 'null'));
  d.sp(6);

  ctx.setFont(FONT.body);
  var h = controlH();
  var bw = 108;
  drawButton(ctx, env, 'A', MARGIN, d.y, bw, h, 'btn_a');
  drawButton(ctx, env, 'B', MARGIN + bw + GAP, d.y, bw, h, 'btn_b');
  drawButton(ctx, env, 'C', MARGIN + (bw + GAP) * 2, d.y, bw, h, 'btn_c');
  if (inp.hit === 'btn_a' || inp.hit === 'btn_b' || inp.hit === 'btn_c') s.lastHit = inp.hit;
  d.y += h + GAP;
  d.note('env.hitZone(x,y,w,h,id) — last tapped: ' + (s.lastHit || 'none'));
  d.rule();

  d.section('Identity & geometry');
  d.code('env.spec = ' + env.spec);
  d.code('env.instanceId = ' + (env.instanceId || '(singleton)'));
  d.code('env.embedded = ' + (env.embedded || false) + '   isEmbedded = ' + isEmbedded(env));
  d.code('env.x,y,w,h = ' + env.x + ',' + env.y + ',' + env.w + ',' + env.h);
  var scr = env.screen || {};
  d.code('env.screen = ' + scr.w + '×' + scr.h + ' @' + scr.dpi + '   env.scale = ' + env.scale);
  d.code('env.system.time ' + pad2(env.system.time.getHours()) + ':' + pad2(env.system.time.getMinutes()) + '   battery ' + env.system.battery + '%');

  env.timer(100);
}

// === 8. STATE ===
function pgState(ctx, env, s, y) {
  var d = new Doc(ctx, env, y);
  d.prose('Four tiers — pick by lifetime and scope.');
  d.sp(2);
  d.code('env.state     disk — survives restart');
  d.code('env.cache     process — survives hot reload');
  d.code('env.scratch   transient — dies on reload');
  d.code('local var     one render call');
  d.sp(8);

  if (env.input.hit === 'st_state') s.stateCount = (s.stateCount || 0) + 1;
  if (env.input.hit === 'st_cache') env.cache('demoCount', (env.cache('demoCount') || 0) + 1);
  if (env.input.hit === 'st_scratch') env.scratch('demoCount', (env.scratch('demoCount') || 0) + 1);
  var stateCount = s.stateCount || 0;
  var cacheCount = env.cache('demoCount') || 0;
  var scratchCount = env.scratch('demoCount') || 0;

  ctx.setFont(FONT.body);
  var h = controlH();
  var bw = Math.floor((d.w - GAP * 2) / 3);
  drawButton(ctx, env, 'state +1', MARGIN, d.y, bw, h, 'st_state');
  drawButton(ctx, env, 'cache +1', MARGIN + bw + GAP, d.y, bw, h, 'st_cache');
  drawButton(ctx, env, 'scratch +1', MARGIN + (bw + GAP) * 2, d.y, bw, h, 'st_scratch', { ghost: true });
  d.y += h + GAP;
  ctx.setFont(FONT.body);
  ctx.setColor('#000000');
  ctx.fillText('state ' + stateCount + '    cache ' + cacheCount + '    scratch ' + scratchCount, MARGIN, d.y);
  d.y += lineH(FONT.body) + GAP;
  d.note('Save this file → scratch resets; cache + state survive. Restart the app → only state survives.');
  d.rule();
  d.code('env.cache(key,[val])        per-widget, JSON');
  d.code('env.cacheShared(key,[val])  cross-widget');
  d.code('env.scratch(key,[val])      transient');
  d.code('initState(env, defaults)    set if null');
}

// === 9. HTTP & FS ===
function pgHttpFs(ctx, env, s, y) {
  var d = new Doc(ctx, env, y);

  d.code('env.http(url, opts, cb) -> {status,body,json,error}');
  ctx.setFont(FONT.body);
  var h = controlH();
  var httpW = 310;
  drawButton(ctx, env, 'Fetch IP', MARGIN, d.y, httpW, h, 'do_http');
  if (env.input.hit === 'do_http') {
    s.httpStatus = 'Loading...';
    env.http('https://api.ipify.org?format=json', {}, function (resp) {
      if (resp && resp.json) { s.httpResult = 'IP ' + resp.json.ip; s.httpStatus = '' + resp.status; }
      else if (resp && resp.body) { s.httpResult = resp.body.substring(0, 60); s.httpStatus = '' + resp.status; }
      else { s.httpResult = (resp && resp.error) || 'no response'; s.httpStatus = 'failed'; }
    });
  }
  ctx.setFont(FONT.label);
  ctx.fillText(truncateText(ctx, (s.httpStatus || 'idle') + '  ' + (s.httpResult || ''), d.w - httpW - GAP),
               MARGIN + httpW + GAP, d.y + Math.floor((h - FONT.label) / 2));
  d.y += h + GAP * 2;

  d.code('env.fs.write(path,data)  env.fs.read(path)');
  ctx.setFont(FONT.body);
  var fsW = 170;
  drawButton(ctx, env, 'Write', MARGIN, d.y, fsW, h, 'do_write');
  drawButton(ctx, env, 'Read', MARGIN + fsW + GAP, d.y, fsW, h, 'do_read');
  if (env.input.hit === 'do_write') s.fsWriteStatus = env.fs.write('manual_test.txt', 'Hello from the manual!') ? 'wrote ok' : 'failed';
  if (env.input.hit === 'do_read') { var data = env.fs.read('manual_test.txt'); s.fsReadResult = data !== null ? ('"' + data + '"') : '(not found)'; }
  ctx.setFont(FONT.label);
  var fsX = MARGIN + (fsW + GAP) * 2;
  ctx.fillText(truncateText(ctx, s.fsWriteStatus || '', d.w - (fsX - MARGIN)), fsX, d.y + 4);
  ctx.fillText(truncateText(ctx, s.fsReadResult || '', d.w - (fsX - MARGIN)), fsX, d.y + 4 + lineH(FONT.label));
  d.y += h + GAP * 2;

  var st = env.fs.stat('manual_test.txt');
  var dir = env.fs.readDir(VIBE_DATA) || [];
  d.note('stat -> ' + (st ? st.size + 'b' : 'null') + '   readDir(VIBE_DATA) -> ' + dir.length + ' entries');
  d.rule();
  d.code('readDirStat(p)  [{name,size,mtime,isDir}]');
  d.code('readHead(p,n) / readTail(p,n)  byte slices');
  d.code('readAbs(p) / fileExists(p)  absolute');
  d.code('writeBytes(p, u8)  /  unlink(p)');
}

// === 10. COMPOSE ===
function pgCompose(ctx, env, s, y) {
  var d = new Doc(ctx, env, y);

  d.code('env.render(spec, {x,y,w,h,params,embedded})');
  env.render('display.battery@small()', { x: MARGIN, y: d.y, w: 250, h: 50 });
  ctx.setColor('#000000'); ctx.setFont(FONT.label);
  ctx.fillText('display.battery@small,', MARGIN + 262, d.y + 16);
  ctx.fillText('rendered inline', MARGIN + 262, d.y + 16 + lineH(FONT.label));
  d.y += Math.max(62, lineH(FONT.label) * 2 + GAP);

  d.code('env.renderIcon(spec, {x,y,w,h})');
  var iconSize = Math.max(50, FONT.body);
  var iconCell = iconSize + lineH(FONT.label) + GAP;
  var iconSpecs = ['app.techdemo@full()', 'app.weather@full()', 'app.notes@full()'];
  for (var i = 0; i < iconSpecs.length; i++) {
    var cellW = Math.floor(d.w / iconSpecs.length);
    var ix = MARGIN + i * cellW;
    env.renderIcon(iconSpecs[i], { x: ix, y: d.y, w: iconSize, h: iconSize });
    ctx.setColor('#000000'); ctx.setFont(FONT.label);
    ctx.fillText(truncateText(ctx, iconSpecs[i].split('.')[1].split('@')[0], cellW - GAP), ix, d.y + iconSize + 4);
  }
  d.y += iconCell;

  d.section('Navigation');
  d.code('env.navigate(spec)   push (depth 8)');
  d.code('env.back()           pop');
  d.code('env.close(spec, params)   destroy + del state');
  d.sp(6);
  d.note('Pass embedded:true so the child drops its chrome. env.params holds ' + Object.keys(env.params).length + ' keys from the parent render call.');
}

// === 11. LISTS & LAYOUT ===
function pgLists(ctx, env, s, y) {
  var d = new Doc(ctx, env, y);

  d.code('wrapText(ctx, text, maxW) -> [lines]');
  ctx.setFont(FONT.body);
  var para = 'wrapText breaks a paragraph into lines that fit a pixel width, splitting over-long words.';
  var lines = wrapText(ctx, para, d.w - 8);
  var lh = lineH(FONT.body);
  ctx.setColor('#000000');
  ctx.strokeRect(MARGIN, d.y, d.w, lines.length * lh + GAP);
  for (var i = 0; i < lines.length; i++) ctx.fillText(lines[i], MARGIN + 5, d.y + 7 + i * lh);
  d.y += lines.length * lh + GAP * 2;

  d.code('flowRow(ctx, env, {items,x,y,w}) — wrapping pills');
  ctx.setFont(FONT.body);
  var used = flowRow(ctx, env, { items: ['One', 'Two', 'Three', 'Four', 'Five', 'Six', 'Seven'], x: MARGIN, y: d.y, w: d.w, rowH: controlH() });
  d.y += used + GAP * 2;

  d.rule();
  d.code('scrollList(ctx, env, {items,y,h,rowH,...})');
  d.note('Vertical scroll via swipe / arrows.');
  d.code('pageList(ctx, env, {items,y,h,rowH,cols,...})');
  d.note('Paged grid + indicator — this manual is built on it.');
  d.sp(4);
  d.code('clampScroll(99,20,6) = ' + clampScroll(99, 20, 6));
}

// === 12. ICONS & PATTERNS ===
function pgIcons(ctx, env, s, y) {
  var d = new Doc(ctx, env, y);

  d.code('drawIcon(ctx, name, x, y, w, h)');
  var names = ['back', 'chevron_right', 'close', 'plus', 'minus', 'up',
               'down', 'play', 'stop', 'pause', 'prev', 'next', 'search', 'menu'];
  var cols = 4, cellW = Math.floor(d.w / cols), icoS = Math.max(44, FONT.body);
  var iconRowH = icoS + lineH(FONT.label) + GAP;
  for (var i = 0; i < names.length; i++) {
    var cx = MARGIN + (i % cols) * cellW;
    var cy = d.y + Math.floor(i / cols) * iconRowH;
    drawIcon(ctx, names[i], cx, cy, icoS, icoS);
    ctx.setColor('#000000'); ctx.setFont(FONT.label);
    ctx.fillText(truncateText(ctx, names[i], cellW - 2), cx, cy + icoS + 3);
  }
  d.y += Math.ceil(names.length / cols) * iconRowH + GAP;

  d.code('fillStipple / fillHatch(ctx, x, y, w, h)');
  fillStipple(ctx, MARGIN, d.y, 120, 46); ctx.strokeRect(MARGIN, d.y, 120, 46);
  fillHatch(ctx, MARGIN + 140, d.y, 120, 46); ctx.strokeRect(MARGIN + 140, d.y, 120, 46);
  d.y += 60;

  d.rule();
  d.code('env.image(absPath, x, y, w, h, {dither, levels}) -> bool');
  d.code('env.imageInfo(absPath) -> {width,height}|null');
  d.code('ctx.blitLuma(u8, sw, sh, dx, dy, dw, dh, {dither, levels})');
  d.note('dither: "atkinson" | "bayer"; Bayer levels normalize to power-of-two gray levels.');
}

// === 13. CLIPBOARD & KEYS ===
function pgClipboard(ctx, env, s, y) {
  var d = new Doc(ctx, env, y);

  d.code('env.clipboard.set(text)  env.clipboard.get()');
  ctx.setFont(FONT.body);
  var h = controlH();
  drawButton(ctx, env, 'Copy sample', MARGIN, d.y, 340, h, 'cb_set');
  drawButton(ctx, env, 'Paste', MARGIN + 340 + GAP, d.y, 190, h, 'cb_get');
  if (env.input.hit === 'cb_set') {
    env.clipboard.set('Copied @ ' + pad2(env.system.time.getHours()) + ':' + pad2(env.system.time.getMinutes()));
    s.clipResult = '(copied)';
  }
  if (env.input.hit === 'cb_get') { var c = env.clipboard.get(); s.clipResult = c !== null ? ('"' + c + '"') : '(empty)'; }
  d.y += h + GAP * 2;
  d.note('clipboard: ' + (s.clipResult || 'none'));
  d.rule();

  d.code('env.showKeyboard()  env.hideKeyboard()');
  ctx.setFont(FONT.body);
  drawButton(ctx, env, 'Show KB', MARGIN, d.y, 210, h, 'kb_show');
  drawButton(ctx, env, 'Hide KB', MARGIN + 210 + GAP, d.y, 210, h, 'kb_hide', { ghost: true });
  if (env.input.hit === 'kb_show') env.showKeyboard();
  if (env.input.hit === 'kb_hide') env.hideKeyboard();
  d.y += h + GAP * 2;
  d.note('Toggles the on-screen IME; the physical QWERTY always works.');
}

// === 14. ANDROID & AUDIO ===
function pgAndroid(ctx, env, s, y) {
  var d = new Doc(ctx, env, y);
  d.code("var android = require('./_android.js')");
  d.sp(4);

  d.code('android.vibrate(env, ms)');
  ctx.setFont(FONT.body);
  var h = controlH();
  drawButton(ctx, env, '50', MARGIN, d.y, 120, h, 'vib50');
  drawButton(ctx, env, '100', MARGIN + 120 + GAP, d.y, 140, h, 'vib100');
  drawButton(ctx, env, '200', MARGIN + 260 + GAP * 2, d.y, 140, h, 'vib200');
  if (android) {
    if (env.input.hit === 'vib50') android.vibrate(env, 50);
    if (env.input.hit === 'vib100') android.vibrate(env, 100);
    if (env.input.hit === 'vib200') android.vibrate(env, 200);
  }
  d.y += h + GAP * 2;

  d.code('android.vibratePattern(env, [wait,vibe,...])');
  ctx.setFont(FONT.body);
  drawButton(ctx, env, 'SOS', MARGIN, d.y, 170, h, 'vib_sos');
  drawButton(ctx, env, 'Heartbeat', MARGIN + 170 + GAP, d.y, 260, h, 'vib_heart');
  if (android) {
    if (env.input.hit === 'vib_sos') android.vibratePattern(env, [0, 100, 100, 100, 100, 100, 200, 300, 100, 300, 100, 300, 200, 100, 100, 100, 100, 100]);
    if (env.input.hit === 'vib_heart') android.vibratePattern(env, [0, 80, 120, 80, 400]);
  }
  d.y += h + GAP * 2;

  d.rule();
  d.code('radioPlay(env,state,url,cb)  radioStop(env,state)');
  d.code('radioIsPlaying / radioSetVolume(env,state[,v])');
  d.code('openUrl(env,url)   clipboardSet/Get(env[,text])');
  d.code('scheduleAlarm / cancelAlarm   deviceTimezone');
  d.code('has/request {Camera,Audio,Contacts,Calendar}Perm');
  d.sp(6);
  d.note('env.jni.{findClass,newObject,call,callStatic,getField} is the low-level bridge under all of these.');
}

// === 15. TIMERS & LOG ===
function pgTimers(ctx, env, s, y) {
  var d = new Doc(ctx, env, y);

  d.code('env.timer(ms) — recurring render');
  ctx.setFont(FONT.section); ctx.setColor('#000000');
  ctx.fillText('Ticks: ' + (s.timerTicks || 0), MARGIN, d.y);
  d.y += lineH(FONT.section) + GAP;
  ctx.setFont(FONT.body);
  var h = controlH();
  drawButton(ctx, env, s.timerRunning ? 'Stop' : 'Start', MARGIN, d.y, 190, h, 'toggle_timer');
  if (env.input.hit === 'toggle_timer') { s.timerRunning = !s.timerRunning; if (!s.timerRunning) env.cancelTimers(); }
  if (s.timerRunning) { s.timerTicks = (s.timerTicks || 0) + 1; env.timer(500); }
  d.y += h + GAP * 2;

  d.code('env.timeout(ms) — one-shot');
  d.code('env.cancelTimers() — stop both');
  d.sp(8);

  d.code('env.log(msg) — logcat (tag Vibe/JSC)');
  ctx.setFont(FONT.body);
  drawButton(ctx, env, 'Log Message', MARGIN, d.y, 360, h, 'do_log');
  if (env.input.hit === 'do_log') env.log('Manual log test at ' + new Date().toISOString());
  d.y += h + GAP * 2;
  d.note('Tail it: ./scripts/logs.sh  (or adb logcat | grep Vibe)');
}
