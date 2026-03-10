export default {
  name: 'app.music',
  params: {},

  init(env) {
    initState(env, {
      playing: false,
      trackIndex: 0,
      progress: 0,
      scrollY: 0
    });
  },

  render(ctx, env) {
    var W = env.w;
    var H = env.h;
    var s = env.state;

    var tracks = [
      { title: 'Midnight Drive', artist: 'Neon Waves' },
      { title: 'Paper Boats', artist: 'Still Morning' },
      { title: 'Concrete Garden', artist: 'The Low Hum' },
      { title: 'Glass Horizon', artist: 'Faded Signal' },
      { title: 'Old Frequencies', artist: 'Tape Echo' },
      { title: 'Quiet Thunder', artist: 'Dusk Pattern' }
    ];

    if (handleBack(env)) return;

    // Input: transport controls
    if (env.input.hit === 'playpause' || env.input.key === 'Enter' || env.input.key === ' ') {
      s.playing = !s.playing;
      if (s.playing) env.timer(1000);
      else env.cancelTimers();
    } else if (env.input.hit === 'prev' || env.input.key === 'ArrowLeft') {
      s.trackIndex = (s.trackIndex - 1 + tracks.length) % tracks.length;
      s.progress = 0;
    } else if (env.input.hit === 'next' || env.input.key === 'ArrowRight') {
      s.trackIndex = (s.trackIndex + 1) % tracks.length;
      s.progress = 0;
    }

    // Track selection from list
    for (var t = 0; t < tracks.length; t++) {
      if (env.input.hit === 'track_' + t) {
        s.trackIndex = t;
        s.progress = 0;
      }
    }

    // Advance progress
    if (s.playing) {
      s.progress += 1;
      if (s.progress >= 240) {
        s.trackIndex = (s.trackIndex + 1) % tracks.length;
        s.progress = 0;
      }
      env.timer(1000);
    }

    var cur = tracks[s.trackIndex];
    var totalSec = 240;

    ctx.clear('#FFFFFF');
    ctx.setColor('#000000');

    var y = drawHeader(ctx, env, 'MUSIC');
    y += GAP;

    // Album art placeholder
    var artSize = 200;
    var artX = Math.floor((W - artSize) / 2);
    ctx.strokeRect(artX, y, artSize, artSize);
    ctx.strokeRect(artX + 1, y + 1, artSize - 2, artSize - 2);

    // Music note inside
    var noteCx = artX + Math.floor(artSize / 2);
    var noteCy = y + Math.floor(artSize / 2);
    // Note head
    ctx.fillCircle(noteCx - 15, noteCy + 20, 12);
    ctx.fillCircle(noteCx + 15, noteCy + 10, 12);
    // Stems
    ctx.fillRect(noteCx - 15 + 11, noteCy - 30, 3, 50);
    ctx.fillRect(noteCx + 15 + 11, noteCy - 40, 3, 50);
    // Beam
    ctx.fillRect(noteCx - 15 + 11, noteCy - 30, 30 + 3, 4);

    y += artSize + GAP * 2;

    // Song title
    ctx.setFont(FONT.title);
    centerText(ctx, cur.title, y, W);
    var tm = ctx.measureText(cur.title);
    y += tm.height + GAP;

    // Artist
    ctx.setFont(FONT.body);
    centerText(ctx, cur.artist, y, W);
    var am = ctx.measureText(cur.artist);
    y += am.height + GAP * 2;

    // Progress bar
    var barX = PAD * 2;
    var barW = W - PAD * 4;
    var barH = 6;
    ctx.strokeRect(barX, y, barW, barH);
    var fill = Math.floor(barW * s.progress / totalSec);
    if (fill > 0) ctx.fillRect(barX, y, fill, barH);
    y += barH + GAP;

    // Time labels
    ctx.setFont(FONT.small);
    var elMin = Math.floor(s.progress / 60);
    var elSec = s.progress % 60;
    var elapsed = pad2(elMin) + ':' + pad2(elSec);
    var totMin = Math.floor(totalSec / 60);
    var totSec = totalSec % 60;
    var total = pad2(totMin) + ':' + pad2(totSec);
    ctx.fillText(elapsed, barX, y);
    rightText(ctx, total, y, W - PAD * 2);
    var tlm = ctx.measureText(elapsed);
    y += tlm.height + GAP * 2;

    // Transport controls
    var btnW = 80;
    var btnH = 44;
    var spacing = 20;
    var totalBtnW = btnW * 3 + spacing * 2;
    var btnX = Math.floor((W - totalBtnW) / 2);

    ctx.setFont(FONT.body);
    drawButton(ctx, env, '|<<', btnX, y, btnW, btnH, 'prev', {});
    var playLabel = s.playing ? '||' : '>';
    drawButton(ctx, env, playLabel, btnX + btnW + spacing, y, btnW, btnH, 'playpause', { filled: true });
    drawButton(ctx, env, '>>|', btnX + (btnW + spacing) * 2, y, btnW, btnH, 'next', {});
    y += btnH + GAP * 2;

    // Separator
    ctx.fillRect(PAD, y, W - PAD * 2, RULE);
    y += RULE + GAP * 2;

    // Track list
    ctx.setFont(FONT.label);
    ctx.fillText('TRACKLIST', PAD, y);
    var lm = ctx.measureText('TRACKLIST');
    y += lm.height + GAP;

    ctx.clip(0, y, W, H - y);
    ctx.setFont(FONT.body);
    var rowM = ctx.measureText('Mg');
    var rowH = rowM.height + GAP * 2;

    for (var i = 0; i < tracks.length; i++) {
      if (y > H) break;
      env.hitZone(PAD, y, W - PAD * 2, rowH, 'track_' + i);

      var prefix = (i === s.trackIndex) ? '> ' : '  ';
      var label = prefix + tracks[i].title;
      ctx.setFont(FONT.body);
      ctx.fillText(label, PAD, y + GAP);
      ctx.setFont(FONT.small);
      rightText(ctx, tracks[i].artist, y + GAP, W);

      ctx.fillRect(PAD, y + rowH - 1, W - PAD * 2, 1);
      y += rowH;
    }
    ctx.unclip();
  },

  icon(ctx, env) {
    var w = env.w, h = env.h;
    var cx = Math.floor(w / 2);
    var cy = Math.floor(h / 2) + 4;
    // Note head
    ctx.fillCircle(cx - 2, cy + 6, 6);
    // Stem
    ctx.fillRect(cx + 3, cy - 12, 2, 18);
    // Flag
    ctx.fillRect(cx + 3, cy - 12, 8, 3);
    ctx.fillRect(cx + 9, cy - 12, 2, 7);
  },

  destroy(env) {
    env.cancelTimers();
  }
};

