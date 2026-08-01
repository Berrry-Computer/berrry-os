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

    // Navigation: swipe + arrows + pager taps.
    var sw = env.input.swipe;
    if (sw && sw.active) { if (sw.dir === 'left' && page < n - 1) page++; else if (sw.dir === 'right' && page > 0) page--; }
    if (env.input.key === 'ArrowRight' && page < n - 1) page++;
    if (env.input.key === 'ArrowLeft' && page > 0) page--;
    if (env.input.hit === '_page_next' && page < n - 1) page++;
    if (env.input.hit === '_page_prev' && page > 0) page--;
    env.state.page = page;

    // Caption
    var y = GAP;
    ctx.setFont(FONT.section || FONT.title);
    centerText(ctx, OPTS[page].label + '  (' + (page + 1) + '/' + n + ')', y, W);
    y += (FONT.section || FONT.title) + GAP;

    // Pager pinned to the bottom, rule above it — drawn BEFORE the child render
    // (env.render zeroes the draw offset on return).
    var pagerH = 48, pagerY = H - pagerH, bandTop = pagerY - GAP - RULE;
    ctx.setColor('#000000');
    ctx.fillRect(PAD, bandTop, W - PAD * 2, RULE);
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
