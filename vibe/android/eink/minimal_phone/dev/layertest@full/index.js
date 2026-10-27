// Layer test -- a fixture for the retained-layer engine on every host.
//
// Two retained cards and one painted texture, moved by taps. Host-side gates
// (tools/kindle/layer-test.sh) render it through the QuickJS runner and check:
//   - the layers are on screen (pixels under each card)
//   - a tap on a card is routed through the layer hit test
//   - stepping with taps lands in exactly the frame a fresh render at that
//     step draws (damage-limited composite == full redraw)
//   - stats() reports cadence and damage
// On iOS it is the Core Animation demo: colored cards, one painted texture.
//
// Stats go to env.state.stats, not the screen, so the frame itself stays a
// pure function of the step. A seeded state.from (a step) makes the first
// render create the cards there and animate them to state.step -- a frame
// sequence C composes alone, which is what the damage checks need.
//
// params {mode:"pages"}: a pageList of numbered rows and no layers at all, the
// shape of most list apps. layer-test.sh drags it in steps and counts panel
// refreshes: on VSYNC the page follows the finger (many frames), on INK it
// turns in one frame after the finger lifts.

var KEYS = ['lt:a', 'lt:b', 'lt:p'];
var SWATCHES = ['#e53935', '#fb8c00', '#fdd835', '#43a047', '#1e88e5', '#8e24aa'];

function cardPos(i, step, w, h) {
  var cols = 3, slot = (i + step) % 6;
  var cw = Math.floor((w - 2 * PAD) / cols);
  var top = Math.floor(h * 0.25);
  return {
    cx: PAD + cw * (slot % cols) + Math.floor(cw / 2),
    cy: top + Math.floor(slot / cols) * Math.floor(h * 0.25) + 60
  };
}

module.exports = {
  init: function(env) {
    initState(env, { step: 0, taps: 0, lastHit: '' });
  },

  onInput: function(events, env) {
    if (env.params && env.params.mode === 'pages') {
      return eachInputEvent(env, events, function() {
        var nav = pageListInput(env, { stateKey: 'pg' });
        if (nav.handled && nav.changed) env.state.turns = (env.state.turns || 0) + 1;
        return { handled: nav.handled, repaint: nav.repaint };
      });
    }
    var s = env.state, dirty = false;
    for (var i = 0; i < events.length; i++) {
      var hit = events[i].hit;
      if (hit === 'lt_step') { s.step = (s.step || 0) + 1; dirty = true; }
      else if (hit === 'lt_push') { env.navigate('app.layertest@full()', { mode: 'pages' }); }
      else if (hit && hit.indexOf('lt_card_') === 0) {
        s.lastHit = hit; s.taps = (s.taps || 0) + 1; dirty = true;
      }
    }
    return dirty;
  },

  _renderPages: function(ctx, env) {
    var s = env.state;
    ctx.clear('#ffffff');
    ctx.setColor('#000000');
    ctx.setFont(FONT.title);
    ctx.fillText('Pages', PAD, PAD);
    var top = PAD + FONT.title + GAP * 2;
    var pagerH = uiPagerHeight(env);
    var rowH = 64;
    pageList(ctx, env, {
      items: 40, y: top, h: env.h - top - pagerH - GAP * 2, rowH: rowH,
      stateKey: 'pg', managed: true,
      renderItem: function(i, x, y, w) {
        ctx.setColor(i % 2 ? '#000000' : '#ffffff');
        ctx.fillRect(x, y + 4, w, rowH - 8);
        ctx.setColor(i % 2 ? '#ffffff' : '#000000');
        ctx.setFont(FONT.body);
        ctx.fillText('Row ' + i, x + GAP, y + (rowH - FONT.body) / 2);
        ctx.setColor('#000000');   // the pager below draws in the current color
      }
    });
    s.cadence = env.layers && env.layers.cadence ? env.layers.cadence() : '';
    s.eink = env.screen ? env.screen.eink : null;
  },

  render: function(ctx, env) {
    if (env.params && env.params.mode === 'pages') return this._renderPages(ctx, env);
    var s = env.state, w = env.w, h = env.h;
    ctx.clear('#ffffff');
    ctx.setColor('#000000');
    ctx.setFont(FONT.title);
    ctx.fillText('Layer test', PAD, PAD);
    var titleH = ctx.measureText('Layer test').height;
    ctx.setFont(FONT.small);
    ctx.fillText(env.layers ? 'env.layers present' : 'no env.layers on this host', PAD, PAD + titleH + GAP);
    drawButton(ctx, env, 'Step', w - PAD - 140, PAD, 140, 72, 'lt_step', { filled: true });

    // Immediate-mode color swatches: the raster's own color path (gray on
    // e-ink hosts, RGB on iOS), under the retained layers.
    var sw = Math.floor((w - 2 * PAD) / SWATCHES.length), sy = h - PAD - 72;
    for (var c = 0; c < SWATCHES.length; c++) {
      ctx.setColor(SWATCHES[c]);
      ctx.fillRect(PAD + c * sw, sy, sw - GAP, 72);
    }

    if (!env.layers) {
      // Static fallback: the same cards, immediate mode.
      for (var f = 0; f < 2; f++) {
        var fp = cardPos(f, s.step || 0, w, h);
        ctx.setColor(f ? '#1565c0' : '#c62828');
        ctx.fillRoundRect(fp.cx - 70, fp.cy - 45, 140, 90, 16);
      }
      return;
    }

    var step = s.step || 0;
    var from = typeof s.from === 'number' ? s.from : step;
    s.from = null;
    var fills = ['#c62828', '#1565c0'];
    for (var i = 0; i < 2; i++) {
      var p = cardPos(i, step, w, h), p0 = cardPos(i, from, w, h);
      env.layers.card(KEYS[i], {
        w: 140, h: 90, radius: 16, fontSize: 24, z: i + 1,
        fill: fills[i], border: '#000000', labelColor: '#ffffff',
        label: i ? 'B' : 'A', hit: 'lt_card_' + i,
        cx: p0.cx, cy: p0.cy
      });
      env.layers.to(KEYS[i], { cx: p.cx, cy: p.cy, scale: 1, opacity: 1,
                               duration: 300, ease: 'spring' });
    }

    // A painted texture: drawn once with the ordinary ctx, then retained.
    if (env.layers.paint && env.layers.useTexture) {
      var pp = cardPos(2, step, w, h), pp0 = cardPos(2, from, w, h);
      env.layers.card(KEYS[2], { w: 160, h: 100, radius: 0, z: 3,
                                 fill: '#ffffff', border: '#000000',
                                 hit: 'lt_card_2', cx: pp0.cx, cy: pp0.cy,
                                 rotation: (from % 4) * 15 });
      var tex = this._tex || 0;
      if (!tex || !env.layers.useTexture(KEYS[2], tex)) {
        tex = env.layers.paint(160, 100, function(c) {
          c.setColor('#2e7d32'); c.fillRect(0, 0, 160, 100);
          c.setColor('#fdd835'); c.fillCircle(80, 50, 36);
          c.setColor('#000000'); c.setLineWidth(3); c.strokeRect(0, 0, 160, 100);
          c.setFont(FONT.body); c.fillText('paint', 58, 40);
        });
        this._tex = tex;
        if (tex) env.layers.useTexture(KEYS[2], tex);
      }
      env.layers.to(KEYS[2], { cx: pp.cx, cy: pp.cy, rotation: (step % 4) * 15,
                               duration: 300 });
    }

    var st = env.layers.stats();
    s.stats = { count: st.count, cadence: st.cadence, damage: st.damage,
                compositor: st.compositor || '', animating: st.animating,
                caps: env.capabilities ? !!env.capabilities.layers : null };
    // Which compositor drew the last frame, as a zone UI tests can find
    // (lt_comp_host = Core Animation on iOS). Invisible, never tapped.
    env.hitZone(PAD, PAD, 4, 4, 'lt_comp_' + (st.compositor || 'cpu'));
    // Pushes the pages mode: the nav slide check (layer-test.sh). Invisible.
    env.hitZone(w - 8, h - 8, 4, 4, 'lt_push');
  }
};
