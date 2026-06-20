// Chord progressions for jamming with friends (guitar + keys).
// Tap a progression to expand into real fingerings: guitar fret
// diagrams + the notes to press on keys.

// Guitar shapes, low-E -> high-e. -1 = muted (x), 0 = open, n = fret.
var SHAPES = {
  'G':     [3, 2, 0, 0, 0, 3],
  'D':     [-1, -1, 0, 2, 3, 2],
  'Em':    [0, 2, 2, 0, 0, 0],
  'C':     [-1, 3, 2, 0, 1, 0],
  'E':     [0, 2, 2, 1, 0, 0],
  'A':     [-1, 0, 2, 2, 2, 0],
  'B':     [-1, 2, 4, 4, 4, 2],
  'Em7':   [0, 2, 2, 0, 3, 0],
  'A7':    [-1, 0, 2, 0, 2, 0],
  'D7':    [-1, -1, 0, 2, 1, 2],
  'E7':    [0, 2, 0, 1, 0, 0],
  'Bm':    [-1, 2, 4, 4, 3, 2],
  'Cmaj7': [-1, 3, 2, 0, 0, 0],
  'Dm7':   [-1, -1, 0, 2, 1, 1],
  'G7':    [3, 2, 0, 0, 0, 1],
  'Am':    [-1, 0, 2, 2, 1, 0],
  'F':     [1, 3, 3, 2, 1, 1]
};

// Keys: notes to press, root first.
var KEYS = {
  'G': 'G B D',     'D': 'D F# A',    'Em': 'E G B',     'C': 'C E G',
  'E': 'E G# B',    'A': 'A C# E',    'B': 'B D# F#',    'Em7': 'E G B D',
  'A7': 'A C# E G', 'D7': 'D F# A C', 'E7': 'E G# B D',  'Bm': 'B D F#',
  'Cmaj7': 'C E G B', 'Dm7': 'D F A C', 'G7': 'G B D F', 'Am': 'A C E',
  'F': 'F A C'
};

var DIAG_W = 66;     // fret-grid width
var DIAG_GRID_H = 92;
var CELL_GAP = 10;

// Glanceable-from-a-distance text sizes for the diagrams. These are the
// upper caps (FONT scale tokens, already DPI-scaled natively); fitFont()
// shrinks toward the min only when a label would overflow its box.
var MARK_FS = FONT.body;     // x / o markers above the nut
var NAME_FS = FONT.hero;     // chord name under the grid (42)
var KEYS_FS = FONT.section;  // keys notes line (20)
var KEY_FS  = FONT.jumbo;    // key badge letter (64)

// Largest font in [minFS, maxFS] whose rendered width fits maxW.
function fitFont(ctx, text, maxW, maxFS, minFS) {
  for (var fs = maxFS; fs > minFS; fs -= 2) {
    ctx.setFont(fs);
    if (ctx.measureText(text).width <= maxW) return fs;
  }
  return minFS;
}

function cellMarkH() { return MARK_FS + 4; }
function cellNameH() { return NAME_FS + 6; }
function cellKeysH() { return KEYS_FS + 4; }
function cellH() {
  return cellMarkH() + DIAG_GRID_H + cellNameH() + cellKeysH();
}

// Draw one chord: name, guitar fret diagram, keys notes. Box top-left (x,y).
// dw = fret-grid width, gridH = fret-grid height (both scale to fit).
function drawChordCell(ctx, name, x, y, dw, gridH) {
  var shape = SHAPES[name];
  var markH = cellMarkH();
  var gridY = y + markH;
  if (dw == null) dw = DIAG_W;
  if (gridH == null) gridH = DIAG_GRID_H;
  var strings = 6, frets = 4;
  var colW = dw / (strings - 1);
  var rowH = gridH / frets;

  ctx.setColor('#000000');

  // Strings (vertical)
  ctx.setLineWidth(RULE);
  for (var s = 0; s < strings; s++) {
    var sx = x + s * colW;
    ctx.drawLine(sx, gridY, sx, gridY + gridH);
  }
  // Nut (thick) + frets
  ctx.setLineWidth(RULE + 2);
  ctx.drawLine(x, gridY, x + dw, gridY);
  ctx.setLineWidth(RULE);
  for (var f = 1; f <= frets; f++) {
    var fy = gridY + f * rowH;
    ctx.drawLine(x, fy, x + dw, fy);
  }

  // x / o markers above nut + finger dots
  ctx.setFont(MARK_FS);
  var dotR = Math.min(colW, rowH) * 0.40;
  for (var i = 0; i < strings; i++) {
    var fret = shape ? shape[i] : 0;
    var cx = x + i * colW;
    if (fret < 0) {
      var xm = ctx.measureText('x');
      ctx.fillText('x', cx - xm.width / 2, y);
    } else if (fret === 0) {
      var om = ctx.measureText('o');
      ctx.fillText('o', cx - om.width / 2, y);
    } else if (fret <= frets) {
      ctx.fillCircle(cx, gridY + (fret - 0.5) * rowH, dotR);
    }
  }

  // Chord name (centered) + keys notes line below, each scaled to fill dw.
  var ny = gridY + gridH + 4;
  var nameFS = fitFont(ctx, name, dw, NAME_FS, FONT.title);
  var lm = ctx.measureText(name);
  ctx.fillText(name, x + (dw - lm.width) / 2, ny);

  var keys = KEYS[name] || '';
  if (keys) {
    var keysFS = fitFont(ctx, keys, dw, KEYS_FS, FONT.small);
    var kw = ctx.measureText(keys).width;
    ctx.fillText(keys, x + (dw - kw) / 2, ny + cellNameH());
  }
}

function uniqueChords(chords) {
  var seen = {}, out = [];
  for (var i = 0; i < chords.length; i++) {
    if (!seen[chords[i]]) { seen[chords[i]] = 1; out.push(chords[i]); }
  }
  return out;
}

var PROGS = [
  {
    name: 'Easy Starter',
    key: 'G',
    chords: ['G', 'D', 'Em', 'C'],
    notes: 'I-V-vi-IV. Open chords, anthemic.'
  },
  {
    name: 'Classic Rock',
    key: 'E',
    chords: ['E', 'A', 'B', 'A'],
    notes: 'I-IV-V-IV. Endless loop, big chorus.'
  },
  {
    name: 'Funk Vamp',
    key: 'Em',
    chords: ['Em7', 'A7'],
    notes: 'Dorian. 2 bars each. Great for solos.'
  },
  {
    name: 'Bluesy Jam',
    key: 'A',
    chords: ['A7', 'D7', 'A7', 'E7', 'D7', 'A7'],
    notes: '12-bar. Keys comp, guitar leads.'
  },
  {
    name: 'Singer-Songwriter',
    key: 'D',
    chords: ['D', 'A', 'Bm', 'G'],
    notes: 'Everyone knows it. Capo 0.'
  },
  {
    name: 'Jazzy Turnaround',
    key: 'C',
    chords: ['Cmaj7', 'A7', 'Dm7', 'G7'],
    notes: 'Rhythm changes feel.'
  },
  {
    name: 'Moody Anthem',
    key: 'Am',
    chords: ['Am', 'F', 'C', 'G'],
    notes: 'vi-IV-I-V. Cinematic.'
  }
];

function measureFont(ctx, size, sample) {
  ctx.setFont(size);
  var m = ctx.measureText(sample || 'Ag');
  return Math.max(size, m.height || 0);
}

// Draw one full progression page into the box at (x, y, w) with availH height.
function drawProgPage(ctx, env, p, x, y, w, availH) {
  var bottom = y + availH;

  ctx.setColor('#000000');

  // Key badge: responsive box with the key letter scaled to fill it.
  var badgeW = uiTouchSize(env, 116, { min: 100, max: 148 });
  var badgeH = uiTouchSize(env, 100, { min: 88, max: 128 });
  var bx = x, by = y;
  ctx.setLineWidth(RULE);
  ctx.strokeRect(bx, by, badgeW, badgeH);
  var keyFS = Math.min(fitFont(ctx, p.key, badgeW - 20, KEY_FS, FONT.title),
                       badgeH - 18);
  ctx.setFont(keyFS);
  var keyH = measureFont(ctx, keyFS, p.key);
  var km = ctx.measureText(p.key);
  ctx.fillText(p.key, bx + (badgeW - km.width) / 2, by + (badgeH - keyH) / 2);

  // Right of the badge: name / chord sequence / notes as one block,
  // vertically centered against the badge so the tall key letter is balanced.
  // The notes wrap to as many lines as needed (no truncation).
  var tx = bx + badgeW + PAD;
  var tw = x + w - tx;
  var nameFS = FONT.heading;            // 28 — bigger title
  var nH = measureFont(ctx, nameFS, p.name);
  var cH = measureFont(ctx, FONT.body, 'X');
  var noH = measureFont(ctx, FONT.small, 'X');
  var g = Math.max(6, Math.round(GAP * 0.9));
  ctx.setFont(FONT.small);
  var noteLines = wrapText(ctx, p.notes, tw);
  var notesH = noteLines.length * noH + (noteLines.length - 1) * 2;
  var blockH = nH + g + cH + g + notesH;
  var ty = by + Math.max(0, (badgeH - blockH) / 2);

  ctx.setFont(nameFS);
  ctx.fillText(truncateText(ctx, p.name, tw), tx, ty);
  ty += nH + g;
  ctx.setFont(FONT.body);
  ctx.fillText(truncateText(ctx, p.chords.join('  -  '), tw), tx, ty);
  ty += cH + g;
  ctx.setFont(FONT.small);
  for (var nl = 0; nl < noteLines.length; nl++) {
    ctx.fillText(noteLines[nl], tx, ty);
    ty += noH + 2;
  }

  // The fingerings start below the badge, or below the text if it runs longer.
  var detailY = Math.max(by + badgeH, ty) + Math.max(12, Math.round(GAP * 1.5));

  // Row of guitar/keys fingerings, scaled to fill the remaining space.
  var uniq = uniqueChords(p.chords);
  var n = uniq.length;
  var gap = Math.max(CELL_GAP, GAP);
  // Width: fit n grids across, capped so a 2-chord vamp isn't grotesque.
  var dw = Math.min(170, (w - (n - 1) * gap) / n);
  // Height: fill from cellTop to the bottom, minus the text rows around the grid.
  var cellTop = detailY;
  var chrome = cellMarkH() + cellNameH() + cellKeysH();
  var gridH = Math.max(80, (bottom - cellTop) - chrome);
  var maxGridH = dw * 2.6;             // keep a sane fret aspect ratio
  if (gridH > maxGridH) {
    cellTop += (gridH - maxGridH) / 2; // center the block in the leftover space
    gridH = maxGridH;
  }
  var cellW = dw + gap;
  var totalW = n * dw + (n - 1) * gap;
  var startX = x + Math.max(0, (w - totalW) / 2);
  for (var c = 0; c < n; c++) {
    drawChordCell(ctx, uniq[c], startX + c * cellW, cellTop, dw, gridH);
  }
}

module.exports = {
  name: 'app.chords',
  params: {},

  init: function(env) {
    initState(env, { page: 0 });
  },

  render: function(ctx, env) {
    if (handleBack(env)) return;
    var w = env.w, h = env.h;

    ctx.clear('#FFFFFF');
    ctx.setColor('#000000');
    var y = drawHeader(ctx, env, 'Chords for Jamming');
    y += GAP * 2;

    // One progression per page; the page control is the same compact footer
    // pager the home screen and terminal use, so the body above is free for
    // big diagrams.
    var pagerIndicatorH = uiCompactPagerHeight(env);
    var pagerH = pagerIndicatorH + GAP;
    var areaY = y;
    var areaH = h - areaY - pagerH;

    var res = pageList(ctx, env, {
      items: PROGS.length,
      y: areaY,
      h: areaH,
      rowH: areaH,           // one progression fills the page
      cols: 1,
      stateKey: 'page',
      wrap: false,
      indicator: false,      // draw the matching compact pager ourselves
      renderItem: function(i, ix, iy, cw) {
        drawProgPage(ctx, env, PROGS[i], ix + 4, iy + GAP, cw - 8, areaH - GAP * 2);
      }
    });

    drawPageIndicator(ctx, env, res.page, res.totalPages, PAD,
                      h - GAP - pagerIndicatorH, w - PAD * 2, pagerIndicatorH);
  },

  destroy: function(env) {
    env.cancelTimers();
  }
};
