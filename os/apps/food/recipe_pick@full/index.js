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
  // Shown by agents and apps in app.modal_host or inline in the terminal,
  // which draw the way out; not a launcher app (tools/audit-back.sh).
  modalChild: true,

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

  // Retained tree (uiTreeMode): one card for the caption, rule and pager,
  // the preview as a ui.widget child. Embedded (modal_host, the usual case)
  // and hosts without a layer engine paint the same tree from render().
  layout: function (env) { return uiTreeMode(env) ? pickTree(env) : null; },

  render: function (ctx, env) {
    ctx.clear('#FFFFFF');
    if (!uiTreeMode(env)) uiPaintTree(ctx, env, pickTree(env));
  }
};

function pickTree(env) {
  var W = env.w, H = env.h, n = OPTS.length;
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
      return ui.zstack({ key: 'rpick' }, []);
    }
  }

  env.state.page = page;

  // Caption (round 4): the option name as a caps section label, a plain
  // "N of M" caption on the right margin; sectionLabel's height, for layout.
  var y = GAP + FONT.label + GAP;

  // Pager pinned to the bottom, one rule above it.
  var pagerH = uiPagerHeight(env), pagerY = H - pagerH, bandTop = pagerY - GAP - RULE;
  var pr = env.input.pressed || null;  // lint-render-input: allow
  // Cards around the preview (a ui.widget draws on the base, under the
  // cards): the caption, and the rule + pager. In a layer tree the pager is
  // ui.pagerIndicator (drawPageIndicator makes engine cards of its own on
  // VSYNC); painted, the card draws drawPageIndicator as before. That card
  // spans the screen, transparent above the band, so the chevrons draw
  // untransformed (a texture offset rounds their edges differently).
  var tree = uiTreeMode(env);
  var kids = [ui.canvas({
    key: 'cap', x: 0, y: 0, w: W, h: y, origin: 'widget', zones: true,
    deps: [W, page], transition: _UI_CUT,
    draw: function (ctx) {
      ctx.setColor('#FFFFFF'); ctx.fillRect(0, 0, W, y);
      sectionLabel(ctx, env, OPTS[page].label, GAP, { right: (page + 1) + ' of ' + n });
    }
  }).enter({ opacity: 1, scale: 1 }), ui.canvas({
    key: 'pager', x: 0, y: 0, w: W, h: H, origin: 'widget', zones: true,
    deps: [W, H, page, tree, tree ? null : pr], transition: _UI_CUT,
    draw: function (ctx) {
      ctx.setColor('#FFFFFF'); ctx.fillRect(0, bandTop, W, H - bandTop);
      ctx.setColor('#000000');
      drawRule(ctx, env, bandTop);
      if (!tree) drawPageIndicator(ctx, env, page, n, PAD, pagerY, W - PAD * 2, pagerH);
    }
  }).enter({ opacity: 1, scale: 1 })];
  if (tree) kids.push(ui.pagerIndicator(env, { key: 'ind', page: page, count: n,
                                               x: PAD, y: pagerY, w: W - PAD * 2, h: pagerH }));

  // Preview fills the space above the rule.
  var cTop = y, cH = bandTop - GAP - cTop;
  if (cH > 32) {
    kids.push(ui.widget(OPTS[page].spec + '()', { x: PAD, y: cTop, w: W - PAD * 2, h: cH }));
  }
  return ui.zstack({ key: 'rpick' }, kids);
}
