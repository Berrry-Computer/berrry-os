// dev.gesturetest@full — regression fixture for "one finger, one navigation".
//
// This widget is the shape that broke: it runs its own page transition off the
// drag, then leaves the shared pager helper to handle keys and taps. The end of
// a drag is reported twice (drag.ended, then a swipe pulse for the same
// finger), so without spendGesture() the fling pages a second time and the
// widget skips a page.
//
// Drive it with scripts/test-gestures.sh, which plays a scripted gesture
// through dev/testbed_runner@full and checks the page counts published below.
// Every decision it makes is published to cacheShared so the harness can assert
// on numbers instead of pixels.

var TOTAL = 4;

module.exports = {
  name: 'app.gesturetest',

  init(env) {
    initState(env, { page: 0 });
  },

  _publish(env, via) {
    var log = env.cacheShared('_gesturetest') || { steps: [] };
    log.page = env.state.page;
    log.via = via;
    log.steps = (log.steps || []).concat([via + ':' + env.state.page]);
    env.cacheShared('_gesturetest', log);
  },

  onInput(events, env) {
    var self = this;
    return eachInputEvent(env, events, function() {
      var s = env.state;
      var drag = env.input.drag || {};

      // The widget's own live transition: a decisive horizontal drag commits a
      // page when the finger lifts.
      if (drag.ended && Math.abs((drag.x || 0) - (drag.startX || 0)) > 100) {
        var step = (drag.x || 0) < (drag.startX || 0) ? 1 : -1;
        s.page = ((s.page + step) % TOTAL + TOTAL) % TOTAL;
        // Without this line the fling below pages again and the test fails --
        // which is the whole point of the fixture.
        spendGesture(env);
        self._publish(env, 'drag');
        return claimed(true);
      }

      var nav = pageListInput(env, { stateKey: 'page', totalPages: TOTAL, wrap: true });
      if (nav.handled) self._publish(env, 'helper');
      return { handled: nav.handled, repaint: nav.changed };
    });
  },

  render(ctx, env) {
    // The harness clears the published log to start a run; init() does not run
    // again for an instance that is still alive, so this is where a run resets.
    if (!env.cacheShared('_gesturetest')) {
      env.state.page = 0;
      this._publish(env, 'start');
    }
    ctx.clear('#FFFFFF');
    ctx.setColor('#111111');
    var y = drawHeader(ctx, env, 'GESTURE TEST');
    ctx.setFont(FONT.title);
    centerText(ctx, 'PAGE ' + (env.state.page + 1) + ' / ' + TOTAL,
               y + Math.round(env.h * 0.3), env.w);
    var log = env.cacheShared('_gesturetest') || {};
    ctx.setFont(FONT.small);
    centerText(ctx, 'via ' + (log.via || '-'), y + Math.round(env.h * 0.3) + FONT.title + GAP, env.w);
    var pagerH = uiPagerHeight(env);
    drawPageIndicator(ctx, env, env.state.page, TOTAL, PAD, env.h - GAP - pagerH,
                      env.w - PAD * 2, pagerH, { wrap: true });
  }
};
