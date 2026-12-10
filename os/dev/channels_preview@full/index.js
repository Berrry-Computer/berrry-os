// Mockups for the proposed Channels app (Music + Radio merged into four
// bands: NET, ARCHIVE, AUDIUS, TAPE). Static pictures for the design deck
// vibe/data/ui/channels/pages.json; nothing here plays or takes input.
//
// params.view:
//   guide_net | guide_archive | guide_audius | guide_tape   the guide per band
//   now_net | now_archive | now_audius | now_tape           now playing per kind
//   tuning | add | menu | sound | empty_tape | offline     the other screens

var BANDS = ['NET', 'ARCHIVE', 'AUDIUS', 'TAPE'];

var GUIDES = {
  NET: { note: 'Internet radio. Live streams, no skip.', rows: [
    { ch: '01', name: 'KEXP Seattle', meta: 'indie · 128k', on: true },
    { ch: '02', name: 'Groove Salad', meta: 'ambient · SomaFM' },
    { ch: '03', name: 'WFMU', meta: 'freeform · New Jersey' },
    { ch: '04', name: 'Radio Paradise', meta: 'eclectic · California' },
    { ch: '05', name: 'NTS 1', meta: 'London' },
    { ch: '06', name: 'FIP', meta: 'jazz & more · Paris' },
    { ch: '07', name: 'BBC World Service', meta: 'news · talk' }
  ] },
  ARCHIVE: { note: 'Internet Archive. Concerts, netlabels, public domain.', rows: [
    { sec: 'TONIGHT IN HISTORY' },
    { ch: '21', name: 'The Vault', meta: 'Dead · 1979-12-09', on: true },
    { ch: '22', name: 'Live Wire', meta: 'Railroad Earth · 2005' },
    { sec: 'NETLABELS' },
    { ch: '23', name: 'Netlabels', meta: 'ambient · CC BY' },
    { ch: '24', name: 'Crate Digger', meta: 'public domain' },
    { sec: 'CLASSICAL' },
    { ch: '25', name: 'Bach Hall', meta: 'fugues all day' },
    { ch: '26', name: 'Night Piano', meta: 'Chopin, Beethoven' }
  ] },
  AUDIUS: { note: 'Independent artists, streamed free.', rows: [
    { ch: '41', name: 'Trending', meta: 'top 100 this week' },
    { ch: '42', name: 'Electronic', meta: 'honey · isaak', on: true },
    { ch: '43', name: 'Hip-Hop/Rap', meta: 'trending' },
    { ch: '44', name: 'Lo-Fi', meta: 'beats to e-ink to' },
    { ch: '45', name: 'Hot & New', meta: 'Audius playlist' },
    { ch: '46', name: 'Underground', meta: 'under 1k plays' }
  ] },
  TAPE: { note: 'Your music. Every folder is a cassette.', rows: [
    { ch: '61', name: 'Road trip', meta: '12 songs', tape: true, on: true },
    { ch: '62', name: 'Voice memos', meta: '4 songs', tape: true },
    { ch: '63', name: 'Mixtape', meta: 'loose files · 9', tape: true },
    { sec: 'RECORDED OFF THE AIR' },
    { ch: '64', name: 'Dead · Kiel 1979', meta: 'kept show', tape: true },
    { ch: '65', name: 'Audius likes', meta: '7 tracks', tape: true }
  ] }
};

// ---- shared pieces ---------------------------------------------------------

// The pager floats its back button over the top-left corner: start below it.
function top(env) { return uiTouchSize(env, 44) + GAP; }

function stroke(ctx, env, x, y, w, h, t) {
  ctx.setLineWidth(t || RULE); ctx.strokeRect(x, y, w, h); ctx.setLineWidth(1);
}

function inverted(ctx, x, y, w, h) { ctx.fillRect(x, y, w, h); ctx.setColor(THEME.bg); }

function chip(ctx, env, text, x, y) {
  ctx.setFont(FONT.label, 'mono');
  var t = ' ' + text + ' ', w = ctx.measureText(t).width;
  ctx.fillRect(x, y - 2, w, FONT.label + 4);
  ctx.setColor(THEME.bg); ctx.fillText(t, x, y); ctx.setColor(THEME.ink);
  return x + w + GAP;
}

function header(ctx, env, title, right) {
  var y = top(env);
  ctx.setColor(THEME.ink);
  ctx.setFont(FONT.title, 'bold');
  ctx.fillText(title, PAD, y);
  if (right) { ctx.setFont(FONT.body); rightText(ctx, right, y + 2, env.w); }
  ctx.fillRect(PAD, y + FONT.title + GAP, env.w - PAD * 2, RULE);
  return y + FONT.title + GAP * 2 + RULE;
}

function bandKeys(ctx, env, y, sel) {
  var kh = uiTouchSize(env, 44), cols = layoutX(PAD, env.w - PAD * 2).cols(BANDS.length, GAP);
  for (var b = 0; b < BANDS.length; b++) {
    if (BANDS[b] === sel) inverted(ctx, cols[b].x, y, cols[b].w, kh);
    else stroke(ctx, env, cols[b].x, y, cols[b].w, kh);
    ctx.setFont(FONT.small, 'mono');
    var tw = ctx.measureText(BANDS[b]).width;
    ctx.fillText(BANDS[b], cols[b].x + Math.floor((cols[b].w - tw) / 2), midTextY(ctx, y, kh));
    ctx.setColor(THEME.ink);
  }
  return y + kh + GAP * 2;
}

function cassette(ctx, env, x, y, w, h) {
  ctx.setLineWidth(uiLine(env, 2));
  ctx.strokeRect(x, y, w, h);
  var r = Math.max(2, Math.floor(h * 0.22));
  ctx.drawCircle(x + Math.floor(w * 0.3), y + Math.floor(h / 2), r);
  ctx.drawCircle(x + Math.floor(w * 0.7), y + Math.floor(h / 2), r);
  ctx.setLineWidth(1);
}

function rows(ctx, env, y, list, bottom, opts) {
  var rowH = uiTouchSize(env, 44), W = env.w, dim = opts && opts.dim;
  for (var i = 0; i < list.length; i++) {
    var r = list[i];
    if (r.sec) {
      if (y + FONT.label + GAP * 2 + rowH > bottom) break;
      y += GAP;
      drawCaps(ctx, env, r.sec, PAD, y);
      y += FONT.label + GAP;
      continue;
    }
    if (y + rowH > bottom) break;
    var on = r.on && !dim;
    if (on) inverted(ctx, PAD, y, W - PAD * 2, rowH);
    ctx.setFont(FONT.small, 'mono');
    ctx.fillText(r.ch, PAD + GAP, midTextY(ctx, y, rowH));
    var x = PAD + GAP + ctx.measureText('00').width + GAP * 2;
    if (r.tape) {
      cassette(ctx, env, x, y + Math.floor(rowH * 0.28), uiPx(env, 26), Math.floor(rowH * 0.44));
      x += uiPx(env, 26) + GAP;
    }
    ctx.setFont(FONT.body, 'bold');
    ctx.fillText(r.name, x, midTextY(ctx, y, rowH));
    ctx.setFont(FONT.small);
    rightText(ctx, dim ? 'offline' : r.meta, midTextY(ctx, y, rowH), W - GAP);
    ctx.setColor(THEME.ink);
    var nextOn = list[i + 1] && list[i + 1].on && !dim;
    if (!on && !nextOn) ctx.fillRect(PAD, y + rowH - RULE, W - PAD * 2, RULE);
    y += rowH;
  }
  return y;
}

function miniBar(ctx, env, ch, text) {
  var h = uiTouchSize(env, 48), y = env.h - h;
  ctx.fillRect(0, y, env.w, h);
  ctx.setColor(THEME.bg);
  ctx.setFont(FONT.small, 'mono');
  ctx.fillText('CH ' + ch, PAD, midTextY(ctx, y, h));
  var cw = ctx.measureText('CH 00').width + GAP * 2;
  ctx.setFont(FONT.body, 'bold');
  ctx.fillText(truncateText(ctx, text, env.w - PAD * 2 - cw - h), PAD + cw, midTextY(ctx, y, h));
  var s = Math.floor(h * 0.45);
  drawIcon(ctx, 'pause', env.w - PAD - s, y + Math.floor((h - s) / 2), s, s);
  ctx.setColor(THEME.ink);
  return y;
}

// keys: [{icon, cap, filled, off, stipple}]
function keyRow(ctx, env, y, keys) {
  var kh = uiTouchSize(env, 52), cols = layoutX(PAD, env.w - PAD * 2).cols(keys.length, GAP);
  for (var k = 0; k < keys.length; k++) {
    var K = keys[k], c = cols[k];
    if (K.filled) inverted(ctx, c.x, y, c.w, kh);
    else stroke(ctx, env, c.x, y, c.w, kh, K.off ? uiLine(env, 1) : RULE);
    if (K.stipple) {
      var cell = Math.max(2, uiPx(env, 2));
      for (var py = 0, row = 0; py < kh - 4; py += cell, row++)
        for (var qx = (row % 2) * cell; qx < c.w - 4; qx += cell * 2) ctx.fillRect(c.x + 2 + qx, y + 2 + py, cell, cell);
    }
    if (!K.off) {
      var s = Math.floor(kh * 0.45);
      drawIcon(ctx, K.icon, c.x + Math.floor((c.w - s) / 2), y + Math.floor((kh - s) / 2), s, s);
    }
    ctx.setColor(THEME.ink);
    ctx.setFont(FONT.label, 'mono');
    var cw = ctx.measureText(K.cap).width;
    ctx.fillText(K.cap, c.x + Math.floor((c.w - cw) / 2), y + kh + uiPx(env, 4));
  }
  return y + kh + FONT.label + GAP * 2;
}

function signal(ctx, env, x, y, lit) {
  var bw = uiPx(env, 5), bg = uiPx(env, 3), bh = FONT.small;
  for (var b = 0; b < 5; b++) {
    var hh = Math.round(bh * (b + 1) / 5), bx = x + b * (bw + bg);
    if (b < lit) ctx.fillRect(bx, y + bh - hh, bw, hh);
    else stroke(ctx, env, bx, y + bh - hh, bw, hh, uiLine(env, 1));
  }
  return x + 5 * (bw + bg) + GAP;
}

function progress(ctx, env, y, frac, text, lit) {
  var x = signal(ctx, env, PAD, y, lit);
  ctx.setFont(FONT.small, 'mono');
  var tw = ctx.measureText(text).width;
  ctx.fillText(text, env.w - PAD - tw, y);
  var pw = env.w - PAD - tw - GAP - x, py = y + Math.floor(FONT.small / 2) - 2;
  if (frac == null) {   // a live stream has no length: a dotted rail
    for (var dx = 0; dx < pw - uiPx(env, 4); dx += uiPx(env, 8)) ctx.fillRect(x + dx, py + 1, uiPx(env, 4), uiPx(env, 3));
  } else {
    stroke(ctx, env, x, py, pw, uiPx(env, 5), uiLine(env, 1));
    ctx.fillRect(x, py, Math.round(pw * frac), uiPx(env, 5));
  }
  return y + FONT.small + GAP * 2;
}

// The now-playing face every band shares. o: {band, ch, name, sub, lamp,
// art(y) -> y, title, by, chips[], quote, frac, time, lit, keys, below(y)}
function face(ctx, env, o) {
  var W = env.w, y = top(env);
  ctx.setColor(THEME.ink);
  ctx.setFont(FONT.label, 'mono');
  ctx.fillText('< GUIDE   ' + o.band, PAD, y);
  var lamp = o.lamp || 'ON AIR', lw = ctx.measureText(lamp).width, r = Math.floor(FONT.label / 2);
  ctx.fillText(lamp, W - PAD - lw, y);
  ctx.fillCircle(W - PAD - lw - GAP - r, y + r, r);
  y += FONT.label + GAP * 2;
  var big = Math.round(FONT.title * 1.8);
  ctx.setFont(big, 'mono');
  ctx.fillText(o.ch, PAD, y);
  var cw = ctx.measureText('00').width + GAP * 2;
  ctx.setFont(FONT.title, 'bold');
  ctx.fillText(o.name, PAD + cw, y);
  ctx.setFont(FONT.small);
  ctx.fillText(truncateText(ctx, o.sub, W - PAD * 2 - cw), PAD + cw, y + FONT.title + GAP);
  y += Math.max(big, FONT.title + GAP + FONT.small) + GAP;
  ctx.fillRect(PAD, y, W - PAD * 2, RULE); y += RULE + GAP * 2;
  if (o.art) y = o.art(y);
  ctx.setFont(FONT.title, 'bold');
  ctx.fillText(truncateText(ctx, o.title, W - PAD * 2), PAD, y); y += FONT.title + GAP;
  ctx.setFont(FONT.small);
  if (o.by) { ctx.fillText(truncateText(ctx, o.by, W - PAD * 2), PAD, y); y += FONT.small + GAP; }
  if (o.chips) {
    var x = PAD;
    for (var i = 0; i < o.chips.length; i++) {
      if (o.chips[i].plain) { ctx.setFont(FONT.small); ctx.fillText(o.chips[i].plain, x, y); x += ctx.measureText(o.chips[i].plain).width + GAP; }
      else x = chip(ctx, env, o.chips[i], x, y);
    }
    y += FONT.label + GAP * 2;
  }
  if (o.quote) { ctx.setFont(FONT.small); ctx.fillText(truncateText(ctx, o.quote, W - PAD * 2), PAD, y); y += FONT.small + GAP * 2; }
  y = progress(ctx, env, y, o.frac, o.time, o.lit == null ? 5 : o.lit);
  y = keyRow(ctx, env, y, o.keys);
  if (o.below) o.below(y);
}

function upNext(ctx, env, y, items) {
  if (y + FONT.label + GAP * 2 > env.h) return;
  drawCaps(ctx, env, 'UP NEXT', PAD, y); y += FONT.label + GAP * 2;
  for (var n = 0; n < items.length && y + FONT.body < env.h - GAP; n++) {
    ctx.setFont(FONT.small, 'mono'); ctx.fillText(pad2(n + 1), PAD + GAP, y + 2);
    ctx.setFont(FONT.body); ctx.fillText(items[n][0], PAD + GAP + uiPx(env, 36), y);
    ctx.setFont(FONT.small, 'mono'); rightText(ctx, items[n][1], y + 2, env.w - GAP);
    y += FONT.body + GAP * 2;
  }
}

function keys(o) {
  o = o || {};
  return [
    { icon: 'up', cap: 'CH +' },
    { icon: o.busy ? 'stop' : 'pause', cap: o.busy ? 'CANCEL' : o.live ? 'STOP' : 'PAUSE', filled: !o.busy, stipple: o.busy },
    o.live ? { icon: 'skip_next', cap: 'LIVE', off: true } : { icon: 'skip_next', cap: 'SKIP' },
    { icon: 'down', cap: 'CH -' }
  ];
}

// ---- screens ---------------------------------------------------------------

function guideTop(ctx, env, band) {
  var W = env.w, y = top(env);
  ctx.setColor(THEME.ink);
  ctx.setFont(FONT.title, 'bold');
  ctx.fillText('Channels', PAD, y);
  ctx.setFont(FONT.body); rightText(ctx, '+ Add', y + 2, W);
  y += FONT.title + GAP * 2;
  return bandKeys(ctx, env, y, band);
}

var MINI = { NET: 'KEXP · Wilco, Jesus Etc.', ARCHIVE: 'Brown-Eyed Women', AUDIUS: 'honey · isaak', TAPE: 'Road trip · Side A 3/12' };

function guide(ctx, env, band) {
  var g = GUIDES[band];
  var y = guideTop(ctx, env, band);
  ctx.setFont(FONT.small);
  ctx.fillText(g.note, PAD, y); y += FONT.small + GAP;
  var on = null;
  for (var i = 0; i < g.rows.length; i++) if (g.rows[i].on) on = g.rows[i];
  rows(ctx, env, y, g.rows, env.h - uiTouchSize(env, 48) - GAP);
  miniBar(ctx, env, on.ch, MINI[band]);
}

function nowNet(ctx, env) {
  face(ctx, env, {
    band: 'NET', ch: '01', name: 'KEXP Seattle', sub: 'indie · 128k mp3 · stream',
    title: 'Jesus, Etc.', by: 'Wilco · title sent by the station', chips: ['LIVE', { plain: 'listening 1:12:04' }],
    quote: 'Seattle, WA · indie, alternative', frac: null, time: 'LIVE', keys: keys({ live: true }),
    below: function(y) {
      if (y + FONT.label + GAP * 2 > env.h) return;
      drawCaps(ctx, env, 'ALSO ON NET', PAD, y); y += FONT.label + GAP * 2;
      ctx.setFont(FONT.body);
      ['02  Groove Salad', '03  WFMU', '04  Radio Paradise'].forEach(function(t) {
        if (y + FONT.body < env.h - GAP) { ctx.fillText(t, PAD + GAP, y); y += FONT.body + GAP * 2; }
      });
    }
  });
}

function nowArchive(ctx, env) {
  face(ctx, env, {
    band: 'ARCHIVE', ch: '21', name: 'The Vault', sub: 'Tonight in history · Grateful Dead',
    title: 'Brown-Eyed Women', by: 'Kiel Auditorium · St. Louis, MO',
    chips: ['47 YEARS AGO TONIGHT', { plain: '1979-12-09' }], quote: '“Long jams ahead. Get comfortable.”',
    frac: 0.5, time: '03:12 / 06:22', keys: keys(),
    below: function(y) { upNext(ctx, env, y, [['Cassidy', '06:09'], ['Row Jimmy', '11:46'], ['Minglewood Blues', '08:15']]); }
  });
}

function nowAudius(ctx, env) {
  face(ctx, env, {
    band: 'AUDIUS', ch: '42', name: 'Electronic', sub: 'Trending this week · 100 tracks',
    title: 'honey', by: 'isaak · Electronic', chips: ['#2 TRENDING', { plain: '48k plays' }],
    quote: '♡ Like records it to the Audius likes tape', frac: 0.3, time: '01:20 / 04:26', keys: keys(),
    below: function(y) { upNext(ctx, env, y, [['Jump In · Avvz', '02:15'], ['Entlassen · Phuture', '02:29'], ['night drive · kaiju', '03:41']]); }
  });
}

function nowTape(ctx, env) {
  face(ctx, env, {
    band: 'TAPE', ch: '61', name: 'Road trip', sub: 'Music/Road trip · 12 songs', lamp: 'PLAYING',
    art: function(y) {
      var cw = Math.min(env.w - PAD * 2, uiPx(env, 300)), ch = Math.round(cw * 0.42), cx = Math.floor((env.w - cw) / 2);
      ctx.setLineWidth(uiLine(env, 3)); ctx.strokeRect(cx, y, cw, ch);
      ctx.setLineWidth(uiLine(env, 2));
      ctx.strokeRect(cx + GAP * 2, y + GAP, cw - GAP * 4, Math.round(ch * 0.3));
      ctx.setFont(FONT.small, 'bold'); ctx.fillText('ROAD TRIP · SIDE A', cx + GAP * 3, y + GAP + 4);
      // reels: the left one empties as the side plays
      var wy = y + Math.round(ch * 0.68), r0 = Math.round(ch * 0.24);
      ctx.fillCircle(cx + Math.round(cw * 0.3), wy, Math.round(r0 * 0.7));
      ctx.fillCircle(cx + Math.round(cw * 0.7), wy, r0);
      ctx.setColor(THEME.bg);
      ctx.fillCircle(cx + Math.round(cw * 0.3), wy, Math.round(r0 * 0.25));
      ctx.fillCircle(cx + Math.round(cw * 0.7), wy, Math.round(r0 * 0.25));
      ctx.setColor(THEME.ink);
      ctx.setLineWidth(1);
      return y + ch + GAP * 2;
    },
    title: 'Ventura Highway', by: 'America · track 3 of 12', chips: ['CASSETTE', { plain: 'sound' }], frac: 0.62,
    time: '02:14 / 03:33', keys: keys()
  });
}

function tuning(ctx, env) {
  face(ctx, env, {
    band: 'ARCHIVE', ch: '22', name: 'Live Wire', sub: 'Tonight in history · any band', lamp: 'TUNING',
    title: '~ ~ ~  static  ~ ~ ~', by: 'Looking for a show played on Dec 10…', chips: ['TUNING IN'],
    quote: 'Static plays until the first song starts.', frac: 0, time: '--:--', lit: 1,
    keys: keys({ busy: true })
  });
}

function add(ctx, env) {
  var y = header(ctx, env, 'Add a channel', 'Done'), W = env.w, h = uiTouchSize(env, 48);
  stroke(ctx, env, PAD, y + GAP, W - PAD * 2, h);
  ctx.setFont(FONT.body);
  ctx.fillText('jazz|', PAD + GAP * 2, midTextY(ctx, y + GAP, h));
  y += h + GAP * 3;
  var cols = layoutX(PAD, W - PAD * 2).cols(4, GAP), kh = uiTouchSize(env, 36);
  ['ALL', 'NET', 'ARCHIVE', 'AUDIUS'].forEach(function(t, i) {
    if (i === 0) inverted(ctx, cols[i].x, y, cols[i].w, kh); else stroke(ctx, env, cols[i].x, y, cols[i].w, kh, uiLine(env, 1));
    ctx.setFont(FONT.label, 'mono');
    var tw = ctx.measureText(t).width;
    ctx.fillText(t, cols[i].x + Math.floor((cols[i].w - tw) / 2), midTextY(ctx, y, kh));
    ctx.setColor(THEME.ink);
  });
  y += kh + GAP * 2;
  var res = [
    ['NET', 'Jazz24', 'stream · Seattle', '+'],
    ['NET', 'FIP Jazz', 'stream · Paris', 'ADDED ✓'],
    ['ARCHIVE', 'Medeski Martin & Wood', 'live · 2002-12-10', '+'],
    ['ARCHIVE', 'Jazz Age 78s', 'public domain', '+'],
    ['AUDIUS', 'Jazz', 'genre channel', '+'],
    ['AUDIUS', 'late night jazz', 'playlist · 41 tracks', '+']
  ];
  var rowH = uiTouchSize(env, 56);
  for (var i = 0; i < res.length && y + rowH < env.h; i++) {
    ctx.setFont(FONT.label, 'mono');
    var tw = ctx.measureText('ARCHIVE').width + GAP * 2;
    stroke(ctx, env, PAD, y + GAP, tw, FONT.label + GAP, uiLine(env, 1));
    ctx.fillText(res[i][0], PAD + GAP, y + GAP + 3);
    ctx.setFont(FONT.body, 'bold');
    ctx.fillText(res[i][1], PAD + tw + GAP, y + GAP);
    ctx.setFont(FONT.small);
    ctx.fillText(res[i][2], PAD + tw + GAP, y + GAP * 2 + FONT.body);
    ctx.setFont(FONT.body, 'bold');
    rightText(ctx, res[i][3], midTextY(ctx, y, rowH), W);
    ctx.fillRect(PAD, y + rowH - RULE, W - PAD * 2, RULE);
    y += rowH;
  }
}

function menu(ctx, env) {
  // The guide under a hold menu: the sheet covers the lower part.
  guide(ctx, env, 'AUDIUS');
  var W = env.w, rowH = uiTouchSize(env, 52);
  var items = [['Sound', 'Clean ›'], ['Move up', ''], ['Move down', ''], ['Rename', ''], ['Remove channel', '']];
  var sh = FONT.title + GAP * 4 + rowH * items.length + GAP * 2, y = env.h - sh;
  ctx.setColor(THEME.bg); ctx.fillRect(0, y - RULE, W, sh + RULE);
  ctx.setColor(THEME.ink); ctx.fillRect(0, y - RULE * 2, W, RULE * 2);
  y += GAP * 2;
  ctx.setFont(FONT.title, 'bold'); ctx.fillText('CH 42 · Electronic', PAD, y);
  ctx.setFont(FONT.body); rightText(ctx, 'Close', y + 2, W);
  y += FONT.title + GAP * 2;
  for (var i = 0; i < items.length; i++) {
    ctx.setFont(FONT.body, i === items.length - 1 ? 'bold' : undefined);
    ctx.fillText(items[i][0], PAD + GAP, midTextY(ctx, y, rowH));
    if (items[i][1]) { ctx.setFont(FONT.body); rightText(ctx, items[i][1], midTextY(ctx, y, rowH), W - GAP); }
    if (i < items.length - 1) ctx.fillRect(PAD, y + rowH - RULE, W - PAD * 2, RULE);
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

function sound(ctx, env) {
  var y = header(ctx, env, 'Sound', 'CH 61');
  var W = env.w, rowH = uiTouchSize(env, 64);
  for (var i = 0; i < SOUNDS.length && y + rowH < env.h; i++) {
    var f = SOUNDS[i];
    if (f.on) inverted(ctx, PAD, y, W - PAD * 2, rowH);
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
  var notes = ['Per channel. Band defaults: NET and AUDIUS Clean,', 'ARCHIVE Vinyl, TAPE Cassette.'];
  for (var n = 0; n < notes.length && y < env.h - FONT.small; n++) { ctx.fillText(notes[n], PAD, y); y += FONT.small + GAP; }
}

function emptyTape(ctx, env) {
  var W = env.w, y = guideTop(ctx, env, 'TAPE') + GAP * 3;
  var cw = uiPx(env, 160), ch = Math.round(cw * 0.6);
  cassette(ctx, env, Math.floor((W - cw) / 2), y, cw, ch);
  y += ch + GAP * 3;
  drawEmptyState(ctx, env, y, {
    title: 'No tapes yet',
    body: 'Put music folders in Music/ and each one becomes a cassette. Shows you keep and Audius tracks you like are recorded here too.',
    action: { label: 'Rescan Music folder', id: 'x' }
  });
}

function offline(ctx, env) {
  var W = env.w, y = guideTop(ctx, env, 'NET');
  var bh = FONT.body + FONT.small + GAP * 3;
  inverted(ctx, PAD, y, W - PAD * 2, bh);
  ctx.setFont(FONT.body, 'bold'); ctx.fillText('Offline - no network', PAD + GAP * 2, y + GAP);
  ctx.setFont(FONT.small); ctx.fillText('NET, ARCHIVE and AUDIUS need it. Tapes still play.', PAD + GAP * 2, y + GAP * 2 + FONT.body);
  ctx.setColor(THEME.ink);
  y += bh + GAP * 2;
  rows(ctx, env, y, GUIDES.NET.rows, env.h - GAP, { dim: true });
}

var SCREENS = {
  guide_net: function(ctx, env) { guide(ctx, env, 'NET'); },
  guide_archive: function(ctx, env) { guide(ctx, env, 'ARCHIVE'); },
  guide_audius: function(ctx, env) { guide(ctx, env, 'AUDIUS'); },
  guide_tape: function(ctx, env) { guide(ctx, env, 'TAPE'); },
  now_net: nowNet, now_archive: nowArchive, now_audius: nowAudius, now_tape: nowTape,
  tuning: tuning, add: add, menu: menu, sound: sound, empty_tape: emptyTape, offline: offline
};

module.exports = {
  name: 'app.channels_preview',
  render: function(ctx, env) {
    ctx.clear(THEME.bg);
    ctx.setColor(THEME.ink);
    var v = (env.params && env.params.view) || 'guide_audius';
    (SCREENS[v] || SCREENS.guide_audius)(ctx, env);
  }
};
