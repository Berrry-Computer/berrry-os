// Shared drawing for the AI office suite design previews (dev.offhome,
// dev.offdoc, dev.offsheet, dev.offdeck, dev.offask). Black on white; gray
// only marks "AI is proposing this" (a background, never the text itself).

var K = 64;           // key height
var PROPOSED = '#E4E4E4';

// The AI mark: a four-point star, drawn (not a glyph, so every font has it).
// It is the one sign for "AI did / will do this". Returns the x after it.
function mark(ctx, x, y, s) {
  var c = s / 2, k = s * 0.16;
  ctx.setColor('#000000');
  ctx.fillPolygon([x + c, y, x + c + k, y + c - k, x + s, y + c, x + c + k, y + c + k,
                   x + c, y + s, x + c - k, y + c + k, x, y + c, x + c - k, y + c - k]);
  return x + s + 8;
}

// Mark + text on one line, text top at y.
function aiText(ctx, text, x, y, size, maxW, bold) {
  ctx.setFont(size, bold ? 'bold' : null);
  var tx = mark(ctx, x, y + size * 0.12, Math.round(size * 0.95));
  ctx.fillText(text, tx, y, maxW ? maxW - (tx - x) : undefined);
}

function rule(ctx, x, y, w) {
  ctx.setColor('#000000');
  ctx.fillRect(x, y, w, RULE);
}

// Back chevron, title, optional right key. Returns the y below the rule.
function header(ctx, env, title, right) {
  var W = env.w, h = 60;
  ctx.setColor('#000000');
  ctx.setFont(FONT.title, 'bold');
  ctx.fillText('‹', PAD, (h - FONT.title) / 2 - 2);
  ctx.fillText(title, PAD + 30, (h - FONT.title) / 2, W - PAD * 2 - 30 - (right ? 120 : 0));
  if (right) key(ctx, right, W - PAD - 110, 10, 110, h - 20);
  rule(ctx, 0, h, W);
  return h + RULE;
}

function key(ctx, label, x, y, w, h, filled) {
  h = h || K;
  ctx.setColor('#000000');
  if (filled) ctx.fillRoundRect(x, y, w, h, 8);
  else {
    ctx.setColor('#FFFFFF'); ctx.fillRoundRect(x, y, w, h, 8);
    ctx.setColor('#000000'); ctx.setLineWidth(RULE);
    ctx.beginPath(); ctx.roundRect(x, y, w, h, 8); ctx.stroke(); ctx.setLineWidth(1);
  }
  ctx.setColor(filled ? '#FFFFFF' : '#000000');
  ctx.setFont(FONT.body, 'bold');
  var m = ctx.measureText(label);
  ctx.fillText(label, x + (w - m.width) / 2, y + (h - FONT.body) / 2, w - 8);
  ctx.setColor('#000000');
}

// The ask bar: one line at the bottom of every screen. Returns its top y.
function askBar(ctx, env, text, typed) {
  var W = env.w, y = env.h - K - GAP;
  rule(ctx, 0, y - GAP, W);
  ctx.setColor('#FFFFFF'); ctx.fillRect(0, y - GAP + RULE, W, env.h - y + GAP);
  ctx.setColor('#000000'); ctx.setLineWidth(RULE);
  ctx.beginPath(); ctx.roundRect(PAD, y, W - PAD * 2, K - GAP, 24); ctx.stroke();
  ctx.setLineWidth(1);
  aiText(ctx, text, PAD + 18, y + (K - GAP - FONT.body) / 2, FONT.body, W - PAD * 2 - 36, typed);
  return y - GAP;
}

// A proposal plate: what the AI wants to change + Reject / Accept.
function proposal(ctx, env, y, title, sub, no, yes) {
  var W = env.w, h = 120;
  ctx.setColor('#000000');
  ctx.fillRect(PAD, y, W - PAD * 2, h);
  ctx.setColor('#FFFFFF');
  ctx.fillRect(PAD + RULE * 2, y + RULE * 2, W - PAD * 2 - RULE * 4, h - RULE * 4);
  ctx.setColor('#000000');
  aiText(ctx, title, PAD + 16, y + 12, FONT.body, W - PAD * 2 - 32, true);
  ctx.setFont(FONT.small);
  ctx.fillText(sub, PAD + 16, y + 38, W - PAD * 2 - 32);
  var kw = 150;
  key(ctx, no, W - PAD - 16 - kw * 2 - GAP, y + h - 16 - 48, kw, 48);
  key(ctx, yes, W - PAD - 16 - kw, y + h - 16 - 48, kw, 48, true);
  return y + h;
}

// Word-wrap `text` into width w; returns the y after the last line.
// opts.bg paints a gray band behind each line (proposed text), opts.strike
// draws a line through it (text the AI wants to remove).
function para(ctx, text, x, y, w, size, opts) {
  opts = opts || {};
  ctx.setFont(size, opts.bold ? 'bold' : null);
  var lh = Math.round(size * 1.45), words = text.split(' '), line = '';
  function flush() {
    if (!line) return;
    var m = ctx.measureText(line);
    if (opts.bg) { ctx.setColor(opts.bg); ctx.fillRect(x - 4, y - 2, m.width + 8, lh); }
    ctx.setColor('#000000');
    ctx.fillText(line, x, y);
    if (opts.strike) ctx.fillRect(x, y + Math.round(size * 0.55), m.width, 2);
    y += lh; line = '';
  }
  for (var i = 0; i < words.length; i++) {
    var t = line ? line + ' ' + words[i] : words[i];
    if (ctx.measureText(t).width > w && line) { flush(); line = words[i]; }
    else line = t;
  }
  flush();
  return y;
}

function chip(ctx, label, x, y, on) {
  ctx.setFont(FONT.small, 'bold');
  var w = ctx.measureText(label).width + 28, h = 36;
  ctx.setColor('#000000');
  if (on) ctx.fillRoundRect(x, y, w, h, 18);
  else { ctx.setLineWidth(RULE); ctx.beginPath(); ctx.roundRect(x, y, w, h, 18); ctx.stroke(); ctx.setLineWidth(1); }
  ctx.setColor(on ? '#FFFFFF' : '#000000');
  ctx.fillText(label, x + 14, y + (h - FONT.small) / 2);
  ctx.setColor('#000000');
  return x + w + GAP;
}

module.exports = { K: K, mark: mark, aiText: aiText, PROPOSED: PROPOSED, rule: rule, header: header, key: key,
                   askBar: askBar, proposal: proposal, para: para, chip: chip };
