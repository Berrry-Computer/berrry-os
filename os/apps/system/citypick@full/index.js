// Demo widget for the widget-in-Claude loop.
// The terminal renders this inline when Claude prints a line like:
//   vibe://app.citypick@full     (then blank rows below to give it height)
// On tap, the widget emits a generic embed result. A terminal embedder adapts
// that to PTY input so Claude receives it as the next user turn.
var CITIES = ['Paris', 'Tokyo', 'New York', 'London'];

function reply(env, text) {
  if (emitEmbedResult(env, { type: 'submit', value: text })) return true;
  env.log('citypick: no _embedId' + (verboseLogs(env) ? ' (got: ' + text + ')' : ''));
  return false;
}

module.exports = {
  name: 'app.citypick',
  // Shown by agents and apps in app.modal_host or inline in the terminal,
  // which draw the way out; not a launcher app (tools/audit-back.sh).
  modalChild: true,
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

  // Retained tree (uiTreeMode): one canvas holding the prompt and the city
  // keys. Without a layer engine (and embedded, the usual inline case)
  // render() paints the same tree.
  layout: function (env) { return uiTreeMode(env) ? pickTree(env) : null; },

  render: function (ctx, env) {
    ctx.clear('#FFFFFF');
    if (!uiTreeMode(env)) uiPaintTree(ctx, env, pickTree(env));
  }
};

function pickTree(env) {
  var W = env.w, H = env.h;
  return ui.zstack({ key: 'citypick' }, [ui.canvas({
    key: 'keys', x: 0, y: 0, w: W, h: H, origin: 'widget', zones: true,
    deps: [W, H, (env.input || {}).pressed || null],
    transition: _UI_CUT,
    draw: function (ctx) {
      ctx.setColor('#000000');

      var pad = GAP;
      // The prompt is the title here: bold body (round 4).
      ctx.setFont(FONT.body, 'bold');
      ctx.fillText('Pick a city', pad, pad);

      var top = pad + textHeight(ctx) + GAP * 2;
      var cols = 2;
      var rows = Math.ceil(CITIES.length / cols);
      var bw = Math.floor((W - pad * 2 - GAP * (cols - 1)) / cols);
      // Keys keep a natural height (uiKeyHeight); a tall box leaves air below
      // instead of stretching them into slabs.
      var fit = Math.floor((H - top - pad - GAP * (rows - 1)) / rows);
      var bh = Math.max(48, Math.min(fit, uiKeyHeight(env, bw)));

      for (var i = 0; i < CITIES.length; i++) {
        var c = i % cols, r = Math.floor(i / cols);
        var bx = pad + c * (bw + GAP);
        var by = top + r * (bh + GAP);
        drawButton(ctx, env, CITIES[i], bx, by, bw, bh, 'city:' + i, { size: FONT.body });
      }
    }
  }).enter({ opacity: 1, scale: 1 })]);
}
