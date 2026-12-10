// Mockups for the proposed Channels app (Music + Radio merged): the guide,
// the now-playing faceplate, a tape and Add. Static pictures for the design
// deck (vibe/data/ui/channels/pages.json); nothing here plays.
// params.view: 'guide' | 'now' | 'tape' | 'add' | 'filters' | 'bands'

var GUIDE = [
  { sec: 'LIVE ON AIR' },
  { ch: '01', name: 'KEXP Seattle', meta: 'indie · stream', live: true },
  { ch: '02', name: 'Groove Salad', meta: 'ambient · SomaFM', live: true },
  { sec: 'TONIGHT IN HISTORY' },
  { ch: '11', name: 'The Vault', meta: 'Dead · 1979-12-09', on: true },
  { ch: '12', name: 'Live Wire', meta: 'Railroad Earth 2005' },
  { sec: 'ARCHIVE' },
  { ch: '21', name: 'Bach Hall', meta: 'fugues all day' },
  { ch: '23', name: 'Crate Digger', meta: 'public domain' },
  { sec: 'TAPES' },
  { ch: '31', name: 'Road trip', meta: '12 songs', tape: true },
  { ch: '32', name: 'Voice memos', meta: '4 songs', tape: true }
];

// The pager floats its back button over the top-left corner: start below it.
function top(env) { return uiTouchSize(env, 44) + GAP; }

function header(ctx, env, title, right) {
  var y = top(env);
  ctx.setColor(THEME.ink);
  ctx.setFont(FONT.title, 'bold');
  ctx.fillText(title, PAD, y);
  if (right) { ctx.setFont(FONT.body); rightText(ctx, right, y + 2, env.w); }
  ctx.fillRect(PAD, y + FONT.title + GAP, env.w - PAD * 2, RULE);
  return y + FONT.title + GAP * 2 + RULE;
}

function cassette(ctx, env, x, y, w, h) {
  ctx.setLineWidth(uiLine(env, 2));
  ctx.strokeRect(x, y, w, h);
  var r = Math.max(2, Math.floor(h * 0.22));
  ctx.drawCircle(x + Math.floor(w * 0.3), y + Math.floor(h / 2), r);
  ctx.drawCircle(x + Math.floor(w * 0.7), y + Math.floor(h / 2), r);
  ctx.setLineWidth(1);
}

function miniBar(ctx, env, text) {
  var h = uiTouchSize(env, 48), y = env.h - h;
  ctx.fillRect(0, y, env.w, h);
  ctx.setColor(THEME.bg);
  ctx.setFont(FONT.small, 'mono');
  ctx.fillText('CH 11', PAD, midTextY(ctx, y, h));
  var cw = ctx.measureText('CH 11').width + GAP * 2;
  ctx.setFont(FONT.body, 'bold');
  ctx.fillText(truncateText(ctx, text, env.w - PAD * 2 - cw - h), PAD + cw, midTextY(ctx, y, h));
  var s = Math.floor(h * 0.45);
  drawIcon(ctx, 'pause', env.w - PAD - s, y + Math.floor((h - s) / 2), s, s);
  ctx.setColor(THEME.ink);
}

function guide(ctx, env) {
  var y = header(ctx, env, 'Channels', '+ Add');
  var rowH = uiTouchSize(env, 40), secH = FONT.label + GAP * 2;
  var bottom = env.h - uiTouchSize(env, 48) - GAP;
  for (var i = 0; i < GUIDE.length; i++) {
    var g = GUIDE[i];
    if (g.sec) {
      if (y + secH + rowH > bottom) break;
      y += GAP;
      drawCaps(ctx, env, g.sec, PAD, y);
      y += FONT.label + GAP;
      continue;
    }
    if (y + rowH > bottom) break;
    if (g.on) { ctx.fillRect(PAD, y, env.w - PAD * 2, rowH); ctx.setColor(THEME.bg); }
    ctx.setFont(FONT.small, 'mono');
    var mid = midTextY(ctx, y, rowH);
    ctx.fillText(g.ch, PAD + GAP, mid);
    var x = PAD + GAP + ctx.measureText('00').width + GAP * 2;
    if (g.tape) { cassette(ctx, env, x, y + Math.floor(rowH * 0.28), uiPx(env, 26), Math.floor(rowH * 0.44)); x += uiPx(env, 26) + GAP; }
    ctx.setFont(FONT.body, 'bold');
    ctx.fillText(g.name, x, midTextY(ctx, y, rowH));
    ctx.setFont(FONT.small);
    var meta = g.live ? '● ' + g.meta : g.meta;
    rightText(ctx, meta, midTextY(ctx, y, rowH), env.w - GAP);
    ctx.setColor(THEME.ink);
    y += rowH;
  }
  miniBar(ctx, env, 'Brown-Eyed Women');
}

function now(ctx, env) {
  var W = env.w, x = PAD, iw = W - PAD * 2, y = top(env);
  ctx.setColor(THEME.ink);
  // Channel strip
  ctx.setFont(FONT.small, 'mono');
  ctx.fillText('< GUIDE', x, y);
  rightText(ctx, '● ON AIR', y, W);
  y += FONT.small + GAP * 2;
  var big = Math.round(FONT.title * 2);
  ctx.setFont(big, 'mono');
  ctx.fillText('11', x, y);
  var cw = ctx.measureText('11').width + GAP * 2;
  ctx.setFont(FONT.title, 'bold');
  ctx.fillText('The Vault', x + cw, y + 2);
  ctx.setFont(FONT.small);
  ctx.fillText('Tonight in history · Grateful Dead', x + cw, y + FONT.title + GAP);
  y += big + GAP * 2;
  ctx.fillRect(x, y, iw, RULE); y += RULE + GAP * 2;
  ctx.setFont(FONT.title, 'bold');
  ctx.fillText('Brown-Eyed Women', x, y); y += FONT.title + GAP;
  ctx.setFont(FONT.small);
  ctx.fillText('Kiel Auditorium · St. Louis, MO', x, y); y += FONT.small + GAP;
  ctx.setFont(FONT.label, 'mono');
  var tag = ' 47 YEARS AGO TONIGHT ', tw = ctx.measureText(tag).width;
  ctx.fillRect(x, y - 2, tw, FONT.label + 4);
  ctx.setColor(THEME.bg); ctx.fillText(tag, x, y); ctx.setColor(THEME.ink);
  ctx.setFont(FONT.small);
  ctx.fillText('1979-12-09', x + tw + GAP, y);
  y += FONT.label + GAP * 2;
  ctx.fillText('“Long jams ahead. Get comfortable.”', x, y); y += FONT.small + GAP * 2;
  // progress
  ctx.setFont(FONT.small, 'mono');
  var tt = '03:12 / 06:22', ttw = ctx.measureText(tt).width;
  ctx.fillText(tt, x + iw - ttw, y);
  var pw = iw - ttw - GAP, py = y + Math.floor(FONT.small / 2) - 2;
  ctx.setLineWidth(uiLine(env, 1)); ctx.strokeRect(x, py, pw, uiPx(env, 5)); ctx.setLineWidth(1);
  ctx.fillRect(x, py, Math.round(pw * 0.5), uiPx(env, 5));
  y += FONT.small + GAP * 2;
  // keys
  var kh = uiTouchSize(env, 52), cols = layoutX(x, iw).cols(4, GAP);
  var icons = ['up', 'pause', 'skip_next', 'down'], caps = ['CH +', 'PAUSE', 'SKIP', 'CH -'];
  for (var k = 0; k < 4; k++) {
    if (k === 1) ctx.fillRect(cols[k].x, y, cols[k].w, kh);
    else { ctx.setLineWidth(RULE); ctx.strokeRect(cols[k].x, y, cols[k].w, kh); ctx.setLineWidth(1); }
    if (k === 1) ctx.setColor(THEME.bg);
    var s = Math.floor(kh * 0.45);
    drawIcon(ctx, icons[k], cols[k].x + Math.floor((cols[k].w - s) / 2), y + Math.floor((kh - s) / 2), s, s);
    ctx.setColor(THEME.ink);
    ctx.setFont(FONT.label, 'mono');
    var c = ctx.measureText(caps[k]).width;
    ctx.fillText(caps[k], cols[k].x + Math.floor((cols[k].w - c) / 2), y + kh + uiPx(env, 4));
  }
  y += kh + FONT.label + GAP * 3;
  if (y + FONT.label + GAP * 2 < env.h) {
    drawCaps(ctx, env, 'UP NEXT', x, y); y += FONT.label + GAP * 2;
    var nx = ['Cassidy', 'Row Jimmy', 'Minglewood Blues'];
    ctx.setFont(FONT.body);
    for (var n = 0; n < nx.length && y + FONT.body < env.h - GAP; n++) {
      ctx.fillText(nx[n], x + GAP, y); y += FONT.body + GAP * 2;
    }
  }
}

function tape(ctx, env) {
  var y = header(ctx, env, 'Tapes', '');
  var W = env.w, iw = W - PAD * 2;
  // a big cassette
  var cw = Math.min(iw, uiPx(env, 360)), ch = Math.round(cw * 0.6), cx = Math.floor((W - cw) / 2);
  y += GAP * 2;
  ctx.setLineWidth(uiLine(env, 3));
  ctx.strokeRect(cx, y, cw, ch);
  ctx.setLineWidth(uiLine(env, 2));
  var lx = cx + Math.round(cw * 0.08), lw = cw - Math.round(cw * 0.16), lh = Math.round(ch * 0.42);
  ctx.strokeRect(lx, y + Math.round(ch * 0.08), lw, lh);
  ctx.setFont(FONT.title, 'bold');
  ctx.fillText('ROAD TRIP', lx + GAP * 2, y + Math.round(ch * 0.08) + GAP);
  ctx.setFont(FONT.small);
  ctx.fillText('Music/Road trip · 12 songs · side A', lx + GAP * 2, y + Math.round(ch * 0.08) + GAP * 2 + FONT.title);
  var wy = y + Math.round(ch * 0.74), r = Math.round(ch * 0.1);
  ctx.drawCircle(lx + Math.round(lw * 0.3), wy, r);
  ctx.drawCircle(lx + Math.round(lw * 0.7), wy, r);
  ctx.fillRect(lx + Math.round(lw * 0.3), wy - 1, Math.round(lw * 0.4), 2);
  ctx.setLineWidth(1);
  y += ch + GAP * 3;
  ctx.setFont(FONT.body);
  var lines = [
    'Every folder in Music/ becomes a tape.',
    'Loose files go on "Mixtape".',
    'Tapes get channels 31, 32, ...',
    'Kept Archive shows become tapes too.'
  ];
  for (var i = 0; i < lines.length && y < env.h - FONT.body; i++) { ctx.fillText('· ' + lines[i], PAD, y); y += FONT.body + GAP; }
}

function add(ctx, env) {
  var y = header(ctx, env, 'Add a channel', 'Done');
  var W = env.w, h = uiTouchSize(env, 48);
  ctx.setLineWidth(RULE); ctx.strokeRect(PAD, y + GAP, W - PAD * 2, h); ctx.setLineWidth(1);
  ctx.setFont(FONT.body);
  ctx.fillText('jazz|', PAD + GAP * 2, midTextY(ctx, y + GAP, h));
  y += h + GAP * 3;
  var rows = [
    ['LIVE', 'Jazz24', 'stream · Seattle'],
    ['LIVE', 'WBGO Jazz 88.3', 'stream · Newark'],
    ['SHOW', 'Jazz Mandolin Project', 'live · 1999-12-10'],
    ['ALBUM', 'Jazz Age 78s', 'public domain'],
    ['SHOW', 'Medeski Martin & Wood', 'live · 2002-12-10']
  ];
  var rowH = uiTouchSize(env, 56);
  for (var i = 0; i < rows.length && y + rowH < env.h; i++) {
    ctx.setFont(FONT.label, 'mono');
    var tw = ctx.measureText('ALBUM').width + GAP * 2;
    ctx.setLineWidth(uiLine(env, 1));
    ctx.strokeRect(PAD, y + GAP, tw, FONT.label + GAP);
    ctx.setLineWidth(1);
    ctx.fillText(rows[i][0], PAD + GAP, y + GAP + 3);
    ctx.setFont(FONT.body, 'bold');
    ctx.fillText(rows[i][1], PAD + tw + GAP, y + GAP);
    ctx.setFont(FONT.small);
    ctx.fillText(rows[i][2], PAD + tw + GAP, y + GAP * 2 + FONT.body);
    ctx.setFont(FONT.body, 'bold');
    rightText(ctx, '+', y + GAP, W);
    ctx.fillRect(PAD, y + rowH - RULE, W - PAD * 2, RULE);
    y += rowH;
  }
}

var BANDS = ['FM', 'AM', 'SW', 'PHONO', 'TAPE'];
var AM_DIAL = [
  { f: '540', name: 'Suspense', meta: 'old-time radio · 1948' },
  { f: '680', name: 'X Minus One', meta: 'sci-fi drama · 1956', on: true },
  { f: '880', name: 'Jazz Age 78s', meta: 'shellac · public domain' },
  { f: '1010', name: 'News reel', meta: 'talk · live stream' },
  { f: '1450', name: 'Swing Shift', meta: 'big band · 1938' }
];

// A receiver: band keys on top, that band's dial, its stations below.
function bands(ctx, env) {
  var W = env.w, x = PAD, iw = W - PAD * 2, y = top(env);
  ctx.setColor(THEME.ink);
  ctx.setFont(FONT.label, 'mono');
  ctx.fillText('BAND', x, y);
  rightText(ctx, '● ON AIR', y, W);
  y += FONT.label + GAP;
  var kh = uiTouchSize(env, 44), cols = layoutX(x, iw).cols(BANDS.length, GAP / 2);
  for (var b = 0; b < BANDS.length; b++) {
    var on = BANDS[b] === 'AM';
    if (on) ctx.fillRect(cols[b].x, y, cols[b].w, kh);
    else { ctx.setLineWidth(RULE); ctx.strokeRect(cols[b].x, y, cols[b].w, kh); ctx.setLineWidth(1); }
    if (on) ctx.setColor(THEME.bg);
    ctx.setFont(FONT.small, 'mono');
    var tw = ctx.measureText(BANDS[b]).width;
    ctx.fillText(BANDS[b], cols[b].x + Math.floor((cols[b].w - tw) / 2), midTextY(ctx, y, kh));
    ctx.setColor(THEME.ink);
  }
  y += kh + GAP * 2;
  // AM dial: 530-1700 kHz
  var dh = uiPx(env, 64);
  ctx.setLineWidth(RULE); ctx.strokeRect(x, y, iw, dh); ctx.setLineWidth(1);
  var fx = function(k) { return Math.round(x + 24 + (k - 530) / (1700 - 530) * (iw - 48)); };
  var base = y + dh - uiPx(env, 8);
  ctx.setFont(FONT.label, 'mono');
  [600, 800, 1000, 1200, 1400, 1600].forEach(function(k) {
    ctx.fillRect(fx(k) - 1, base - uiPx(env, 14), 2, uiPx(env, 14));
    var l = String(k / 10 | 0), lw = ctx.measureText(l).width;
    ctx.fillText(l, fx(k) - Math.floor(lw / 2), y + uiPx(env, 8));
  });
  for (var k = 550; k <= 1700; k += 50) ctx.fillRect(fx(k) - 1, base - uiPx(env, 6), 2, uiPx(env, 6));
  ctx.fillRect(fx(530), base, fx(1700) - fx(530), RULE);
  var nx = fx(680);
  ctx.fillRect(nx - 2, y + uiPx(env, 26), 4, base - y - uiPx(env, 26));
  y += dh + GAP * 2;
  ctx.setFont(FONT.small);
  ctx.fillText('AM: old-time radio, 78s, talk. Sounds like AM.', x, y);
  y += FONT.small + GAP * 2;
  var rowH = uiTouchSize(env, 44);
  for (var i = 0; i < AM_DIAL.length && y + rowH < env.h; i++) {
    var r = AM_DIAL[i];
    if (r.on) { ctx.fillRect(x, y, iw, rowH); ctx.setColor(THEME.bg); }
    ctx.setFont(FONT.small, 'mono');
    ctx.fillText(r.f, x + GAP, midTextY(ctx, y, rowH));
    var cw = ctx.measureText('0000').width + GAP * 2;
    ctx.setFont(FONT.body, 'bold');
    ctx.fillText(r.name, x + GAP + cw, midTextY(ctx, y, rowH));
    ctx.setFont(FONT.small);
    rightText(ctx, r.meta, midTextY(ctx, y, rowH), W - GAP);
    ctx.setColor(THEME.ink);
    if (!r.on) ctx.fillRect(x, y + rowH - RULE, iw, RULE);
    y += rowH;
  }
}

var SOUNDS = [
  { name: 'Clean', glyph: '—', how: 'As recorded' },
  { name: 'Cassette', glyph: '(oo)', how: 'Warm, soft top, hiss, a little wow', on: true },
  { name: 'Vinyl', glyph: '(@)', how: 'Crackle, pops, low rumble' },
  { name: "MP3 '99", glyph: '128k', how: 'Swirly highs cut, 64 kbps for real' },
  { name: 'AM radio', glyph: '~AM~', how: 'Thin mid band, static under it' }
];

function filters(ctx, env) {
  var y = header(ctx, env, 'Sound', 'CH 31');
  var W = env.w, rowH = uiTouchSize(env, 64);
  for (var i = 0; i < SOUNDS.length && y + rowH < env.h; i++) {
    var f = SOUNDS[i];
    if (f.on) { ctx.fillRect(PAD, y, W - PAD * 2, rowH); ctx.setColor(THEME.bg); }
    ctx.setFont(FONT.body, 'mono');
    var gw = ctx.measureText('~AM~').width + GAP * 3;
    ctx.fillText(f.glyph, PAD + GAP, midTextY(ctx, y, rowH));
    ctx.setFont(FONT.body, 'bold');
    ctx.fillText(f.name, PAD + gw, y + GAP);
    ctx.setFont(FONT.small);
    ctx.fillText(f.how, PAD + gw, y + GAP * 2 + FONT.body);
    if (f.on) { ctx.setFont(FONT.body, 'bold'); rightText(ctx, '✓', midTextY(ctx, y, rowH), W - GAP); }
    ctx.setColor(THEME.ink);
    if (!f.on) ctx.fillRect(PAD, y + rowH - RULE, W - PAD * 2, RULE);
    y += rowH;
  }
  y += GAP * 2;
  ctx.setFont(FONT.small);
  var notes = ['Tapes default to Cassette, Vault shows to Vinyl.', 'Set per channel; the Now screen shows it as a chip.'];
  for (var n = 0; n < notes.length && y < env.h - FONT.small; n++) { ctx.fillText(notes[n], PAD, y); y += FONT.small + GAP; }
}

module.exports = {
  name: 'app.channels_preview',
  render: function(ctx, env) {
    ctx.clear(THEME.bg);
    var v = (env.params && env.params.view) || 'guide';
    if (v === 'now') now(ctx, env);
    else if (v === 'tape') tape(ctx, env);
    else if (v === 'add') add(ctx, env);
    else if (v === 'filters') filters(ctx, env);
    else if (v === 'bands') bands(ctx, env);
    else guide(ctx, env);
  }
};
