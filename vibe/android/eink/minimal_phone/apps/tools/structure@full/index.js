// Project Structure — paged diagrams for this repository.
// Uses the generic pager shell with a purpose-built view so diagrams stay
// readable on the 600x800 e-ink display.

var PAGES = [
  {
    title: 'Repository map',
    spec: 'view.structure@full()',
      params: {
        kind: 'repo',
        text: 'Top-level repository layout. Runtime widgets live under the minimal_phone platform tree.'
    }
  },
  {
    title: 'Widget tree',
    spec: 'view.structure@full()',
      params: {
        kind: 'widgets',
        text: 'Directory names derive specs. apps/tools/structure@full becomes app.structure@full().'
    }
  },
  {
    title: 'Runtime owners',
    spec: 'view.mermaid@full()',
    params: {
      mermaid:
        'sequenceDiagram\n' +
        '  participant N as Native C\n' +
        '  participant M as Widget map\n' +
        '  participant J as QuickJS engine\n' +
        '  participant W as JS widget\n' +
        '  N->>M: scan tree\n' +
        '  M-->>N: spec to file\n' +
        '  N->>J: load module\n' +
        '  J->>W: init(env)\n' +
        '  N->>J: input tick\n' +
        '  J->>W: render(ctx)\n' +
        '  W-->>J: ctx calls\n' +
        '  J-->>N: pixels\n' +
        '  N->>N: present\n',
      text: 'Native C owns input and pixels. The QuickJS engine loads modules and exposes ctx/env. JS owns widget behavior.'
    }
  },
  {
    title: 'Composition',
    spec: 'view.structure@full()',
      params: {
        kind: 'composition',
        text: 'Apps navigate by spec. Parents embed child widgets with env.render and embedded true.'
    }
  },
  {
    title: 'State and data',
    spec: 'view.structure@full()',
    params: {
      kind: 'state',
      text: 'Use env.state for saved UI state, cache for live handles, and vibe/data for curated files.'
    }
  },
  {
    title: 'Development loop',
    spec: 'view.structure@full()',
    params: {
      kind: 'dev',
      text: 'On-device JS edits hot reload. New directories need a stdlib rewrite to rebuild the spec map.'
    }
  }
];

module.exports = {
  name: 'app.structure',
  params: {},

  // Was: pager at full bleed with controls:false and margin:0. Measured on the
  // host runner, that screen registered hit_zones=0 -- nothing tappable at all.
  // No Back (so only the Escape key left the screen, and the Kindle has no
  // keyboard), no page indicator, and no hint that 3 more pages existed behind
  // an undiscoverable swipe. A full-screen app gets the standard skeleton.
  render: function(ctx, env) {
    setAppTask(env, 'Structure');
    ctx.clear('#FFFFFF');
    ctx.setColor('#000000');

    // Title comes from the pager, which publishes the current page's name via
    // '_modalHdr' while it renders -- i.e. after we need it. Draw last frame's,
    // then repaint the band if this frame's differs, the same two-pass
    // modal_host uses. Header height is constant, so nothing below reflows.
    var hdr = env.cacheShared && env.cacheShared('_modalHdr');
    var title = (hdr && hdr.title) || 'Structure';
    var y = drawHeader(ctx, env, title);

    env.render('app.pager@full()', {
      x: 0,
      y: y,
      w: env.w,
      h: env.h - y,
      embedded: true,
      params: {
        demoVersion: 'project-structure-v3',
        controls: true,
        margin: PAD,
        pages: PAGES
      }
    });

    var hdr2 = env.cacheShared && env.cacheShared('_modalHdr');
    var title2 = (hdr2 && hdr2.title) || 'Structure';
    if (title2 !== title) {
      ctx.setColor('#FFFFFF');
      ctx.fillRect(0, 0, env.w, y);
      ctx.setColor('#000000');
      drawHeader(ctx, env, title2);
    }
  }
};
