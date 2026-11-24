var volume = require('./_volume.js');

var _volumes = null;
var _maxVolumes = null;
var _ringerMode = -1;
var _loaded = false;

var RINGER_MODES = [
  { label: 'Normal', mode: 2 },
  { label: 'Vibrate', mode: 1 },
  { label: 'Silent', mode: 0 }
];

var STREAMS = [
  { name: 'Ring', stream: 2 },
  { name: 'Media', stream: 3 },
  { name: 'Alarm', stream: 4 },
  { name: 'Notification', stream: 5 }
];

// Volume/ringer control (lib/_volume.js): Android AudioManager.
function audioAvailable(env) {
  return volume.control(env);
}

// iOS: the media volume and output route can be read, not set; the ringer
// is the hardware switch. Show what the system reports and say where to go.
function volumeOnly(env) {
  return volume.statusOnly(env);
}

function renderVolumeStatus(ctx, env) {
  var W = env.w;
  var st = volume.status(env);
  ctx.clear('#FFFFFF');
  ctx.setColor('#000000');
  var y = drawHeader(ctx, env, 'Sound');
  var pct = Math.round(Math.max(0, Math.min(1, +st.volume || 0)) * 100);
  ctx.setFont(FONT.body);
  ctx.fillText('Media volume', PAD, y);
  rightText(ctx, pct + '%', y, W);
  y += FONT.body + GAP;
  var barH = uiSize(24, env);
  ctx.setLineWidth(uiLine(env, 2));
  ctx.strokeRect(PAD, y, W - PAD * 2, barH);
  ctx.setLineWidth(1);
  ctx.fillRect(PAD, y, Math.round((W - PAD * 2) * pct / 100), barH);
  y += barH + GAP * 3;
  ctx.fillText('Output', PAD, y);
  rightText(ctx, st.route || 'None', y, W);
  y += FONT.body + GAP;
  ctx.fillRect(PAD, y, W - PAD * 2, RULE);
  y += RULE + GAP * 2;
  ctx.setFont(FONT.small);
  var lines = wrapText(ctx, 'Change volume with the volume buttons or Control Center. Ringer, alert and alarm sounds are set in iOS Settings; apps cannot change them.', W - PAD * 2);
  for (var i = 0; i < lines.length; i++) { ctx.fillText(lines[i], PAD, y); y += FONT.small + GAP; }
}

function loadAudioState(env) {
  if (!audioAvailable(env)) return;
  volume.load(env, STREAMS.map(function(st) { return st.stream; }), function(res) {
    _volumes = res.volumes;
    _maxVolumes = res.max;
    _ringerMode = res.ringer;
    _loaded = true;
  });
}

function setVolume(env, stream, vol) {
  if (!audioAvailable(env)) return;
  if (!_volumes) return;
  _volumes[stream] = vol;
  volume.setVolume(env, stream, vol);
}

function setRingerMode(env, mode) {
  if (!audioAvailable(env)) return;
  if (!_volumes) return;
  _ringerMode = mode;
  volume.setRingerMode(env, mode);
}

module.exports = {
  name: 'app.sound',
  params: {},

  init(env) {
    initState(env, { selected: 0 });
    loadAudioState(env);
  },

  // Selection, volume changes and ringer mode all happen here; render() draws.
  onInput(events, env) {
    return eachInputEvent(env, events, function(env) {
      var s = env.state;
      if (handleBack(env)) return true;
      if (!audioAvailable(env)) return false;
      if (!_loaded) return false;

      var input = env.input || {};
      var hit = input.hit;

      if (hit && hit.indexOf('vol_') === 0) {
        s.selected = parseInt(hit.slice(4), 10);
        return true;
      }
      if (hit && hit.indexOf('mode_') === 0) {
        var m = RINGER_MODES[parseInt(hit.slice(5), 10)];
        if (m) setRingerMode(env, m.mode);
        return true;
      }

      // Arrow keys: up/down select stream, left/right adjust volume
      var changed = false;
      if (input.key === 'ArrowUp') { s.selected = Math.max(0, s.selected - 1); changed = true; }
      if (input.key === 'ArrowDown') { s.selected = Math.min(STREAMS.length - 1, s.selected + 1); changed = true; }

      var selStream = STREAMS[s.selected];
      if (input.key === 'ArrowRight' && _volumes && _maxVolumes) {
        var newVol = Math.min((_volumes[selStream.stream] || 0) + 1, _maxVolumes[selStream.stream] || 15);
        setVolume(env, selStream.stream, newVol);
        changed = true;
      }
      if (input.key === 'ArrowLeft' && _volumes) {
        var newVol2 = Math.max((_volumes[selStream.stream] || 0) - 1, 0);
        setVolume(env, selStream.stream, newVol2);
        changed = true;
      }
      return changed;
    });
  },

  // Retained tree (uiTreeMode): header and one card for the sliders and the
  // ringer keys. The iOS read-only status screen stays immediate. Without a
  // layer engine render() paints the same tree.
  layout(env) {
    if (volumeOnly(env) || !audioAvailable(env) || !uiTreeMode(env)) return null;
    return soundTree(env);
  },

  render(ctx, env) {
    if (volumeOnly(env)) { renderVolumeStatus(ctx, env); return; }
    if (!audioAvailable(env)) {
      drawUnavailable(ctx, env, 'Sound',
        'Volume and ringer control need Android audio services, which this device does not provide.');
      return;
    }
    ctx.clear('#FFFFFF');
    if (!uiTreeMode(env)) uiPaintTree(ctx, env, soundTree(env));
  },

  destroy(env) { env.cancelTimers(); }
};

function soundTree(env) {
  var W = env.w, H = env.h;
  var s = env.state;
  var top = uiHeaderHeight(env);
  var hdr = ui.header(env, 'Sound');

  if (!_loaded) {
    env.timer(300);
    return ui.zstack({ key: 'sound' }, [hdr, ui.canvas({
      key: 'body', x: 0, y: top, w: W, h: H - top, origin: 'widget', zones: true,
      deps: ['loading', W, H], transition: _UI_CUT,
      draw: function(ctx) {
        ctx.setColor('#000000');
        ctx.setFont(FONT.body);
        centerText(ctx, 'Loading audio settings...', H / 2, W);
      }
    }).enter({ opacity: 1, scale: 1 })]);
  }

  // The selected row's band starts GAP above the first row: the card does too.
  // z 21: it overlaps the header's blank band and was drawn after it.
  var bodyY = top - GAP;
  return ui.zstack({ key: 'sound' }, [hdr, ui.canvas({
    key: 'body', x: 0, y: bodyY, w: W, h: H - bodyY, z: 21, origin: 'widget', zones: true,
    deps: [_volumes, _maxVolumes, _ringerMode, s.selected, env.input.pressed, W, H, top],  // lint-render-input: allow
    transition: _UI_CUT,
    draw: function(ctx) {
      ctx.setColor('#000000');
      var y = top;
      // Volume sliders.
      // Row metrics are measured, not literal: PAD/GAP/FONT are scaled by the
      // native layer (dpi/160), so the old fixed 52px row and 120px label column
      // were shorter than one line of text on the 420dpi phone -- rows drew on
      // top of each other and the sliders sat across the labels.
      ctx.setFont(FONT.body);
      var lineH = ctx.measureText('Mg').height;
      var rowH = Math.max(52, lineH + GAP * 3);
      var labelW = 0;
      for (var li = 0; li < STREAMS.length; li++) {
        var lw = ctx.measureText(STREAMS[li].name).width;
        if (lw > labelW) labelW = lw;
      }
      labelW += GAP * 2;
      ctx.setFont(FONT.small);
      var pctW = ctx.measureText('100%').width + GAP;

      for (var i = 0; i < STREAMS.length; i++) {
        var stream = STREAMS[i];
        var vol = _volumes ? (_volumes[stream.stream] || 0) : 0;
        var maxVol = _maxVolumes ? (_maxVolumes[stream.stream] || 15) : 15;
        var pct = Math.round(vol / maxVol * 100);
        var isSelected = i === s.selected;

        if (isSelected) {
          ctx.fillRect(0, y - GAP, W, rowH);
          ctx.setColor('#FFFFFF');
        }

        ctx.setFont(FONT.body);
        ctx.fillText(stream.name, PAD, y);

        // Bar
        var barX = PAD + labelW;
        var barW = W - barX - PAD - pctW;
        var barH = Math.max(12, Math.round(lineH / 2));
        var barY = y + Math.floor((lineH - barH) / 2);
        ctx.setLineWidth(uiLine(env, 2));
        ctx.strokeRect(barX, barY, barW, barH);
        ctx.setLineWidth(1);
        var fillW = Math.floor(barW * vol / maxVol);
        if (fillW > 0) ctx.fillRect(barX, barY, fillW, barH);

        // Percentage
        ctx.setFont(FONT.small);
        ctx.fillText(pct + '%', barX + barW + GAP, y + 2);

        if (isSelected) ctx.setColor('#000000');

        // Hit zones for +/-
        env.hitZone(barX, y - GAP, barW, rowH, 'vol_' + i);

        y += rowH;
        ctx.fillRect(PAD, y - RULE, W - PAD * 2, RULE);
      }

      y += GAP * 3;

      // Ringer mode: a caps section label over joined keys, the current one on.
      y = sectionLabel(ctx, env, 'Ringer mode', y);
      var modes = RINGER_MODES, cur = -1;
      for (var mi = 0; mi < modes.length; mi++) if (_ringerMode === modes[mi].mode) cur = mi;
      var modeH = Math.max(48, uiPx(env, 56));
      drawSegmented(ctx, env, modes.map(function (m) { return m.label; }),
                    PAD, y, W - PAD * 2, modeH, cur, 'mode_');
      y += modeH + GAP * 3;

      // Instructions
      ctx.setFont(FONT.small);
      centerText(ctx, 'Up/Down: select stream', y, W);
      y += FONT.small + GAP;
      centerText(ctx, 'Left/Right: adjust volume', y, W);
    }
  }).enter({ opacity: 1, scale: 1 })]);
}
