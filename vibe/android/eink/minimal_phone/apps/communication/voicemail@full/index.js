var PAGES = [
  {
    title: 'TLDR',
    spec: 'view.markdown@full()',
    params: {
      body: [
        '# Voicemail plan',
        '',
        '- Make Berrry the default dialer first.',
        '- Then add a VisualVoicemailService.',
        '- Store the inbox in VoicemailContract.',
        '- Carrier VVM support is the main risk.',
        '',
        'Swipe or use the pager controls for the diagrams.'
      ].join('\n')
    }
  },
  {
    title: 'Role path',
    type: 'mermaid',
    mermaid: [
      'flowchart LR',
      '  berry["Berrry app"] --> role["ROLE_DIALER"]',
      '  role --> telecom["Android Telecom"]',
      '  telecom --> calls["In-call UI"]',
      '  telecom --> vvm["VVM binding"]'
    ].join('\n'),
    text: 'Default dialer is the gate for in-call UI and visual voicemail events.'
  },
  {
    title: 'Voicemail flow',
    type: 'mermaid',
    mermaid: [
      'flowchart LR',
      '  carrier["Carrier VVM"] --> svc["VisualVoicemailService"]',
      '  svc --> db["VoicemailContract"]',
      '  db --> ui["Berrry voicemail UI"]',
      '  svc --> audio["Audio download"]',
      '  svc --> text["Transcription if present"]'
    ].join('\n'),
    text: 'JS should render provider state; Java services own the cold-start work.'
  },
  {
    title: 'Ownership',
    type: 'mermaid',
    mermaid: [
      'flowchart LR',
      '  java["Java: Android shims"] --> event["small JSON events"]',
      '  event --> js["JS: product logic"]',
      '  js --> op["platform requests"]',
      '  op --> java',
      '  js --> ui["Berrry UI + policy"]'
    ].join('\n'),
    text: 'Keep Java boring: callbacks, provider writes, direct platform calls. Keep behavior in JS.'
  },
  {
    title: 'Build order',
    type: 'mermaid',
    mermaid: [
      'flowchart TB',
      '  a["1 Dialer role + tel intents"] --> b["2 InCallService"]',
      '  b --> c["3 VVM service skeleton"]',
      '  c --> d["4 VoicemailContract inbox"]',
      '  d --> e["5 Carrier sync + playback"]'
    ].join('\n'),
    text: 'Keep every phase shippable; voicemail comes after dialer is real.'
  },
  {
    title: 'Decision',
    spec: 'view.markdown@full()',
    params: {
      body: [
        '# Decision',
        '',
        'Proceed, but split it:',
        '',
        '1. Ship default dialer + InCallService.',
        '2. Add a read-only voicemail inbox view.',
        '3. Add VisualVoicemailService logging.',
        '4. Keep sync/playback policy in JS.',
        '5. Only then implement carrier sync/audio.',
        '',
        'Do not make voicemail the first dialer milestone. It depends on the dialer role and carrier behavior, so it should ride after the phone app can place, answer, and hang up calls. Java should stay as the privileged Android shim; JS owns the experience.'
      ].join('\n')
    }
  }
];

function widgetForPage(page) {
  if (page.spec) return {
    spec: page.spec,
    params: page.params || {}
  };
  return {
    spec: 'view.mermaid@full()',
    params: { page: page }
  };
}

function applyPageInput(env) {
  var s = env.state;
  var before = s.page || 0;
  var page = before;
  var input = env.input || {};
  var sw = input.swipe;

  if (sw && sw.active) {
    if (sw.dir === 'left') page += 1;
    else if (sw.dir === 'right') page -= 1;
  }

  var k = input.key;
  if (k === 'ArrowRight' || k === 'ArrowDown') page += 1;
  else if (k === 'ArrowLeft' || k === 'ArrowUp') page -= 1;

  if (input.hit === '_page_next') page += 1;
  else if (input.hit === '_page_prev') page -= 1;

  if (page < 0) page = 0;
  if (page >= PAGES.length) page = PAGES.length - 1;
  s.page = page;
  return page !== before;
}

module.exports = {
  name: 'app.voicemail',
  params: {},

  init: function(env) {
    initState(env, { page: 0 });
  },

  // Paging + Back live here; render() is draw-only.
  onInput: function(events, env) {
    return eachInputEvent(env, events, function(env) {
      if (handleBack(env)) return true;
      return applyPageInput(env);
    });
  },

  // Retained tree (uiTreeMode): header, the page's child widget as a
  // ui.widget and the page indicator. Without a layer engine render() paints
  // the same tree (the indicator then drawn as before).
  layout: function(env) { return uiTreeMode(env) ? voicemailTree(env) : null; },

  render: function(ctx, env) {
    ctx.clear('#FFFFFF');
    if (!uiTreeMode(env)) uiPaintTree(ctx, env, voicemailTree(env));
  }
};

function voicemailTree(env) {
  var s = env.state;
  if (s.page == null) s.page = 0;
  if (s.page < 0) s.page = 0;
  if (s.page >= PAGES.length) s.page = PAGES.length - 1;

  var W = env.w, H = env.h, tree = uiTreeMode(env);
  var y = uiHeaderHeight(env);
  var pagerH = uiCompactPagerHeight(env);
  var contentH = H - y - GAP - pagerH;
  var pagerY = H - GAP - pagerH;
  var page = PAGES[s.page], cur = s.page;
  var child = widgetForPage(page);
  child.params._pageKey = page.title || String(s.page);

  var kids = [ui.header(env, 'Voicemail plan'),
              ui.widget(child.spec, { x: 0, y: y, w: W, h: contentH, params: child.params })];
  if (tree) {
    kids.push(ui.pagerIndicator(env, { key: 'ind', page: cur, count: PAGES.length,
                                       x: PAD, y: pagerY, w: W - PAD * 2, h: pagerH }));
  } else {
    kids.push(ui.canvas({ key: 'ind', x: 0, y: pagerY, w: W, h: H - pagerY, origin: 'widget', zones: true,
      deps: [cur, W, H, pagerY, pagerH], transition: _UI_CUT,
      draw: function(ctx) {
        ctx.setColor('#000000');
        drawPageIndicator(ctx, env, cur, PAGES.length, PAD, pagerY, W - PAD * 2, pagerH);
      } }).enter({ opacity: 1, scale: 1 }));
  }
  return ui.zstack({ key: 'voicemail' }, kids);
}
