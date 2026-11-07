// Text shaping test sheet (engine/shape.c: HarfBuzz + engine/bidi.c over stbtt).
// One screen of cases that only come out right with real shaping: GPOS
// kerning, f-ligatures, Hebrew/Arabic (joining + right-to-left order), mixed
// direction, Devanagari conjuncts, symbol/emoji/CJK fallback faces, a size
// ramp, and fillText maxWidth / measureText / align / rotation on the same
// strings, each drawn against its measured box so a width disagreement shows.
// A/B against the legacy layout with BERRRY_SHAPING=0:
//   BERRRY_RENDER_W=600 BERRRY_RENDER_H=800 tools/kindle/render-app-host.sh app.shaping@full
// Scripts render only when a face in the fallback chain covers them
// (vibe/fonts/fallback.conf); an uncovered character draws as '?'.

var CASES = [
  ['Kern', 'AV To Ty WA Yo P. LT'],
  ['Liga', 'fi fl ffi office flow'],
  ['Hebrew', 'שלום עולם! זה מבחן.'],
  ['Arabic', 'مرحبا بالعالم'],
  ['Mixed', 'Hello שלום 123 world'],
  ['Mixed', 'قال: Berrry 2.0 جاهز'],
  ['Deva', 'नमस्ते दुनिया क्षत्रिय'],
  ['Symbol', '✓ ★ → ☎ ⚑ 😀 👍 ❤️'],
  ['CJK', '中文 日本語 한국어'],
];
var SIZES = [12, 16, 20, 28, 36, 48];
var RTL_LONG = 'זה משפט ארוך מאוד שלא נכנס בשורה אחת';
var LTR_LONG = 'Office affluence: a long line that will not fit';

module.exports = {
  onInput: function (events, env) {
    for (var i = 0; i < events.length; i++) {
      var ev = events[i];
      if (ev.key === 'Escape' || ev.hit === 'back_btn') { env.back(); return claimed(); }
    }
    return false;
  },

  render: function (ctx, env) {
    ctx.clear('#ffffff');
    ctx.setColor('#000000');
    var y = drawHeader(ctx, env, 'Shaping') + GAP;
    var k = Math.max(1, env.w / 600);
    var fs = Math.round(20 * k), lh = Math.round(fs * 1.45);
    var labW = Math.round(72 * k), x = PAD + labW;

    // Each case with its measured box: the box must hug the ink.
    for (var i = 0; i < CASES.length; i++) {
      ctx.setFont(Math.round(14 * k));
      ctx.fillText(CASES[i][0], PAD, y + Math.round((fs - 14 * k) / 2));
      ctx.setFont(fs);
      var m = ctx.measureText(CASES[i][1]);
      ctx.setColor('#bbbbbb');
      ctx.strokeRect(x - 1, y - 1, m.width + 2, m.height + 2);
      ctx.setColor('#000000');
      ctx.fillText(CASES[i][1], x, y);
      y += lh;
    }

    // Size ramp: kerning and ligatures at every size.
    for (var j = 0; j < SIZES.length; j++) {
      var sz = Math.round(SIZES[j] * k);
      ctx.setFont(sz);
      var t = 'AVo office ' + SIZES[j];
      if (y + sz > env.h - 200 * k) break;
      ctx.fillText(t, PAD, y);
      y += Math.round(sz * 1.2);
    }
    y += GAP;

    // maxWidth ellipsis, LTR and RTL, inside a box of exactly maxWidth.
    var boxW = Math.round(260 * k);
    ctx.setFont(fs);
    ctx.setColor('#bbbbbb');
    ctx.strokeRect(PAD - 1, y - 1, boxW + 2, fs + 2);
    ctx.strokeRect(env.w - PAD - boxW - 1, y - 1, boxW + 2, fs + 2);
    ctx.setColor('#000000');
    ctx.fillText(LTR_LONG, PAD, y, boxW);
    ctx.setTextAlign('right');
    ctx.fillText(RTL_LONG, env.w - PAD, y, boxW);
    y += lh;

    // Align: right and center anchors on mixed text against a centre rule.
    var cx = Math.round(env.w / 2);
    ctx.fillRect(cx - 1, y, 2, fs * 2 + GAP);
    ctx.setTextAlign('right');
    ctx.fillText('AVA שלום', cx - GAP, y);
    ctx.setTextAlign('left');
    ctx.fillText('שלום AVA', cx + GAP, y);
    ctx.setTextAlign('center');
    ctx.fillText('office مرحبا', cx, y + fs + GAP);
    ctx.setTextAlign('left');
    y += fs * 2 + GAP * 2;

    // Rotated: the same layout through the coverage-mask path.
    if (ctx.fillTextRotated && y + 60 * k < env.h) {
      ctx.fillTextRotated('AV office שלום', PAD, y + Math.round(10 * k), 0.12);
    }
  },
};
