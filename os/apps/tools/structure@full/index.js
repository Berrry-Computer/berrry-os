// Project Structure — paged diagrams for this repository.
// Uses the generic pager shell with a purpose-built view so diagrams stay
// readable on the 600x800 e-ink display.

var PAGES = [
  {
    title: 'Repository map',
    spec: 'view.structure@full()',
      params: {
        kind: 'repo',
        text: 'Top-level repository layout. Runtime widgets live under os/.'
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

var PAGER_PARAMS = {
  demoVersion: 'project-structure-v3',
  controls: true,
  margin: PAD,
  pages: PAGES
};

module.exports = {
  name: 'app.structure',
  params: {},

  // Was: pager at full bleed with controls:false and margin:0. Measured on the
  // host runner, that screen registered hit_zones=0 -- nothing tappable at all.
  // No Back (so only the Escape key left the screen, and the Kindle has no
  // keyboard), no page indicator, and no hint that 3 more pages existed behind
  // an undiscoverable swipe. A full-screen app gets the standard skeleton.
  //
  // Tree mode: the header card over the pager as a retained child. The pager
  // publishes the current page's name via '_modalHdr' when it lays out (after
  // us) and asks for one more frame when it changes, which redraws the header.
  layout: function(env) {
    return uiTreeMode(env) ? structureTree(env) : null;
  },

  render: function(ctx, env) {
    ctx.clear(THEME.bg);
    if (uiTreeMode(env)) return;
    setAppTask(env, 'Structure');
    ctx.setColor(THEME.ink);

    // Painted: draw last frame's title, then repaint the band if this frame's
    // differs, the same two-pass modal_host uses. Header height is constant,
    // so nothing below reflows.
    var title = structureTitle(env);
    var y = drawHeader(ctx, env, title);

    env.render('app.pager@full()', {
      x: 0,
      y: y,
      w: env.w,
      h: env.h - y,
      embedded: true,
      focus: true,  // arrow keys page with no tap first (no onInput here)
      params: PAGER_PARAMS
    });

    var title2 = structureTitle(env);
    if (title2 !== title) {
      ctx.setColor(THEME.bg);
      ctx.fillRect(0, 0, env.w, y);
      ctx.setColor(THEME.ink);
      drawHeader(ctx, env, title2);
    }
  }
};

function structureTitle(env) {
  var hdr = env.cacheShared && env.cacheShared('_modalHdr');
  return (hdr && hdr.title) || 'Structure';
}

function structureTree(env) {
  var y = uiHeaderHeight(env);
  return ui.zstack({ key: 'structure' }, [
    ui.header(env, structureTitle(env)),
    ui.widget('app.pager@full()', { key: 'pager', x: 0, y: y, w: env.w, h: env.h - y,
                                    retained: true, focus: true, params: PAGER_PARAMS })
  ]);
}
