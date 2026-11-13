// berrry.wine: run a Windows .exe (wine-assembly, compiled into the host as
// env.wine) and show its desktop. docs/berrry-wine.md.
//
// Programs live in vibe/data/wine/ (*.exe, plus the Win98 .FON fonts the
// emulator rasterises text with in vibe/data/wine/fonts/). Params:
//   exe     file name under vibe/data/wine/ (else: pick from a list)
//   bootMs  guest time the first frame may use (default 1500) -- a one-shot
//           host render shows the program up, not its first instruction
//
// Frame loop: env.timer drives render(); each render runs the guest until it
// parks (GetMessage with nothing queued, Sleep) or the slice ends, composes
// the 640x480 desktop and draws it scaled to the screen. On e-ink the slice
// is longer and the timer slower: the panel shows one settled frame per tick.
var Wine = require('_wine');

var DATA_DIR = 'wine';
var guest = null;          // one guest per JS context (env.wine is one-per-process)
var guestExe = null;
var guestErr = null;

function isInk(env) {
  return !!(env.screen && env.screen.eink) ||
    (env.layers && env.layers.cadence && env.layers.cadence() === 'ink');
}

function listExes(env) {
  var names = env.fs.readDir(DATA_DIR) || [];
  return names.filter(function (n) { return /\.exe$/i.test(n); }).sort();
}

function readData(env, name) {
  var b = env.fs.readBytes(DATA_DIR + '/' + name);
  return b && b.length ? b : null;
}

function boot(env, exe) {
  stop(env);
  guestErr = null;
  guestExe = exe;
  var fonts = env.fs.readDir(DATA_DIR + '/fonts') || [];
  var dir = env.fs.readDir(DATA_DIR) || [];
  try {
    guest = Wine.create({
      importNames: env.wine.importNames(),
      instantiate: function (imports) { return env.wine.instantiate(imports); },
      destroy: function () { env.wine.destroy(); },
      blit: env.wine.blit, fill: env.wine.fill,
      log: function (m) { env.log(m); },
      readFile: function (base) {
        var up = base.toUpperCase(), i;
        for (i = 0; i < dir.length; i++) if (dir[i].toUpperCase() === up) return readData(env, dir[i]);
        for (i = 0; i < fonts.length; i++) if (fonts[i].toUpperCase() === up) return readData(env, 'fonts/' + fonts[i]);
        return null;
      },
    });
    var bytes = readData(env, exe);
    if (!bytes) throw new Error('cannot read ' + DATA_DIR + '/' + exe);
    guest.loadExe(bytes, exe.toUpperCase());
    guest.booted = false;
  } catch (e) {
    guestErr = String(e && e.message || e);
    env.log('[wine] boot failed: ' + guestErr);
    guest = null;
  }
}

function stop(env) {
  if (guest) { try { guest.destroy(); } catch (e) { /* already gone */ } }
  guest = null;
  guestExe = null;
}

// Screen rect the 640x480 desktop is drawn into (below the header).
function viewRect(env, top) {
  var W = env.w, H = env.h - top;
  var gw = guest ? guest.screenW : 640, gh = guest ? guest.screenH : 480;
  var s = Math.min(W / gw, H / gh);
  var w = Math.floor(gw * s), h = Math.floor(gh * s);
  return { x: Math.floor((W - w) / 2), y: top, w: w, h: h, s: s };
}

var VK = {
  Enter: 0x0D, Backspace: 0x08, Tab: 0x09, ' ': 0x20, Space: 0x20,
  ArrowLeft: 0x25, ArrowUp: 0x26, ArrowRight: 0x27, ArrowDown: 0x28,
  Left: 0x25, Up: 0x26, Right: 0x27, Down: 0x28, Delete: 0x2E, F2: 0x71, F3: 0x72,
};

module.exports = {
  name: 'app.wine',

  init(env) {
    initState(env, { exe: null });
    if (!env.wine) return;
    var exe = (env.params && env.params.exe) || env.state.exe;
    if (exe && !guest) boot(env, exe);
  },

  destroy(env) { stop(env); },

  onInput(events, env) {
    if (!env.wine) return false;
    return eachInputEvent(env, events, function (env) {
      if (handleBack(env)) return true;
      var input = env.input || {};
      var hit = input.hit || '';
      if (hit.indexOf('wine_pick_') === 0) {
        env.state.exe = hit.slice('wine_pick_'.length);
        boot(env, env.state.exe);
        return claimed();
      }
      if (!guest) return false;
      var v = guest.view;
      if (hit === 'wine_screen' && v && input.touch) {
        var tx = input.touch.downX != null ? input.touch.downX : input.touch.x;
        var ty = input.touch.downY != null ? input.touch.downY : input.touch.y;
        var gx = (tx - v.x) / v.s, gy = (ty - v.y) / v.s;
        guest.mouse(gx, gy, 0); guest.mouse(gx, gy, 1); guest.mouse(gx, gy, 0);
        return claimed();
      }
      if (input.drag && input.drag.active && v) {
        var dx = (input.drag.x - v.x) / v.s, dy = (input.drag.y - v.y) / v.s;
        guest.mouse(dx, dy, input.drag.ended ? 0 : 1);
        return claimed();
      }
      if (input.key) {
        var vk = VK[input.key];
        var ch = input.text && input.text.length === 1 ? input.text.charCodeAt(0) : 0;
        if (!vk && ch) vk = String.fromCharCode(ch).toUpperCase().charCodeAt(0);
        if (vk) { guest.key(vk, true, ch); guest.key(vk, false, 0); return claimed(); }
      }
      return false;
    });
  },

  render(ctx, env) {
    if (!env.wine) {
      drawUnavailable(ctx, env, 'Wine', 'Windows programs need a host built with the wine guest (BERRRY_WINE=1).');
      return;
    }
    ctx.clear('#FFFFFF');
    ctx.setColor('#000000');
    var title = guest ? guestExe : 'Wine';
    var top = drawHeader(ctx, env, title);

    if (!guest) {
      var exes = listExes(env);
      if (!exes.length || guestErr) {
        drawEmptyState(ctx, env, top, {
          title: guestErr ? 'Could not start' : 'No programs yet',
          body: guestErr || 'Copy a Windows .exe into vibe/data/wine/ (fonts in vibe/data/wine/fonts/) and it shows up here.',
        });
        return;
      }
      var y = top + GAP, rowH = Math.max(uiMinTouchPx(env), FONT.body * 3);
      ctx.setFont(FONT.body);
      for (var i = 0; i < exes.length && y + rowH <= env.h; i++) {
        drawButton(ctx, env, exes[i], PAD, y, env.w - PAD * 2, rowH - GAP, 'wine_pick_' + exes[i]);
        y += rowH;
      }
      return;
    }

    // Run a slice of guest time, then present.
    var ink = isInk(env);
    var budget = ink ? 250 : 25;
    if (!guest.booted) {
      budget = (env.params && +env.params.bootMs) || 1500;
      guest.booted = true;
    }
    try {
      var t0 = Date.now();
      // On the first frame keep going through idle parks (timers, Sleep)
      // until the budget is used; afterwards a park ends the slice.
      do { guest.run(Math.max(1, budget - (Date.now() - t0))); }
      while (budget > 100 && Date.now() - t0 < budget && !guest.exited && !guest.fatal);
    } catch (e) {
      guestErr = String(e && e.message || e);
      env.log('[wine] guest fault: ' + guestErr);
      guest.fatal = guestErr;
    }
    if (env.params && env.params.stats) {
      var st = guest.stats;
      env.log('[wine] stats runs=' + st.runs + ' blocks=' + st.blocks + ' guest-ms=' + st.ms +
              ' blocks/s=' + Math.round(st.blocks / Math.max(1, st.ms) * 1000));
    }
    var frame = guest.compose();
    var v = viewRect(env, top);
    guest.view = v;
    ctx.setImageSmoothing(v.s < 1.5);
    ctx.drawImage(frame, v.x, v.y, v.w, v.h);
    env.hitZone(v.x, v.y, v.w, v.h, 'wine_screen');

    if (guest.exited || guest.fatal) {
      ctx.setFont(FONT.small);
      var msg = guest.exited ? 'Program exited' : 'Stopped: ' + guest.fatal;
      ctx.fillText(msg, PAD, Math.min(env.h - FONT.small - GAP, v.y + v.h + GAP), env.w - PAD * 2);
      return;
    }
    env.timer(ink ? 1000 : 33);
  },
};
