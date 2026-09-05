// App audit — classifies every apps/ directory as a home app, a helper
// sub-view, an AI/infra widget, or "ambiguous", and flags the home apps that
// are missing an icon or Back support. Meant to be shown as a berrry modal:
// modal_host draws the Back + title chrome and renders this embedded below.

var ROWS = [
  { head: 'HOME APPS — all clean' },
  { label: 'recipes',   tag: 'icon+back' },
  { label: 'structure', tag: 'icon+back' },

  { head: 'ORPHANED — unreachable' },
  { label: 'stopwatch', tag: 'has icon' },
  { label: 'sfmon',     tag: 'no icon' },

  { head: 'REDUNDANT' },
  { label: 'alarm', tag: 'clock has it' },

  { head: 'EVENT WIDGETS — AI-launched' },
  { label: 'matchbingo, matchgroup', tag: 'WC26' },
  { label: 'matchvibe',              tag: 'WC26' },

  { head: 'HELPERS — sub-views (ok)' },
  { label: 'event, matchdetail',        tag: 'detail' },
  { label: 'mapsearch, eventedit',      tag: 'nav' },
  { label: 'venue_detail, recipe_pick', tag: 'modal' },
  { label: 'kindle_unsupported',        tag: 'fallback' },

  { head: 'AI / DATA WIDGETS (ok)' },
  { label: 'ask, pick, citypick', tag: 'loop' },
  { label: 'claude',              tag: 'in launcher' },
  { label: 'modal_host',          tag: 'host' },
  { label: 'schedule, roadtrip',  tag: 'data' },
  { label: 'dotgraph/mermaid/pager', tag: 'render' }
];

module.exports = {
  name: 'app.app_audit',

  render: function (ctx, env) {
    var W = env.w, H = env.h;
    var embedded = isEmbedded(env);
    ctx.clear('#FFFFFF');
    ctx.setColor('#000000');

    var top = 0;
    if (embedded) {
      if (env.cacheShared) env.cacheShared('_modalHdr', { title: 'App Audit' });
      top = GAP;
    } else {
      top = drawHeader(ctx, env, 'App Audit');
    }

    var rowH = 40;
    pageList(ctx, env, {
      items: ROWS,
      y: top,
      h: H - top - GAP - uiPagerHeight(env),
      rowH: rowH,
      cols: 1,
      stateKey: 'auditPage',
      managed: true,
      renderItem: function (i, x, y, w) {
        var r = ROWS[i];
        if (r.head) {
          ctx.setColor('#000000');
          ctx.fillRect(x, y + rowH - 4, w, RULE);
          ctx.setFont(FONT.small);
          ctx.fillText(r.head, x, y + (rowH - FONT.small) / 2 - 4);
          ctx.fillText(r.head, x + 1, y + (rowH - FONT.small) / 2 - 4);
          return;
        }
        ctx.setColor('#000000');
        ctx.setFont(FONT.body);
        var ty = y + (rowH - FONT.body) / 2;
        ctx.fillText(r.label, x, ty);
        if (r.tag) {
          ctx.setFont(FONT.small);
          rightText(ctx, r.tag, y + (rowH - FONT.small) / 2, w);
        }
      }
    });

  },

  // Input lives here; render() is draw-only.
  onInput: function (events, env) {
    return eachInputEvent(env, events, function (env) {
      if (!isEmbedded(env) && handleBack(env)) return true;
      return pageListInput(env, { stateKey: 'auditPage' }).changed;
    });
  }
};
