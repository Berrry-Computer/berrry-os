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

  render(ctx, env) {
    if (!Mic.available(env)) {
      drawUnavailable(ctx, env, 'Recorder', 'This device has no microphone input.');
      return;
    }

    var sync = _rec.sync(env);
    if (sync) {
      env.state.error = sync.error;
      if (sync.busy) env.timer(200);
    }
    var W = env.w, H = env.h;
    var s = env.state;
    var _files = _rec.files(), _scanning = _rec.scanning();

    ctx.clear('#FFFFFF');
    ctx.setColor('#000000');

    var y = drawHeader(ctx, env, 'Recorder');
    y += GAP * 2;

    // Recording controls
    var cx = W / 2;

    if (_rec.recording()) {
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
      y += FONT.title + GAP * 3;

      var bigBtnW = Math.max(200, FONT.body * 8);
      var bigBtnH = Math.max(56, FONT.body + PAD);
      drawButton(ctx, env, 'Stop', Math.floor(cx - bigBtnW / 2), y, bigBtnW, bigBtnH, 'stop_btn', { filled: true, size: FONT.body, bold: true });
      y += bigBtnH + GAP * 2;
      env.timer(200);
    } else {
      ctx.setFont(FONT.jumbo, 'bold');
      centerText(ctx, '00:00', y, W);
      y += FONT.jumbo + GAP * 2;

      ctx.setFont(FONT.body);
      centerText(ctx, 'Ready', y, W);
      y += FONT.body + GAP * 3;

      var bigBtnW = Math.max(200, FONT.body * 8);
      var bigBtnH = Math.max(56, FONT.body + PAD);
      drawButton(ctx, env, 'Record', Math.floor(cx - bigBtnW / 2), y, bigBtnW, bigBtnH, 'rec_btn', { filled: true, size: FONT.body, bold: true });
      y += bigBtnH + GAP * 2;
    }

    if (s.error) {
      ctx.setFont(FONT.small);
      centerText(ctx, s.error, y, W);
      y += FONT.small + GAP;
    }

    // Recordings list
    y = drawRule(ctx, env, y) + GAP * 2;

    var fileCount = _files ? _files.length : 0;
    y = sectionLabel(ctx, env, 'Recordings', y, _scanning ? {} : { right: String(fileCount) });

    if (_scanning) {
      ctx.setFont(FONT.small);
      centerText(ctx, 'Scanning…', y + GAP * 2, W);
      env.timer(300);
      return;
    }

    if (!_files || _files.length === 0) {
      ctx.setFont(FONT.small);
      centerText(ctx, 'No recordings yet', y + GAP * 2, W);
      return;
    }

    var rowH = Math.max(48, FONT.body + GAP * 2);
    var iconSz = FONT.body;
    pageList(ctx, env, {
      items: _files.length, y: y, h: H - y - GAP - uiPagerHeight(env), rowH: rowH, stateKey: 'scrollY',
      managed: true,
      renderItem: function(i, ix, iy, iw) {
        var f = _files[i];
        var hitId = 'play_' + i;
        var pressed = env.input.pressed === hitId;
        var isPlaying = _rec.playing() && _rec.playingIdx() === i;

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
    });
  },

  destroy(env) {
    if (!Mic.available(env)) return;
    _rec.close(env);
    env.cancelTimers();
  }
};
