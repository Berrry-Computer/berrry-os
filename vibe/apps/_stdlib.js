// Vibe OS Standard Library — auto-loaded before widgets

var PAD = 20;
var GAP = 8;
var RULE = 2;
var FONT = { title: 22, body: 18, small: 14, back: 18 };

function centerText(ctx, text, y, w) {
  var m = ctx.measureText(text);
  ctx.fillText(text, Math.floor((w - m.w) / 2), y);
  return m;
}

function rightText(ctx, text, y, w) {
  var m = ctx.measureText(text);
  ctx.fillText(text, w - m.w - PAD, y);
  return m;
}

function drawHeader(ctx, env, title) {
  var W = env.w;
  var y = PAD;
  var hit = env.input.pressed || env.input.hit;

  // Back button
  ctx.setFont(FONT.back);
  var backPressed = hit === 'back_btn';
  if (backPressed) {
    ctx.fillRect(0, 0, PAD + 100, PAD * 2 + GAP);
    ctx.setColor('#FFFFFF');
  }
  ctx.fillText('< Back', PAD, y);
  if (backPressed) ctx.setColor('#000000');
  env.hitZone(0, 0, PAD + 100, PAD * 2 + GAP, 'back_btn');

  // Title
  ctx.setFont(FONT.title);
  var ttm = ctx.measureText(title);
  ctx.fillText(title, Math.floor((W - ttm.w) / 2), y);
  y += ttm.h + GAP;

  // Rule
  ctx.fillRect(PAD, y, W - PAD * 2, RULE);
  y += RULE + GAP;

  return y;
}

function handleBack(env) {
  if (env.input.key === 'Escape' || env.input.hit === 'back_btn') {
    env.back();
    return true;
  }
  return false;
}

function drawButton(ctx, env, label, x, y, w, h, id, opts) {
  var hit = env.input.pressed || env.input.hit;
  var pressed = hit === id;
  var filled = opts && opts.filled;
  // Invert on press: filled becomes stroked, stroked becomes filled
  var show = filled ? !pressed : pressed;

  if (show) {
    ctx.fillRect(x, y, w, h);
    ctx.setColor('#FFFFFF');
  } else if (!(opts && opts.ghost)) {
    ctx.strokeRect(x, y, w, h);
  }
  var m = ctx.measureText(label);
  ctx.fillText(label, x + Math.floor((w - m.w) / 2), y + Math.floor((h - m.h) / 2));
  if (show) ctx.setColor('#000000');
  env.hitZone(x, y, w, h, id);
}

function initState(env, defaults) {
  var s = env.state;
  var keys = Object.keys(defaults);
  for (var i = 0; i < keys.length; i++) {
    var k = keys[i];
    if (s[k] == null) s[k] = defaults[k];
  }
}

function pad2(n) {
  return n < 10 ? '0' + n : '' + n;
}

function formatMs(totalMs) {
  var mins = Math.floor(totalMs / 60000);
  var secs = Math.floor((totalMs % 60000) / 1000);
  return pad2(mins) + ':' + pad2(secs);
}

function formatHMS(totalMs) {
  var hrs = Math.floor(totalMs / 3600000);
  var mins = Math.floor((totalMs % 3600000) / 60000);
  var secs = Math.floor((totalMs % 60000) / 1000);
  if (hrs > 0) return hrs + ':' + pad2(mins) + ':' + pad2(secs);
  return pad2(mins) + ':' + pad2(secs);
}
