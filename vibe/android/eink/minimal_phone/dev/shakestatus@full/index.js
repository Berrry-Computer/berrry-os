// Status card for the shake-to-edit work (docs/shake-to-edit.md), shown from
// a Claude turn as a modal. Static pages on the stdlib pageList pager.

var PAGES = [
  { title: 'Pipeline', rows: [
    ['h', 'shake → accelerometer → service.shake → handoff → terminal'],
    ['p', 'A JNI SensorEventListener feeds x,y,z. 3 spikes over 2.2g within 800 ms is a shake, then a 3 s cooldown.'],
    ['p', 'The service reads the on-screen app from the saved nav stack, finds its folder and opens a new Claude session there.'],
    ['h', 'Files'],
    ['p', 'docs/shake-to-edit.md — design'],
    ['p', 'lib/_shake.js — sensor, detector, spec → dir'],
    ['p', 'services/shake/index.js — handoff'],
    ['p', 'Pushed: 059ee202 (doc), 1c85922e (code)']
  ]},
  { title: 'Checks', rows: [
    ['ok', 'Listener registers (logcat)'],
    ['ok', 'Readings arrive: 1.00g at rest'],
    ['ok', 'spec → dir right for launcher, weather, chess, testbed_runner, clock widget; unknown gives null'],
    ['ok', 'No handle leaks after ~300 events'],
    ['no', 'Real shake → terminal: NOT TESTED, needs your hand']
  ]},
  { title: 'Try it', rows: [
    ['p', 'Open any app (e.g. Weather) and shake hard about 3 times. The terminal should open a Claude session on that app.'],
    ['p', 'Nothing happens? logcat | rg shake: says why. Never triggers? Lower SPIKE_G in lib/_shake.js.'],
    ['p', 'Ignored in terminal, claude, agent, modal_host. Off on Kindle and iOS (no env.jni).'],
    ['h', 'Gaps'],
    ['p', 'Screen off + wake lock: a pocket shake could fire.'],
    ['p', 'No off switch in Settings yet.'],
    ['p', 'Git: local main = origin. 9 local edits that conflicted are in stash@{0}; remote moved to Berrry-Computer/berrry-os.']
  ]}
];

function drawPage(ctx, p, x, y, w, bottom) {
  for (var i = 0; i < p.rows.length && y < bottom; i++) {
    var kind = p.rows[i][0], text = p.rows[i][1];
    var indent = 0;
    if (kind === 'h') { ctx.setFont(FONT.body, 'bold'); y += GAP; }
    else ctx.setFont(FONT.body);
    if (kind === 'ok' || kind === 'no') {
      ctx.setFont(FONT.body, 'bold');
      ctx.fillText(kind === 'ok' ? '✓' : '✗', x, y);
      ctx.setFont(FONT.body);
      indent = ctx.measureText('✓  ').width;
    }
    var lh = textHeight(ctx) + 4;
    var lines = wrapText(ctx, text, w - indent);
    for (var j = 0; j < lines.length && y < bottom; j++) {
      ctx.fillText(lines[j], x + indent, y);
      y += lh;
    }
    y += GAP;
  }
}

module.exports = {
  name: 'app.shakestatus',

  // Standard pager: live slide on VSYNC, one-refresh swipe on INK, arrow
  // keys and the indicator's prev/next taps (same as gallery).
  onInput: function(events, env) {
    return eachInputEvent(env, events, function(env) {
      var meta = env.cache('_pageList:page');
      if (meta && meta.y != null) {
        var live = pageSwipeInput(env, { stateKey: 'page', total: PAGES.length,
                                         y: meta.y, h: meta.h });
        if (live) return { handled: live.handled, repaint: live.repaint };
      }
      // totalPages explicitly: the count pageList caches is not there before
      // its first render (and is per process), and without it every swipe
      // clamps to page 0.
      return pageListInput(env, { stateKey: 'page', totalPages: PAGES.length });
    });
  },

  render: function(ctx, env) {
    var W = env.w, H = env.h, pad = PAD;
    var page = Math.max(0, Math.min(PAGES.length - 1, env.state.page || 0));
    ctx.clear('#FFFFFF');
    ctx.setColor('#000000');

    var y = pad;
    ctx.setFont(FONT.title, 'bold');
    ctx.fillText('Shake to edit: ' + PAGES[page].title, pad, y);
    y += textHeight(ctx) + GAP;
    ctx.fillRect(pad, y, W - pad * 2, RULE);
    y += RULE + GAP * 2;

    var pagerH = 72;
    var bandH = H - y - pagerH - GAP;
    // Own the page band so a swipe that starts on it is addressed to us, not
    // to a host we are embedded in (modal_host): the kernel routes a gesture
    // to the owner of the zone under the finger at DOWN.
    env.hitZone(0, y, W, bandH, 'ss_band');
    pageList(ctx, env, {
      items: PAGES, y: y, h: bandH, rowH: bandH, stateKey: 'page',
      managed: true, version: 1,
      renderItem: function(i, x, iy, w) { drawPage(ctx, PAGES[i], x, iy, w, iy + bandH); }
    });
  }
};
