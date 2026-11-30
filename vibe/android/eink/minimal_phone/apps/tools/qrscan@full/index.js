// app.qrscan — scan QR codes with the rear camera.
//
// The camera is lib/_camera.js's scanSession(): on Android a trimmed Camera2
// pipeline (preview ImageReader only: no JPEG reader, flash, or lens flip).
// Each ~450ms the latest YUV frame's Y
// plane is copied out and run through lib/_qrdecode.js (multi-pass jsQR), and
// a half-scale copy is rotated for the viewfinder. Focus runs in AF_MODE_AUTO
// re-triggered every few seconds and on a tap, since blur is what defeats the
// decoder (rotation and tilt it handles itself). On a hit the camera is torn
// down and the result screen offers Open / Copy / Share. Past scans persist in
// env.state.history.
//
// Modes: 'scan' (live viewfinder), 'result' (one decoded payload), 'history'.
//
// Hosts with a native camera backend (iOS) skip the frame work: the host draws
// the preview into the rect we give it and runs its own QR detector, reported
// through the session's syncNative(). Result and history are shared.

var Android = require('_android');
var Camera = require('_camera');
var QR = require('_qrdecode');

// This file is the scanner UI, the decoder driver and the result/history
// screens; it never touches a host camera API directly.
var SCAN_MS = 450;                // grab+decode cadence while live
var OPEN_POLL_MS = 300;           // render cadence while the camera is opening
var MAX_HISTORY = 40;
var AF_EVERY_MS = 2500;

var _scan = Camera.scanSession();
var _viewW = 0, _viewH = 0;
var _view = null;        // rotated + contrast-stretched viewfinder
var _lastDecodeMs = 0;
var _nDec = 0;
var _viewN = 0;          // viewfinder frames built; the viewfinder card's deps

function canScan(env) { return Camera.available(env); }
function ensureOpen(env) { _scan.start(env); }
function teardown(env) { _scan.stop(env); }
function triggerFocus(env) { _scan.focus(env, env.input && env.input.touch); }
function pollPermission(env, now) { _scan.pollPermission(env, now); }

// ---- per-frame: build viewfinder, decode --------------------------------------

// Rotate the half-scale frame 90deg CW into portrait and stretch its contrast
// (1%/99% percentiles) so the dithered e-ink preview stays readable. Built from
// the half-scale buffer so a 1280x960 stream doesn't cost a 1.2MP rotation.
function buildView(hf) {
  var sw = hf.w, sh = hf.h, src = hf.data, n = sw * sh;
  if (!_view || _view.length !== n) _view = new Uint8Array(n);
  _viewW = sh; _viewH = sw;
  _viewN++;
  var hist = new Uint32Array(256);
  for (var i = 0; i < n; i++) hist[src[i]]++;
  var lo = 0, hi = 255, acc = 0;
  for (var a = 0; a < 256; a++) { acc += hist[a]; if (acc > n * 0.01) { lo = a; break; } }
  acc = 0;
  for (var b = 255; b >= 0; b--) { acc += hist[b]; if (acc > n * 0.01) { hi = b; break; } }
  var lut = new Uint8Array(256), span = Math.max(16, hi - lo);
  for (var v = 0; v < 256; v++) lut[v] = Math.max(0, Math.min(255, Math.round((v - lo) * 255 / span)));
  for (var y = 0; y < sh; y++) {
    var row = y * sw, col = sh - 1 - y;
    for (var x = 0; x < sw; x++) _view[x * sh + col] = lut[src[row + x]];
  }
}

function decode(env, hf) {
  var t0 = Date.now();
  var f = _scan.frame();
  var r = QR.decode(f.data, f.w, f.h, { half: hf, extra: _nDec % 3 === 2, frame: Math.floor(_nDec / 3) });
  _lastDecodeMs = Date.now() - t0;
  if ((_nDec = _nDec + 1) % 10 <= 2) env.log('qrscan: decode#' + _nDec + ' ' + _lastDecodeMs + 'ms');
  return r;
}

// ---- payload classification -------------------------------------------------

// QR "MECARD"-style fields (WIFI:S:x;T:WPA;P:y;;) escape ; , : \ with a backslash.
function meField(text, key) {
  var re = new RegExp('(?:^|[:;])' + key + ':((?:\\\\.|[^;])*)');
  var m = text.match(re);
  return m ? m[1].replace(/\\(.)/g, '$1') : '';
}

function classify(text) {
  var t = String(text || '');
  var low = t.toLowerCase();
  if (/^https?:\/\//.test(low)) return { kind: 'Link', open: t };
  if (/^www\.[^\s]+\.[a-z]{2,}/.test(low)) return { kind: 'Link', open: 'http://' + t };
  if (low.indexOf('wifi:') === 0) {
    var ssid = meField(t, 'S'), pass = meField(t, 'P'), sec = meField(t, 'T');
    var lines = ['Network: ' + ssid];
    if (sec) lines.push('Security: ' + sec);
    if (pass) lines.push('Password: ' + pass);
    return { kind: 'WiFi', body: lines.join('\n'), copy: pass || ssid, copyLabel: pass ? 'Copy pass' : 'Copy' };
  }
  if (low.indexOf('mailto:') === 0) return { kind: 'Email', open: t, body: t.slice(7) };
  if (low.indexOf('tel:') === 0) return { kind: 'Phone', open: t, body: t.slice(4) };
  if (low.indexOf('smsto:') === 0 || low.indexOf('sms:') === 0) {
    var p = t.split(':');
    return { kind: 'SMS', open: 'sms:' + p[1], body: 'To: ' + p[1] + (p[2] ? '\n' + p.slice(2).join(':') : '') };
  }
  if (low.indexOf('geo:') === 0) return { kind: 'Location', open: t };
  if (low.indexOf('begin:vcard') === 0) {
    var fn = (t.match(/\nFN[^:\n]*:([^\r\n]*)/i) || [])[1] || '';
    var tel = (t.match(/\nTEL[^:\n]*:([^\r\n]*)/i) || [])[1] || '';
    var em = (t.match(/\nEMAIL[^:\n]*:([^\r\n]*)/i) || [])[1] || '';
    return { kind: 'Contact', body: [fn, tel, em].filter(function(s) { return s; }).join('\n') || t };
  }
  return { kind: 'Text' };
}

// ---- state ------------------------------------------------------------------

function addHistory(env, text) {
  var h = env.state.history || [];
  if (h.length && h[0].text === text) h[0].t = Date.now();
  else h.unshift({ text: text, t: Date.now() });
  if (h.length > MAX_HISTORY) h.length = MAX_HISTORY;
  env.state.history = h;
}

function showResult(env, text, fresh) {
  env.state.mode = 'result';
  env.state.result = text;
  env.state.resultFrom = fresh ? 'scan' : 'history';
  env.state.toast = '';
  if (fresh) {
    addHistory(env, text);
    try { Android.vibrate(env, 60); } catch (e) {}
    teardown(env);   // no need to keep the sensor running behind the result
  }
}

function startScan(env) {
  env.state.mode = 'scan';
  env.state.toast = '';
  ensureOpen(env);
  env.timer(OPEN_POLL_MS);
}

function fmtAgo(t, env) {
  var d = new Date(t);
  var now = new Date();
  if (d.toDateString() === now.toDateString()) return formatClockTime(env, d);
  return (d.getMonth() + 1) + '/' + d.getDate();
}

// ---- drawing ----------------------------------------------------------------

function drawBrackets(ctx, x, y, w, h, len, t) {
  ctx.setColor('#000000');
  // white halo under each bracket so it reads over a dark frame
  var parts = [[x, y, 1, 1], [x + w, y, -1, 1], [x, y + h, 1, -1], [x + w, y + h, -1, -1]];
  for (var pass = 0; pass < 2; pass++) {
    ctx.setColor(pass ? '#000000' : '#ffffff');
    var o = pass ? 0 : 2;
    for (var i = 0; i < 4; i++) {
      var px = parts[i][0], py = parts[i][1], dx = parts[i][2], dy = parts[i][3];
      var hx = dx > 0 ? px - o : px - len - o;
      var vy = dy > 0 ? py - o : py - len - o;
      ctx.fillRect(hx, dy > 0 ? py - o : py - t - o, len + o * 2, t + o * 2);
      ctx.fillRect(dx > 0 ? px - o : px - t - o, vy, t + o * 2, len + o * 2);
    }
  }
}

function scanGeom(env, y0) {
  var W = env.w, H = env.h;
  var bottomH = uiTouchSize(env, 72, { min: 72, max: 110 });
  var footY = H - uiFooterBottomPad(env) - bottomH - GAP;
  var areaH = footY - GAP - y0;
  var side = Math.min(W - PAD * 2, areaH);
  return { bottomH: bottomH, footY: footY, side: side,
           vx: Math.floor((W - side) / 2), vy: y0 + Math.floor((areaH - side) / 2) };
}

// Scan mode, once per frame before drawing: hand the native host its rect or
// grab + decode a frame. A hit switches to the result screen (mode changes).
function scanTick(env, y0) {
  var g = scanGeom(env, y0);
  var nativePreview = _scan.nativePreview(env);
  if (nativePreview) {
    var qr = _scan.syncNative(env);
    if (qr) { showResult(env, qr, true); return; }
    // The host composites the preview over this rect; there is no frame here
    // to draw, so 'live' paints only the box and hit zone below.
    _scan.setRect(env, g.vx, g.vy, g.side, g.side);
    env.timer(OPEN_POLL_MS);
  }

  var now = Date.now();
  if (!nativePreview && _scan.state() === 'live' && _scan.grabDue(now, SCAN_MS - 50)) {
    var got = false;
    try { got = _scan.grab(env); } catch (e) {
      // A dead reader/session: reopen rather than erroring every tick.
      env.log('qrscan: grab failed (' + e + '), reopening');
      teardown(env);
      ensureOpen(env);
    }
    if (got) {
      var fr = _scan.frame();
      var hf = QR.half(fr.data, fr.w, fr.h);
      buildView(hf);
      var hit = decode(env, hf);
      if (hit) { showResult(env, hit, true); return; }
      if (now - _scan.lastAfAt() > AF_EVERY_MS) _scan.focus(env);
    }
  }
  env.timer(_scan.state() === 'live' ? SCAN_MS : OPEN_POLL_MS);
}

function drawViewfinder(ctx, env, g, camState, nativePreview) {
  var W = env.w, vx = g.vx, vy = g.vy, side = g.side;
  ctx.setColor('#000000');
  ctx.setLineWidth(uiLine(env, 2));   // round 4: plain 2px edge
  if (camState === 'live' && nativePreview) {
    ctx.strokeRect(vx, vy, side, side);
    env.hitZone(vx, vy, side, side, 'focus');
  } else if (camState === 'live' && _view) {
    // Cover-crop the portrait frame (camH x camW) into the square.
    var fw = _viewW, fh = _viewH;
    var scale = Math.max(side / fw, side / fh);
    var dw = fw * scale, dh = fh * scale;
    ctx.clip(vx, vy, side, side);
    ctx.blitLuma(_view, fw, fh, vx + (side - dw) / 2, vy + (side - dh) / 2, dw, dh,
                 { dither: 'bayer', levels: 16 });
    ctx.unclip();
    var inset = Math.floor(side * 0.14);
    env.hitZone(vx, vy, side, side, 'focus');
    drawBrackets(ctx, vx + inset, vy + inset, side - inset * 2, side - inset * 2,
                 Math.floor(side * 0.12), Math.max(4, RULE * 2));
  } else {
    ctx.strokeRect(vx, vy, side, side);
    ctx.setFont(FONT.body);
    var msg = _scan.statusMsg() || 'Starting camera...';
    var lines = wrapText(ctx, msg, side - PAD * 2);
    var ly = vy + Math.floor((side - lines.length * (FONT.body + 6)) / 2);
    for (var i = 0; i < lines.length; i++) centerText(ctx, lines[i], ly + i * (FONT.body + 6), W);
    if (camState === 'no_perm' || camState === 'error')
      env.hitZone(vx, vy, side, side, 'retry');
  }
  ctx.setLineWidth(1);
}

// Footer: hint + History
function drawScanFooter(ctx, env, g, camState) {
  var W = env.w, footY = g.footY, bottomH = g.bottomH;
  var histW = Math.floor((W - PAD * 2 - GAP) * 0.38);
  ctx.setFont(FONT.body);
  ctx.setColor('#000000');
  var hint = camState === 'live' ? 'Tap to refocus'
           : (camState === 'no_perm' || camState === 'error') ? 'Tap the box to retry' : '';
  if (hint) ctx.fillText(truncateText(ctx, hint, W - PAD * 2 - histW - GAP), PAD,
                         footY + Math.floor((bottomH - FONT.body) / 2));
  var nh = (env.state.history || []).length;
  drawButton(ctx, env, nh ? 'History (' + nh + ')' : 'History',
             W - PAD - histW, footY, histW, bottomH, 'history');
}

function renderResult(ctx, env, y0) {
  var W = env.w, H = env.h;
  var text = env.state.result || '';
  var c = classify(text);
  // The payload's kind is a round-4 caps section label.
  var y = sectionLabel(ctx, env, c.kind, y0);

  // Buttons are laid out from the bottom up; the payload fills what's left.
  var btnH = uiTouchSize(env, 72, { min: 72, max: 110 });
  var bottom = H - uiFooterBottomPad(env) - GAP;
  var againY = bottom - btnH;
  var actY = againY - GAP - btnH;

  var bodyBottom = actY - PAD;
  ctx.setFont(FONT.title, 'bold');   // the scanned value is the primary value
  var lh = FONT.title + 8;
  var body = c.body || text;
  var lines = wrapText(ctx, body, W - PAD * 2);
  var maxLines = Math.max(1, Math.floor((bodyBottom - y) / lh));
  if (lines.length > maxLines) {
    lines = lines.slice(0, maxLines);
    lines[maxLines - 1] = truncateText(ctx, lines[maxLines - 1] + '...', W - PAD * 2);
  }
  for (var i = 0; i < lines.length; i++) ctx.fillText(lines[i], PAD, y + i * lh);

  if (env.state.toast) {
    ctx.setFont(FONT.small);
    ctx.fillText(env.state.toast, PAD, actY - PAD + 2 - FONT.small);
  }

  var acts = [];
  if (c.open) acts.push({ label: 'Open', id: 'open' });
  acts.push({ label: c.copyLabel || 'Copy', id: 'copy' });
  if (hasJni(env) || env.share) acts.push({ label: 'Share', id: 'share' });
  var cols = layoutX(PAD, W - PAD * 2).cols(acts.length, GAP);
  for (var a = 0; a < acts.length; a++)
    drawButton(ctx, env, acts[a].label, cols[a].x, actY, cols[a].w, btnH, acts[a].id,
               { filled: a === 0, size: FONT.body });
  var fromHist = env.state.resultFrom === 'history';
  drawButton(ctx, env, fromHist ? 'Back to history' : 'Scan again',
             PAD, againY, W - PAD * 2, btnH, fromHist ? 'history' : 'again', { size: FONT.body });
}

function historyGeom(env, y0) {
  var W = env.w, H = env.h;
  var pagerH = uiCompactPagerHeight(env);
  var clearH = uiTouchSize(env, 56, { min: 56, max: 80 });
  var listH = H - y0 - pagerH - clearH - GAP * 3 - uiFooterBottomPad(env);
  var py = y0 + listH + GAP;
  return { pagerH: pagerH, clearH: clearH, listH: listH, py: py, cy: py + pagerH + GAP,
           rowH: uiTouchSize(env, 84, { min: 76, max: 120 }) };
}

function drawHistoryRow(ctx, env, e, x, y, w, rowH, id) {
  var c = classify(e.text);
  ctx.setColor('#000000');
  ctx.setFont(FONT.small);
  var meta = c.kind + '  ' + fmtAgo(e.t, env);
  ctx.fillText(meta, x, y + GAP);
  ctx.setFont(FONT.body);
  ctx.fillText(truncateText(ctx, (c.body || e.text).split('\n')[0], w), x, y + GAP + FONT.small + 6);
  ctx.fillRect(x, y + rowH - RULE, w, RULE);
  env.hitZone(x, y, w, rowH, id);
}

function drawHistoryBar(ctx, env, hg) {
  var W = env.w, half = Math.floor((W - PAD * 2 - GAP) / 2);
  ctx.setFont(FONT.body);   // drawButton sizes its label in the current font
  drawButton(ctx, env, 'Scan', PAD, hg.cy, half, hg.clearH, 'again', { filled: true });
  drawButton(ctx, env, env.state.confirmClear ? 'Really clear?' : 'Clear all',
             PAD + half + GAP, hg.cy, half, hg.clearH, 'clear');
}

function drawHistoryEmpty(ctx, env, y0) {
  drawEmptyState(ctx, env, y0, {
    title: 'No scans yet',
    body: 'Codes you scan show up here so you can open or copy them later.',
    action: { label: 'Scan a code', id: 'again' }
  });
}

// ---- retained tree ----------------------------------------------------------
// Header, then per mode: scan = viewfinder + footer cards (a new frame
// repaints only the viewfinder), result = one card, history = a ui.pageList
// plus the button bar. Without a layer engine render() paints the same tree.

function qrTree(env) {
  var s = env.state, W = env.w, H = env.h;
  var titles = { scan: 'QR Scan', result: 'Scanned', history: 'History' };
  var y0 = uiHeaderHeight(env);
  // Re-navigation reuses the singleton without init(); reopen from here.
  if (s.mode === 'scan') {
    ensureOpen(env);
    pollPermission(env, Date.now());
    scanTick(env, y0);
  }
  var pr = env.input.pressed || null;  // lint-render-input: allow
  function card(key, y, h, deps, draw) {
    return ui.canvas({
      key: key, x: 0, y: y, w: W, h: Math.max(1, h), origin: 'widget', zones: true,
      deps: [W, H, y, h, pr].concat(deps), transition: _UI_CUT,
      draw: function (ctx) {
        ctx.setColor('#ffffff'); ctx.fillRect(0, y, W, h);   // opaque card
        ctx.setColor('#000000');
        draw(ctx);
      }
    }).enter({ opacity: 1, scale: 1 });
  }
  var kids = [ui.header(env, titles[s.mode] || 'QR Scan')];
  if (s.mode === 'scan') {
    var g = scanGeom(env, y0), camState = _scan.state(), nat = _scan.nativePreview(env);
    var live = camState === 'live';
    // From y = 0, under the header: the texture's origin is the frame's, so
    // the viewfinder's Bayer dither lands on the same phase as a painted frame.
    kids.push(card('view', 0, g.footY,
                   [camState, nat, live && !nat ? _viewN : _scan.statusMsg()],
                   function (ctx) { drawViewfinder(ctx, env, g, camState, nat); }));
    kids.push(card('foot', g.footY, H - g.footY, [camState, (s.history || []).length],
                   function (ctx) { drawScanFooter(ctx, env, g, camState); }));
  } else if (s.mode === 'result') {
    kids.push(card('result', y0, H - y0,
                   [s.result || '', s.toast || '', s.resultFrom, hasJni(env) || !!env.share],
                   function (ctx) { renderResult(ctx, env, y0); }));
  } else {
    var h = s.history || [];
    if (!h.length) {
      kids.push(card('empty', y0, H - y0, [], function (ctx) { drawHistoryEmpty(ctx, env, y0); }));
    } else {
      var hg = historyGeom(env, y0);
      kids.push(card('hbar', hg.py, H - hg.py, [!!s.confirmClear],
                     function (ctx) { drawHistoryBar(ctx, env, hg); }));
      kids.push(ui.pageList(env, {
        items: h.length, y: y0, h: hg.listH, rowH: hg.rowH, stateKey: 'histPage',
        indicator: { x: PAD, y: hg.py, w: W - PAD * 2, h: hg.pagerH },
        version: [hg.rowH, h.map(function (e) { return [e.text, e.t]; })],
        renderItem: function (i, x, y, w, c) { drawHistoryRow(c, env, h[i], x, y, w, hg.rowH, 'h' + i); }
      }));
    }
  }
  return ui.zstack({ key: 'qrscan' }, kids);
}

// ---- widget surface ---------------------------------------------------------

function init(env) {
  initState(env, { mode: 'scan', history: [], histPage: 0 });
  if (!canScan(env)) return;
  if (env.state.mode === 'scan') startScan(env);
}

function destroy(env) {
  if (!canScan(env)) return;
  teardown(env);
}

function layout(env) {
  if (!canScan(env) || !uiTreeMode(env)) return null;
  return qrTree(env);
}

function render(ctx, env) {
  ctx.clear('#ffffff');
  if (!canScan(env)) {
    drawUnavailable(ctx, env, 'QR Scan', 'Scanning needs a camera.');
    return;
  }
  if (uiTreeMode(env)) return;
  uiPaintTree(ctx, env, qrTree(env));
}

function onInput(events, env) {
  if (!canScan(env)) return false;
  return eachInputEvent(env, events, function(env) {
    var s = env.state;
    var hit = env.input.hit;
    var key = env.input.key;

    if (hit === 'back_btn' || key === 'Escape' || key === 'Back') {
      // Sub-views step back inside the app; scan mode lets the runtime pop.
      if (s.mode === 'result') {
        if (s.resultFrom === 'history') s.mode = 'history'; else startScan(env);
        return claimed();
      }
      if (s.mode === 'history') { startScan(env); return claimed(); }
      teardown(env);
      return true;
    }

    if (hit === 'history') {
      teardown(env);
      s.mode = 'history'; s.confirmClear = false;
      return true;
    }
    if (hit === 'again') { startScan(env); return true; }
    if (hit === 'focus') { triggerFocus(env); return false; }
    if (hit === 'retry') { teardown(env); startScan(env); return true; }

    if (s.mode === 'result') {
      var text = s.result || '';
      var c = classify(text);
      if (hit === 'open' && c.open) { Android.openUrl(env, c.open); s.toast = 'Opening...'; return true; }
      if (hit === 'copy') {
        env.clipboard.set(c.copy || text);
        s.toast = 'Copied';
        return true;
      }
      if (hit === 'share' && (hasJni(env) || env.share)) { Android.shareText(env, text, 'Share scan'); return true; }
      if (key === 'Enter' && c.open) { Android.openUrl(env, c.open); return true; }
      return false;
    }

    if (s.mode === 'history') {
      if (hit === 'clear') {
        if (s.confirmClear) { s.history = []; s.histPage = 0; s.confirmClear = false; }
        else s.confirmClear = true;
        return true;
      }
      if (hit && /^h\d+$/.test(hit)) {
        var e = (s.history || [])[+hit.slice(1)];
        if (e) showResult(env, e.text, false);
        return true;
      }
      return pageListInput(env, { stateKey: 'histPage' });
    }
    return false;
  });
}

module.exports = { init: init, onInput: onInput, layout: layout, render: render, destroy: destroy };
