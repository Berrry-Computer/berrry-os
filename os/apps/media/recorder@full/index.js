// Voice recorder. Capture, listing and playback live in lib/_mic.js; this
// file is the UI.
var Mic = require('_mic');
var _rec = Mic.recorder();

module.exports = {
  name: 'app.recorder',
  params: {},

  init(env) {
    if (!Mic.available(env)) return;   // no MediaRecorder / mic off Android
    initState(env, {
      error: null,
      currentFile: null,
      currentName: null,
      scrollY: 0
    });
    _rec.reset();
    _rec.scan(env);
  },

  // Input lives here; render() is draw-only, so a 200ms timer tick can never
  // re-fire start/stop/play. Zone ids come from the previous frame.
  onInput(events, env) {
    if (!Mic.available(env)) return false;
    return eachInputEvent(env, events, function(env) {
      var s = env.state;
      if (handleBack(env)) return true;

      var hit = env.input.hit;
      var key = env.input.key;

      if (_rec.recording()) {
        if (hit === 'stop_btn' || key === ' ') { _rec.stop(env); return true; }
      } else if (hit === 'rec_btn' || key === ' ') {
        s.error = null;
        _rec.start(env, function(msg) { s.error = msg; },
          function(path, name) { s.currentFile = path; s.currentName = name; });
        env.timer(200);
        return true;
      }

      if (hit && hit.indexOf('play_') === 0) {
        var i = parseInt(hit.slice(5), 10);
        var files = _rec.files();
        var f = files && files[i];
        if (f) {
          if (_rec.playing() && _rec.playingIdx() === i) _rec.stopPlayback(env);
          else _rec.play(env, f.path, i);
          return true;
        }
      }

      return pageListInput(env, { stateKey: 'scrollY' });
    });
  },

  // Retained tree (uiTreeMode): header card, a clock card that repaints once
  // a second while recording, a controls card, and the recordings as a
  // ui.pageList. Without a layer engine render() paints the same tree.
  layout(env) { return uiTreeMode(env) ? recorderTree(env) : null; },

  render(ctx, env) {
    if (!Mic.available(env)) {
      drawUnavailable(ctx, env, 'Recorder', 'This device has no microphone input.');
      return;
    }
    ctx.clear('#FFFFFF');
    if (!uiTreeMode(env)) uiPaintTree(ctx, env, recorderTree(env));
  },

  destroy(env) {
    if (!Mic.available(env)) return;
    _rec.close(env);
    env.cancelTimers();
  }
};

function recorderTree(env) {
  if (!Mic.available(env)) return null;
  var sync = _rec.sync(env);
  if (sync) {
    env.state.error = sync.error;
    if (sync.busy) env.timer(200);
  }
  var W = env.w, H = env.h;
  var s = env.state;
  var _files = _rec.files(), _scanning = _rec.scanning();
  var recording = _rec.recording();
  var pressed = env.input.pressed || null;  // lint-render-input: allow
  var cx = W / 2;
  var kids = [ui.header(env, 'Recorder')];

  var y = uiHeaderHeight(env) + GAP * 2;

  // Clock: the elapsed time (one repaint a second) and the Rec/Ready line.
  var clockY = y;
  var secs = recording ? Math.floor((Date.now() - _rec.startTime()) / 1000) : 0;
  var clockH = FONT.jumbo + GAP * 2 + (recording ? FONT.title : FONT.body) + GAP * 3;
  kids.push(ui.canvas({
    key: 'clock', x: 0, y: clockY, w: W, h: clockH, origin: 'widget', transition: _UI_CUT,
    deps: [W, clockY, recording, secs],
    draw: function(ctx) {
      var y = clockY;
      ctx.setColor('#000000');
      if (recording) {
        var elapsed = Date.now() - _rec.startTime();
        ctx.setFont(FONT.jumbo, 'bold');
        centerText(ctx, formatMs(elapsed), y, W);
        y += FONT.jumbo + GAP * 2;

        // REC indicator
        ctx.setFont(FONT.title, 'bold');
        var recW = ctx.measureText('Rec').width, dotR = Math.round(GAP);
        var recX = Math.floor(cx - (dotR * 2 + GAP + recW) / 2);
        ctx.fillCircle(recX + dotR, y + Math.floor(FONT.title / 2), dotR);
        ctx.fillText('Rec', recX + dotR * 2 + GAP, y);
      } else {
        ctx.setFont(FONT.jumbo, 'bold');
        centerText(ctx, '00:00', y, W);
        y += FONT.jumbo + GAP * 2;

        ctx.setFont(FONT.body);
        centerText(ctx, 'Ready', y, W);
      }
    }
  }).enter({ opacity: 1, scale: 1 }));
  y += clockH;
  if (recording) env.timer(!layersAnimate(env) ? 1000 : 200);

  // Controls: Record/Stop, the error line, the rule and the list's label.
  var bigBtnW = Math.max(200, FONT.body * 8);
  var bigBtnH = Math.max(56, FONT.body + PAD);
  var ctlY = y;
  var fileCount = _files ? _files.length : 0;
  y += bigBtnH + GAP * 2;
  if (s.error) y += FONT.small + GAP;
  y += RULE + GAP * 2;
  y += FONT.label + GAP;
  var msg = _scanning ? 'Scanning…' : (!_files || _files.length === 0) ? 'No recordings yet' : null;
  var ctlH = (msg ? H : y) - ctlY;
  kids.push(ui.canvas({
    key: 'controls', x: 0, y: ctlY, w: W, h: ctlH, origin: 'widget', zones: true, transition: _UI_CUT,
    deps: [W, H, ctlY, ctlH, recording, s.error || null, _scanning, fileCount, msg, pressed],
    draw: function(ctx) {
      var y = ctlY;
      ctx.setColor('#000000');
      var id = recording ? 'stop_btn' : 'rec_btn';
      drawButton(ctx, env, recording ? 'Stop' : 'Record', Math.floor(cx - bigBtnW / 2), y, bigBtnW, bigBtnH, id, { filled: true, size: FONT.body, bold: true });
      y += bigBtnH + GAP * 2;

      if (s.error) {
        ctx.setFont(FONT.small);
        centerText(ctx, s.error, y, W);
        y += FONT.small + GAP;
      }

      // Recordings list
      y = drawRule(ctx, env, y) + GAP * 2;
      y = sectionLabel(ctx, env, 'Recordings', y, _scanning ? {} : { right: String(fileCount) });

      if (msg) {
        ctx.setFont(FONT.small);
        centerText(ctx, msg, y + GAP * 2, W);
      }
    }
  }).enter({ opacity: 1, scale: 1 }));

  if (_scanning) env.timer(300);
  if (msg) return ui.zstack({ key: 'recorder' }, kids);

  var rowH = Math.max(48, FONT.body + GAP * 2);
  var iconSz = FONT.body;
  var playing = _rec.playing() ? _rec.playingIdx() : -1;
  kids.push(ui.pageList(env, {
    items: _files.length, y: y, h: H - y - GAP - uiPagerHeight(env), rowH: rowH, stateKey: 'scrollY',
    // A page repaints when the list or the playing row changes.
    version: [_files.map(function(f) { return f.name + ':' + f.size; }), playing, iconSz],
    renderItem: function(i, ix, iy, iw, ctx) {
      var f = _files[i];
      var hitId = 'play_' + i;
      var pressed = env.input.pressed === hitId;  // lint-render-input: allow
      var isPlaying = playing === i;

      if (pressed) { ctx.fillRect(ix, iy, iw, rowH); ctx.setColor('#FFFFFF'); }

      ctx.setFont(FONT.body);
      var icon = isPlaying ? 'stop' : 'play';
      drawIcon(ctx, icon, ix + GAP, iy + Math.floor((rowH - iconSz) / 2), iconSz, iconSz);
      ctx.fillText(truncateText(ctx, f.name, iw - iconSz * 5), ix + GAP + iconSz + GAP, iy + Math.floor((rowH - FONT.body) / 2));

      ctx.setFont(FONT.small);
      var sizeStr = Math.floor(f.size / 1024) + 'KB';
      rightText(ctx, sizeStr, iy + Math.floor((rowH - FONT.small) / 2), ix + iw);

      if (pressed) ctx.setColor('#000000');
      ctx.fillRect(ix, iy + rowH - RULE, iw, RULE);
      env.hitZone(ix, iy, iw, rowH, hitId);
    }
  }));
  return ui.zstack({ key: 'recorder' }, kids);
}
