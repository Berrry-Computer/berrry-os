// PRESENT Lab — a real retained-layer demo.
//
// The background is immediate-mode JS. The three cards are rasterized once,
// then transformed and composited by C. Their hit targets follow PRESENT (what
// is on screen), so a card can be caught and retargeted midway through flight.

var CARDS = [
  { key: 'signal', hit: 'layer:signal', label: 'SIGNAL', fill: '#DCEBFF', border: '#163A63' },
  { key: 'pulse',  hit: 'layer:pulse',  label: 'PULSE',  fill: '#FFE4CF', border: '#7A3214' },
  { key: 'drift',  hit: 'layer:drift',  label: 'DRIFT',  fill: '#DEF3DE', border: '#245B2A' }
];

module.exports = {
  name: 'app.present_lab',

  init(env) {
    initState(env, { launches: 0, catches: 0 });
  },

  onInput(events, env) {
    var self = this;
    return eachInputEvent(env, events, function() {
      var hit = env.input.hit || '';
      if (hit === 'shuffle') {
        env.log('present_lab: native shuffle');
        self._launch(env, -1);
        return claimed(false); // native frames only; JS does not repaint
      }
      if (hit.indexOf('layer:') === 0) {
        var key = hit.slice(6);
        var which = 0;
        for (var i = 0; i < CARDS.length; i++) if (CARDS[i].key === key) which = i;
        env.state.catches++;
        var caughtAt = env.layers.present(key);
        env.log('present_lab: caught ' + key + ' at ' +
                Math.round(caughtAt.cx) + ',' + Math.round(caughtAt.cy));
        self._launch(env, which);
        return claimed(false); // proves the live PRESENT geometry was hit
      }
      return false;
    });
  },

  _launch(env, caught) {
    var phase = (env.scratch('phase') || 0) + 1;
    env.scratch('phase', phase);
    env.state.launches++;
    var p = this._layout(env);
    var destinations = phase % 2 ? [p.rightTop, p.leftBottom, p.rightBottom]
                                 : [p.leftBottom, p.rightBottom, p.leftTop];
    for (var i = 0; i < CARDS.length; i++) {
      var d = destinations[(i + phase) % destinations.length];
      var present = env.layers.present(CARDS[i].key);
      var spin = (present ? present.rotation : 0) + (i % 2 ? -155 : 155);
      env.layers.to(CARDS[i].key, {
        cx: d.x, cy: d.y,
        rotation: spin,
        scale: i === caught ? 1.22 : (0.92 + i * 0.08),
        opacity: i === caught ? 0.76 : 1,
        // Long enough to catch comfortably on a tall phone panel; native
        // interpolation keeps this cheap even though the flight lasts longer.
        duration: i === caught ? 2400 : 3600 + i * 400,
        ease: i === caught ? 'spring' : 'ease'
      });
    }
  },

  _layout(env) {
    var top = uiHeaderTopInset(env) + 210;
    var bottom = env.h - 210;
    var left = Math.max(120, Math.round(env.w * 0.20));
    var right = Math.min(env.w - 120, Math.round(env.w * 0.80));
    return {
      leftTop: { x: left, y: top }, rightTop: { x: right, y: top + 65 },
      leftBottom: { x: left + 45, y: bottom }, rightBottom: { x: right - 35, y: bottom - 55 }
    };
  },

  render(ctx, env) {
    env.log('present_lab: JS render');
    ctx.clear('#FAFAF7');
    var y = drawHeader(ctx, env, 'PRESENT Lab', {
      action: { label: 'Shuffle', id: 'shuffle', filled: true }
    });
    var p = this._layout(env);

    ctx.setColor('#B7B7B1');
    ctx.setLineWidth(2);
    ctx.drawLine(p.leftTop.x, p.leftTop.y, p.rightBottom.x, p.rightBottom.y);
    ctx.drawLine(p.rightTop.x, p.rightTop.y, p.leftBottom.x, p.leftBottom.y);
    ctx.drawLine(p.leftTop.x, p.leftTop.y, p.rightTop.x, p.rightTop.y);
    ctx.setLineWidth(1);
    var docks = [p.leftTop, p.rightTop, p.leftBottom, p.rightBottom];
    for (var d = 0; d < docks.length; d++) {
      ctx.setColor('#E1E1DC');
      ctx.fillCircle(docks[d].x, docks[d].y, 31);
      ctx.setColor('#8A8A84');
      ctx.drawCircle(docks[d].x, docks[d].y, 31);
      ctx.fillCircle(docks[d].x, docks[d].y, 5);
    }

    var cardW = Math.max(150, Math.min(220, Math.round(env.w * 0.20)));
    var cardH = Math.round(cardW * 0.56);
    var starts = [p.leftTop, p.rightTop, p.leftBottom];
    for (var i = 0; i < CARDS.length; i++) {
      var c = CARDS[i];
      env.layers.card(c.key, {
        cx: starts[i].x, cy: starts[i].y,
        w: cardW, h: cardH, radius: 22,
        fill: c.fill, border: c.border,
        label: c.label, labelColor: '#111111', fontSize: Math.round(cardH * 0.24),
        hit: c.hit, z: 10 + i
      });
    }

    if (!env.scratch('launched')) {
      env.scratch('launched', true);
      this._launch(env, -1);
    }

    var copyY = env.h - 120;
    ctx.setColor('#111111');
    ctx.setFont(FONT.small);
    var line1 = 'Catch a moving card. It retargets from where you SEE it.';
    var line2 = 'Cards move in native PRESENT frames; JavaScript sleeps.';
    ctx.fillText(line1, Math.max(PAD, Math.floor((env.w - ctx.measureText(line1).width) / 2)), copyY);
    ctx.setColor('#666666');
    ctx.fillText(line2, Math.max(PAD, Math.floor((env.w - ctx.measureText(line2).width) / 2)), copyY + FONT.small + 10);
  },

  destroy(env) {
    env.layers.clear();
  }
};
