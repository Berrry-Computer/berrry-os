// Shared chrome for the directions v2 design screens: the black turn banner,
// the bottom row, the compass key. Mock data only.
var M = require('../dirsheet@full/_mock.js');
var W_ = require('./_world.js');

// st: {turn, dist, verb, street}; then: same or null. Returns its bottom.
function banner(ctx, env, st, then) {
  var I = M.INSET;
  M.banner(ctx, I, I, env.w - 2 * I, st, { then: then });
  return I + 104 + (then ? 44 : 0);
}

// Black banner with one line of status instead of a turn (Rerouting...).
function statusBanner(ctx, env, big, small) {
  var I = M.INSET, w = env.w - 2 * I;
  ctx.setColor('#000000'); ctx.fillRect(I, I, w, 104);
  ctx.setColor('#FFFFFF');
  ctx.setFont(30, 'bold'); ctx.fillText(big, I + PAD, I + 22, w - PAD * 2);
  ctx.setFont(FONT.body); ctx.fillText(small, I + PAD, I + 64, w - PAD * 2);
  ctx.setColor('#000000');
  return I + 104;
}

// Plate with two lines + keys on the right; keys: ['list', 'close', ...].
function bottomRow(ctx, env, big, small, keys) {
  var K = M.KEY, I = M.INSET, y = env.h - I - K;
  var kx = env.w - I - keys.length * (K + GAP) + GAP;
  M.plate(ctx, I, y, kx - GAP - I, K);
  ctx.setFont(FONT.title, 'bold'); ctx.fillText(big, I + GAP * 2, y + 10, kx - I - GAP * 4);
  ctx.setFont(FONT.small); ctx.fillText(small, I + GAP * 2, y + 42, kx - I - GAP * 4);
  for (var i = 0; i < keys.length; i++) M.floatKey(ctx, keys[i], kx + i * (K + GAP), y, K, K, keys[i] === 'close');
  return y;
}

module.exports = { M: M, W: W_, banner: banner, statusBanner: statusBanner, bottomRow: bottomRow };
