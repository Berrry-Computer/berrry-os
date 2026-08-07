// Demo widget for the widget-in-Claude loop.
// The terminal renders this inline when Claude prints a line like:
//   vibe://app.citypick@full     (then blank rows below to give it height)
// On tap, the widget emits a generic embed result. A terminal embedder adapts
// that to PTY input so Claude receives it as the next user turn.
var CITIES = ['Paris', 'Tokyo', 'New York', 'London'];

function reply(env, text) {
  if (emitEmbedResult(env, { type: 'submit', value: text })) return true;
  env.log('citypick: no _embedId (got: ' + text + ')');
  return false;
}

module.exports = {
  name: 'app.citypick',
  params: {},

  onInput: function (events, env) {
    return eachInputEvent(env, events, function (env) {
      var hit = (env.input || {}).hit;
      if (!hit || hit.indexOf('city:') !== 0) return false;
      var n = parseInt(hit.slice(5), 10);
      if (!(n >= 0 && n < CITIES.length)) return false;
      reply(env, CITIES[n]);
      return true;
    });
  },

  render: function (ctx, env) {
    var W = env.w, H = env.h;
    ctx.clear('#FFFFFF');
    ctx.setColor('#000000');

    var pad = GAP;
    ctx.setFont(FONT.small);
    ctx.fillText('Pick a city:', pad, pad);

    var top = pad + FONT.small + GAP;
    var cols = 2;
    var rows = Math.ceil(CITIES.length / cols);
    var bw = Math.floor((W - pad * 2 - GAP * (cols - 1)) / cols);
    var bh = Math.max(48, Math.floor((H - top - pad - GAP * (rows - 1)) / rows));

    ctx.setFont(FONT.body);
    for (var i = 0; i < CITIES.length; i++) {
      var c = i % cols, r = Math.floor(i / cols);
      var bx = pad + c * (bw + GAP);
      var by = top + r * (bh + GAP);
      drawButton(ctx, env, CITIES[i], bx, by, bw, bh, 'city:' + i);
    }
  }
};
