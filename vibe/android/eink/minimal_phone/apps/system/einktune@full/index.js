// app.einktune@full - flip the Android system settings that make the whole OS
// and third-party apps render well on e-ink: grayscale, animations off, high
// contrast, invert. Writes go through lib/_android.js settings helpers.
//
// Reality on a stock Minimal Phone: these live in Settings.Secure/Global, which
// need WRITE_SECURE_SETTINGS (a one-time `adb pm grant`, or Shizuku). Without it
// putInt/putFloat return false, so each row falls back to a deep-link that opens
// the exact Settings page. Automate when granted, guide when not.

var android = require('./_android.js');

// Each tune: a primary write (its result drives the row state) plus any extra
// writes, and the Settings page to deep-link when the write is refused.
var ROWS = [
  { key: 'gray',     label: 'Grayscale',         deeplink: 'android.settings.ACCESSIBILITY_SETTINGS' },
  { key: 'anim',     label: 'Animations off',    deeplink: 'android.settings.APPLICATION_DEVELOPMENT_SETTINGS' },
  { key: 'contrast', label: 'High-contrast text', deeplink: 'android.settings.ACCESSIBILITY_SETTINGS' },
  { key: 'invert',   label: 'Invert colors',     deeplink: 'android.settings.ACCESSIBILITY_SETTINGS' }
];

// Module vars (env.state/cache no-op inside the jni write callbacks).
var _status = {};   // key -> 'on' | 'off' | 'failed'
var _busy = 0;

function rowByKey(k) {
  for (var i = 0; i < ROWS.length; i++) if (ROWS[i].key === k) return ROWS[i];
  return null;
}

// cb for the PRIMARY write of a row: records on/off/failed, clears busy.
function primaryCb(key, on) {
  return function (err, ok) {
    _busy = Math.max(0, _busy - 1);
    _status[key] = (err || !ok) ? 'failed' : (on ? 'on' : 'off');
  };
}
function noop() {}

function applyRow(env, key, on) {
  if (key === 'gray') {
    android.settingsPutInt(env, 'Secure', 'accessibility_display_daltonizer_enabled', on ? 1 : 0, primaryCb(key, on));
    android.settingsPutInt(env, 'Secure', 'accessibility_display_daltonizer', 0, noop); // 0 = monochromacy
  } else if (key === 'anim') {
    var v = on ? 0.0 : 1.0;
    android.settingsPutFloat(env, 'Global', 'window_animation_scale', v, primaryCb(key, on));
    android.settingsPutFloat(env, 'Global', 'transition_animation_scale', v, noop);
    android.settingsPutFloat(env, 'Global', 'animator_duration_scale', v, noop);
  } else if (key === 'contrast') {
    android.settingsPutInt(env, 'Secure', 'high_text_contrast_enabled', on ? 1 : 0, primaryCb(key, on));
  } else if (key === 'invert') {
    android.settingsPutInt(env, 'Secure', 'accessibility_display_inversion_enabled', on ? 1 : 0, primaryCb(key, on));
  }
}

module.exports = {
  name: 'app.einktune',

  onInput: function (events, env) {
    if (!hasJni(env)) return false;
    return eachInputEvent(env, events, function (env) {
      if (handleBack(env)) return true;
      var hit = env.input.hit;
      if (!hit) return false;
      if (hit.indexOf('apply:') === 0) {
        var key = hit.slice(6);
        var on = _status[key] !== 'on';   // toggle
        _busy++;
        applyRow(env, key, on);
        env.timer(300);                    // repaint until the write result lands
        return true;
      }
      if (hit.indexOf('open:') === 0) {
        var r = rowByKey(hit.slice(5));
        if (r) android.openSettings(env, r.deeplink);
        return true;
      }
      return false;
    });
  },

  // Retained tree: header + one card for the note and rows. Without JNI the
  // "Needs Android" screen stays immediate (layout returns null).
  layout: function (env) {
    return hasJni(env) && uiTreeMode(env) ? tuneTree(env) : null;
  },

  render: function (ctx, env) {
    ctx.clear('#FFFFFF');
    if (!hasJni(env)) {
      drawUnavailable(ctx, env, 'E-ink Tune', 'It changes Android system display settings.');
      return;
    }
    if (!uiTreeMode(env)) uiPaintTree(ctx, env, tuneTree(env));
  }
};

function tuneTree(env) {
  var W = env.w, H = env.h;
  var top = uiHeaderHeight(env);
  // Idle: stop the repaint timer once no write is pending.
  if (_busy <= 0) env.cancelTimers();
  var t = env.input && env.input.touch;
  var pr = t && t.down ? t.downX + ',' + t.downY : null;   // lint-render-input: allow
  return ui.zstack({ key: 'tune' }, [
    ui.header(env, 'E-ink Tune'),
    ui.canvas({
      key: 'rows', x: 0, y: top, w: W, h: Math.max(1, H - top), origin: 'widget', zones: true,
      deps: [W, H, top, JSON.stringify(_status), pr], transition: _UI_CUT,
      draw: function (ctx) {
        ctx.setColor('#FFFFFF'); ctx.fillRect(0, top, W, H - top);   // opaque card
        drawTuneRows(ctx, env, top);
      }
    }).enter({ opacity: 1, scale: 1 })
  ]);
}

function drawTuneRows(ctx, env, y) {
  var W = env.w;
  // Honest status line.
  ctx.setColor('#000000');
  ctx.setFont(FONT.small);
  var note = wrapText(ctx, 'Direct apply needs WRITE_SECURE_SETTINGS (adb grant). ' +
    'Until then, Open Settings flips it by hand.', W - PAD * 2);
  // Whole-pixel y: the card draws through a transform, which rounds a
  // fractional line height where the screen used to truncate it.
  for (var ni = 0; ni < note.length; ni++) { ctx.fillText(note[ni], PAD, Math.floor(y)); y += textHeight(ctx) + GAP / 2; }
  y += GAP * 2;

  // Rows. Buttons keep a natural height; a tall screen leaves air below.
  var btnH = Math.max(52, uiPx(env, 60));
  var rowH = FONT.body + GAP + btnH + GAP * 3;
  for (var i = 0; i < ROWS.length; i++) {
    var r = ROWS[i];
    var ry = Math.floor(y + i * rowH);
    var st = _status[r.key] || 'off';

    // Label + current state (a plain caption; bold when on).
    ctx.setColor('#000000');
    ctx.setFont(FONT.body, 'bold');
    ctx.fillText(r.label, PAD, ry);
    var tag = st === 'on' ? 'On' : st === 'failed' ? 'Blocked' : 'Off';
    ctx.setFont(FONT.small, st === 'on' ? 'bold' : undefined);
    rightText(ctx, tag, ry + Math.floor((FONT.body - FONT.small) / 2), W - PAD);

    // Two buttons: Apply (attempt the write) + Open Settings (deep-link).
    var by = ry + FONT.body + GAP;
    var gap = GAP;
    var halfW = Math.floor((W - PAD * 2 - gap) / 2);
    drawButton(ctx, env, st === 'on' ? 'Turn off' : 'Apply',
      PAD, by, halfW, btnH, 'apply:' + r.key, { filled: st !== 'on', size: FONT.body });
    drawButton(ctx, env, 'Open Settings',
      PAD + halfW + gap, by, halfW, btnH, 'open:' + r.key, { size: FONT.body });
  }
}
