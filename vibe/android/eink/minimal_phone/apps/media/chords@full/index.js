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

var ROW_H = 64;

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
    y += 22;

    // Scrollable list region
    var listY = y;
    var listH = h - listY - PAD;

    ctx.clip(0, listY, w, listH);

    // Compute layout with expanded rows taller
    var cursorY = listY - (s.scrollY || 0);
    for (var i = 0; i < PROGS.length; i++) {
      var p = PROGS[i];
      var expanded = (s.expanded === i);
      var rowH = expanded ? ROW_H + 56 : ROW_H;

      // Row background (subtle outline)
      ctx.setLineWidth(RULE);
      ctx.drawLine(PAD, cursorY + rowH - 1, w - PAD, cursorY + rowH - 1);

      // Key badge box on left
      var badgeW = 56, badgeH = 40;
      var bx = PAD, by = cursorY + 12;
      ctx.setLineWidth(RULE);
      ctx.strokeRect(bx, by, badgeW, badgeH);
      ctx.setFont(FONT.title);
      var km = ctx.measureText(p.key);
      ctx.fillText(p.key, bx + (badgeW - km.width) / 2,
                   by + (badgeH - FONT.title) / 2);

      // Name + chords
      var tx = bx + badgeW + GAP + 4;
      ctx.setFont(FONT.body);
      ctx.fillText(p.name, tx, cursorY + 12);

      ctx.setFont(FONT.small);
      var chordStr = p.chords.join('  -  ');
      ctx.fillText(truncateText(ctx, chordStr, w - tx - PAD),
                   tx, cursorY + 36);

      // Expanded notes
      if (expanded) {
        ctx.setFont(FONT.small);
        ctx.fillText(p.notes, PAD + 4, cursorY + ROW_H + 4);
        // Full chord line if it was truncated
        ctx.setFont(FONT.body);
        ctx.fillText(chordStr, PAD + 4, cursorY + ROW_H + 26);
      }

      env.hitZone(0, cursorY, w, rowH, 'row_' + i);
      cursorY += rowH;
    }

    ctx.unclip();

    // Scroll via swipe / arrow keys
    var totalH = cursorY - (listY - (s.scrollY || 0));
    var maxScroll = Math.max(0, totalH - listH);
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
