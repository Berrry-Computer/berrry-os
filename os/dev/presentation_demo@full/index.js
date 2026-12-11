var PAGES = [
  {
    type: 'slide',
    title: 'Shortcut Bug',
    heading: 'Terminal paste shortcuts',
    body: 'The goal is simple: RShift+V should paste, SYM can remain a future modifier path, and Alt+V must keep typing the keyboard symbol.',
    footer: 'Swipe or use arrow keys'
  },
  {
    type: 'slide',
    title: 'Current Map',
    heading: 'Current terminal chords',
    bullets: [
      'RShift is treated as Ctrl by the native input layer.',
      'RShift+V triggers terminal paste.',
      'RShift+C/D/Z send terminal control characters.',
      'RShift+Space sends Tab.',
      'RShift+1..4 switches terminal tabs.'
    ],
    footer: 'RShift is the production shortcut'
  },
  {
    type: 'slide',
    title: 'Failure',
    heading: 'What went wrong',
    body: 'Alt-layer key events can carry Android’s legacy SYM meta bit. That made Alt+V look like a shortcut modifier chord instead of normal symbol typing.',
    bullets: [
      'Alt+V should type * on the Minimal Phone.',
      'The terminal saw sym=true.',
      'The paste branch fired.',
      'Clipboard read then returned null, so it looked like paste was broken.'
    ]
  },
  {
    type: 'slide',
    title: 'Fix',
    heading: 'Native input fix',
    body: 'The native layer no longer trusts AMETA_SYM_ON as a terminal shortcut modifier. Real SYM support stays on the explicit SYM/scancode latch paths.',
    spec: 'view.mermaid@full()',
    params: {
      page: {
        mermaid: 'flowchart TD\n  alt[Alt+V] --> star[types *]\n  rshift[RShift+V] --> paste[paste]\n  sym[SYM+V] -. if delivered .-> paste\n',
        text: 'Alt typing and terminal shortcuts are separated again.'
      }
    }
  },
  {
    title: 'Next Debug',
    type: 'mermaid',
    mermaid: 'flowchart LR\n  test[Keydebug widget] --> plain[Plain V]\n  test --> rs[RShift+V]\n  test --> sym[SYM+V]\n  test --> alt[Alt+V]\n  rs --> log[VibeInput ctrl]\n  sym --> log\n  alt --> star[No paste]\n',
    text: 'Use keydebug/logcat to confirm RShift delivery after the native build can be deployed.'
  }
];

module.exports = {
  name: 'dev.presentation_demo',
  params: {},

  render: function(ctx, env) {
    env.render('app.pager@full()', {
      x: 0,
      y: 0,
      w: env.w,
      h: env.h,
      embedded: true,
      focus: true,  // arrow keys page with no tap first
      params: {
        pages: PAGES
      }
    });
  }
};
