// Test page for WPE iframe GL compositing bug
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
      env.log('GL test: loading example.com');
      env.web.load('https://example.com');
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
