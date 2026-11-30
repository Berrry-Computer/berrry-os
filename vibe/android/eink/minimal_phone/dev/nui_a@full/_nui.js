// Shared drawing for the notification UI deck (dev.nui_a..e). Preview only:
// these are the screens as designed, drawn black on white so a paper host
// renders them warm ink on paper (docs/design-system.md, Palette).

var INK = '#000000', PAPER = '#FFFFFF';

function compact(env) { return env.h < 640; }

// Header as the real app draws it: chevron + Back, bold title, an optional
// caption action on the right margin, then the one rule.
function header(ctx, env, title, action) {
  var y = compact(env) ? GAP : PAD;
  ctx.setColor(INK);
  ctx.setFont(FONT.back);
  ctx.fillText('‹  Back', PAD, y);
  var bw = ctx.measureText('‹  Back').width;
  ctx.setFont(FONT.title, 'bold');
  ctx.fillText(title, PAD + bw + PAD, y - 2);
  if (action) {
    ctx.setFont(FONT.small);
    var aw = ctx.measureText(action).width;
    ctx.fillText(action, env.w - PAD - aw, y + 2);
  }
  y += FONT.title + (compact(env) ? GAP : 14);
  ctx.fillRect(PAD, y, env.w - PAD * 2, RULE);
  return y + RULE;
}

// Caps label with tracking (sectionLabel without the env lookups).
function caps(ctx, text, x, y, color) {
  ctx.setColor(color || INK);
  ctx.setFont(FONT.label, 'bold');
  var s = String(text).toUpperCase();
  for (var i = 0; i < s.length; i++) { ctx.fillText(s[i], x, y); x += ctx.measureText(s[i]).width + 1.5; }
  return x;
}

function section(ctx, env, text, y, right) {
  caps(ctx, text, PAD, y);
  if (right) {
    ctx.setFont(FONT.small);
    ctx.fillText(right, env.w - PAD - ctx.measureText(right).width, y);
  }
  return y + FONT.label + GAP + 4;
}

// Thin separator for rows (decorative weight; the header keeps the RULE).
function hair(ctx, x, y, w) { ctx.setColor(INK); ctx.fillRect(x, y, w, 2); }

// Wrapped paragraph; returns y below. maxLines cuts with an ellipsis.
function para(ctx, text, x, y, w, size, bold, lead, maxLines) {
  ctx.setColor(INK);
  ctx.setFont(size, bold ? 'bold' : null);
  var lines = wrapText(ctx, text, w);
  if (maxLines && lines.length > maxLines) {
    lines = lines.slice(0, maxLines);
    lines[maxLines - 1] = truncateText(ctx, lines[maxLines - 1] + ' …', w);
  }
  for (var i = 0; i < lines.length; i++) { ctx.fillText(lines[i], x, y); y += size + (lead || 6); }
  return y;
}

// Round-4 button: 2px edge, or a black fill with a bold white label.
function button(ctx, label, x, y, w, h, filled) {
  ctx.setColor(INK);
  if (filled) ctx.fillRect(x, y, w, h);
  else { ctx.setLineWidth(2); ctx.strokeRect(x, y, w, h); ctx.setLineWidth(1); }
  ctx.setColor(filled ? PAPER : INK);
  ctx.setFont(FONT.body, filled ? 'bold' : null);
  var tw = ctx.measureText(label).width;
  ctx.fillText(label, x + (w - tw) / 2, midTextY(ctx, y, h));
  ctx.setColor(INK);
}

// Small app mark: the app's initial in a 2px square (stands in for the
// launcher icon appIconLuma will supply).
function mark(ctx, ch, x, y, s) {
  ctx.setColor(INK);
  ctx.setLineWidth(2); ctx.strokeRect(x, y, s, s); ctx.setLineWidth(1);
  ctx.setFont(Math.round(s * 0.55), 'bold');
  var tw = ctx.measureText(ch).width;
  ctx.fillText(ch, x + (s - tw) / 2, midTextY(ctx, y, s));
}

module.exports = { INK: INK, PAPER: PAPER, compact: compact, header: header,
  caps: caps, section: section, hair: hair, para: para, button: button, mark: mark };
