// Test page for WPE iframe GL compositing bug
// After fix: iframes should show colored rectangles, not black
var CONTENT_H = 800 - 72;
var _loaded = false;

module.exports = {
  init: function(env) {
    env.web.setViewHeight(CONTENT_H);
    _loaded = false;
  },

  render: function(ctx, env) {
    ctx.clear('#ffffff');
    var y = drawHeader(ctx, env, 'GL Iframe Test');
    if (handleBack(env)) return;

    if (!_loaded) {
      _loaded = true;
      // W3Schools iframe test page - has iframes with content
      env.web.load('https://www.w3schools.com/html/html_iframe.asp');
    }

    if (env.web.ready() || env.web.dirty()) {
      env.web.draw(0, y, 600, CONTENT_H);
    } else {
      ctx.setFont(FONT.body);
      ctx.setColor('#000000');
      ctx.fillText('Loading...', PAD, y + 40);
      env.timer(200);
    }

    env.timer(500);
  }
};
