// Test page for WPE iframe GL compositing bug
// After fix: iframes should show colored rectangles, not black
var _loaded = false;
var _lastH = 0;

module.exports = {
  init: function(env) {
    _loaded = false;
    _lastH = 0;
  },

  render: function(ctx, env) {
    ctx.clear('#ffffff');
    var y = drawHeader(ctx, env, 'GL Iframe Test');
    if (handleBack(env)) return;

    var contentH = env.h - y;
    if (_lastH !== contentH) { env.web.setViewHeight(contentH); _lastH = contentH; }

    if (!_loaded) {
      _loaded = true;
      // W3Schools iframe test page - has iframes with content
      env.web.load('https://www.w3schools.com/html/html_iframe.asp');
    }

    if (env.web.ready() || env.web.dirty()) {
      env.web.draw(0, y, env.w, contentH);
    } else {
      ctx.setFont(FONT.body);
      ctx.setColor('#000000');
      ctx.fillText('Loading...', PAD, y + 40);
      env.timer(200);
    }

    env.timer(500);
  }
};
