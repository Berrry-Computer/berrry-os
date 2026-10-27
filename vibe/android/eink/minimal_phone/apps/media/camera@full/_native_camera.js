// Camera UI for hosts whose camera provider is 'native' (lib/_camera.js):
// capture and preview stay in the host.
var Cam = require('_camera').native;
var deadline = 0;
var qrActionText = '';
function webQR(text) { return /^https?:\/\/[^\s]+$/i.test(text || ''); }
module.exports = {
  init: function(env) {
    initState(env, {timerSec:0, bw:false, ev:0, flash:false});
    deadline = 0; qrActionText = '';
    Cam.start(env); Cam.flash(env, env.state.flash); Cam.exposure(env, env.state.ev);
  },
  destroy: function(env) { deadline = 0; env.cancelTimers(); Cam.stop(env); },
  onInput: function(events, env) {
    return eachInputEvent(env, events, function(env) {
      var s = env.state, input = env.input || {}, hit = input.hit;
      if (backPressed(env)) { deadline = 0; Cam.stop(env); return true; }
      if (hit === 'open_gallery') { deadline = 0; Cam.stop(env); env.navigate('app.gallery@full()'); return true; }
      if (hit === 'qr_copy' && qrActionText && env.clipboard) { env.clipboard.set(qrActionText); return true; }
      if (hit === 'qr_open' && webQR(qrActionText) && env.openUrl) { deadline = 0; Cam.stop(env); env.openUrl(qrActionText); return true; }
      if (hit === 'camera_retry') { Cam.start(env); return true; }
      if (hit === 'flip') { deadline = 0; Cam.flip(env); Cam.exposure(env, s.ev); return true; }
      if (hit === 'torch') { s.flash = !s.flash; Cam.flash(env, s.flash); return true; }
      if (hit === 'timer') { deadline = 0; s.timerSec = s.timerSec === 0 ? 3 : s.timerSec === 3 ? 10 : 0; return true; }
      if (hit === 'bw') { s.bw = !s.bw; return true; }
      if (hit === 'evup' || hit === 'evdn') {
        s.ev = clamp((s.ev || 0) + (hit === 'evup' ? 0.5 : -0.5), -3, 3);
        Cam.exposure(env, s.ev); return true;
      }
      if (hit === 'focus_preview' && input.touch) { Cam.focus(env, input.touch.x, input.touch.y); return true; }
      if (hit === 'shutter' || input.key === 'VolumeUp' || input.key === 'VolumeDown') {
        var status = Cam.status(env);
        if (deadline) { deadline = 0; return true; }
        if (status.state === 'ready' && !status.capturing) {
          if (s.timerSec) { deadline = Date.now() + s.timerSec * 1000; env.timer(100); }
          else Cam.capture(env, !!s.bw);
        }
        return true;
      }
      return false;
    });
  },
  render: function(ctx, env) {
    var s = env.state, status = Cam.status(env), W = env.w, H = env.h;
    if (status.state === 'idle') Cam.start(env);
    ctx.clear('#FFFFFF'); ctx.setColor('#000000');
    var y = drawHeader(ctx, env, 'Camera');
    // A camera that failed (no device, denied, interrupted) gets one message
    // and a Retry, not the error twice over a row of controls that do nothing.
    // A decoded QR (or the QR fixture) keeps the full screen: its actions
    // still work without a live preview.
    if ((status.state === 'error' || status.state === 'interrupted') && !status.qr) {
      deadline = 0; env.cancelTimers();
      var err = status.error || 'Camera unavailable';
      var denied = /denied|permission/i.test(err);
      var ey = drawEmptyState(ctx, env, y, {
        title: denied ? 'Camera access is off' : 'Camera unavailable',
        body: denied ? 'Allow camera access for Berrry in Settings, then try again.'
          : (/unavailable/i.test(err) ? 'The camera could not start.' : err.replace(/\.?$/, '.')) +
            ' Saved photos are still in the Gallery.',
        action: { label: 'Retry', id: 'camera_retry' }
      });
      // Saved photos stay one tap away.
      ctx.setFont(FONT.body);
      var gH = uiTouchSize(env, 56, { min: 56, max: 104 });
      var gW = Math.min(W - PAD * 2, Math.max(buttonWidth(ctx, 'Gallery') + PAD * 2, uiTouchSize(env, 220, { min: 220, max: 480 })));
      drawButton(ctx, env, 'Gallery', Math.floor((W - gW) / 2), ey + GAP * 2, gW, gH, 'open_gallery');
      return;
    }
    var buttonH = uiTouchSize(env, 64, {min:64,max:90});
    var bottom = H - PAD, shutterY = bottom - buttonH;
    var settingsY = shutterY - buttonH - GAP, actionsY = settingsY - buttonH - GAP;
    qrActionText = status.qr || '';
    var qrY = actionsY - buttonH - GAP;
    var previewBottom = qrActionText ? qrY : actionsY;
    var previewH = Math.max(1, previewBottom - y - FONT.small - GAP * 3);
    Cam.setRect(env, PAD, y, W - PAD * 2, previewH);
    if (status.state === 'ready') env.hitZone(PAD, y, W - PAD * 2, previewH, 'focus_preview');
    else {
      ctx.setFont(FONT.body);
      centerText(ctx, status.state === 'permission' ? 'Camera permission requested' : 'Starting camera...', y + GAP * 2, W);
    }
    if (deadline && status.state !== 'ready') deadline = 0;
    if (deadline && Date.now() >= deadline) { deadline = 0; Cam.capture(env, !!s.bw); }
    ctx.setFont(FONT.small);
    var text = deadline ? 'Photo in ' + Math.ceil((deadline - Date.now()) / 1000) + 's' :
      status.error || (status.path ? 'Photo saved' : 'Tap preview to focus');
    if (qrActionText) text = truncateText(ctx, qrActionText, W - PAD * 2);
    centerText(ctx, text, previewBottom - FONT.small - GAP, W);
    if (qrActionText) {
      var canOpen = webQR(qrActionText) && !!env.openUrl;
      var qrWidth = canOpen ? (W - PAD * 2 - GAP) / 2 : W - PAD * 2;
      drawButton(ctx, env, 'Copy QR text', PAD, qrY, qrWidth, buttonH, 'qr_copy');
      if (canOpen) drawButton(ctx, env, 'Open QR link', PAD + qrWidth + GAP, qrY, qrWidth, buttonH, 'qr_open');
    }
    ctx.setFont(FONT.body);
    var width = (W - PAD * 2 - GAP * 2) / 3;
    drawButton(ctx, env, 'Flip', PAD, actionsY, width, buttonH, 'flip');
    drawButton(ctx, env, s.flash ? 'Flash on' : 'Flash off', PAD + width + GAP, actionsY, width, buttonH, 'torch');
    drawButton(ctx, env, 'Gallery', PAD + (width + GAP) * 2, actionsY, width, buttonH, 'open_gallery');
    var small = (W - PAD * 2 - GAP * 3) / 4;
    ctx.setFont(FONT.small);
    drawButton(ctx, env, 'EV -', PAD, settingsY, small, buttonH, 'evdn');
    drawButton(ctx, env, s.timerSec ? s.timerSec + 's timer' : 'No timer', PAD + small + GAP, settingsY, small, buttonH, 'timer');
    drawButton(ctx, env, s.bw ? 'B&W photo' : 'Color photo', PAD + 2*(small+GAP), settingsY, small, buttonH, 'bw');
    drawButton(ctx, env, 'EV +', PAD + 3*(small+GAP), settingsY, small, buttonH, 'evup');
    ctx.setFont(FONT.body);
    drawButton(ctx, env, deadline ? 'Cancel timer' : status.capturing ? 'Saving...' : 'Take photo', PAD, shutterY, W-PAD*2, buttonH, 'shutter', {filled:status.state==='ready', size: FONT.body});
    if (deadline) env.timer(100); else env.cancelTimers();
  }
};
