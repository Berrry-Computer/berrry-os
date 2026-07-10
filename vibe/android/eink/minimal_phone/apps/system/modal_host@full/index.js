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
// child emits an embed result or Back is pressed. `_inlineReplied` remains a
// compatibility close signal for older widgets.
//
// A child drives the header by publishing cacheShared('_modalHdr', {title,
// action}); a tap on the action is reported back via '_modalActionFired'.

function shortSpec(spec) { return (spec || '').replace(/^app\./, '').replace(/@.*$/, ''); }

module.exports = {
  name: 'app.modal_host',

  render: function (ctx, env) {
    var k = env.params && env.params.k;
    var data = (k && env.cacheShared) ? env.cacheShared(k) : null;

    function cleanup() {
      if (k) env.cacheShared(k, null);
      env.cacheShared('_modalHdr', null);
      env.cacheShared('_modalActionFired', null);
      env.cacheShared('_inlineReplied', null);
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
    // Legacy child replied (tapped a choice / the action) -- pop back to the
    // terminal, where its answer has already landed in the PTY via _replyTab.
    if (env.cacheShared && env.cacheShared('_inlineReplied')) { cleanup(); env.back(); return; }

    ctx.clear('#FFFFFF');
    ctx.setColor('#000000');

    // Header: title + optional child-published right-action.
    var hdr = env.cacheShared && env.cacheShared('_modalHdr');
    var title = (hdr && hdr.title) || (data && data.params && data.params.q)
      || (data && shortSpec(data.spec)) || 'Modal';
    var opts = null;
    if (hdr && hdr.action) {
      opts = opts || {};
      opts.actions = [{ label: hdr.action, id: 'modal_action', filled: true }];
    }
    if (hdr && hdr.subtitle) { opts = opts || {}; opts.subtitle = hdr.subtitle; }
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
    cp._replyTab = data.tab;
    cp._focused = true;
    var spec = data.spec.indexOf('(') >= 0 ? data.spec : data.spec + '()';
    env.render(spec, { x: 0, y: y, w: env.w, h: env.h - y, embedded: true, params: cp });
    var result = takeEmbedResult(env, embedId);
    if (result) {
      var value = result && result.value != null ? result.value : result;
      if (data.tab != null && env.termWrite) env.termWrite(String(value) + '\r', data.tab);
      cleanup();
      env.back();
      return;
    }

    // The child publishes its real title into _modalHdr during that render, one
    // frame after we drew the header above. If it differs from what we drew,
    // nudge a single redraw so the bar shows the child's title (not the spec
    // name). Converges next frame (then title === drawn title, no re-nudge).
    var hdr2 = env.cacheShared && env.cacheShared('_modalHdr');
    if (hdr2 && hdr2.title && hdr2.title !== title) env.timeout(1);
  }
};
