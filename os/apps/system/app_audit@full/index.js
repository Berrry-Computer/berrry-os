// App audit — classifies every apps/ directory as a home app, a helper
// sub-view, an AI/infra widget, or "ambiguous", and flags the home apps that
// are missing an icon or Back support. Meant to be shown as a berrry modal:
// modal_host draws the Back + title chrome and renders this embedded below.

var ROWS = [
  { head: 'Home apps', note: 'All clean' },
  { label: 'recipes',   tag: 'icon+back' },
  { label: 'structure', tag: 'icon+back' },

  { head: 'Orphaned', note: 'Unreachable' },
  { label: 'stopwatch', tag: 'has icon' },
  { label: 'sfmon',     tag: 'no icon' },

  { head: 'Redundant' },
  { label: 'alarm', tag: 'clock has it' },

  { head: 'Event widgets', note: 'AI-launched' },
  { label: 'matchbingo, matchgroup', tag: 'WC26' },
  { label: 'matchvibe',              tag: 'WC26' },

  { head: 'Helpers', note: 'Sub-views (ok)' },
  { label: 'event, matchdetail',        tag: 'detail' },
  { label: 'mapsearch, eventedit',      tag: 'nav' },
  { label: 'venue_detail, recipe_pick', tag: 'modal' },
  { label: 'kindle_unsupported',        tag: 'fallback' },

  { head: 'AI / data widgets', note: 'ok' },
  { label: 'ask, pick, citypick', tag: 'loop' },
  { label: 'claude',              tag: 'in launcher' },
  { label: 'modal_host',          tag: 'host' },
  { label: 'schedule, roadtrip',  tag: 'data' },
  { label: 'dotgraph/mermaid/pager', tag: 'render' }
];

module.exports = {
  name: 'app.app_audit',

  // Retained tree (uiTreeMode): header card + the rows as a ui.pageList.
  // Embedded (modal_host, the usual case) and hosts without a layer engine
  // paint the same tree from render().
  layout: function (env) { return uiTreeMode(env) ? auditTree(env) : null; },

  render: function (ctx, env) {
    ctx.clear('#FFFFFF');
    if (!uiTreeMode(env)) uiPaintTree(ctx, env, auditTree(env));
  },

  // Input lives here; render() is draw-only.
  onInput: function (events, env) {
    return eachInputEvent(env, events, function (env) {
      if (!isEmbedded(env) && handleBack(env)) return true;
      return pageListInput(env, { stateKey: 'auditPage' }).changed;
    });
  }
};

function auditTree(env) {
  var W = env.w, H = env.h;
  var top = 0;
  if (isEmbedded(env)) {
    if (env.cacheShared) env.cacheShared('_modalHdr', { title: 'App Audit' });
    top = GAP;
  } else {
    top = uiHeaderHeight(env);
  }

  var rowH = Math.max(40, Math.round(FONT.body * 1.6) + GAP * 2);
  var listH = H - top - GAP - uiPagerHeight(env);
  var kids = [ui.header(env, 'App Audit')];
  kids.push(ui.pageList(env, {
    items: ROWS,
    y: top,
    h: listH,
    rowH: rowH,
    cols: 1,
    stateKey: 'auditPage',
    indicator: true,
    version: [ROWS.length, W],
    renderItem: function (i, x, y, w, ctx) {
      var r = ROWS[i];
      if (r.head) {
        // Round 4: bold caps section label, the note as a plain caption.
        sectionLabel(ctx, env, r.head, y + rowH - FONT.label - GAP, { x: x, w: w, right: r.note });
        return;
      }
      ctx.setColor('#000000');
      ctx.setFont(FONT.body);
      // floor: the page canvas draws under a transform, where a fractional y
      // rounds instead of truncating.
      var ty = y + Math.floor((rowH - FONT.body) / 2);
      ctx.fillText(r.label, x, ty);
      if (r.tag) {
        ctx.setFont(FONT.small);
        var tm = ctx.measureText(r.tag);
        ctx.fillText(r.tag, x + w - tm.width, y + Math.floor((rowH - FONT.small) / 2));
      }
    }
  }));
  return ui.zstack({ key: 'audit' }, kids);
}
