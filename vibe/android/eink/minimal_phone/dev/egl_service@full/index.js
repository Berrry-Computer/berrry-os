// EGL Service Test — tests if Android Service process can create EGL context
var _launched = false;

module.exports = {
  init: function(env) {},
  render: function(ctx, env) {
    if (!hasJni(env, 'opengl')) {
      drawUnavailable(ctx, env, 'EGL Service Test',
                      'Launches an Android service to probe EGL.');
      return;
    }
    ctx.clear('#ffffff');
    var y = drawHeader(ctx, env, 'EGL Service Test');
    if (handleBack(env)) return;

    ctx.setFont(FONT.body);
    ctx.setColor('#000000');

    if (!_launched) {
      _launched = true;
      ctx.fillText('Launching EGL test service...', PAD, y + 20);
      ctx.fillText('Check logcat for VibeEGLTest', PAD, y + 50);
      env.jni.callStatic(
        'com/vibe/os/EGLTestLauncher', 'run',
        '(Landroid/app/Activity;)V',
        [env.jni.getActivity()],
        function(err) {
          env.log('EGL test launch: ' + (err || 'sent'));
        }
      );
    } else {
      ctx.fillText('EGL test launched.', PAD, y + 20);
      ctx.fillText('Check logcat:', PAD, y + 50);
      ctx.setFont(14, 'mono');
      ctx.fillText('adb logcat -s VibeEGLTest', PAD, y + 80);
    }
  }
};
