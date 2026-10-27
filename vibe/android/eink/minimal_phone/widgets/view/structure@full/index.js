// view.structure@full — project-structure diagrams sized for 600x800 e-ink.

var TOP = 34;
var CAP_H = 96;

function text(ctx, s, x, y, size, bold) {
  ctx.setColor('#000000');
  ctx.setFont(size || FONT.small, bold ? 'bold' : undefined);
  ctx.fillText(s, x, y);
}

function rule(ctx, x, y, w) {
  ctx.setColor('#000000');
  ctx.fillRect(x, y, w, RULE);
}

function box(ctx, label, x, y, w, h, size) {
  ctx.setColor('#FFFFFF');
  ctx.fillRect(x, y, w, h);
  ctx.setColor('#000000');
  ctx.setLineWidth(RULE);
  ctx.strokeRect(x, y, w, h);
  ctx.setFont(size || FONT.small);
  var lines = String(label || '').split('\n');
  var lh = (size || FONT.small) + 3;
  var ty = y + Math.floor((h - lines.length * lh) / 2);
  for (var i = 0; i < lines.length; i++) {
    var m = ctx.measureText(lines[i]);
    ctx.fillText(lines[i], x + Math.floor((w - m.width) / 2), ty + i * lh);
  }
}

function arrow(ctx, x1, y1, x2, y2) {
  ctx.setColor('#000000');
  ctx.setLineWidth(2);
  ctx.drawLine(x1, y1, x2, y2);
  var dx = x2 - x1, dy = y2 - y1, len = Math.sqrt(dx * dx + dy * dy) || 1;
  var ux = dx / len, uy = dy / len, sz = 8;
  var bx = x2 - ux * sz, by = y2 - uy * sz, px = -uy, py = ux;
  ctx.fillPolygon([x2, y2, bx + px * 4, by + py * 4, bx - px * 4, by - py * 4]);
}

// Caption band height comes from the measured caption lines (FONT.small is
// DPI-scaled by the host). A fixed 96px clipped the second line on the A142.
function caption(ctx, textValue, W, H) {
  ctx.setFont(FONT.small);
  var lines = wrapText(ctx, textValue || '', W - PAD * 2).slice(0, 4);
  var lh = ctx.measureText('Mg').height + 3;
  var capH = Math.max(CAP_H, RULE + GAP * 2 + lines.length * lh);
  var y = H - capH;
  rule(ctx, PAD, y, W - PAD * 2);
  for (var i = 0; i < lines.length; i++) {
    text(ctx, lines[i], PAD, y + RULE + GAP + i * lh, FONT.small);
  }
}

function drawFolderTree(ctx, W, rows) {
  var y = TOP;
  ctx.setFont(FONT.small);
  // These were fixed pixel counts tuned for 600x800. At the Kindle's 1.875
  // scale the rows overlapped and the connector stub sat above the glyphs
  // instead of beside them, so it read as an overline.
  var rowM = ctx.measureText('Mg');
  var lh = rowM.height + GAP;
  var indent = Math.round(rowM.height * 1.4);
  var noteX = PAD;
  for (var i = 0; i < rows.length; i++) {
    var nameW = ctx.measureText(rows[i].name).width + rows[i].depth * indent;
    if (PAD + nameW > noteX) noteX = PAD + nameW;
  }
  noteX = Math.min(noteX + GAP * 2, W - PAD);

  for (var j = 0; j < rows.length; j++) {
    var r = rows[j];
    var x = PAD + r.depth * indent;
    if (r.depth > 0) {
      ctx.setLineWidth(Math.max(2, Math.round(indent / 12)));
      var cy = y + Math.floor(rowM.height / 2);
      ctx.drawLine(x - Math.round(indent * 0.64), cy, x - Math.round(indent * 0.21), cy);
      ctx.setLineWidth(1);
    }
    text(ctx, r.name, x, y, FONT.small);
    if (r.note) text(ctx, r.note, noteX, y, FONT.small);
    y += lh;
  }
}

function drawRepo(ctx, W) {
  drawFolderTree(ctx, W, [
    { depth: 0, name: 'berry-os', note: 'repo root' },
    { depth: 1, name: 'CLAUDE.md', note: 'agent guide' },
    { depth: 1, name: 'app/', note: 'native shell' },
    { depth: 2, name: 'jni/', note: 'Android host + JNI bridge' },
    { depth: 2, name: 'testbed/', note: 'offscreen QA' },
    { depth: 1, name: 'vibe/', note: 'runtime files' },
    { depth: 2, name: 'minimal_phone/', note: 'widgets' },
    { depth: 1, name: 'docs/', note: 'design + ops' },
    { depth: 1, name: 'scripts/', note: 'build + bridge' }
  ]);
}

function drawWidgets(ctx, W) {
  drawFolderTree(ctx, W, [
    { depth: 0, name: 'minimal_phone/', note: 'platform tree' },
    { depth: 1, name: 'apps/', note: 'nav screens' },
    { depth: 2, name: 'system/', note: 'home terminal settings' },
    { depth: 2, name: 'productivity/', note: 'todo notes calendar' },
    { depth: 2, name: 'media/', note: 'camera music gallery' },
    { depth: 2, name: 'internet/', note: 'browser map weather' },
    { depth: 2, name: 'tools/', note: 'files diagrams utils' },
    { depth: 1, name: 'widgets/', note: 'embeddable views' },
    { depth: 1, name: 'controls/', note: 'interactive parts' },
    { depth: 1, name: 'lib/', note: 'stdlib modules' },
    { depth: 1, name: 'services/', note: 'background JS' }
  ]);
}

function drawFlow(ctx, W, y, labels) {
  var boxW = 150, boxH = 38, gap = 22;
  var x = Math.floor((W - boxW) / 2);
  for (var i = 0; i < labels.length; i++) {
    var yy = y + i * (boxH + gap);
    box(ctx, labels[i], x, yy, boxW, boxH);
    if (i < labels.length - 1) arrow(ctx, x + boxW / 2, yy + boxH, x + boxW / 2, yy + boxH + gap);
  }
}

function drawRuntime(ctx, W) {
  var laneW = Math.floor((W - PAD * 2 - GAP * 3) / 4);
  var x0 = PAD;
  var xs = [x0, x0 + laneW + GAP, x0 + (laneW + GAP) * 2, x0 + (laneW + GAP) * 3];
  var labels = ['Native C', 'Widget map', 'QuickJS engine', 'JS widget'];
  for (var i = 0; i < labels.length; i++) drawLaneHeader(ctx, xs[i], TOP, laneW, labels[i]);

  var y1 = 92, y2 = 150, y3 = 208, y4 = 266, y5 = 324;
  laneBox(ctx, 'scan tree', xs[0], y1, laneW);
  laneBox(ctx, 'spec -> file', xs[1], y1, laneW);
  laneBox(ctx, 'load module', xs[2], y2, laneW);
  laneBox(ctx, 'init(env)', xs[3], y2, laneW);
  laneBox(ctx, 'input tick', xs[0], y3, laneW);
  laneBox(ctx, 'render call', xs[2], y3, laneW);
  laneBox(ctx, 'render(ctx)', xs[3], y3, laneW);
  laneBox(ctx, 'ctx calls', xs[2], y4, laneW);
  laneBox(ctx, 'pixels', xs[0], y4, laneW);
  laneBox(ctx, 'present', xs[0], y5, laneW);

  arrow(ctx, xs[0] + laneW, y1 + 18, xs[1], y1 + 18);
  arrow(ctx, xs[1] + laneW, y1 + 28, xs[2], y2 + 18);
  arrow(ctx, xs[2] + laneW, y2 + 18, xs[3], y2 + 18);
  arrow(ctx, xs[0] + laneW, y3 + 18, xs[2], y3 + 18);
  arrow(ctx, xs[2] + laneW, y3 + 18, xs[3], y3 + 18);
  arrow(ctx, xs[3], y3 + 30, xs[2] + laneW, y4 + 18);
  arrow(ctx, xs[2], y4 + 18, xs[0] + laneW, y4 + 18);
  arrow(ctx, xs[0] + laneW / 2, y4 + 36, xs[0] + laneW / 2, y5);
}

function drawLaneHeader(ctx, x, y, w, label) {
  ctx.setColor('#000000');
  ctx.setLineWidth(RULE);
  ctx.strokeRect(x, y, w, 30);
  text(ctx, label, x + GAP, y + 7, FONT.small, true);
}

function laneBox(ctx, label, x, y, w) {
  box(ctx, label, x, y, w, 36, FONT.small);
}

function drawComposition(ctx, W) {
  var laneW = Math.floor((W - PAD * 2 - GAP * 2) / 3);
  var x1 = PAD, x2 = x1 + laneW + GAP, x3 = x2 + laneW + GAP;
  drawLaneHeader(ctx, x1, TOP, laneW, 'Launcher');
  drawLaneHeader(ctx, x2, TOP, laneW, 'Terminal');
  drawLaneHeader(ctx, x3, TOP, laneW, 'Modal');
  laneBox(ctx, 'home', x1, 96, laneW);
  laneBox(ctx, 'dashboard', x1, 152, laneW);
  laneBox(ctx, 'full app', x1, 208, laneW);
  laneBox(ctx, 'terminal', x2, 96, laneW);
  laneBox(ctx, 'inline scan', x2, 152, laneW);
  laneBox(ctx, 'host', x3, 152, laneW);
  laneBox(ctx, 'child view', x3, 208, laneW);
  arrow(ctx, x1 + laneW / 2, 132, x1 + laneW / 2, 152);
  arrow(ctx, x1 + laneW / 2, 188, x1 + laneW / 2, 208);
  arrow(ctx, x2 + laneW / 2, 132, x2 + laneW / 2, 152);
  arrow(ctx, x2 + laneW, 170, x3, 170);
  arrow(ctx, x3 + laneW / 2, 188, x3 + laneW / 2, 208);
}

function drawState(ctx, W) {
  var x = PAD, y = TOP, rowH = 52;
  var col = [x, x + 124, x + 286, x + 420];
  var widths = [124, 162, 134, W - PAD - (x + 420)];
  var heads = ['API', 'scope', 'survives', 'use'];
  var rows = [
    ['state', 'widget inst', 'disk', 'prefs data'],
    ['cache', 'widget', 'process', 'live handles'],
    ['shared', 'all widgets', 'process', 'handoff'],
    ['scratch', 'widget', 'frame', 'press UI'],
    ['fs', 'vibe/data', 'file', 'summaries']
  ];
  ctx.setFont(FONT.small);
  for (var h = 0; h < heads.length; h++) {
    ctx.setColor('#000000');
    ctx.strokeRect(col[h], y, widths[h], 34);
    text(ctx, heads[h], col[h] + 5, y + 8, FONT.small, true);
  }
  y += 34;
  for (var r = 0; r < rows.length; r++) {
    for (var c = 0; c < heads.length; c++) {
      ctx.setColor('#000000');
      ctx.strokeRect(col[c], y, widths[c], rowH);
      var wrapped = wrapText(ctx, rows[r][c], widths[c] - 10);
      for (var l = 0; l < wrapped.length && l < 2; l++) {
        text(ctx, wrapped[l], col[c] + 5, y + 8 + l * 18, FONT.small);
      }
    }
    y += rowH;
  }
}

function drawDev(ctx, W) {
  var laneW = Math.floor((W - PAD * 2 - GAP) / 2);
  var x1 = PAD, x2 = x1 + laneW + GAP;
  drawLaneHeader(ctx, x1, TOP, laneW, 'JS widget');
  drawLaneHeader(ctx, x2, TOP, laneW, 'Native C');
  var js = ['edit JS', 'hot reload', 'render', 'PNG QA'];
  var nat = ['edit C', 'NDK build', 'push so', 'testbed'];
  for (var i = 0; i < js.length; i++) {
    var y = 90 + i * 58;
    laneBox(ctx, js[i], x1 + 28, y, laneW - 56);
    laneBox(ctx, nat[i], x2 + 28, y, laneW - 56);
    if (i < js.length - 1) {
      arrow(ctx, x1 + laneW / 2, y + 36, x1 + laneW / 2, y + 58);
      arrow(ctx, x2 + laneW / 2, y + 36, x2 + laneW / 2, y + 58);
    }
  }
}

module.exports = {
  name: 'view.structure',
  params: {},

  render: function(ctx, env) {
    var kind = env.params && env.params.kind;
    var textValue = env.params && env.params.text;
    ctx.clear('#FFFFFF');
    if (kind === 'widgets') drawWidgets(ctx, env.w);
    else if (kind === 'runtime') drawRuntime(ctx, env.w);
    else if (kind === 'composition') drawComposition(ctx, env.w);
    else if (kind === 'state') drawState(ctx, env.w);
    else if (kind === 'dev') drawDev(ctx, env.w);
    else drawRepo(ctx, env.w);
    caption(ctx, textValue, env.w, env.h);
  }
};
