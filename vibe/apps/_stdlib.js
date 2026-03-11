// Vibe OS Standard Library — auto-loaded before widgets

var PAD = 20;
var GAP = 8;
var RULE = 2;
var FONT = { title: 22, section: 20, body: 18, small: 16, label: 15, back: 18, heading: 28, hero: 42, jumbo: 64 };

function centerText(ctx, text, y, w) {
  var m = ctx.measureText(text);
  ctx.fillText(text, Math.floor((w - m.width) / 2), y);
  return m;
}

function rightText(ctx, text, y, w) {
  var m = ctx.measureText(text);
  ctx.fillText(text, w - m.width - PAD, y);
  return m;
}

function drawHeader(ctx, env, title) {
  var W = env.w;
  var y = PAD;
  // Back button
  ctx.setFont(FONT.back);
  var backPressed = env.input.pressed === 'back_btn';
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
  ctx.fillText(title, Math.floor((W - ttm.width) / 2), y);
  y += ttm.height + GAP;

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
  var pressed = env.input.pressed === id;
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
  ctx.fillText(label, x + Math.floor((w - m.width) / 2), y + Math.floor((h - m.height) / 2));
  if (show) ctx.setColor('#000000');
  env.hitZone(x, y, w, h, id);
}

function drawTextField(ctx, env, text, x, y, w, h, id, opts) {
  var focused = opts && opts.focused;
  var pressed = env.input.pressed === id;

  if (pressed) {
    ctx.fillRect(x, y, w, h);
    ctx.setColor('#FFFFFF');
  } else {
    ctx.strokeRect(x, y, w, h);
  }

  var display = text || '';
  var placeholder = opts && opts.placeholder;
  var tm = ctx.measureText(display || placeholder || 'M');
  var textY = y + Math.floor((h - tm.height) / 2);

  if (!display && placeholder && !focused) {
    ctx.fillText(placeholder, x + GAP, textY);
  } else {
    ctx.fillText(display, x + GAP, textY);
  }

  // Blinking cursor when focused
  if (focused && !pressed) {
    var blink = Math.floor(Date.now() / 500) % 2 === 0;
    if (blink) {
      var cursorX = x + GAP + ctx.measureText(display).width + 1;
      ctx.fillRect(cursorX, textY, 2, tm.height);
    }
    env.timer(500 - (Date.now() % 500) + 10);
  }

  if (pressed) ctx.setColor('#000000');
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

function formatSec(totalSec) {
  var hrs = Math.floor(totalSec / 3600);
  var mins = Math.floor((totalSec % 3600) / 60);
  var secs = totalSec % 60;
  if (hrs > 0) return hrs + 'h ' + pad2(mins) + 'm ' + pad2(secs) + 's';
  return pad2(mins) + ':' + pad2(secs);
}

function truncateText(ctx, text, maxW) {
  var m = ctx.measureText(text);
  if (m.width <= maxW) return text;
  var ellipsis = '...';
  var eW = ctx.measureText(ellipsis).width;
  var lo = 0, hi = text.length, fit = 0;
  while (lo <= hi) {
    var mid = (lo + hi) >> 1;
    if (ctx.measureText(text.slice(0, mid)).width <= maxW - eW) {
      fit = mid; lo = mid + 1;
    } else {
      hi = mid - 1;
    }
  }
  return text.slice(0, fit) + ellipsis;
}

function clampScroll(scrollY, itemCount, visible) {
  var max = Math.max(0, itemCount - visible);
  if (scrollY < 0) return 0;
  if (scrollY > max) return max;
  return scrollY;
}
