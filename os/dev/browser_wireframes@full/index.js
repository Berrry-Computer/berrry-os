// app.browser_wireframes@full() - browser layout proposals without pager chrome.

var REV = 'window-frame-v5';

var PAGES = [
  {
    title: 'Browser: start',
    spec: 'view.browser_wireframe@full()',
    params: { variant: 'start', rev: REV }
  },
  {
    title: 'Browser: loaded page',
    spec: 'view.browser_wireframe@full()',
    params: { variant: 'loaded', rev: REV }
  },
  {
    title: 'Browser: commands',
    spec: 'view.browser_wireframe@full()',
    params: { variant: 'commands', rev: REV }
  },
  {
    title: 'Browser: tabs',
    spec: 'view.browser_wireframe@full()',
    params: { variant: 'tabs', rev: REV }
  },
  {
    title: 'Browser: find reader',
    spec: 'view.browser_wireframe@full()',
    params: { variant: 'find', rev: REV }
  }
];

module.exports = {
  name: 'app.browser_wireframes',
  params: {},

  render: function(ctx, env) {
    var rev = (env.params && env.params.rev) || REV;
    var pages = [];
    for (var i = 0; i < PAGES.length; i++) {
      var page = PAGES[i];
      var params = {};
      for (var k in page.params) params[k] = page.params[k];
      params.rev = rev;
      pages.push({ title: page.title, spec: page.spec, params: params, id: page.title + ':' + rev });
    }
    env.render('app.pager@full()', {
      x: 0,
      y: 0,
      w: env.w,
      h: env.h,
      embedded: true,
      focus: true,  // arrow keys page with no tap first
      params: {
        demoVersion: rev,
        controls: false,
        margin: 0,
        pages: pages
      }
    });
  }
};
