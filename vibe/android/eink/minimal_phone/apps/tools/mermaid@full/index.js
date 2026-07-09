// Compatibility wrapper: app.mermaid delegates to the generic file-backed pager.

module.exports = {
  name: 'app.mermaid',
  params: {},

  render: function(ctx, env) {
    var p = env.params || {};
    env.render('app.pager@full()', {
      x: 0,
      y: 0,
      w: env.w,
      h: env.h,
      embedded: true,
      params: { path: p.path || p.pagesPath || 'ui/chords-audio/pages.json' }
    });
  }
};
