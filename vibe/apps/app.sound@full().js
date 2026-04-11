var _audioManager = 0;
var _volumes = null;
var _maxVolumes = null;
var _ringerMode = -1;
var _loaded = false;

var STREAMS = [
  { name: 'Ring', stream: 2 },
  { name: 'Media', stream: 3 },
  { name: 'Alarm', stream: 4 },
  { name: 'Notification', stream: 5 }
];

function loadAudioState(env) {
  var activity = env.jni.getActivity();
  env.jni.call(activity, 'getSystemService', '(Ljava/lang/String;)Ljava/lang/Object;', ['audio'], function(err, mgr) {
    if (err || !mgr) return;
    _audioManager = mgr;
    _volumes = {};
    _maxVolumes = {};

    var pending = STREAMS.length + 1;

    for (var i = 0; i < STREAMS.length; i++) {
      (function(s) {
        env.jni.call(mgr, 'getStreamVolume', '(I)I', [s.stream], function(err2, vol) {
          _volumes[s.stream] = vol || 0;
          env.jni.call(mgr, 'getStreamMaxVolume', '(I)I', [s.stream], function(err3, max) {
            _maxVolumes[s.stream] = max || 15;
            if (--pending === 0) _loaded = true;
          });
        });
      })(STREAMS[i]);
    }

    env.jni.call(mgr, 'getRingerMode', '()I', [], function(err2, mode) {
      _ringerMode = mode || 0;
      if (--pending === 0) _loaded = true;
    });
  });
}

function setVolume(env, stream, vol) {
  if (!_audioManager) return;
  _volumes[stream] = vol;
  env.jni.call(_audioManager, 'setStreamVolume', '(III)V', [stream, vol, 0], function() {});
}

function setRingerMode(env, mode) {
  if (!_audioManager) return;
  _ringerMode = mode;
  env.jni.call(_audioManager, 'setRingerMode', '(I)V', [mode], function() {});
}

module.exports = {
  name: 'app.sound',
  params: {},

  init(env) {
    initState(env, { selected: 0 });
    loadAudioState(env);
  },

  render(ctx, env) {
    var W = env.w, H = env.h;
    var s = env.state;

    if (handleBack(env)) return;

    ctx.clear('#FFFFFF');
    ctx.setColor('#000000');

    var y = drawHeader(ctx, env, 'SOUND');
    y += GAP * 2;

    if (!_loaded) {
      ctx.setFont(FONT.body);
      centerText(ctx, 'Loading audio settings...', H / 2, W);
      env.timer(300);
      return;
    }

    // Arrow keys: up/down select stream, left/right adjust volume
    if (env.input.key === 'ArrowUp') s.selected = Math.max(0, s.selected - 1);
    if (env.input.key === 'ArrowDown') s.selected = Math.min(STREAMS.length - 1, s.selected + 1);

    var selStream = STREAMS[s.selected];
    if (env.input.key === 'ArrowRight' && _volumes && _maxVolumes) {
      var newVol = Math.min((_volumes[selStream.stream] || 0) + 1, _maxVolumes[selStream.stream] || 15);
      setVolume(env, selStream.stream, newVol);
    }
    if (env.input.key === 'ArrowLeft' && _volumes) {
      var newVol2 = Math.max((_volumes[selStream.stream] || 0) - 1, 0);
      setVolume(env, selStream.stream, newVol2);
    }

    // Volume sliders
    for (var i = 0; i < STREAMS.length; i++) {
      var stream = STREAMS[i];
      var vol = _volumes ? (_volumes[stream.stream] || 0) : 0;
      var maxVol = _maxVolumes ? (_maxVolumes[stream.stream] || 15) : 15;
      var pct = Math.round(vol / maxVol * 100);
      var isSelected = i === s.selected;

      if (isSelected) {
        ctx.fillRect(0, y - 4, W, 52);
        ctx.setColor('#FFFFFF');
      }

      ctx.setFont(FONT.body);
      ctx.fillText(stream.name, PAD, y);

      // Bar
      var barX = PAD + 120;
      var barW = W - barX - PAD - 50;
      var barH = 12;
      var barY = y + 4;
      ctx.strokeRect(barX, barY, barW, barH);
      var fillW = Math.floor(barW * vol / maxVol);
      if (fillW > 0) ctx.fillRect(barX, barY, fillW, barH);

      // Percentage
      ctx.setFont(FONT.small);
      ctx.fillText(pct + '%', barX + barW + GAP, y + 2);

      if (isSelected) ctx.setColor('#000000');

      // Hit zones for +/-
      env.hitZone(barX, y - 4, barW, 52, 'vol_' + i);
      if (env.input.hit === 'vol_' + i) s.selected = i;

      y += 52;
      ctx.fillRect(PAD, y - RULE, W - PAD * 2, RULE);
    }

    y += GAP * 3;

    // Ringer mode
    ctx.setFont(FONT.label);
    ctx.fillText('RINGER MODE', PAD, y);
    y += FONT.label + GAP * 2;

    var modes = [
      { label: 'Normal', mode: 2 },
      { label: 'Vibrate', mode: 1 },
      { label: 'Silent', mode: 0 }
    ];
    var modeW = Math.floor((W - PAD * 2 - GAP * 2) / 3);
    for (var i = 0; i < modes.length; i++) {
      var mx = PAD + i * (modeW + GAP);
      var isCurrent = _ringerMode === modes[i].mode;
      drawButton(ctx, env, modes[i].label, mx, y, modeW, 48, 'mode_' + i, { filled: isCurrent });
      if (env.input.hit === 'mode_' + i) {
        setRingerMode(env, modes[i].mode);
      }
    }
    y += 48 + GAP * 3;

    // Instructions
    ctx.setFont(FONT.small);
    centerText(ctx, 'Up/Down: select stream', y, W);
    y += FONT.small + GAP;
    centerText(ctx, 'Left/Right: adjust volume', y, W);
  },

  destroy(env) { env.cancelTimers(); }
};
