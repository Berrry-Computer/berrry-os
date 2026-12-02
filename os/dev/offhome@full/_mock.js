// Shared drawing for the agent-driven office design previews (dev.offhome,
// dev.offdoc, dev.offsheet, dev.offdeck, dev.offterm, dev.offsel). No AI in
// the apps: an agent edits the files, the apps show what changed. Black on
// white; gray only marks "changed since you looked" (a background, never text).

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

// The agent strip: who changed this file from outside, and when, with the
// two answers a person gives (Undo / Seen). Bottom of the screen; returns its
// top y. Without keys it is a live status line ("Claude is writing ...").
function agentBar(ctx, env, title, sub, keys) {
  var W = env.w, h = keys ? 120 : 76, y = env.h - h;
  ctx.setColor('#000000'); ctx.fillRect(0, y, W, 4);
  ctx.setColor('#FFFFFF'); ctx.fillRect(0, y + 4, W, h - 4);
  aiText(ctx, title, PAD, y + 16, FONT.body, W - PAD * 2, true);
  ctx.setFont(FONT.small); ctx.fillText(sub, PAD, y + 44, W - PAD * 2);
  if (keys) {
    var kw = 150;
    key(ctx, keys[0], W - PAD - kw * 2 - GAP, y + h - 12 - 48, kw, 48);
    key(ctx, keys[1], W - PAD - kw, y + h - 12 - 48, kw, 48, true);
  }
  return y;
}

// Change bar in the left margin: this block changed since you last looked.
function changeBar(ctx, y, h) {
  ctx.setColor('#000000'); ctx.fillRect(6, y, 5, h);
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
                   agentBar: agentBar, changeBar: changeBar, para: para, chip: chip };
