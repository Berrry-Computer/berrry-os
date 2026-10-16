// In-app ghost cleanup probe. The MP01's AREFRESH key flashes the panel from
// system_server (DisplayManager.setRefreshMode(5)), which an app cannot call.
// This tries the app-side substitute: repaint the whole screen black and/or
// white for a few frames, then the content, and see whether that clears the
// ghosting the fast (ULTRA) waveform leaves behind.
//
// Scramble   swap the pattern block for a different dense one (makes ghosts)
// B>W etc.   run a flash sequence; each step is one full-screen JS render
// Hold       how long each step stays up before the next (the panel needs
//            time to finish a transition before it is overwritten)
// The status line shows the measured gap between steps, which is the render
// cadence the panel actually got.

var SEQS = [
  { id: 'bw',  label: 'B>W',    steps: ['black', 'white'] },
  { id: 'wbw', label: 'W>B>W',  steps: ['white', 'black', 'white'] },
  { id: 'inv', label: 'Invert', steps: ['invert'] },
  { id: 'blk', label: 'Black',  steps: ['black'] }
];
var HOLDS = [50, 100, 200, 400, 800];
// Scramble walks these; the seed changes too, so the same kind never repeats
// the same pixels. Dense, real-app-shaped content ghosts differently from
// solid blocks: thin glyph strokes and 2px rules are what linger.
var PATTERNS = ['article', 'icons', 'inbox', 'calendar', 'checker', 'bigtext', 'stripes', 'split'];

var WORDS = ('the panel keeps a faint copy of every page it showed until a full ' +
  'waveform drives each pixel through black and white again fast modes skip ' +
  'that pass so text from the last screen lingers under the new one like ' +
  'pencil on paper after an eraser readers call it ghosting and the usual cure ' +
  'is a flash the whole screen goes dark then light then the page returns ' +
  'clean').split(' ');
var ICONS = ['back', 'chevron_left', 'chevron_right', 'close', 'delete', 'down',
  'menu', 'minus', 'next', 'pause', 'play', 'plus', 'prev', 'search',
  'skip_next', 'skip_prev', 'stop', 'up'];
var NAMES = ['Alice Chen', 'Bob Ortiz', 'Carol Wu', 'Dan Novak', 'Eve Park',
  'Frank Li', 'Grace Kim', 'Hank Moss', 'Iris Vega', 'Jon Reyes'];

function rng(seed) {
  var x = (seed * 2654435761) >>> 0 || 1;
  return function () { x ^= x << 13; x ^= x >>> 17; x ^= x << 5; return (x >>> 0) / 4294967296; };
}

function words(r, n) {
  var out = [];
  for (var i = 0; i < n; i++) out.push(WORDS[Math.floor(r() * WORDS.length)]);
  return out;
}

// Greedy word wrap; returns the y below the last line.
function para(ctx, text, x, y, w, size, maxY) {
  var ws = text.split(' '), line = '';
  for (var i = 0; i < ws.length; i++) {
    var t = line ? line + ' ' + ws[i] : ws[i];
    if (ctx.measureText(t).width > w && line) {
      if (y + size > maxY) return y;
      ctx.fillText(line, x, y); y += size + 4; line = ws[i];
    } else line = t;
  }
  if (line && y + size <= maxY) { ctx.fillText(line, x, y); y += size + 4; }
  return y;
}

function drawPattern(ctx, x, y, w, h, kind, seed, fg, bg) {
  var r = rng(seed + 1);
  ctx.setColor(bg);
  ctx.fillRect(x, y, w, h);
  ctx.clip(x, y, w, h);
  ctx.setColor(fg);
  ctx.setLineWidth(RULE);
  var maxY = y + h;
  if (kind === 'article') {
    ctx.setFont(FONT.title);
    var ty = para(ctx, words(r, 5).join(' ').replace(/^./, function (c) { return c.toUpperCase(); }), x, y + 4, w, FONT.title, maxY);
    ctx.setFont(FONT.small);
    ctx.fillText('by ' + NAMES[Math.floor(r() * NAMES.length)] + '  -  ' + (3 + Math.floor(r() * 12)) + ' min read', x, ty);
    ty += FONT.small + GAP;
    ctx.fillRect(x, ty, w, RULE); ty += RULE + GAP;
    var size = seed % 2 ? FONT.small : FONT.body;
    ctx.setFont(size);
    while (ty + size <= maxY) ty = para(ctx, words(r, 30 + Math.floor(r() * 30)).join(' ') + '.', x, ty, w, size, maxY) + GAP;
  } else if (kind === 'icons') {
    var cols = 4 + (seed % 2), cell = Math.floor(w / cols), isz = Math.floor(cell * 0.45);
    ctx.setFont(FONT.small);
    for (var cy = y, k = 0; cy + cell <= maxY + cell / 2; cy += cell) {
      for (var c = 0; c < cols; c++, k++) {
        var name = ICONS[(k + seed * 5) % ICONS.length];
        var cx = x + c * cell;
        ctx.strokeRect(cx + 6, cy + 6, cell - 12, cell - 12);
        drawIcon(ctx, name, cx + (cell - isz) / 2, cy + 12, isz, isz);
        var lbl = name.replace(/_/g, ' ');
        var lm = ctx.measureText(lbl);
        if (lm.width < cell - 16) ctx.fillText(lbl, cx + (cell - lm.width) / 2, cy + 18 + isz);
      }
    }
  } else if (kind === 'inbox') {
    var rowH = FONT.body + FONT.small + GAP * 3;
    for (var ry = y; ry + rowH <= maxY; ry += rowH) {
      ctx.setFont(FONT.body);
      ctx.fillText(NAMES[Math.floor(r() * NAMES.length)], x, ry + GAP);
      ctx.setFont(FONT.small);
      var tm = (1 + Math.floor(r() * 12)) + ':' + pad2(Math.floor(r() * 60));
      ctx.fillText(tm, x + w - ctx.measureText(tm).width, ry + GAP);
      ctx.fillText(truncateText(ctx, words(r, 12).join(' '), w - 24), x, ry + GAP * 2 + FONT.body);
      if (r() < 0.3) ctx.fillCircle(x + w - 8, ry + GAP * 2 + FONT.body + 8, 6);
      ctx.fillRect(x, ry + rowH - RULE, w, RULE);
    }
  } else if (kind === 'calendar') {
    var cw = Math.floor(w / 7), days = 'MTWTFSS';
    ctx.setFont(FONT.title);
    ctx.fillText(['January', 'March', 'June', 'September', 'November'][seed % 5] + ' 2026', x, y + 4);
    var gy = y + FONT.title + GAP * 2;
    ctx.setFont(FONT.small);
    for (var d = 0; d < 7; d++) ctx.fillText(days[d], x + d * cw + cw / 2 - 5, gy);
    gy += FONT.small + GAP;
    var chH = Math.max(40, Math.floor((maxY - gy) / 6)), start = seed % 7;
    ctx.setFont(FONT.body);
    for (var i = 0; i < 42; i++) {
      var dx = x + (i % 7) * cw, dy = gy + Math.floor(i / 7) * chH, day = i - start + 1;
      if (dy + chH > maxY + 1) break;
      ctx.strokeRect(dx, dy, cw, chH);
      if (day < 1 || day > 30) continue;
      var busy = r() < 0.25;
      if (busy) { ctx.fillRect(dx, dy, cw, chH); ctx.setColor(bg); }
      ctx.fillText(String(day), dx + 6, dy + 4);
      if (busy) ctx.setColor(fg);
      else if (r() < 0.3) ctx.fillRect(dx + 6, dy + chH - 10, cw - 12, 4);
    }
  } else if (kind === 'checker') {
    var cs = [20, 40, 60][seed % 3];
    for (var yy = 0; yy < h; yy += cs)
      for (var xx = 0; xx < w; xx += cs)
        if (((xx / cs) + (yy / cs)) % 2 === 0) ctx.fillRect(x + xx, y + yy, cs, cs);
  } else if (kind === 'bigtext') {
    var bs = Math.max(FONT.title, Math.floor(h / 4));
    ctx.setFont(bs);
    var bw = words(r, 3);
    for (var bi = 0; bi < bw.length; bi++) {
      var m = ctx.measureText(bw[bi].toUpperCase());
      ctx.fillText(bw[bi].toUpperCase(), x + (w - m.width) / 2, y + GAP + bi * (bs + GAP));
    }
  } else if (kind === 'stripes') {
    var sw = [6, 12, 24][seed % 3];
    if (seed % 2) for (var sy = 0; sy < h; sy += sw * 2) ctx.fillRect(x, y + sy, w, sw);
    else for (var sx = 0; sx < w; sx += sw * 2) ctx.fillRect(x + sx, y, sw, h);
  } else {
    ctx.fillRect(x, y, Math.floor(w / 2), h);
    ctx.setColor(bg);
    ctx.fillCircle(x + w / 4, y + h / 2, Math.min(w, h) / 5);
    ctx.setColor(fg);
    ctx.fillCircle(x + 3 * w / 4, y + h / 2, Math.min(w, h) / 5);
  }
  ctx.unclip();
}

// Own button drawing (not drawButton) so an inverted frame inverts it too.
function button(ctx, env, label, x, y, w, h, id, fg, bg, live) {
  ctx.setColor(fg);
  ctx.setLineWidth(RULE);
  ctx.strokeRect(x, y, w, h);
  ctx.setFont(FONT.body);
  var m = ctx.measureText(label);
  ctx.fillText(label, x + (w - m.width) / 2, y + (h - FONT.body) / 2);
  if (live) env.hitZone(x, y, w, h, id);
}

function drawScene(ctx, env, inv, live) {
  var s = env.state;
  var fg = inv ? '#FFFFFF' : '#000000';
  var bg = inv ? '#000000' : '#FFFFFF';
  ctx.clear(bg);
  ctx.setColor(fg);
  // Own header, same geometry in every frame: drawHeader is black-only, and a
  // stand-in for the inverted frame shifted everything below it.
  var rowY = uiHeaderTopInset(env) + PAD - 4;
  var rowH = FONT.back + 14;
  ctx.setFont(FONT.back);
  ctx.fillText('< Back', PAD, rowY + Math.floor((rowH - FONT.back) / 2));
  if (live) env.hitZone(0, 0, PAD * 2 + ctx.measureText('< Back').width, rowY + rowH + GAP, 'back_btn');
  ctx.setFont(FONT.title);
  var tm = ctx.measureText('refresh test');
  ctx.fillText('refresh test', Math.floor((env.w - tm.width) / 2), rowY + Math.floor((rowH - FONT.title) / 2));
  var y = rowY + rowH + GAP;
  ctx.fillRect(PAD, y, env.w - PAD * 2, RULE);
  y += RULE + GAP * 2;

  var btnH = 72;
  var statusH = FONT.small * 2 + GAP * 3;
  var patH = Math.max(120, env.h - y - (btnH + GAP) * 2 - statusH - GAP);
  drawPattern(ctx, PAD, y, env.w - PAD * 2, patH, PATTERNS[s.pattern % PATTERNS.length], s.seed || 0, fg, bg);
  y += patH + GAP;

  // One row of sequences, one row of controls: the pattern gets the rest.
  var seqW = Math.floor((env.w - PAD * 2 - GAP * (SEQS.length - 1)) / SEQS.length);
  for (var i = 0; i < SEQS.length; i++)
    button(ctx, env, SEQS[i].label, PAD + i * (seqW + GAP), y, seqW, btnH, 'seq:' + SEQS[i].id, fg, bg, live);
  y += btnH + GAP;
  var colW = Math.floor((env.w - PAD * 2 - GAP) / 2);
  button(ctx, env, 'Hold ' + HOLDS[s.hold % HOLDS.length] + 'ms', PAD, y, colW, btnH, 'hold', fg, bg, live);
  button(ctx, env, 'Scramble', PAD + colW + GAP, y, colW, btnH, 'scramble', fg, bg, live);
  y += btnH + GAP;

  ctx.setColor(fg);
  ctx.setFont(FONT.small);
  ctx.fillText(PATTERNS[s.pattern % PATTERNS.length] + '   last: ' + (s.last || '-') + '   runs: ' + (s.runs || 0), PAD, y);
  ctx.fillText('gaps ms: ' + (s.gaps && s.gaps.length ? s.gaps.join(' / ') : '-'), PAD, y + FONT.small + GAP);
}

function drawStep(ctx, env, step) {
  if (step === 'black') ctx.clear('#000000');
  else if (step === 'white') ctx.clear('#FFFFFF');
  else if (step === 'invert') drawScene(ctx, env, true, false);
  else drawScene(ctx, env, false, true);
}

function startRun(env, seq) {
  var s = env.state;
  run = { seq: seq, steps: seq.steps.concat(['content']), idx: 0, times: [] };
  s.last = seq.label + ' @' + HOLDS[s.hold % HOLDS.length];
  s.runs = (s.runs || 0) + 1;
}

module.exports = {
  name: 'app.refreshtest',
  params: {},

  init(env) {
    initState(env, { pattern: 0, hold: 1, runs: 0, last: '', gaps: [] });
    run = null;
  },

  onInput(events, env) {
    return eachInputEvent(env, events, function (env) {
      var s = env.state;
      var hit = env.input.hit;
      if (run) return false; // mid-sequence: ignore taps, Back still bubbles
      if (hit === 'scramble' || env.input.text === 's') {
        s.pattern = (s.pattern + 1) % PATTERNS.length;
        s.seed = (s.seed || 0) + 1;
        return true;
      }
      if (hit === 'hold' || env.input.text === 'h') {
        s.hold = (s.hold + 1) % HOLDS.length;
        return true;
      }
      for (var i = 0; i < SEQS.length; i++) {
        if (hit === 'seq:' + SEQS[i].id || env.input.text === String(i + 1)) {
          startRun(env, SEQS[i]);
          return true;
        }
      }
      return false;
    });
  },

  render(ctx, env) {
    var s = env.state;
    if (!run) { drawScene(ctx, env, false, true); return; }

    // Any render (a touch-up, a timer) lands here, not only our timeout, so a
    // step advances only once its hold has actually elapsed; an early render
    // redraws the current step and re-arms for the remainder.
    var hold = HOLDS[s.hold % HOLDS.length];
    var now = Date.now();
    var shown = run.times.length > run.idx; // current step already on screen
    if (shown && now - run.times[run.idx] < hold) {
      drawStep(ctx, env, run.steps[run.idx]);
      env.timeout(hold - (now - run.times[run.idx]));
      return;
    }
    if (shown) run.idx++;
    if (run.idx >= run.steps.length) run.idx = run.steps.length - 1;
    run.times.push(now);
    drawStep(ctx, env, run.steps[run.idx]);

    if (run.idx < run.steps.length - 1) {
      env.timeout(hold);
    } else {
      var gaps = [];
      for (var i = 1; i < run.times.length; i++) gaps.push(run.times[i] - run.times[i - 1]);
      s.gaps = gaps;
      run = null;
      // The status line was drawn before the gaps were known; one more
      // content frame shows them.
      env.timeout(10);
    }
  },

  destroy(env) { run = null; }
};
