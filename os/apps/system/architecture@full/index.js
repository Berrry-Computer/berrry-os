// Architecture — paged diagrams of the system layers (docs/architecture.md).
// Same skeleton as app.structure: header with Back over the generic pager.

var PAGES = [
  {
    title: 'System layers',
    spec: 'view.mermaid@full()',
    params: {
      mermaid: 'flowchart TD\n apps[Apps and widgets] --> services[Shared JS services]\n services --> kernel[JS kernel]\n kernel --> engine[Shared C engine + QuickJS]\n engine --> host[Device host]',
      text: 'Widgets draw and handle input in JavaScript. The engine supplies primitives; each host connects them to its device.'
    }
  },
  {
    title: 'Device hosts',
    spec: 'view.mermaid@full()',
    params: {
      mermaid: 'flowchart TD\n widgets[Shared widgets + JS kernel] --> engine[Shared C engine]\n engine --> android[Android host]\n engine --> ios[iOS host]\n engine --> mac[Mac host]\n engine --> kindle[Kindle host]',
      text: 'One engine runs on Android, iOS, Mac and Kindle through the BerrryHost table. Widgets check env.capabilities for optional features.'
    }
  },
  {
    title: 'Input flow',
    spec: 'view.mermaid@full()',
    params: {
      mermaid: 'flowchart TD\n input[Touch or keyboard] --> host[Host captures input]\n host --> engine[Engine dispatches]\n engine --> kernel[JS kernel: gestures + focus]\n kernel --> widget[Widget onInput]\n widget --> render[Render updated screen]',
      text: 'The kernel decides gesture, focus and bubbling policy. Widgets respond in onInput and draw in render.'
    }
  },
  {
    title: 'Drawing a frame',
    spec: 'view.mermaid@full()',
    params: {
      mermaid: 'flowchart TD\n widget[Widget render] --> canvas[Canvas primitives]\n canvas --> raster[Engine raster + layers]\n raster --> damage[Changed regions]\n damage --> display[Host presents display]',
      text: 'Widgets draw into the shared renderer. The engine tracks damage and the host presents the result.'
    }
  },
  {
    title: 'State and services',
    spec: 'view.mermaid@full()',
    params: {
      mermaid: 'flowchart TD\n widget[Widget] --> state[env.state]\n state --> disk[Persisted JSON]\n widget --> api[Shared service helpers]\n api --> native[Host capabilities]\n widget --> children[Child widgets via env.render]',
      text: 'State persists per widget instance. Shared helpers wrap platform services; widgets compose children with env.render.'
    }
  }
];

var PAGER_PARAMS = {
  demoVersion: 'architecture-v2',
  controls: true,
  margin: PAD,
  pages: PAGES
};

module.exports = {
  name: 'app.architecture',
  params: {},

  // Tree mode: the header card over the pager as a retained child; the pager
  // publishes the page title via '_modalHdr' (see app.structure).
  layout: function(env) {
    if (!uiTreeMode(env)) return null;
    var y = uiHeaderHeight(env);
    return ui.zstack({ key: 'architecture' }, [
      ui.header(env, architectureTitle(env)),
      ui.widget('app.pager@full()', { key: 'pager', x: 0, y: y, w: env.w, h: env.h - y,
                                      retained: true, focus: true, params: PAGER_PARAMS })
    ]);
  },

  render: function(ctx, env) {
    ctx.clear(THEME.bg);
    if (uiTreeMode(env)) return;
    setAppTask(env, 'Architecture');
    ctx.setColor(THEME.ink);

    var title = architectureTitle(env);
    var y = drawHeader(ctx, env, title);
    env.render('app.pager@full()', {
      x: 0, y: y, w: env.w, h: env.h - y,
      embedded: true,
      focus: true,  // arrow keys page with no tap first (no onInput here)
      params: PAGER_PARAMS
    });

    // The pager may have changed the title this frame: repaint the band.
    var title2 = architectureTitle(env);
    if (title2 !== title) {
      ctx.setColor(THEME.bg);
      ctx.fillRect(0, 0, env.w, y);
      ctx.setColor(THEME.ink);
      drawHeader(ctx, env, title2);
    }
  }
};

function architectureTitle(env) {
  var hdr = env.cacheShared && env.cacheShared('_modalHdr');
  return (hdr && hdr.title) || 'Architecture';
}
