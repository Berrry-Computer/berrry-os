// Chord progressions for jamming with friends (guitar + keys).
// Tap a progression to expand notes; tap again to collapse.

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
  var expandedExtra = expandedGap + smallH + lineGap + bodyH + insetY;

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

      // Row background (subtle outline)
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

      // Expanded notes
      if (expanded) {
        var detailY = cursorY + rows.collapsedH + rows.expandedGap;
        ctx.setFont(FONT.small);
        ctx.fillText(truncateText(ctx, p.notes, w - PAD * 2), PAD + 4, detailY);
        // Full chord line if it was truncated
        ctx.setFont(FONT.body);
        ctx.fillText(truncateText(ctx, chordStr, w - PAD * 2),
                     PAD + 4, detailY + rows.smallH + rows.lineGap);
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
