// Generic host for a "berrry modal" widget, pushed onto the REAL nav stack
// (env.navigate) instead of being drawn as an overlay inside the terminal. The
// engine renders only the top-of-stack widget, so the terminal doesn't run
// while a modal is up — no input double-landing, no manual gating, and Back is
// handled by the nav stack like any other screen.
//
// The terminal stashes {spec, params, tab} in cacheShared under a key and
// navigates here with that key (navigate's own params are size-limited, so the
// payload rides in cacheShared). We draw the chrome (Back + title + optional
// child action), render the child embedded below it, and pop ourselves when the
// child emits an embed result or Back is pressed.
//
// A child drives the header by publishing cacheShared('_modalHdr', {title,
// action}); a tap on the action is reported back via '_modalActionFired'.

function shortSpec(spec) { return (spec || '').replace(/^app\./, '').replace(/@.*$/, ''); }

function titleFor(hdr, data) {
  return (hdr && hdr.title) || (data && data.params && data.params.q)
    || (data && shortSpec(data.spec)) || 'Modal';
}

function optsFor(hdr) {
  var opts = null;
  if (hdr && hdr.action) {
    opts = opts || {};
    opts.actions = [{ label: hdr.action, id: 'modal_action', filled: true }];
  }
  if (hdr && hdr.subtitle) { opts = opts || {}; opts.subtitle = hdr.subtitle; }
  return opts;
}

// NOT converted to onInput, deliberately. The runner clears the input pulse
// before calling render when the top-level widget exports onInput, so a host
// that did so would leave every child reading env.input during render (i.e.
// every widget not yet converted) with nothing to read. Verified with a probe:
// under a parent exporting onInput the child saw hit=undefined; under this
// one it sees the real hit. Children that keep their input in onInput are
// dispatched by env.render itself.
module.exports = {
  name: 'app.modal_host',

  render: function (ctx, env) {
    var k = env.params && env.params.k;
    var data = (k && env.cacheShared) ? env.cacheShared(k) : null;

    function cleanup() {
      if (k) env.cacheShared(k, null);
      env.cacheShared('_modalHdr', null);
      env.cacheShared('_modalActionFired', null);
      env.cacheShared('_modalSubview', null);
      env.cacheShared('_modalBackToChild', null);
    }

    // Back (Esc / back-zone tap / hardware Back) — detected in our own coord
    // space via backPressed(). If the child is showing a sub-view (it published
    // '_modalSubview'), don't pop the modal: signal the child to pop its own
    // view first ('_modalBackToChild') and fall through to render it. Only pop
    // the modal when the child is at its root.
    if (backPressed(env)) {
      var childSubview = env.cacheShared && env.cacheShared('_modalSubview');
      if (childSubview) { env.cacheShared('_modalBackToChild', 1); }
      else { cleanup(); env.back(); return; }
    }
    ctx.clear('#FFFFFF');
    ctx.setColor('#000000');

    // Header: title + optional child-published right-action.
    var hdr = env.cacheShared && env.cacheShared('_modalHdr');
    var title = titleFor(hdr, data);
    var opts = optsFor(hdr);
    var y = drawHeader(ctx, env, title, opts);
    if (env.input.hit === 'modal_action') env.cacheShared('_modalActionFired', 1);

    // No payload? Show a state (NOT env.back — that could loop with the chip
    // re-firing) and let Back get out.
    if (!data || !data.spec) {
      ctx.setFont(FONT.body);
      centerText(ctx, 'No modal data', y + 40, env.w);
      return;
    }

    // Don't let the tap that opened us (still held across the navigate) click
    // through onto the child's buttons (drawButton hit-tests by geometry).
    if (!env.scratch('ready')) {
      if (env.input.touch && env.input.touch.active) return;  // header only until release
      env.scratch('ready', 1);
    }

    var cp = {};
    for (var pk in (data.params || {})) cp[pk] = data.params[pk];
    var embedId = 'modal:' + (k || 'data') + ':' + data.spec;
    cp._embedId = embedId;
    cp._hitOffsetX = 0;
    cp._hitOffsetY = y;
    cp._focused = true;
    var spec = data.spec.indexOf('(') >= 0 ? data.spec : data.spec + '()';
    env.render(spec, { x: 0, y: y, w: env.w, h: env.h - y, embedded: true, params: cp });
    var result = takeEmbedResult(env, embedId);
    if (result) {
      var value = result && result.value != null ? result.value : result;
      if (data.tab != null && env.termWrite) env.termWrite(String(value) + '\r', data.tab);
      else {
        var token = cp._resultToken || cp.resultToken || data.resultToken;
        if (token) env.cacheShared('_result:' + token, { v: value });
      }
      cleanup();
      env.back();
      return;
    }

    // The child publishes its real title into _modalHdr during that render. If
    // it changed because of a swipe/page turn, repaint just the header band in
    // this same frame so the title and page content stay in sync.
    var hdr2 = env.cacheShared && env.cacheShared('_modalHdr');
    var title2 = titleFor(hdr2, data);
    if (hdr2 && title2 !== title) {
      ctx.setColor('#FFFFFF');
      ctx.fillRect(0, 0, env.w, y);
      ctx.setColor('#000000');
      var y2 = drawHeader(ctx, env, title2, optsFor(hdr2));
      if (y2 !== y) env.timeout(1);
    }
  }
};
