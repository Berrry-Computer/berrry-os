// Reload marker 3: keeps module-scope require('_mermaid') fresh after renderer edits.
var Mermaid = require('_mermaid');

module.exports = {
  name: 'view.mermaid',
  params: {},

  render: function(ctx, env) {
    var page = (env.params && env.params.page) || env.params || {};
    if (page.path && env.fs && env.fs.read) {
      var body = env.fs.read(page.path);
      if (body) {
        page = {
          title: page.title,
          mermaid: body,
          text: page.text || page.description || page.caption
        };
      }
    }
    ctx.clear('#FFFFFF');
    Mermaid.renderPage(ctx, page, 0, 0, env.w, env.h);
  }
};
