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

function cellMarkH() { return FONT.small + 2; }
function cellNameH() { return FONT.small + 4; }
function cellKeysH() { return FONT.small + 4; }
function cellH() {
  return cellMarkH() + DIAG_GRID_H + cellNameH() + cellKeysH();
}

// Draw one chord: name, guitar fret diagram, keys notes. Box top-left (x,y).
function drawChordCell(ctx, name, x, y) {
  var shape = SHAPES[name];
  var markH = cellMarkH();
  var gridY = y + markH;
  var gridH = DIAG_GRID_H;
  var dw = DIAG_W;
  var strings = 6, frets = 4;
  var colW = dw / (strings - 1);
  var rowH = gridH / frets;

  ctx.setColor('#000000');

  // Strings (vertical)
  ctx.setLineWidth(1);
  for (var s = 0; s < strings; s++) {
    var sx = x + s * colW;
    ctx.drawLine(sx, gridY, sx, gridY + gridH);
  }
  // Nut (thick) + frets
  ctx.setLineWidth(RULE + 1);
  ctx.drawLine(x, gridY, x + dw, gridY);
  ctx.setLineWidth(1);
  for (var f = 1; f <= frets; f++) {
    var fy = gridY + f * rowH;
    ctx.drawLine(x, fy, x + dw, fy);
  }

  // x / o markers above nut + finger dots
  ctx.setFont(FONT.small);
  var dotR = Math.min(colW, rowH) * 0.32;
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

  // Chord name (centered) + keys notes line below
  var ny = gridY + gridH + 2;
  ctx.setFont(FONT.small);
  var lm = ctx.measureText(name);
  ctx.fillText(name, x + (dw - lm.width) / 2, ny);

  var keys = KEYS[name] || '';
  if (keys) {
    var maxW = dw + CELL_GAP - 2;
    var kt = truncateText(ctx, keys, maxW);
    var kw = ctx.measureText(kt).width;
    ctx.fillText(kt, x + (dw - kw) / 2, ny + cellNameH());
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

function layoutRows(ctx, env) {
  var bodyH = measureFont(ctx, FONT.body, 'Easy Starter');
  var smallH = measureFont(ctx, FONT.small, 'G - D - Em - C');
  var titleH = measureFont(ctx, FONT.title, 'Am');
  var insetY = Math.max(12, Math.round(GAP * 2));
  var lineGap = Math.max(8, Math.round(GAP * 1.25));
  var expandedGap = Math.max(12, Math.round(GAP * 1.5));
  var badgeH = Math.max(uiTouchSize(env, 48, { min: 48, max: 72 }), titleH + 16);
  var badgeW = Math.max(uiTouchSize(env, 60, { min: 60, max: 88 }), ctx.measureText('Am').width + 24);
  var collapsedH = Math.max(badgeH + insetY * 2, bodyH + smallH + lineGap + insetY * 2);
  // expanded: notes line + a row of chord diagrams
  var expandedExtra = expandedGap + smallH + lineGap + cellH() + insetY;

  return {
    bodyH: bodyH,
    smallH: smallH,
    titleH: titleH,
    insetY: insetY,
    lineGap: lineGap,
    expandedGap: expandedGap,
    badgeW: badgeW,
    badgeH: badgeH,
    collapsedH: collapsedH,
    expandedExtra: expandedExtra
  };
}

module.exports = {
  name: 'app.chords',
  params: {},

  init: function(env) {
    initState(env, { expanded: -1, scrollY: 0 });
  },

  render: function(ctx, env) {
    if (handleBack(env)) return;
    var w = env.w, h = env.h, s = env.state;

    // Handle taps on rows
    if (env.input.hit && env.input.hit.indexOf('row_') === 0) {
      var idx = parseInt(env.input.hit.slice(4));
      s.expanded = (s.expanded === idx) ? -1 : idx;
    }

    ctx.clear('#FFFFFF');
    ctx.setColor('#000000');
    var y = drawHeader(ctx, env, 'Chords for Jamming');
    y += GAP;

    // Subtitle
    ctx.setFont(FONT.small);
    centerText(ctx, 'guitar + keys  -  tap to expand', y, w);
    var subtitleM = ctx.measureText('guitar + keys');
    y += Math.max(FONT.small, subtitleM.height || 0) + GAP * 2;

    // Scrollable list region
    var listY = y;
    var listH = h - listY - PAD;
    var rows = layoutRows(ctx, env);

    ctx.clip(0, listY, w, listH);

    // Compute layout with expanded rows taller
    var cursorY = listY - (s.scrollY || 0);
    for (var i = 0; i < PROGS.length; i++) {
      var p = PROGS[i];
      var expanded = (s.expanded === i);
      var rowH = rows.collapsedH + (expanded ? rows.expandedExtra : 0);

      // Row separator
      ctx.setColor('#000000');
      ctx.setLineWidth(RULE);
      ctx.drawLine(PAD, cursorY + rowH - 1, w - PAD, cursorY + rowH - 1);

      // Key badge box on left
      var badgeW = rows.badgeW, badgeH = rows.badgeH;
      var bx = PAD, by = cursorY + rows.insetY;
      ctx.setLineWidth(RULE);
      ctx.strokeRect(bx, by, badgeW, badgeH);
      ctx.setFont(FONT.title);
      var km = ctx.measureText(p.key);
      ctx.fillText(p.key, bx + (badgeW - km.width) / 2,
                   by + (badgeH - rows.titleH) / 2);

      // Name + chords
      var tx = bx + badgeW + GAP + 4;
      var textY = cursorY + rows.insetY;
      ctx.setFont(FONT.body);
      ctx.fillText(p.name, tx, textY);

      ctx.setFont(FONT.small);
      var chordStr = p.chords.join('  -  ');
      ctx.fillText(truncateText(ctx, chordStr, w - tx - PAD),
                   tx, textY + rows.bodyH + rows.lineGap);

      // Expanded: notes line + guitar/keys fingerings
      if (expanded) {
        var detailY = cursorY + rows.collapsedH + rows.expandedGap;
        ctx.setFont(FONT.small);
        ctx.setColor('#000000');
        ctx.fillText(truncateText(ctx, p.notes, w - PAD * 2), PAD + 4, detailY);

        var uniq = uniqueChords(p.chords);
        var cellW = DIAG_W + CELL_GAP;
        var totalW = uniq.length * DIAG_W + (uniq.length - 1) * CELL_GAP;
        var startX = PAD + Math.max(0, (w - PAD * 2 - totalW) / 2);
        var cellTop = detailY + rows.smallH + rows.lineGap;
        for (var c = 0; c < uniq.length; c++) {
          drawChordCell(ctx, uniq[c], startX + c * cellW, cellTop);
        }
      }

      env.hitZone(0, cursorY, w, rowH, 'row_' + i);
      cursorY += rowH;
    }

    ctx.unclip();

    // Scroll via swipe / arrow keys
    var totalH = cursorY - (listY - (s.scrollY || 0));
    var maxScroll = Math.max(0, totalH - listH);
    if ((s.scrollY || 0) > maxScroll) s.scrollY = maxScroll;
    if (env.input.swipe && env.input.swipe.active) {
      if (env.input.swipe.dir === 'up')   s.scrollY = Math.min(maxScroll, (s.scrollY || 0) + 80);
      if (env.input.swipe.dir === 'down') s.scrollY = Math.max(0, (s.scrollY || 0) - 80);
    }
    if (env.input.key === 'ArrowDown') s.scrollY = Math.min(maxScroll, (s.scrollY || 0) + 40);
    if (env.input.key === 'ArrowUp')   s.scrollY = Math.max(0, (s.scrollY || 0) - 40);
  },

  destroy: function(env) {
    env.cancelTimers();
  }
};
