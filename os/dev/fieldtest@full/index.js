// Renders drawTextField with a long focused value to verify it clips + scrolls
// to keep the tail/cursor in view (vibe-testbed 'app.fieldtest@full()').
module.exports = {
  name: 'app.fieldtest',
  init: function(env) {
    initState(env, { helperText: '' });
  },
  render: function (ctx, env) {
    ctx.clear('#FFFFFF');
    ctx.setColor('#000000');
    ctx.setFont(FONT.body);
    var longTxt = 'This is a fairly long answer that should scroll to keep the cursor visible';
    drawTextField(ctx, env, longTxt, PAD, 80, env.w - PAD * 2, 52, null, { focused: true });
    drawTextField(ctx, env, 'short', PAD, 160, env.w - PAD * 2, 52, null, { focused: true });
    drawTextField(ctx, env, '', PAD, 240, env.w - PAD * 2, 52, null, { focused: false, placeholder: 'Other...' });
    inputField(ctx, env, env.state, 'helperText', {
      id: 'helper_field',
      x: PAD,
      y: 320,
      w: env.w - PAD * 2,
      h: 52,
      placeholder: 'inputField helper'
    });
  }
};
