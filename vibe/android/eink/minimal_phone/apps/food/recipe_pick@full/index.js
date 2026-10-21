// Self-contained design-choice pager for the recipe detail layout. Wraps the 4
// variant previews so the terminal box needs only one spec line (a big
// multi-param app.pick box balloons past the scanned screen and won't parse).
// Swipe / arrows / pager arrows to flip; tap "Pick" (modal header) to choose.

var OPTS = [
  { spec: 'app.recipe_lanes@full',    label: 'Swimlanes' },
  { spec: 'app.recipe_split@full',    label: 'Split' },
  { spec: 'app.recipe_timeline@full', label: 'Timeline' },
  { spec: 'app.recipe_card@full',     label: 'Card' },
  { spec: 'app.recipe_matrix@full',   label: 'Matrix' },
  { spec: 'app.recipe_cook@full',     label: 'Cook mode' }
];

module.exports = {
  name: 'app.recipe_pick',

  // Input is handled here; render() is draw-only. The modal header handshake
  // (_modalHdr / _modalActionFired) stays in render because it is cacheShared
  // traffic, not input -- same split as app.pick@full.
  onInput: function (events, env) {
    return eachInputEvent(env, events, function (env) {
      if (handleBack(env)) return true;
      var n = OPTS.length;
      var page = Math.max(0, Math.min((env.state.page | 0), n - 1));
      var before = page;
      var input = env.input || {};
      var sw = input.swipe;
      if (sw && sw.active) {
        if (sw.dir === 'left' && page < n - 1) page++;
        else if (sw.dir === 'right' && page > 0) page--;
      }
      if (input.key === 'ArrowRight' && page < n - 1) page++;
      if (input.key === 'ArrowLeft' && page > 0) page--;
      if (input.hit === '_page_next' && page < n - 1) page++;
      if (input.hit === '_page_prev' && page > 0) page--;
      env.state.page = page;
      return page !== before;
    });
  },

  render: function (ctx, env) {
    var W = env.w, H = env.h, n = OPTS.length;
    ctx.clear('#FFFFFF'); ctx.setColor('#000000');
    if (env.state.page == null) env.state.page = 0;
    var page = Math.max(0, Math.min(env.state.page | 0, n - 1));

    // Modal header: title + a "Pick" right-action; fire -> reply the label.
    if (env.cacheShared) {
      env.cacheShared('_modalHdr', { title: 'Recipe layout', action: 'Pick' });
      if (env.cacheShared('_modalActionFired')) {
        env.cacheShared('_modalActionFired', null);
        // Persist the choice so app.recipes can adopt it, and reply the label.
        env.cacheShared('_recipeLayout', OPTS[page].label);
        emitEmbedResult(env, { type: 'submit', value: OPTS[page].label });
        return;
      }
    }

    env.state.page = page;

    // Caption (round 4): the option name as a caps section label, a plain
    // "N of M" caption on the right margin.
    var y = sectionLabel(ctx, env, OPTS[page].label, GAP, { right: (page + 1) + ' of ' + n });

    // Pager pinned to the bottom, one rule above it — drawn BEFORE the child
    // render (env.render zeroes the draw offset on return).
    var pagerH = uiPagerHeight(env), pagerY = H - pagerH, bandTop = pagerY - GAP - RULE;
    ctx.setColor('#000000');
    drawRule(ctx, env, bandTop);
    drawPageIndicator(ctx, env, page, n, PAD, pagerY, W - PAD * 2, pagerH);

    // Preview fills the space above the rule.
    var cTop = y, cH = bandTop - GAP - cTop;
    if (cH > 32) {
      var spec = OPTS[page].spec + '()';
      ctx.clip(PAD, cTop, W - PAD * 2, cH);
      env.render(spec, { x: PAD, y: cTop, w: W - PAD * 2, h: cH, embedded: true });
      ctx.unclip();
    }
  }
};
