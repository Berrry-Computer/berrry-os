// Camera UI for hosts whose camera provider is 'native' (lib/_camera.js):
// capture and preview stay in the host.
var Cam = require('_camera').native;
var deadline = 0;
var qrActionText = '';
// Each capture also goes to the device photo library while "Photos" is on
// (lib/_photos.js; iOS asks for add-only access on the first one).
var Photos = require('_photos');
var _pushed = null;      // the last capture handed to Photos
function pushToPhotos(env, s, status) {
  if (!s.toPhotos || !status.path || status.path === _pushed || !Photos.available(env)) return;
  _pushed = status.path;
  Photos.save(env, status.path);
}
function webQR(text) { return /^https?:\/\/[^\s]+$/i.test(text || ''); }
// A pill over the live feed: opaque ink with paper text, readable on any
// image (an outline would vanish into it).
function pill(ctx, env, label, x, y, w, h, id, on) {
  var down = pressing(env, x, y, w, h) || pressedId(env, id);
  var inv = on ? !down : down;
  ctx.setAntialias(true);
  ctx.setColor(inv ? '#FFFFFF' : '#000000');
  ctx.fillRoundRect(x, y, w, h, Math.floor(h / 2));
  ctx.setAntialias(false);
  ctx.setColor(inv ? '#000000' : '#FFFFFF');
  var m = ctx.measureText(label);
  ctx.fillText(label, x + (w - m.width) / 2, y + (h - m.height) / 2, w - 8);
  env.hitZone(x, y, w, h, id);
}

function renderContent(ctx, env, s, status, W, H) {
  var ready = status.state === 'ready';
  ctx.clear('#000000');
  setAppTask(env, 'Camera');
  // The whole screen is the preview (center-cropped to it).
  Cam.setRect(env, 0, 0, W, H);
  if (ready) {
    ctx.clearRect(0, 0, W, H);
    env.hitZone(0, 0, W, H, 'focus_preview');
  } else {
    ctx.setColor('#FFFFFF'); ctx.setFont(FONT.body);
    centerText(ctx, status.state === 'permission' ? 'Camera permission requested' : 'Starting camera...', Math.floor(H / 2), W);
  }
  if (deadline && !ready) deadline = 0;
  if (deadline && Date.now() >= deadline) { deadline = 0; Cam.capture(env, !!s.bw); }
  qrActionText = status.qr || '';
  // At least 7 mm (uiMinTouchPx); the shutter 1.4x the 9 mm comfortable size.
  var h = Math.max(uiMinTouchPx(env), uiTouchSize(env, 64, {min:64,max:88}));
  var top = uiHeaderTopInset(env) + GAP;
  // Top: Back, Flash.
  ctx.setFont(FONT.body);
  var bw = Math.max(buttonWidth(ctx, '‹ Back') + PAD, h * 2);
  pill(ctx, env, '‹ Back', PAD, top, bw, h, 'back_btn');
  var fw = Math.max(buttonWidth(ctx, 'Flash on') + PAD, h * 2);
  pill(ctx, env, s.flash ? 'Flash on' : 'Flash', W - PAD - fw, top, fw, h, 'torch', s.flash);
  if (Photos.available(env)) {
    var pw = Math.max(buttonWidth(ctx, '+ Photos') + PAD, h * 2);
    pill(ctx, env, s.toPhotos ? '+ Photos' : 'Photos', W - PAD - fw - GAP - pw, top, pw, h, 'to_photos', s.toPhotos);
  }
  pushToPhotos(env, s, status);
  // Bottom: Gallery | shutter | Flip, toggles above, a notice above those.
  var shutterD = Math.max(Math.round(h * 1.5), Math.round(uiComfortTouchPx(env) * 1.4));
  var shutterTop = H - PAD * 2 - shutterD, cy = shutterTop + shutterD / 2;
  var sideW = Math.min(uiTouchSize(env, 150, {min:110,max:240}), (W - shutterD - PAD * 4) / 2);
  var sideY = Math.round(cy - h / 2);
  pill(ctx, env, status.path ? 'Saved ›' : 'Gallery', PAD, sideY, sideW, h, 'open_gallery');
  pill(ctx, env, 'Flip', W - PAD - sideW, sideY, sideW, h, 'flip');
  var cx = W / 2, r = shutterD / 2;
  var down = pressing(env, cx - r, shutterTop, shutterD, shutterD) || pressedId(env, 'shutter');
  ctx.setAntialias(true);
  ctx.setColor('#FFFFFF');
  ctx.setLineWidth(uiLine(env, 4));
  ctx.drawCircle(cx, cy, r - 2);
  if (ready && !status.capturing && !down) ctx.fillCircle(cx, cy, r - uiLine(env, 4) - 6);
  if (deadline || status.capturing) {
    ctx.setColor('#000000');
    ctx.fillCircle(cx, cy, r - uiLine(env, 4) - 6);
    ctx.setColor('#FFFFFF'); ctx.setFont(FONT.title, 'bold');
    var t = deadline ? String(Math.ceil((deadline - Date.now()) / 1000)) : '…';
    var tm = ctx.measureText(t);
    ctx.fillText(t, cx - tm.width / 2, cy - tm.height / 2);
  }
  ctx.setAntialias(false);
  env.hitZone(Math.round(cx - r), shutterTop, shutterD, shutterD, 'shutter');
  ctx.setFont(FONT.small);
  var tgY = shutterTop - GAP * 2 - h, tw = (W - PAD * 2 - GAP * 3) / 4;
  var evText = s.ev ? (s.ev > 0 ? '+' : '') + s.ev.toFixed(1) : '';
  pill(ctx, env, s.timerSec ? s.timerSec + 's' : 'Timer', PAD, tgY, tw, h, 'timer', !!s.timerSec);
  pill(ctx, env, s.bw ? 'B&W' : 'Color', PAD + (tw + GAP), tgY, tw, h, 'bw', s.bw);
  pill(ctx, env, s.ev < 0 ? 'EV ' + evText : 'EV -', PAD + 2 * (tw + GAP), tgY, tw, h, 'evdn', s.ev < 0);
  pill(ctx, env, s.ev > 0 ? 'EV ' + evText : 'EV +', PAD + 3 * (tw + GAP), tgY, tw, h, 'evup', s.ev > 0);
  var noteY = tgY - GAP - h;
  if (qrActionText) {
    var canOpen = webQR(qrActionText) && !!env.openUrl;
    var qw = canOpen ? (W - PAD * 2 - GAP) / 2 : W - PAD * 2;
    pill(ctx, env, truncateText(ctx, 'Copy: ' + qrActionText, qw - PAD), PAD, noteY, qw, h, 'qr_copy');
    if (canOpen) pill(ctx, env, 'Open QR link', PAD + qw + GAP, noteY, qw, h, 'qr_open');
  } else if (status.error) {
    var ew = Math.min(W - PAD * 2, buttonWidth(ctx, status.error) + PAD * 2);
    pill(ctx, env, status.error, (W - ew) / 2, noteY, ew, h, 'cam_note');
  }
  if (deadline) env.timer(100); else env.cancelTimers();
}

module.exports = {
  init: function(env) {
    initState(env, {timerSec:0, bw:false, ev:0, flash:false, toPhotos:true});
    deadline = 0; qrActionText = '';
    Cam.start(env); Cam.flash(env, env.state.flash); Cam.exposure(env, env.state.ev);
    _pushed = (Cam.status(env) || {}).path || null;   // an earlier capture is not new
  },
  destroy: function(env) { deadline = 0; env.cancelTimers(); Cam.stop(env); },
  onInput: function(events, env) {
    return eachInputEvent(env, events, function(env) {
      var s = env.state, input = env.input || {}, hit = input.hit;
      if (backPressed(env)) { deadline = 0; Cam.stop(env); return true; }
      if (hit === 'to_photos') { s.toPhotos = !s.toPhotos; return true; }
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
    // A preview under the canvas: the content style (docs/design-system.md,
    // "App styles"), the feed edge to edge with the controls over it.
    if (status.behind && !((status.state === 'error' || status.state === 'interrupted') && !status.qr))
      return renderContent(ctx, env, s, status, W, H);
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
    // The preview is a host window over the canvas: nothing can be drawn on
    // it, so it runs edge to edge between the header and one control bar.
    var buttonH = uiTouchSize(env, 64, {min:64,max:90});
    var smallH = uiTouchSize(env, 56, {min:56,max:80});
    var shutterD = Math.round(buttonH * 1.3);
    var bottom = H - PAD, shutterTop = bottom - shutterD, cy = shutterTop + shutterD / 2;
    var settingsY = shutterTop - GAP * 2 - smallH;
    qrActionText = status.qr || '';
    var qrY = settingsY - buttonH - GAP;
    var previewBottom = (qrActionText ? qrY : settingsY) - GAP;
    var previewH = Math.max(1, previewBottom - y);
    Cam.setRect(env, 0, y, W, previewH);
    if (status.state === 'ready') env.hitZone(0, y, W, previewH, 'focus_preview');
    else {
      ctx.setFont(FONT.body);
      centerText(ctx, status.state === 'permission' ? 'Camera permission requested' : 'Starting camera...', y + GAP * 2, W);
    }
    if (deadline && status.state !== 'ready') deadline = 0;
    if (deadline && Date.now() >= deadline) { deadline = 0; Cam.capture(env, !!s.bw); }
    if (qrActionText) {
      var canOpen = webQR(qrActionText) && !!env.openUrl;
      var qrWidth = canOpen ? (W - PAD * 2 - GAP) / 2 : W - PAD * 2;
      ctx.setFont(FONT.small);
      drawButton(ctx, env, truncateText(ctx, 'Copy: ' + qrActionText, qrWidth - GAP * 2), PAD, qrY, qrWidth, buttonH, 'qr_copy');
      if (canOpen) drawButton(ctx, env, 'Open QR link', PAD + qrWidth + GAP, qrY, qrWidth, buttonH, 'qr_open');
    }
    // Settings: one row of toggles; an active one is filled.
    ctx.setFont(FONT.small);
    var sw = (W - PAD * 2 - GAP * 4) / 5;
    var evText = s.ev ? (s.ev > 0 ? '+' : '') + s.ev.toFixed(1) : '';
    var settings = [
      [s.flash ? 'Flash on' : 'Flash', 'torch', s.flash],
      [s.timerSec ? s.timerSec + 's' : 'Timer', 'timer', !!s.timerSec],
      [s.bw ? 'B&W' : 'Color', 'bw', s.bw],
      [s.ev < 0 ? 'EV ' + evText : 'EV -', 'evdn', s.ev < 0],
      [s.ev > 0 ? 'EV ' + evText : 'EV +', 'evup', s.ev > 0]
    ];
    for (var i = 0; i < settings.length; i++)
      drawButton(ctx, env, settings[i][0], PAD + i * (sw + GAP), settingsY, sw, smallH, settings[i][1], {on: settings[i][2]});
    // Gallery | shutter | Flip. The gallery label doubles as the save notice.
    ctx.setFont(FONT.body);
    var sideW = Math.min(uiTouchSize(env, 160, {min:120,max:260}), (W - shutterD - PAD * 4) / 2);
    var sideY = Math.round(cy - buttonH / 2);
    var galleryLabel = status.error ? 'Error' : status.path ? 'Saved ›' : 'Gallery';
    drawButton(ctx, env, galleryLabel, PAD, sideY, sideW, buttonH, 'open_gallery');
    drawButton(ctx, env, 'Flip', W - PAD - sideW, sideY, sideW, buttonH, 'flip');
    var cx = W / 2, r = shutterD / 2, sx = Math.round(cx - r);
    var ready = status.state === 'ready' && !status.capturing;
    var down = pressing(env, sx, shutterTop, shutterD, shutterD) || pressedId(env, 'shutter');
    ctx.setColor('#000000');
    ctx.setAntialias(true);
    ctx.setLineWidth(uiLine(env, 3));
    ctx.drawCircle(cx, cy, r - 2);
    if (ready && !down) ctx.fillCircle(cx, cy, r - uiLine(env, 3) - 6);
    if (deadline || status.capturing) {
      ctx.setFont(FONT.body, 'bold');
      var t = deadline ? String(Math.ceil((deadline - Date.now()) / 1000)) : '…';
      var m = ctx.measureText(t);
      ctx.fillText(t, cx - m.width / 2, cy - FONT.body / 2);
    }
    ctx.setAntialias(false);
    env.hitZone(sx, shutterTop, shutterD, shutterD, 'shutter');
    if (deadline) env.timer(100); else env.cancelTimers();
  }
};
