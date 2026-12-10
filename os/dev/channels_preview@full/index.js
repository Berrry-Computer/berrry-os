// Mockups for the proposed merged Music + Radio app: the Radio app's RX-86
// faceplate grown four bands (NET, ARCHIVE, AUDIUS, TAPE). One screen is
// both the guide and the player: band keys, a dial, search + TUNE IN, the
// display, cassette keys and the preset memory. Static pictures for the
// design deck vibe/data/ui/channels/pages.json; nothing here plays.
//
// params.view: archive | tape | add | sheet

var BANDS = ['NET', 'ARCHIVE', 'AUDIUS', 'TAPE'];

var VIEWS = {
  archive: {
    band: 'ARCHIVE', badge: 'ARC/ST', needle: 0.12, search: 'Search ARCHIVE...',
    display: { name: '21  The Vault', line: 'Brown-Eyed Women · Kiel Auditorium, 1979',
               chip: '47 YEARS AGO TONIGHT', right: 'Vinyl · 03:12/06:22' },
    list: { label: 'PRESET MEMORY', right: '6 CHANNELS', rows: [
      { n: '21', name: 'The Vault', meta: 'Dead · 1979-12-09', on: true },
      { n: '22', name: 'Live Wire', meta: 'Railroad Earth · 2005' },
      { n: '23', name: 'Netlabels', meta: 'ambient · CC BY' },
      { n: '24', name: 'Crate Digger', meta: 'public domain' },
      { n: '25', name: 'Bach Hall', meta: 'fugues all day' }
    ] }
  },
  tape: {
    band: 'TAPE', badge: 'TAPE', needle: 0.05, search: 'Search your tapes...', reels: true,
    display: { name: '61  Road trip', line: 'Ventura Highway · America', chip: 'SIDE A 3/12', right: 'Cassette · 02:14/03:33' },
    list: { label: 'UP NEXT · SIDE A', right: 'TAP DISPLAY: PRESETS', rows: [
      { n: '04', name: 'Take It Easy', meta: '3:29', on: false },
      { n: '05', name: 'Dreams', meta: '4:14' },
      { n: '06', name: 'Go Your Own Way', meta: '3:38' },
      { n: '07', name: 'Peaceful Easy Feeling', meta: '4:16' },
      { n: '08', name: 'Rhiannon', meta: '4:11' }
    ] }
  },
  add: {
    band: 'AUDIUS', badge: 'AUD/ST', needle: 0.3, search: 'jazz', typing: true, tuneIn: true,
    display: { name: '42  Electronic', line: 'honey · isaak', chip: '#2 TRENDING', right: 'Clean · 01:20/04:26' },
    list: { label: 'TUNE IN · AUDIUS', right: '4 FOUND', rows: [
      { n: '+', name: 'Jazz', meta: 'genre channel' },
      { n: '+', name: 'late night jazz', meta: 'playlist · 41 tracks' },
      { n: '✓', name: 'Jazz Hop Cafe', meta: 'added as 47' },
      { n: '+', name: 'nu jazz radio', meta: 'playlist · 88 tracks' }
    ] }
  }
};
VIEWS.sheet = VIEWS.archive;

// px(env, n) or px(n): a 600x800 design size scaled to this screen.
var _env = null;
function px(a, b) { return b === undefined ? uiPx(_env, a) : uiPx(a, b); }

function screw(ctx, env, cx, cy, r) {
  ctx.setLineWidth(uiLine(env, 2));
  ctx.drawCircle(cx, cy, r);
  var d = Math.floor(r * 0.6);
  ctx.drawLine(cx - d, cy + d, cx + d, cy - d);
  ctx.setLineWidth(1);
}

// Cassette-deck key: thick cap, inner bevel; latched = held down (filled).
function key(ctx, env, x, y, w, h, opts) {
  var bevel = px(env, 5);
  if (opts.latched) { ctx.fillRect(x, y, w, h); ctx.setColor(THEME.bg); }
  else { ctx.setLineWidth(RULE); ctx.strokeRect(x, y, w, h); }
  ctx.setLineWidth(uiLine(env, 1));
  ctx.strokeRect(x + bevel, y + bevel, w - bevel * 2, h - bevel * 2);
  ctx.setLineWidth(1);
  if (opts.icon) {
    var s = Math.floor(h * 0.42);
    drawIcon(ctx, opts.icon, x + Math.floor((w - s) / 2), y + Math.floor((h - s) / 2), s, s);
  } else {
    ctx.setFont(opts.font || FONT.label, 'mono');
    var m = ctx.measureText(opts.label).width;
    ctx.fillText(opts.label, x + Math.floor((w - m) / 2), midTextY(ctx, y, h));
  }
  ctx.setColor(THEME.ink);
}

function caption(ctx, text, x, y, w) {
  ctx.setFont(FONT.label, 'mono');
  var m = ctx.measureText(text).width;
  ctx.fillText(text, x + Math.floor((w - m) / 2), y);
}

function faceplate(ctx, env, v) {
  var W = env.w, H = env.h;
  var bx = px(env, 6), by = uiTouchSize(env, 44) + GAP, bw = W - bx * 2, bh = H - by - px(6);
  ctx.setColor(THEME.ink);
  ctx.setLineWidth(RULE); ctx.strokeRect(bx, by, bw, bh); ctx.setLineWidth(1);
  var sr = px(env, 7), sd = px(env, 18);
  screw(ctx, env, bx + sd, by + sd, sr); screw(ctx, env, bx + bw - sd, by + sd, sr);
  screw(ctx, env, bx + sd, by + bh - sd, sr); screw(ctx, env, bx + bw - sd, by + bh - sd, sr);
  var X = bx + px(14), CW = bw - px(28), y = by + px(12);

  // Header: model plate centred, band badge right.
  ctx.setFont(FONT.title, 'bold');
  var model = 'BERRRY RX-86', mw = ctx.measureText(model).width + px(24), ph = FONT.title + px(14);
  var plx = Math.floor((W - mw) / 2);
  ctx.setLineWidth(px(env, 3)); ctx.strokeRect(plx, y, mw, ph); ctx.setLineWidth(1);
  ctx.fillText(model, plx + px(12), midTextY(ctx, y, ph));
  ctx.setFont(FONT.small, 'mono');
  rightText(ctx, v.badge, midTextY(ctx, y, ph), bx + bw - sd - sr - px(8) + PAD);
  y += ph + px(8);
  ctx.fillRect(X, y, CW, RULE); ctx.fillRect(X, y + px(4), CW, RULE);
  y += px(4) + RULE + px(8);

  // Band keys: latching, one down at a time.
  var bh2 = uiTouchSize(env, 40), cols = layoutX(X, CW).cols(4, px(6));
  for (var b = 0; b < BANDS.length; b++)
    key(ctx, env, cols[b].x, y, cols[b].w, bh2, { label: BANDS[b], latched: BANDS[b] === v.band, font: FONT.small });
  y += bh2 + px(8);

  // Dial: the band's channels as ticks, needle on the playing one.
  var dh = px(34);
  ctx.setLineWidth(RULE); ctx.strokeRect(X, y, CW, dh); ctx.setLineWidth(1);
  ctx.setFont(FONT.label, 'mono');
  var lab = v.band.slice(0, 3), lw = ctx.measureText(lab).width;
  ctx.fillText(lab, X + px(6), midTextY(ctx, y, dh));
  ctx.fillText('CH', X + CW - ctx.measureText('CH').width - px(6), midTextY(ctx, y, dh));
  var sx = X + lw + px(14), sw = CW - lw - px(20) - ctx.measureText('CH').width - px(8);
  for (var t = 0; t <= 40; t++) {
    var tx = sx + Math.round(sw * t / 40), th = t % 5 === 0 ? px(14) : px(7);
    ctx.fillRect(tx, y + dh - px(6) - th, 2, th);
  }
  ctx.fillRect(sx, y + dh - px(6), sw, 2);
  var nx = sx + Math.round(sw * v.needle);
  ctx.fillRect(nx - 2, y + px(4), 4, dh - px(8));
  y += dh + px(8);

  // Search + TUNE IN: finds channels to add to this band.
  var sh = uiTouchSize(env, 44), tw = px(130);
  ctx.setLineWidth(RULE); ctx.strokeRect(X, y, CW - tw - px(10), sh); ctx.setLineWidth(1);
  ctx.setFont(FONT.body);
  ctx.fillText(v.search + (v.typing ? '|' : ''), X + px(12), midTextY(ctx, y, sh));
  key(ctx, env, X + CW - tw, y, tw, sh, { label: 'TUNE IN', latched: !!v.tuneIn, font: FONT.small });
  y += sh + px(8);

  // Display: what is on. Tap it to swap the list for Up next.
  var d = v.display, dsh = FONT.title + FONT.small + FONT.label + px(30);
  ctx.fillRect(X, y, CW, dsh);
  ctx.setColor(THEME.bg);
  ctx.setFont(FONT.title, 'bold');
  ctx.fillText(d.name, X + px(12), y + px(8));
  ctx.setFont(FONT.small);
  ctx.fillText(truncateText(ctx, d.line, CW - px(24) - (v.reels ? px(90) : 0)), X + px(12), y + px(12) + FONT.title);
  var cy = y + px(18) + FONT.title + FONT.small;
  ctx.setFont(FONT.label, 'mono');
  var ct = ' ' + d.chip + ' ', cw = ctx.measureText(ct).width;
  ctx.fillRect(X + px(12), cy - 2, cw, FONT.label + 4);
  ctx.setColor(THEME.ink); ctx.fillText(ct, X + px(12), cy); ctx.setColor(THEME.bg);
  ctx.setFont(FONT.small, 'bold');
  rightText(ctx, d.right, cy - 1, X + CW - px(12) + PAD);
  if (v.reels) {   // the tape turning, in the display's corner
    var r = px(14), rx = X + CW - px(34), ry = y + px(26);
    ctx.fillCircle(rx - px(40), ry, Math.round(r * 0.7)); ctx.fillCircle(rx, ry, r);
    ctx.setColor(THEME.ink);
    ctx.fillCircle(rx - px(40), ry, px(4)); ctx.fillCircle(rx, ry, px(4));
  }
  ctx.setColor(THEME.ink);
  y += dsh + px(8);

  // Transport: DOWN, PLAY/STOP, SKIP, UP.
  var kh = uiTouchSize(env, 46), kc = layoutX(X, CW).cols(4, px(10));
  var ks = [['skip_prev', 'DOWN'], ['stop', 'PLAY/STOP'], ['skip_next', 'SKIP'], ['skip_next', 'UP']];
  ks[3][0] = 'chevron_right'; ks[0][0] = 'chevron_left';
  for (var k = 0; k < 4; k++) {
    key(ctx, env, kc[k].x, y, kc[k].w, kh, { icon: ks[k][0], latched: k === 1 });
    caption(ctx, ks[k][1], kc[k].x, y + kh + px(4), kc[k].w);
  }
  y += kh + FONT.label + px(12);

  // Preset memory (or Up next / search results).
  ctx.fillRect(X, y, CW, RULE); y += RULE + px(6);
  ctx.setFont(FONT.label, 'mono');
  ctx.fillText(v.list.label, X, y);
  rightText(ctx, v.list.right, y, X + CW + PAD);
  y += FONT.label + px(6);
  ctx.fillRect(X, y, CW, RULE); y += RULE + px(4);
  var rowH = uiTouchSize(env, 46), bottom = by + bh - sd - sr - px(4);
  var rows = v.list.rows;
  for (var i = 0; i < rows.length && y + rowH <= bottom; i++) {
    var R = rows[i];
    if (R.on) { ctx.fillRect(X, y, CW, rowH - 2); ctx.setColor(THEME.bg); }
    ctx.setFont(FONT.body, 'mono');
    ctx.fillText(R.n, X + px(10), midTextY(ctx, y, rowH));
    var nw = ctx.measureText('00').width + px(20);
    ctx.setFont(FONT.body, 'bold');
    ctx.fillText((R.on ? '>> ' : '') + R.name, X + nw, midTextY(ctx, y, rowH));
    ctx.setFont(FONT.small);
    rightText(ctx, R.meta, midTextY(ctx, y, rowH), X + CW - px(10) + PAD);
    ctx.setColor(THEME.ink);
    if (!R.on && !(rows[i + 1] && rows[i + 1].on)) ctx.fillRect(X, y + rowH - RULE, CW, RULE);
    y += rowH;
  }
}

// Hold a preset: a sheet with the sound and the channel's actions.
function sheet(ctx, env) {
  faceplate(ctx, env, VIEWS.archive);
  var W = env.w, sh = Math.round(env.h * 0.42), y = env.h - sh;
  ctx.setColor(THEME.bg); ctx.fillRect(0, y, W, sh);
  ctx.setColor(THEME.ink); ctx.fillRect(0, y, W, RULE * 2);
  y += px(env, 14);
  ctx.setFont(FONT.title, 'bold'); ctx.fillText('21  The Vault', PAD, y);
  ctx.setFont(FONT.body); rightText(ctx, 'Close', y + 2, W);
  y += FONT.title + px(env, 14);
  drawCaps(ctx, env, 'SOUND', PAD, y); y += FONT.label + GAP;
  var snd = ['CLEAN', 'TAPE', 'VINYL', 'MP3', 'AM'], cols = layoutX(PAD, W - PAD * 2).cols(5, px(env, 6));
  var kh = uiTouchSize(env, 40);
  for (var i = 0; i < snd.length; i++) key(ctx, env, cols[i].x, y, cols[i].w, kh, { label: snd[i], latched: snd[i] === 'VINYL', font: FONT.small });
  y += kh + GAP * 2;
  var rows = ['Move up', 'Move down', 'Remove channel'], rowH = uiTouchSize(env, 44);
  for (var r = 0; r < rows.length && y + rowH <= env.h; r++) {
    ctx.setFont(FONT.body, r === rows.length - 1 ? 'bold' : undefined);
    ctx.fillText(rows[r], PAD + GAP, midTextY(ctx, y, rowH));
    if (r < rows.length - 1) ctx.fillRect(PAD, y + rowH - RULE, W - PAD * 2, RULE);
    y += rowH;
  }
}

module.exports = {
  name: 'app.channels_preview',
  render: function(ctx, env) {
    _env = env;
    ctx.clear(THEME.bg);
    ctx.setColor(THEME.ink);
    var v = (env.params && env.params.view) || 'archive';
    if (v === 'sheet') sheet(ctx, env);
    else faceplate(ctx, env, VIEWS[v] || VIEWS.archive);
  }
};
