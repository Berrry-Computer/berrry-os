// Compatibility wrapper: app.mermaid delegates to the generic file-backed pager.

module.exports = {
  name: 'app.mermaid',
  params: {},

  render: function(ctx, env) {
    var p = env.params || {};
    var childParams = {};
    for (var k in p) childParams[k] = p[k];
    childParams.path = p.path || p.pagesPath || 'ui/chords-audio/pages.json';
    env.render('app.pager@full()', {
      x: 0,
      y: 0,
      w: env.w,
      h: env.h,
      embedded: true,
      params: childParams
    });
    if (p._embedId) {
      var result = takeEmbedResult(env, p._embedId);
      if (result) emitEmbedResult(env, result);
    }
  }
};
