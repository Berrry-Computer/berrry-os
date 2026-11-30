// Shared drawing for the "what next" idea slides (dev.next_a..d). Preview only.
// Short slot (the pick modal's preview is ~500px, not 755): smaller body
// type and tighter gaps so a slide still fits by height.
function compact(env) { return env.h < 640; }
function title(ctx, env, n, t) {
  var c = compact(env), top = c ? 8 : PAD;
  ctx.setColor('#000000');
  if (!c) { ctx.setFont(FONT.small, 'bold'); ctx.fillText(typeof n === 'string' ? n : 'IDEA ' + n, PAD, top); top += 24; }
  ctx.setFont(c ? FONT.body : FONT.title, 'bold'); ctx.fillText(t, PAD, top, env.w - PAD * 2);
  top += (c ? FONT.body : FONT.title) + (c ? 8 : 12);
  ctx.fillRect(PAD, top, env.w - PAD * 2, RULE);
  return top + RULE + (c ? 10 : 16);
}
function box(ctx, x, y, w, h, inv) {
  ctx.setColor('#000000');
  if (inv) ctx.fillRect(x, y, w, h);
  else { ctx.setLineWidth(RULE); ctx.strokeRect(x, y, w, h); ctx.setLineWidth(1); }
}
function text(ctx, s, x, y, size, bold, inv, maxW) {
  ctx.setColor(inv ? '#FFFFFF' : '#000000'); ctx.setFont(size || FONT.body, bold ? 'bold' : null);
  ctx.fillText(s, x, y, maxW); ctx.setColor('#000000');
}
// Why / Cost / Risk, one line each, flowing below the slide's content (top =
// where it ended), so a short embedded slot (the pick modal) never stacks it
// on the content.
function notes(ctx, env, lines, top) {
  var y = top + 12;
  ctx.fillRect(PAD, y, env.w - PAD * 2, RULE);
  y += RULE + 12;
  for (var i = 0; i < lines.length; i++) {
    ctx.setFont(FONT.body, 'bold');
    var lw = ctx.measureText('Cost ').width;
    text(ctx, lines[i][0], PAD, y, FONT.body, true);
    text(ctx, lines[i][1], PAD + lw + 6, y, FONT.body, false, false, env.w - PAD * 2 - lw - 6);
    y += FONT.body + 12;
  }
}
// Body lines: '# HEAD' = bold small caps label, '' = small gap, else body
// text (wrapped to the width). Returns the y below.
function body(ctx, env, y, lines) {
  var c = compact(env), fb = c ? FONT.small : FONT.body, g = c ? 4 : 8;
  for (var i = 0; i < lines.length; i++) {
    var l = lines[i];
    if (l === '') { y += g; continue; }
    if (l.charAt(0) === '|') {   // table row: cells at fixed columns
      var cells = l.slice(1).split('|'), cx = [PAD, PAD + 150, PAD + 300];
      for (var c = 0; c < cells.length && c < 3; c++) text(ctx, cells[c].trim(), cx[c], y, FONT.small, c === 0);
      y += FONT.small + g; continue;
    }
    if (l.charAt(0) === '>') {   // code, mono, one line
      ctx.setColor('#000000'); ctx.setFont(FONT.small, 'mono');
      ctx.fillText(l.slice(2), PAD + 8, y, env.w - PAD * 2 - 8); y += FONT.small + (c ? 3 : 5); continue;
    }
    if (l.charAt(0) === '#') { text(ctx, l.slice(2).toUpperCase(), PAD, y, FONT.small, true); y += FONT.small + g; continue; }
    ctx.setFont(fb);
    var wl = wrapText(ctx, l, env.w - PAD * 2);
    for (var k = 0; k < wl.length; k++) { text(ctx, wl[k], PAD, y, fb); y += fb + (c ? 4 : 6); }
  }
  return y;
}
module.exports = { compact: compact, title: title, box: box, text: text, notes: notes, body: body };
