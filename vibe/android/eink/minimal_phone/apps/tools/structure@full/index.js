// Project Structure — paged diagrams for this repository.
// Uses the generic pager shell with a purpose-built view so diagrams stay
// readable on the 600x800 e-ink display.

var PAGES = [
  {
    title: 'Repository Map',
    spec: 'view.structure@full()',
      params: {
        kind: 'repo',
        text: 'Top-level repository layout. Runtime widgets live under the minimal_phone platform tree.'
    }
  },
  {
    title: 'Widget Tree',
    spec: 'view.structure@full()',
      params: {
        kind: 'widgets',
        text: 'Directory names derive specs. apps/tools/structure@full becomes app.structure@full().'
    }
  },
  {
    title: 'Runtime Owners',
    spec: 'view.mermaid@full()',
    params: {
      mermaid:
        'sequenceDiagram\n' +
        '  participant N as Native C\n' +
        '  participant M as Widget map\n' +
        '  participant J as JSC bridge\n' +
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
      text: 'Native C owns input and pixels. JSC loads modules and exposes ctx/env. JS owns widget behavior.'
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
    title: 'State and Data',
    spec: 'view.structure@full()',
    params: {
      kind: 'state',
      text: 'Use env.state for saved UI state, cache for live handles, and vibe/data for curated files.'
    }
  },
  {
    title: 'Development Loop',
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

  render: function(ctx, env) {
    setAppTask(env, 'Structure');
    env.render('app.pager@full()', {
      x: 0,
      y: 0,
      w: env.w,
      h: env.h,
      embedded: true,
      params: {
        demoVersion: 'project-structure-v2',
        controls: false,
        margin: 0,
        pages: PAGES
      }
    });
  }
};
