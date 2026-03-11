var MAZE_COLS = 15;
var MAZE_ROWS = 19;
var LIFE_COLS = 40;
var LIFE_ROWS = 40;
var SKETCH_COLS = 30;
var SKETCH_ROWS = 35;

// Transient data (not persisted in state)
var _maze = null;
var _lifeGrid = null;
var _mazeSeed = -1;
var _lifeSeed = -1;
var _sketchGrid = null;
var _treeCache = null;
var _treeCacheKey = '';
var _sierpinski = null;
var _sierpCount = 0;
var _spiroProgress = 0;
var _lissProgress = 0;

// Life presets
var LIFE_PRESETS = {
  random: null,
  glider: [[0,1],[1,2],[2,0],[2,1],[2,2]],
  lwss: [[0,1],[0,3],[1,4],[2,0],[2,4],[3,1],[3,2],[3,3],[3,4]],
  pulsar: (function() {
    var p = [];
    var pat = [[2,0],[3,0],[4,0],[0,2],[0,3],[0,4],[5,2],[5,3],[5,4],[2,5],[3,5],[4,5]];
    for (var q = 0; q < 4; q++) {
      var sx = (q & 1) ? -1 : 1;
      var sy = (q & 2) ? -1 : 1;
      for (var i = 0; i < pat.length; i++) {
        p.push([(pat[i][0]) * sx, (pat[i][1]) * sy]);
      }
    }
    return p;
  })(),
  rpentomino: [[0,0],[1,0],[-1,1],[0,1],[0,2]],
  acorn: [[0,0],[1,0],[1,2],[3,1],[4,0],[5,0],[6,0]]
};
var LIFE_PRESET_NAMES = ['random', 'glider', 'lwss', 'pulsar', 'rpentomino', 'acorn'];

export default {
  name: 'app.techdemo',
  params: {},

  init(env) {
    initState(env, {
      demo: 0,
      seed: 42,
      lifeGen: 0,
      lifeRunning: true,
      lifePreset: 0,
      spirAngle: 0,
      spirR1: 120,
      spirR2: 45,
      spiroAnimating: false,
      moireOff: 0,
      sketchX: 15,
      sketchY: 17,
      treeAngle: 25,
      treeDepth: 9,
      treeBranch: 70,
      lissA: 3,
      lissB: 4,
      lissDelta: 0,
      lissAnimating: false,
      mazePlayerX: 0,
      mazePlayerY: 0,
      mazeSolved: false,
      sierpSeed: 42,
      counter: 0,
      timerTicks: 0,
      timerRunning: false,
      timeoutFired: false,
      timeoutPending: false,
      lastHit: null,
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

    if (s.demo == null) s.demo = 0;
    if (s.seed == null) s.seed = 42;

    var demos = ['Drawing', 'Text', 'Alpha & Clip', 'Input', 'System', 'HTTP & FS', 'Compose', 'Timers & Haptics', 'Maze', 'Life', 'Spirograph', 'Sketch', 'Tree', 'Lissajous', 'Sierpinski', 'Halftone', 'Moire'];
    var demoRenderers = [renderDrawing, renderText, renderAlphaClip, renderInput, renderSystem, renderHttpFs, renderCompose, renderTimersHaptics, renderMaze, renderLife, renderSpirograph, renderSketch, renderTree, renderLissajous, renderSierpinski, renderHalftone, renderMoire];

    // Direct digit jump
    var digit = env.input.text;
    if (digit >= '1' && digit <= '9' && parseInt(digit) <= demos.length) {
      s.demo = parseInt(digit) - 1;
    }

    ctx.clear('#FFFFFF');

    var indH = 44 + GAP;
    var contentH = H - indH;

    pageList(ctx, env, {
      items: demos.length, y: 0, h: contentH, rowH: contentH,
      stateKey: 'demo', wrap: true,
      renderItem: function(i, ix, iy, iw) {
        var py = drawHeader(ctx, env, demos[i]);
        py += GAP;
        var demoH = contentH - py - GAP;
        demoRenderers[i](ctx, env, s, PAD, py, W - PAD * 2, demoH);
      }
    });
  },

  destroy(env) {
    env.cancelTimers();
  }
};

// === DRAWING PRIMITIVES ===
function renderDrawing(ctx, env, s, ox, oy, aw, ah) {
  var y = oy;
  var col1 = ox;
  var col2 = ox + Math.floor(aw / 2);
  var colW = Math.floor(aw / 2) - GAP;

  ctx.setColor('#000000');
  ctx.setFont(FONT.small);

  // ctx.clear — already used for background
  ctx.fillText('ctx.clear(color)', col1, y);
  y += 20;
  ctx.setColor('#CCCCCC');
  ctx.fillRect(col1, y, colW, 30);
  ctx.setColor('#000000');
  ctx.fillText('(clears entire widget)', col1 + 4, y + 8);
  y += 40;

  // ctx.setColor
  ctx.fillText('ctx.setColor(hex)', col1, y);
  y += 20;
  var colors = ['#000000', '#FF0000', '#00AA00', '#0000FF', '#FF8800'];
  for (var i = 0; i < colors.length; i++) {
    ctx.setColor(colors[i]);
    ctx.fillRect(col1 + i * 50, y, 40, 20);
  }
  ctx.setColor('#000000');
  y += 30;

  // ctx.fillRect
  ctx.fillText('ctx.fillRect(x,y,w,h)', col1, y);
  y += 20;
  ctx.fillRect(col1, y, 80, 40);
  ctx.fillRect(col1 + 100, y, 50, 40);
  ctx.fillRect(col1 + 170, y, 120, 20);
  y += 50;

  // ctx.strokeRect
  ctx.fillText('ctx.strokeRect(x,y,w,h)', col1, y);
  y += 20;
  ctx.strokeRect(col1, y, 80, 40);
  ctx.strokeRect(col1 + 100, y, 50, 40);
  ctx.strokeRect(col1 + 170, y, 120, 20);
  y += 50;

  // ctx.drawLine
  ctx.fillText('ctx.drawLine(x1,y1,x2,y2)', col1, y);
  y += 20;
  ctx.drawLine(col1, y, col1 + 100, y + 40);
  ctx.drawLine(col1 + 50, y, col1 + 150, y + 40);
  ctx.drawLine(col1 + 100, y, col1 + 200, y + 40);
  ctx.drawLine(col1 + 200, y, col1 + 250, y + 40);
  y += 50;

  // ctx.fillCircle
  ctx.fillText('ctx.fillCircle(cx,cy,r)', col1, y);
  y += 20;
  ctx.fillCircle(col1 + 20, y + 20, 20);
  ctx.fillCircle(col1 + 70, y + 20, 15);
  ctx.fillCircle(col1 + 110, y + 20, 10);
  ctx.fillCircle(col1 + 140, y + 20, 5);
  y += 50;

  // ctx.drawCircle
  ctx.fillText('ctx.drawCircle(cx,cy,r)', col1, y);
  y += 20;
  ctx.drawCircle(col1 + 20, y + 20, 20);
  ctx.drawCircle(col1 + 70, y + 20, 15);
  ctx.drawCircle(col1 + 110, y + 20, 10);
  ctx.drawCircle(col1 + 140, y + 20, 5);
  y += 50;
}

// === TEXT FUNCTIONS ===
function renderText(ctx, env, s, ox, oy, aw, ah) {
  var y = oy;
  ctx.setColor('#000000');

  // ctx.setFont
  ctx.setFont(FONT.small);
  ctx.fillText('ctx.setFont(size)', ox, y);
  y += 22;
  var sizes = [12, 16, 20, 28, 36];
  for (var i = 0; i < sizes.length; i++) {
    ctx.setFont(sizes[i]);
    ctx.fillText(sizes[i] + 'pt', ox, y);
    y += sizes[i] + 6;
  }

  // ctx.fillText
  ctx.setFont(FONT.small);
  ctx.fillText('ctx.fillText(text,x,y)', ox, y);
  y += 20;
  ctx.setFont(FONT.body);
  ctx.fillText('Hello from fillText!', ox, y);
  y += 30;

  // ctx.measureText
  ctx.setFont(FONT.small);
  ctx.fillText('ctx.measureText(text)', ox, y);
  y += 20;
  ctx.setFont(FONT.body);
  var sample = 'Measured text';
  var m = ctx.measureText(sample);
  ctx.fillText(sample, ox, y);
  ctx.strokeRect(ox, y, m.width, m.height);
  ctx.setFont(FONT.small);
  ctx.fillText('w=' + m.width + ' h=' + m.height, ox + m.width + GAP, y + 4);
  y += m.height + 16;

  // centerText (stdlib)
  ctx.fillText('centerText(ctx,text,y,w)', ox, y);
  y += 20;
  ctx.setFont(FONT.body);
  ctx.strokeRect(ox, y, aw, 24);
  centerText(ctx, 'Centered!', y + 2, aw + ox * 2);
  y += 34;

  // rightText (stdlib)
  ctx.setFont(FONT.small);
  ctx.fillText('rightText(ctx,text,y,w)', ox, y);
  y += 20;
  ctx.setFont(FONT.body);
  ctx.strokeRect(ox, y, aw, 24);
  rightText(ctx, 'Right-aligned!', y + 2, ox + aw);
  y += 34;

  // truncateText (stdlib)
  ctx.setFont(FONT.small);
  ctx.fillText('truncateText(ctx,text,maxW)', ox, y);
  y += 20;
  ctx.setFont(FONT.body);
  var longText = 'This is a very long piece of text that should be truncated with ellipsis';
  var truncated = truncateText(ctx, longText, 280);
  ctx.fillText(truncated, ox, y);
  y += 30;

  // drawHeader (stdlib)
  ctx.setFont(FONT.small);
  ctx.fillText('drawHeader(ctx,env,title) — see top of page', ox, y);
}

// === ALPHA & CLIP ===
function renderAlphaClip(ctx, env, s, ox, oy, aw, ah) {
  var y = oy;
  ctx.setColor('#000000');
  ctx.setFont(FONT.small);

  // ctx.setAlpha
  ctx.fillText('ctx.setAlpha(0.0-1.0)', ox, y);
  y += 22;
  var alphas = [1.0, 0.8, 0.6, 0.4, 0.2, 0.1];
  for (var i = 0; i < alphas.length; i++) {
    ctx.setAlpha(alphas[i]);
    ctx.setColor('#000000');
    ctx.fillRect(ox + i * 80, y, 70, 50);
    ctx.setAlpha(1.0);
    ctx.setColor('#000000');
    ctx.setFont(FONT.small);
    ctx.fillText('' + alphas[i], ox + i * 80 + 4, y + 56);
  }
  y += 80;

  // Overlapping alpha shapes
  ctx.fillText('Overlapping with alpha:', ox, y);
  y += 22;
  ctx.setAlpha(0.5);
  ctx.setColor('#000000');
  ctx.fillCircle(ox + 60, y + 50, 50);
  ctx.fillCircle(ox + 120, y + 50, 50);
  ctx.fillCircle(ox + 90, y + 20, 50);
  ctx.setAlpha(1.0);
  y += 110;

  // ctx.clip / ctx.unclip
  ctx.setColor('#000000');
  ctx.setFont(FONT.small);
  ctx.fillText('ctx.clip(x,y,w,h) / ctx.unclip()', ox, y);
  y += 22;

  // Draw clip boundary
  var clipX = ox + 20;
  var clipY = y;
  var clipW = 200;
  var clipH = 150;
  ctx.strokeRect(clipX - 1, clipY - 1, clipW + 2, clipH + 2);
  ctx.setFont(FONT.small);
  ctx.fillText('clip rect', clipX + clipW + GAP, clipY + 4);

  // Clip and draw content that overflows
  ctx.clip(clipX, clipY, clipW, clipH);
  ctx.setColor('#000000');
  ctx.fillCircle(clipX + 100, clipY + 75, 100);  // Circle bigger than clip
  ctx.setColor('#FFFFFF');
  ctx.setFont(FONT.body);
  ctx.fillText('Clipped!', clipX + 40, clipY + 66);
  ctx.unclip();

  ctx.setColor('#000000');
  ctx.setFont(FONT.small);
  ctx.fillText('Circle r=100 clipped to 200x150 rect', clipX, clipY + clipH + GAP);
}

// === INPUT DISPLAY ===
function renderInput(ctx, env, s, ox, oy, aw, ah) {
  var y = oy;
  ctx.setColor('#000000');
  ctx.setFont(FONT.small);
  ctx.fillText('env.input — live input state', ox, y);
  y += 24;

  var inp = env.input;

  // env.input.key / env.input.text
  ctx.setFont(FONT.body);
  ctx.fillText('env.input.key: ' + (inp.key || '(none)'), ox, y); y += 24;
  ctx.fillText('env.input.text: ' + (inp.text || '(none)'), ox, y); y += 24;

  // env.input.hit / pressed
  ctx.fillText('env.input.hit: ' + (inp.hit || '(none)'), ox, y); y += 24;
  ctx.fillText('env.input.pressed: ' + (inp.pressed || '(none)'), ox, y); y += 24;

  // Touch
  ctx.fillText('env.input.touch:', ox, y); y += 22;
  ctx.setFont(FONT.small);
  var t = inp.touch || {};
  ctx.fillText('  x=' + Math.floor(t.x || 0) + ' y=' + Math.floor(t.y || 0) + ' type=' + (t.type || 'null') + ' active=' + (t.active || false), ox, y);
  y += 20;

  // Swipe
  ctx.setFont(FONT.body);
  ctx.fillText('env.input.swipe:', ox, y); y += 22;
  ctx.setFont(FONT.small);
  var sw = inp.swipe || {};
  ctx.fillText('  dir=' + (sw.dir || 'null') + ' active=' + (sw.active || false), ox, y);
  y += 28;

  // env.hitZone demo
  ctx.setFont(FONT.small);
  ctx.fillText('env.hitZone(x,y,w,h,id) — tap buttons:', ox, y);
  y += 24;
  ctx.setFont(FONT.body);
  drawButton(ctx, env, 'Button A', ox, y, 130, 44, 'btn_a');
  drawButton(ctx, env, 'Button B', ox + 140, y, 130, 44, 'btn_b');
  drawButton(ctx, env, 'Button C', ox + 280, y, 130, 44, 'btn_c');
  y += 56;

  // Last hit tracking
  if (inp.hit === 'btn_a' || inp.hit === 'btn_b' || inp.hit === 'btn_c') {
    s.lastHit = inp.hit;
  }
  ctx.setFont(FONT.small);
  ctx.fillText('Last tapped: ' + (s.lastHit || '(none)'), ox, y);
  y += 28;

  // Touch target area
  ctx.fillText('Tap/drag in box below:', ox, y);
  y += 20;
  ctx.strokeRect(ox, y, aw, 150);
  env.hitZone(ox, y, aw, 150, 'touch_area');

  if (t.active && t.x >= ox && t.x <= ox + aw && t.y >= y && t.y <= y + 150) {
    ctx.fillCircle(Math.floor(t.x), Math.floor(t.y), 8);
  }

  // Keep rendering for live updates
  env.timer(100);
}

// === SYSTEM INFO ===
function renderSystem(ctx, env, s, ox, oy, aw, ah) {
  var y = oy;
  ctx.setColor('#000000');

  // env.system.time
  ctx.setFont(FONT.small);
  ctx.fillText('env.system.time', ox, y); y += 20;
  ctx.setFont(FONT.body);
  var t = env.system.time;
  ctx.fillText(pad2(t.getHours()) + ':' + pad2(t.getMinutes()) + ':' + pad2(t.getSeconds()), ox, y);
  y += 28;
  ctx.setFont(FONT.small);
  ctx.fillText(t.getFullYear() + '-' + pad2(t.getMonth() + 1) + '-' + pad2(t.getDate()), ox, y);
  y += 28;

  // env.system.battery
  ctx.fillText('env.system.battery', ox, y); y += 20;
  ctx.setFont(FONT.body);
  var bat = env.system.battery;
  ctx.fillText(bat + '%', ox, y);
  // Battery bar
  var barW = 200;
  var barH = 20;
  var barX = ox + 60;
  ctx.strokeRect(barX, y, barW, barH);
  ctx.fillRect(barX, y, Math.floor(barW * bat / 100), barH);
  y += 36;

  // env.state
  ctx.setFont(FONT.small);
  ctx.fillText('env.state — persistent per-widget state', ox, y); y += 20;
  ctx.setFont(FONT.body);
  if (s.counter == null) s.counter = 0;
  ctx.fillText('counter = ' + s.counter, ox, y); y += 28;
  drawButton(ctx, env, '+1', ox, y, 80, 40, 'inc_counter');
  drawButton(ctx, env, '-1', ox + 90, y, 80, 40, 'dec_counter');
  drawButton(ctx, env, 'Reset', ox + 180, y, 100, 40, 'rst_counter');
  if (env.input.hit === 'inc_counter') s.counter++;
  if (env.input.hit === 'dec_counter') s.counter--;
  if (env.input.hit === 'rst_counter') s.counter = 0;
  y += 52;

  // env.log
  ctx.setFont(FONT.small);
  ctx.fillText('env.log(msg) — writes to logcat', ox, y); y += 20;
  ctx.setFont(FONT.body);
  drawButton(ctx, env, 'Log Message', ox, y, 160, 40, 'do_log');
  if (env.input.hit === 'do_log') {
    env.log('Tech demo log test at ' + new Date().toISOString());
  }
  y += 52;

  // env.navigate / env.back
  ctx.setFont(FONT.small);
  ctx.fillText('env.navigate(spec) / env.back()', ox, y); y += 20;
  ctx.fillText('(back button at top uses env.back)', ox, y); y += 28;

  // env.w / env.h / env.x / env.y
  ctx.fillText('env.w=' + env.w + ' env.h=' + env.h + ' env.x=' + env.x + ' env.y=' + env.y, ox, y); y += 20;

  // Keep rendering for clock
  env.timer(1000);
}

// === HTTP & FILESYSTEM ===
function renderHttpFs(ctx, env, s, ox, oy, aw, ah) {
  var y = oy;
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
  if (s.fsWriteVal == null) s.fsWriteVal = 'Hello from tech demo!';
  drawButton(ctx, env, 'Write File', ox, y, 140, 40, 'do_write');
  if (env.input.hit === 'do_write') {
    var ok = env.fs.write('techdemo_test.txt', s.fsWriteVal);
    s.fsWriteStatus = ok ? 'Written OK' : 'Write failed';
  }
  y += 48;
  ctx.setFont(FONT.small);
  ctx.fillText('Path: data/techdemo_test.txt', ox, y); y += 18;
  ctx.fillText(s.fsWriteStatus || '', ox, y); y += 32;

  // env.fs.read
  ctx.fillText('env.fs.read(path)', ox, y); y += 20;
  ctx.setFont(FONT.body);
  drawButton(ctx, env, 'Read File', ox, y, 140, 40, 'do_read');
  if (env.input.hit === 'do_read') {
    var data = env.fs.read('techdemo_test.txt');
    s.fsReadResult = data !== null ? ('"' + data + '"') : '(null — file not found)';
  }
  y += 48;
  ctx.setFont(FONT.small);
  ctx.fillText(s.fsReadResult || '(not read yet)', ox, y); y += 32;

  // env.fileExists
  ctx.fillText('env.fileExists(absolutePath)', ox, y); y += 20;
  ctx.fillText('Returns bool for absolute paths', ox, y);
}

// === COMPOSE (env.render / env.renderIcon) ===
function renderCompose(ctx, env, s, ox, oy, aw, ah) {
  var y = oy;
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
  ctx.fillText('(another child)', ox + 210, y + 16);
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
  y += iconSize + 24;

  // env.navigate
  ctx.setFont(FONT.small);
  y += 16;
  ctx.fillText('env.navigate(spec) — pushes widget to nav stack', ox, y); y += 20;
  ctx.fillText('env.back() — pops nav stack (max depth 8)', ox, y); y += 28;

  // env.params
  ctx.fillText('env.params — received from parent render call:', ox, y); y += 20;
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

// === TIMERS & HAPTICS ===
function renderTimersHaptics(ctx, env, s, ox, oy, aw, ah) {
  var y = oy;
  ctx.setColor('#000000');

  // env.timer
  ctx.setFont(FONT.small);
  ctx.fillText('env.timer(ms) — recurring render interval', ox, y); y += 20;
  ctx.setFont(FONT.body);
  if (s.timerTicks == null) s.timerTicks = 0;
  if (s.timerRunning == null) s.timerRunning = false;
  ctx.fillText('Ticks: ' + s.timerTicks, ox, y); y += 28;
  drawButton(ctx, env, s.timerRunning ? 'Stop Timer' : 'Start Timer', ox, y, 160, 40, 'toggle_timer');
  if (env.input.hit === 'toggle_timer') {
    s.timerRunning = !s.timerRunning;
    if (!s.timerRunning) env.cancelTimers();
  }
  if (s.timerRunning) {
    s.timerTicks++;
    env.timer(500);
  }
  y += 56;

  // env.timeout
  ctx.setFont(FONT.small);
  ctx.fillText('env.timeout(ms) — one-shot delayed render', ox, y); y += 20;
  ctx.setFont(FONT.body);
  if (s.timeoutFired == null) s.timeoutFired = false;
  drawButton(ctx, env, 'Fire Timeout (2s)', ox, y, 200, 40, 'do_timeout');
  if (env.input.hit === 'do_timeout') {
    s.timeoutFired = false;
    s.timeoutPending = true;
    env.timeout(2000);
  }
  if (s.timeoutPending && !env.input.hit) {
    // timeout fired when we re-render without explicit input
    s.timeoutFired = true;
    s.timeoutPending = false;
  }
  y += 48;
  ctx.setFont(FONT.small);
  ctx.fillText(s.timeoutFired ? 'Timeout fired!' : (s.timeoutPending ? 'Waiting...' : '(not started)'), ox, y);
  y += 32;

  // env.cancelTimers
  ctx.fillText('env.cancelTimers() — stop all timers', ox, y); y += 28;

  // env.vibrate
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
  ctx.fillText('(available for audio streaming)', ox, y);
}

// === SEEDED RANDOM ===
function mkRng(seed) {
  var s = seed | 0;
  return function() {
    s = (s * 1103515245 + 12345) & 0x7fffffff;
    return (s >>> 16) / 32768;
  };
}

// === PLAYABLE MAZE ===
function renderMaze(ctx, env, s, ox, oy, aw, ah) {
  ctx.setColor('#000000');

  if (s.mazeSolved == null) s.mazeSolved = false;
  if (s.mazePlayerX == null) s.mazePlayerX = 0;
  if (s.mazePlayerY == null) s.mazePlayerY = 0;

  if (env.input.hit === 'regen' || env.input.key === ' ') {
    s.seed = (s.seed + 7) | 0;
    _maze = null;
    s.mazePlayerX = 0;
    s.mazePlayerY = 0;
    s.mazeSolved = false;
  }

  var cols = MAZE_COLS;
  var rows = MAZE_ROWS;
  var cellW = Math.floor(aw / cols);
  var cellH = Math.floor((ah - 60) / rows);
  var cell = Math.min(cellW, cellH);
  var mw = cols * cell;
  var mh = rows * cell;
  var mx = ox + Math.floor((aw - mw) / 2);
  var my = oy;

  if (!_maze || _mazeSeed !== s.seed) {
    _maze = generateMaze(cols, rows, s.seed);
    _mazeSeed = s.seed;
  }

  // Player movement with wall collision
  var k = env.input.key;
  var px = s.mazePlayerX;
  var py = s.mazePlayerY;
  var idx = py * cols + px;
  var walls = _maze[idx];

  if (!s.mazeSolved) {
    if ((k === 'w' || k === 'i') && !(walls & 1)) { s.mazePlayerY--; }
    if ((k === 's' || k === 'k') && !(walls & 4)) { s.mazePlayerY++; }
    if ((k === 'a' || k === 'j') && !(walls & 8)) { s.mazePlayerX--; }
    if ((k === 'd' || k === 'l') && !(walls & 2)) { s.mazePlayerX++; }

    // Check win
    if (s.mazePlayerX === cols - 1 && s.mazePlayerY === rows - 1) {
      s.mazeSolved = true;
      env.vibrate(200);
    }
  }

  // Draw maze walls
  for (var r = 0; r < rows; r++) {
    for (var c = 0; c < cols; c++) {
      var wi = r * cols + c;
      var x = mx + c * cell;
      var y = my + r * cell;
      var w = _maze[wi];
      if (w & 1) ctx.drawLine(x, y, x + cell, y);
      if (w & 2) ctx.drawLine(x + cell, y, x + cell, y + cell);
      if (w & 4) ctx.drawLine(x, y + cell, x + cell, y + cell);
      if (w & 8) ctx.drawLine(x, y, x, y + cell);
    }
  }

  // Exit marker
  ctx.drawCircle(mx + (cols - 1) * cell + Math.floor(cell / 2), my + (rows - 1) * cell + Math.floor(cell / 2), Math.floor(cell / 4));

  // Player dot
  var playerPx = mx + s.mazePlayerX * cell + Math.floor(cell / 2);
  var playerPy = my + s.mazePlayerY * cell + Math.floor(cell / 2);
  ctx.fillCircle(playerPx, playerPy, Math.floor(cell / 3));

  // Status
  ctx.setFont(FONT.body);
  var btnY = my + mh + GAP;
  if (s.mazeSolved) {
    ctx.setFont(FONT.section);
    centerText(ctx, 'MAZE SOLVED!', btnY, aw + ox * 2);
    btnY += 28;
  }
  ctx.setFont(FONT.small);
  ctx.fillText('WASD to move', ox, btnY);
  btnY += 18;

  ctx.setFont(FONT.body);
  drawButton(ctx, env, 'New Maze [Space]', ox + Math.floor((aw - 190) / 2), btnY, 190, 44, 'regen');
}

function generateMaze(cols, rows, seed) {
  var total = cols * rows;
  var walls = [];
  for (var i = 0; i < total; i++) walls[i] = 15;
  var visited = [];
  for (var i = 0; i < total; i++) visited[i] = false;

  var rng = mkRng(seed);
  var stack = [0];
  visited[0] = true;

  while (stack.length > 0) {
    var cur = stack[stack.length - 1];
    var cr = Math.floor(cur / cols);
    var cc = cur % cols;
    var neighbors = [];
    if (cr > 0 && !visited[cur - cols]) neighbors.push(cur - cols);
    if (cr < rows - 1 && !visited[cur + cols]) neighbors.push(cur + cols);
    if (cc > 0 && !visited[cur - 1]) neighbors.push(cur - 1);
    if (cc < cols - 1 && !visited[cur + 1]) neighbors.push(cur + 1);

    if (neighbors.length === 0) {
      stack.pop();
    } else {
      var next = neighbors[Math.floor(rng() * neighbors.length)];
      var nr = Math.floor(next / cols);
      var nc = next % cols;
      if (nr < cr) { walls[cur] &= ~1; walls[next] &= ~4; }
      if (nr > cr) { walls[cur] &= ~4; walls[next] &= ~1; }
      if (nc < cc) { walls[cur] &= ~8; walls[next] &= ~2; }
      if (nc > cc) { walls[cur] &= ~2; walls[next] &= ~8; }
      visited[next] = true;
      stack.push(next);
    }
  }
  return walls;
}

// === GAME OF LIFE WITH PRESETS ===
function renderLife(ctx, env, s, ox, oy, aw, ah) {
  var cols = LIFE_COLS;
  var rows = LIFE_ROWS;
  var cell = Math.min(Math.floor(aw / cols), Math.floor((ah - 70) / rows));
  var gw = cols * cell;
  var gh = rows * cell;
  var gx = ox + Math.floor((aw - gw) / 2);
  var gy = oy;

  if (s.lifeRunning == null) s.lifeRunning = true;
  if (s.lifeGen == null) s.lifeGen = 0;
  if (s.lifePreset == null) s.lifePreset = 0;

  if (!_lifeGrid || _lifeSeed !== s.seed) {
    _lifeGrid = makeLifeGrid(cols, rows, s.seed, LIFE_PRESET_NAMES[s.lifePreset]);
    s.lifeGen = 0;
    _lifeSeed = s.seed;
  }

  if (env.input.key === ' ' || env.input.hit === 'playpause') {
    s.lifeRunning = !s.lifeRunning;
  }
  if (env.input.hit === 'reset_life') {
    s.seed = (s.seed + 13) | 0;
    _lifeGrid = null;
    s.lifeRunning = true;
    s.lifeGen = 0;
    return;
  }
  if (env.input.hit === 'preset_life') {
    s.lifePreset = (s.lifePreset + 1) % LIFE_PRESET_NAMES.length;
    s.seed = (s.seed + 1) | 0;
    _lifeGrid = null;
    s.lifeRunning = true;
    s.lifeGen = 0;
    return;
  }

  // Tap to toggle cells
  if (env.input.touch && env.input.touch.active) {
    var tx = Math.floor((env.input.touch.x - gx) / cell);
    var ty = Math.floor((env.input.touch.y - gy) / cell);
    if (tx >= 0 && tx < cols && ty >= 0 && ty < rows) {
      _lifeGrid[ty * cols + tx] = _lifeGrid[ty * cols + tx] ? 0 : 1;
    }
  }

  if (s.lifeRunning && _lifeGrid) {
    _lifeGrid = stepLife(_lifeGrid, cols, rows);
    s.lifeGen++;
    env.timer(600);
  }

  ctx.setColor('#000000');
  if (_lifeGrid) {
    for (var r = 0; r < rows; r++) {
      for (var c = 0; c < cols; c++) {
        if (_lifeGrid[r * cols + c]) {
          ctx.fillRect(gx + c * cell, gy + r * cell, cell - 1, cell - 1);
        }
      }
    }
  }
  ctx.strokeRect(gx, gy, gw, gh);

  ctx.setFont(FONT.small);
  var preset = LIFE_PRESET_NAMES[s.lifePreset];
  ctx.fillText('Gen:' + s.lifeGen + '  [' + preset + ']  Tap to draw', ox, gy + gh + GAP);

  ctx.setFont(FONT.body);
  var btnY = gy + gh + GAP + 12;
  var btnW = Math.floor((aw - GAP * 2) / 3);
  drawButton(ctx, env, s.lifeRunning ? 'Pause' : 'Play', ox, btnY, btnW, 44, 'playpause');
  drawButton(ctx, env, 'Preset', ox + btnW + GAP, btnY, btnW, 44, 'preset_life');
  drawButton(ctx, env, 'Reset', ox + (btnW + GAP) * 2, btnY, btnW, 44, 'reset_life');
}

function makeLifeGrid(cols, rows, seed, preset) {
  var grid = [];
  for (var i = 0; i < cols * rows; i++) grid[i] = 0;

  if (preset === 'random') {
    var rng = mkRng(seed);
    for (var i = 0; i < cols * rows; i++) {
      grid[i] = rng() < 0.3 ? 1 : 0;
    }
  } else {
    var pattern = LIFE_PRESETS[preset];
    if (pattern) {
      var cx = Math.floor(cols / 2);
      var cy = Math.floor(rows / 2);
      for (var i = 0; i < pattern.length; i++) {
        var px = cx + pattern[i][0];
        var py = cy + pattern[i][1];
        if (px >= 0 && px < cols && py >= 0 && py < rows) {
          grid[py * cols + px] = 1;
        }
      }
    }
  }
  return grid;
}

function stepLife(grid, cols, rows) {
  var next = [];
  for (var r = 0; r < rows; r++) {
    for (var c = 0; c < cols; c++) {
      var n = 0;
      for (var dr = -1; dr <= 1; dr++) {
        for (var dc = -1; dc <= 1; dc++) {
          if (dr === 0 && dc === 0) continue;
          var nr = r + dr;
          var nc = c + dc;
          if (nr >= 0 && nr < rows && nc >= 0 && nc < cols) {
            n += grid[nr * cols + nc];
          }
        }
      }
      var alive = grid[r * cols + c];
      next[r * cols + c] = (alive && (n === 2 || n === 3)) || (!alive && n === 3) ? 1 : 0;
    }
  }
  return next;
}

// === SPIROGRAPH WITH ANIMATION ===
function renderSpirograph(ctx, env, s, ox, oy, aw, ah) {
  if (s.spirR1 == null) s.spirR1 = 120;
  if (s.spirR2 == null) s.spirR2 = 45;
  if (s.spirAngle == null) s.spirAngle = 0;
  if (s.spiroAnimating == null) s.spiroAnimating = false;

  var cx = ox + Math.floor(aw / 2);
  var cy = oy + Math.floor((ah - 60) / 2);

  if (env.input.key === ' ' || env.input.hit === 'regen_spiro') {
    s.spirR1 = 80 + Math.floor(mkRng(s.seed + s.spirAngle)() * 80);
    s.spirR2 = 20 + Math.floor(mkRng(s.seed + s.spirAngle + 1)() * 60);
    s.spirAngle++;
    s.spiroAnimating = true;
    _spiroProgress = 0;
  }

  var R = s.spirR1;
  var r = s.spirR2;
  var d = r * 0.8;
  var totalSteps = 2000;
  var maxT = Math.PI * 2 * r / gcd(R, r);
  ctx.setColor('#000000');

  // Outer reference circle
  ctx.drawCircle(cx, cy, R);

  // Animate or draw full
  var drawSteps;
  if (s.spiroAnimating) {
    _spiroProgress += 80;
    if (_spiroProgress >= totalSteps) {
      _spiroProgress = totalSteps;
      s.spiroAnimating = false;
    } else {
      env.timer(50);
    }
    drawSteps = _spiroProgress;
  } else {
    drawSteps = totalSteps;
  }

  var prevX = cx + (R - r) + d;
  var prevY = cy;
  for (var i = 1; i <= drawSteps; i++) {
    var t = (i / totalSteps) * maxT;
    var nx = cx + Math.floor((R - r) * Math.cos(t) + d * Math.cos((R - r) / r * t));
    var ny = cy + Math.floor((R - r) * Math.sin(t) - d * Math.sin((R - r) / r * t));
    ctx.drawLine(prevX, prevY, nx, ny);
    prevX = nx;
    prevY = ny;
  }

  // Drawing pen indicator during animation
  if (s.spiroAnimating) {
    ctx.fillCircle(prevX, prevY, 4);
  }

  ctx.setFont(FONT.small);
  var info = 'R=' + R + ' r=' + r;
  var im = ctx.measureText(info);
  ctx.fillText(info, ox + Math.floor((aw - im.width) / 2), oy + ah - 70);

  ctx.setFont(FONT.body);
  drawButton(ctx, env, 'Randomize [Space]', ox + Math.floor((aw - 200) / 2), oy + ah - 54, 200, 44, 'regen_spiro');
}

function gcd(a, b) {
  a = Math.abs(a); b = Math.abs(b);
  while (b) { var t = b; b = a % b; a = t; }
  return a;
}

// === ETCH-A-SKETCH WITH DRAG ===
function renderSketch(ctx, env, s, ox, oy, aw, ah) {
  var cols = SKETCH_COLS;
  var rows = SKETCH_ROWS;
  var cell = Math.min(Math.floor(aw / cols), Math.floor((ah - 60) / rows));
  var gw = cols * cell;
  var gh = rows * cell;
  var gx = ox + Math.floor((aw - gw) / 2);
  var gy = oy;

  if (s.sketchX == null) s.sketchX = Math.floor(cols / 2);
  if (s.sketchY == null) s.sketchY = Math.floor(rows / 2);

  if (!_sketchGrid) {
    _sketchGrid = [];
    for (var i = 0; i < cols * rows; i++) _sketchGrid[i] = 0;
    _sketchGrid[s.sketchY * cols + s.sketchX] = 1;
  }

  // Keyboard movement
  var k = env.input.key;
  var moved = false;
  if (k === 'w' || k === 'i') { if (s.sketchY > 0) { s.sketchY--; moved = true; } }
  if (k === 's' || k === 'k') { if (s.sketchY < rows - 1) { s.sketchY++; moved = true; } }
  if (k === 'a' || k === 'j') { if (s.sketchX > 0) { s.sketchX--; moved = true; } }
  if (k === 'd' || k === 'l') { if (s.sketchX < cols - 1) { s.sketchX++; moved = true; } }
  if (k === 'q' || k === 'u') { if (s.sketchX > 0 && s.sketchY > 0) { s.sketchX--; s.sketchY--; moved = true; } }
  if (k === 'e' || k === 'o') { if (s.sketchX < cols - 1 && s.sketchY > 0) { s.sketchX++; s.sketchY--; moved = true; } }
  if (k === 'z' || k === 'n') { if (s.sketchX > 0 && s.sketchY < rows - 1) { s.sketchX--; s.sketchY++; moved = true; } }
  if (k === 'c' || k === 'm') { if (s.sketchX < cols - 1 && s.sketchY < rows - 1) { s.sketchX++; s.sketchY++; moved = true; } }

  if (moved) {
    _sketchGrid[s.sketchY * cols + s.sketchX] = 1;
  }

  // Tap to draw
  if (env.input.touch && env.input.touch.active) {
    var tx = Math.floor((env.input.touch.x - gx) / cell);
    var ty = Math.floor((env.input.touch.y - gy) / cell);
    if (tx >= 0 && tx < cols && ty >= 0 && ty < rows) {
      _sketchGrid[ty * cols + tx] = 1;
      s.sketchX = tx;
      s.sketchY = ty;
    }
  }

  // Drag to draw continuously
  if (env.input.drag && env.input.drag.active) {
    var dx = Math.floor((env.input.drag.x - gx) / cell);
    var dy = Math.floor((env.input.drag.y - gy) / cell);
    if (dx >= 0 && dx < cols && dy >= 0 && dy < rows) {
      _sketchGrid[dy * cols + dx] = 1;
      s.sketchX = dx;
      s.sketchY = dy;
    }
  }

  // Clear
  if (env.input.key === ' ' || env.input.hit === 'clear_sketch') {
    _sketchGrid = null;
    s.sketchX = Math.floor(cols / 2);
    s.sketchY = Math.floor(rows / 2);
    env.vibrate(50);
    return;
  }

  // Draw grid
  ctx.setColor('#000000');
  ctx.strokeRect(gx, gy, gw, gh);

  for (var r = 0; r < rows; r++) {
    for (var c = 0; c < cols; c++) {
      if (_sketchGrid[r * cols + c]) {
        ctx.fillRect(gx + c * cell, gy + r * cell, cell, cell);
      }
    }
  }

  // Cursor
  var curX = gx + s.sketchX * cell;
  var curY = gy + s.sketchY * cell;
  if (!_sketchGrid[s.sketchY * cols + s.sketchX]) {
    ctx.strokeRect(curX + 1, curY + 1, cell - 2, cell - 2);
  } else {
    ctx.setColor('#FFFFFF');
    ctx.fillRect(curX + 2, curY + 2, cell - 4, cell - 4);
    ctx.setColor('#000000');
  }

  ctx.setFont(FONT.small);
  ctx.fillText('WASD draw, QEZC diagonal, drag to paint', ox, gy + gh + GAP);

  ctx.setFont(FONT.body);
  drawButton(ctx, env, 'Clear [Space]', ox + Math.floor((aw - 160) / 2), gy + gh + GAP * 2 + 8, 160, 44, 'clear_sketch');
}

// === FRACTAL TREE ===
function renderTree(ctx, env, s, ox, oy, aw, ah) {
  if (s.treeAngle == null) s.treeAngle = 25;
  if (s.treeDepth == null) s.treeDepth = 9;
  if (s.treeBranch == null) s.treeBranch = 70;

  var k = env.input.key;
  if (k === 'a') s.treeAngle = Math.max(5, s.treeAngle - 5);
  if (k === 'd') s.treeAngle = Math.min(60, s.treeAngle + 5);
  if (k === 'w') s.treeDepth = Math.min(12, s.treeDepth + 1);
  if (k === 's') s.treeDepth = Math.max(1, s.treeDepth - 1);
  if (k === 'q') s.treeBranch = Math.max(30, s.treeBranch - 5);
  if (k === 'e') s.treeBranch = Math.min(100, s.treeBranch + 5);
  if (k === ' ' || env.input.hit === 'rand_tree') {
    var rng = mkRng(s.seed++);
    s.treeAngle = 10 + Math.floor(rng() * 45);
    s.treeDepth = 6 + Math.floor(rng() * 5);
    s.treeBranch = 40 + Math.floor(rng() * 50);
  }

  ctx.setColor('#000000');

  var startX = ox + Math.floor(aw / 2);
  var startY = oy + ah - 70;

  var cacheKey = s.treeAngle + ',' + s.treeDepth + ',' + s.treeBranch;
  if (_treeCacheKey !== cacheKey) {
    _treeCache = [];
    drawBranch(_treeCache, startX, startY, -90, s.treeBranch, s.treeDepth, s.treeAngle);
    _treeCacheKey = cacheKey;
  }

  for (var i = 0; i < _treeCache.length; i++) {
    var ln = _treeCache[i];
    ctx.drawLine(ln[0], ln[1], ln[2], ln[3]);
  }

  ctx.setFont(FONT.small);
  ctx.fillText('Angle:' + s.treeAngle + '  Depth:' + s.treeDepth + '  Len:' + s.treeBranch, ox, oy + ah - 54);
  ctx.fillText('A/D angle  W/S depth  Q/E length', ox, oy + ah - 38);

  ctx.setFont(FONT.body);
  drawButton(ctx, env, 'Random [Space]', ox + aw - 180, oy + ah - 58, 180, 44, 'rand_tree');
}

function drawBranch(lines, x, y, angle, len, depth, spread) {
  if (depth === 0 || len < 2) return;
  var rad = angle * Math.PI / 180;
  var ex = Math.round(x + Math.cos(rad) * len);
  var ey = Math.round(y + Math.sin(rad) * len);
  lines.push([x, y, ex, ey]);
  var newLen = len * 0.72;
  drawBranch(lines, ex, ey, angle - spread, newLen, depth - 1, spread);
  drawBranch(lines, ex, ey, angle + spread, newLen, depth - 1, spread);
}

// === LISSAJOUS WITH ANIMATION ===
function renderLissajous(ctx, env, s, ox, oy, aw, ah) {
  if (s.lissA == null) s.lissA = 3;
  if (s.lissB == null) s.lissB = 4;
  if (s.lissDelta == null) s.lissDelta = 0;
  if (s.lissAnimating == null) s.lissAnimating = false;

  var k = env.input.key;
  if (k === 'w') { s.lissA = Math.min(12, s.lissA + 1); s.lissAnimating = true; _lissProgress = 0; }
  if (k === 's') { s.lissA = Math.max(1, s.lissA - 1); s.lissAnimating = true; _lissProgress = 0; }
  if (k === 'd') { s.lissB = Math.min(12, s.lissB + 1); s.lissAnimating = true; _lissProgress = 0; }
  if (k === 'a') { s.lissB = Math.max(1, s.lissB - 1); s.lissAnimating = true; _lissProgress = 0; }
  if (k === ' ' || env.input.hit === 'shift_liss') {
    s.lissDelta = (s.lissDelta + 1) % 8;
    s.lissAnimating = true;
    _lissProgress = 0;
  }

  var cx = ox + Math.floor(aw / 2);
  var cy = oy + Math.floor((ah - 80) / 2);
  var rx = Math.floor(aw / 2) - 20;
  var ry = Math.floor((ah - 80) / 2) - 20;

  var a = s.lissA;
  var b = s.lissB;
  var delta = s.lissDelta * Math.PI / 8;
  var totalSteps = 1000;
  ctx.setColor('#000000');

  // Bounding box
  ctx.strokeRect(cx - rx, cy - ry, rx * 2, ry * 2);

  var drawSteps;
  if (s.lissAnimating) {
    _lissProgress += 40;
    if (_lissProgress >= totalSteps) {
      _lissProgress = totalSteps;
      s.lissAnimating = false;
    } else {
      env.timer(50);
    }
    drawSteps = _lissProgress;
  } else {
    drawSteps = totalSteps;
  }

  var prevX = cx + Math.floor(rx * Math.sin(delta));
  var prevY = cy;
  for (var i = 1; i <= drawSteps; i++) {
    var t = (i / totalSteps) * Math.PI * 2;
    var nx = cx + Math.floor(rx * Math.sin(a * t + delta));
    var ny = cy + Math.floor(ry * Math.sin(b * t));
    ctx.drawLine(prevX, prevY, nx, ny);
    prevX = nx;
    prevY = ny;
  }

  // Pen indicator during animation
  if (s.lissAnimating) {
    ctx.fillCircle(prevX, prevY, 4);
  }

  ctx.setFont(FONT.small);
  var info = 'A=' + a + '  B=' + b + '  Phase=' + s.lissDelta + '/8pi';
  var im = ctx.measureText(info);
  ctx.fillText(info, ox + Math.floor((aw - im.width) / 2), oy + ah - 54);
  ctx.fillText('W/S freq A  A/D freq B  Space phase', ox, oy + ah - 38);

  ctx.setFont(FONT.body);
  drawButton(ctx, env, 'Phase [Space]', ox + aw - 170, oy + ah - 58, 170, 44, 'shift_liss');
}

// === SIERPINSKI CHAOS GAME ===
function renderSierpinski(ctx, env, s, ox, oy, aw, ah) {
  if (s.sierpSeed == null) s.sierpSeed = 42;

  var triH = ah - 80;
  var triW = Math.min(aw, Math.floor(triH * 1.15));
  var triX = ox + Math.floor((aw - triW) / 2);
  var triY = oy;

  // Triangle vertices
  var ax = triX + Math.floor(triW / 2);
  var ay = triY;
  var bx = triX;
  var by = triY + triH;
  var vx = triX + triW;
  var vy = triY + triH;

  if (env.input.key === ' ' || env.input.hit === 'regen_sierp') {
    s.sierpSeed = (s.sierpSeed + 7) | 0;
    _sierpinski = null;
    _sierpCount = 0;
  }

  // Generate points incrementally
  if (!_sierpinski) {
    _sierpinski = [];
    _sierpCount = 0;
  }

  var batchSize = 500;
  var maxPoints = 8000;
  if (_sierpCount < maxPoints) {
    var rng = mkRng(s.sierpSeed + _sierpCount);
    var px, py;
    if (_sierpCount === 0) {
      px = ax;
      py = ay;
    } else {
      var last = _sierpinski[_sierpinski.length - 1];
      px = last[0];
      py = last[1];
    }
    for (var i = 0; i < batchSize && _sierpCount < maxPoints; i++) {
      var vertex = Math.floor(rng() * 3);
      var tx, ty;
      if (vertex === 0) { tx = ax; ty = ay; }
      else if (vertex === 1) { tx = bx; ty = by; }
      else { tx = vx; ty = vy; }
      px = Math.floor((px + tx) / 2);
      py = Math.floor((py + ty) / 2);
      _sierpinski.push([px, py]);
      _sierpCount++;
    }
    env.timer(100);
  }

  // Draw outline triangle
  ctx.setColor('#000000');
  ctx.drawLine(ax, ay, bx, by);
  ctx.drawLine(bx, by, vx, vy);
  ctx.drawLine(vx, vy, ax, ay);

  // Draw all accumulated points
  for (var i = 0; i < _sierpinski.length; i++) {
    var pt = _sierpinski[i];
    ctx.fillRect(pt[0], pt[1], 1, 1);
  }

  ctx.setFont(FONT.small);
  var pct = Math.floor(_sierpCount / maxPoints * 100);
  ctx.fillText('Points: ' + _sierpCount + '/' + maxPoints + ' (' + pct + '%)', ox, oy + ah - 54);
  ctx.fillText('Chaos game: jump halfway to random vertex', ox, oy + ah - 38);

  ctx.setFont(FONT.body);
  drawButton(ctx, env, 'Restart [Space]', ox + aw - 190, oy + ah - 58, 190, 44, 'regen_sierp');
}

// === HALFTONE ===
function renderHalftone(ctx, env, s, ox, oy, aw, ah) {
  ctx.setColor('#000000');
  ctx.setFont(FONT.small);
  ctx.fillText('Halftone gradient -- dot size encodes value', ox, oy);
  oy += 24;

  var dotSpacing = 14;
  var cols = Math.floor(aw / dotSpacing);
  var rows = Math.floor((ah - 80) / dotSpacing);
  var gridW = cols * dotSpacing;
  var gridH = rows * dotSpacing;
  var startX = ox + Math.floor((aw - gridW) / 2);
  var startY = oy;

  if (env.input.key === ' ' || env.input.hit === 'regen_half') {
    s.seed = (s.seed + 3) | 0;
  }

  var mode = s.seed % 3;

  for (var r = 0; r < rows; r++) {
    for (var c = 0; c < cols; c++) {
      var nx = c / (cols - 1);
      var ny = r / (rows - 1);
      var val;
      if (mode === 0) {
        var dx = nx - 0.5;
        var dy = ny - 0.5;
        val = 1 - Math.sqrt(dx * dx + dy * dy) * 2;
      } else if (mode === 1) {
        val = (nx + ny) / 2;
      } else {
        val = (Math.sin(nx * Math.PI * 3) * Math.cos(ny * Math.PI * 2) + 1) / 2;
      }
      val = Math.max(0, Math.min(1, val));
      var radius = Math.floor(val * (dotSpacing / 2 - 1));
      if (radius > 0) {
        var px = startX + c * dotSpacing + Math.floor(dotSpacing / 2);
        var py = startY + r * dotSpacing + Math.floor(dotSpacing / 2);
        ctx.fillCircle(px, py, radius);
      }
    }
  }

  var modes = ['Radial', 'Diagonal', 'Wave'];
  ctx.setFont(FONT.small);
  ctx.fillText('Pattern: ' + modes[mode], ox, startY + gridH + GAP * 2);

  ctx.setFont(FONT.body);
  drawButton(ctx, env, 'Change [Space]', ox + Math.floor((aw - 170) / 2), startY + gridH + GAP * 2 - 4, 170, 44, 'regen_half');
}

// === MOIRE ===
function renderMoire(ctx, env, s, ox, oy, aw, ah) {
  if (s.moireOff == null) s.moireOff = 0;

  ctx.setColor('#000000');
  ctx.setFont(FONT.small);
  ctx.fillText('Moire interference -- overlapping circle grids', ox, oy);
  oy += 24;

  if (env.input.key === ' ' || env.input.hit === 'shift_moire') {
    s.moireOff = (s.moireOff + 1) % 12;
  }

  var cx = ox + Math.floor(aw / 2);
  var cy = oy + Math.floor((ah - 80) / 2);
  var maxR = Math.min(Math.floor(aw / 2), Math.floor((ah - 80) / 2));

  var spacing1 = 8;
  for (var r = spacing1; r <= maxR; r += spacing1) {
    ctx.drawCircle(cx, cy, r);
  }

  var offX = 10 + s.moireOff * 5;
  var offY = 5 + s.moireOff * 3;
  for (var r = spacing1; r <= maxR + 40; r += spacing1) {
    ctx.drawCircle(cx + offX, cy + offY, r);
  }

  ctx.setFont(FONT.small);
  ctx.fillText('Offset: ' + offX + ',' + offY, ox, cy + maxR + GAP * 2);

  ctx.setFont(FONT.body);
  drawButton(ctx, env, 'Shift [Space]', ox + Math.floor((aw - 160) / 2), cy + maxR + GAP * 2 - 4, 160, 44, 'shift_moire');
}
