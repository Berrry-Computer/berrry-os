// Compatibility wrapper: app.mermaid delegates to the generic file-backed pager.

function childParams(env) {
  var p = env.params || {};
  var params = {};
  for (var k in p) params[k] = p[k];
  params.path = p.path || p.pagesPath || 'ui/chords-audio/pages.json';
  return params;
}

function forwardResult(env) {
  var p = env.params || {};
  if (!p._embedId) return;
  var result = takeEmbedResult(env, p._embedId);
  if (result) emitEmbedResult(env, result);
}

function mermaidTree(env) {
  return ui.zstack({ key: 'mermaid' }, [ui.widget('app.pager@full()', {
    key: 'pager', x: 0, y: 0, w: env.w, h: env.h, params: childParams(env),
    focus: true  // arrow keys page with no tap first (no onInput here)
  })]);
}

module.exports = {
  name: 'app.mermaid',
  // Shown by agents and apps in app.modal_host or inline in the terminal,
  // which draw the way out; not a launcher app (tools/audit-back.sh).
  modalChild: true,
  params: {},

  // Retained tree (uiTreeMode): the pager as a ui.widget over the whole
  // screen. The child renders after render(), so what it reported is
  // forwarded on the next layout. Embedded and without a layer engine
  // render() paints the same tree, child included, and forwards at once.
  layout: function(env) {
    if (!uiTreeMode(env)) return null;
    forwardResult(env);
    return mermaidTree(env);
  },

  render: function(ctx, env) {
    ctx.clear(THEME.bg);
    if (uiTreeMode(env)) return;
    uiPaintTree(ctx, env, mermaidTree(env));
    forwardResult(env);
  }
};
