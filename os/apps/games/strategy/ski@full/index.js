// A perspective snow-road ride for touch and keyboard.
var TICK = 250;
function start(s) {
  s.rideVersion = 1; s.lane = 1; s.distance = 0; s.best = s.best || 0;
  s.obstacles = []; s.running = true; s.over = false; s.lastTick = Date.now();
  s.nextSpawn = 5; s.spawnCount = 0;
}
function step(s) {
  s.distance++;
  for (var i = s.obstacles.length - 1; i >= 0; i--) {
    var o = s.obstacles[i]; o.z--;
    if (o.z <= 0) {
      if (o.lane === s.lane) {
        s.running = false; s.over = true;
        s.crash = o.kind === 'zombie' ? 'A zombie snowman got you!' : 'You bumped into another skier!';
        s.best = Math.max(s.best || 0, s.distance);
      }
      s.obstacles.splice(i, 1);
    }
  }
  if (!s.running) return;
  if (--s.nextSpawn <= 0) {
    s.spawnCount++;
    s.obstacles.push({ lane: Math.floor(Math.random() * 3), z: 9,
      kind: s.spawnCount % 4 === 0 ? 'zombie' : 'skier' });
    s.nextSpawn = 5;
  }
}
function person(ctx, x, y, size, zombie) {
  ctx.setColor('#111111');
  if (zombie) {
    ctx.fillCircle(x, y - size * 0.22, size * 0.26);
    ctx.fillCircle(x, y - size * 0.57, size * 0.20);
    ctx.setColor('#FFFFFF');
    ctx.fillCircle(x, y - size * 0.22, size * 0.20);
    ctx.fillCircle(x, y - size * 0.57, size * 0.15);
    ctx.setColor('#111111');
    ctx.fillCircle(x - size * 0.06, y - size * 0.59, Math.max(1, size * 0.025));
    ctx.fillCircle(x + size * 0.06, y - size * 0.59, Math.max(1, size * 0.025));
    ctx.setLineWidth(Math.max(1, size * 0.04));
    ctx.drawLine(x - size * 0.18, y - size * 0.30, x - size * 0.39, y - size * 0.43);
    ctx.drawLine(x + size * 0.18, y - size * 0.30, x + size * 0.39, y - size * 0.43);
  } else {
    ctx.fillCircle(x, y - size * 0.68, size * 0.12);
    ctx.setLineWidth(Math.max(2, size * 0.10));
    ctx.drawLine(x, y - size * 0.55, x, y - size * 0.25);
    ctx.drawLine(x, y - size * 0.46, x - size * 0.22, y - size * 0.24);
    ctx.drawLine(x, y - size * 0.46, x + size * 0.22, y - size * 0.24);
    ctx.drawLine(x, y - size * 0.25, x - size * 0.15, y);
    ctx.drawLine(x, y - size * 0.25, x + size * 0.15, y);
    ctx.setLineWidth(Math.max(1, size * 0.035));
    ctx.drawLine(x - size * 0.32, y + size * 0.02, x + size * 0.32, y + size * 0.02);
  }
}
module.exports = {
  name: 'app.ski', params: {},
  init: function(env) {
    initState(env, { best: 0 });
    if (env.state.rideVersion !== 1) start(env.state);
    env.state.lastTick = Date.now();
  },
  onInput: function(events, env) {
    return eachInputEvent(env, events, function(env) {
      if (handleBack(env)) return true;
      var s = env.state, hit = env.input.hit, key = (env.input.key || '').toLowerCase();
      if (hit === 'new' || key === 'n') { start(s); return true; }
      if (hit === 'pause' || key === 'p' || key === ' ') {
        if (!s.over) { s.running = !s.running; s.lastTick = Date.now(); }
        return true;
      }
      if (hit === 'left' || key === 'arrowleft' || key === 'a') {
        if (!s.over) s.lane = Math.max(0, s.lane - 1); return true;
      }
      if (hit === 'right' || key === 'arrowright' || key === 'd') {
        if (!s.over) s.lane = Math.min(2, s.lane + 1); return true;
      }
      return false;
    });
  },
  render: function(ctx, env) {
    var s = env.state, w = env.w, h = env.h;
    if (s.running) {
      var now = Date.now();
      if (now - s.lastTick >= TICK) { step(s); s.lastTick = now; }
      if (s.running) env.timeout(TICK);
    }
    ctx.clear('#FFFFFF'); ctx.setColor('#111111');
    var top = drawHeader(ctx, env, 'Cross Country');
    var gap = Math.max(8, GAP), bottom = h - uiFooterBottomPad(env);
    var bh = uiTouchSize(env, 60, { min: 48, max: 80 });
    var controlsY = bottom - bh * 2 - gap;
    ctx.setFont(FONT.body);
    ctx.fillText('Distance: ' + s.distance + '   Best: ' + (s.best || 0), PAD, top + gap);
    var horizon = top + gap + FONT.body + gap * 2;
    var roadBottom = controlsY - gap * 2;
    var cx = w / 2, near = w * 0.46, far = w * 0.07;
    var roadH = Math.max(40, roadBottom - horizon);
    ctx.setColor('#D5D5D5');
    ctx.fillPolygon([cx - far, horizon, cx + far, horizon, cx + near, roadBottom, cx - near, roadBottom]);
    ctx.setColor('#111111'); ctx.setLineWidth(2);
    ctx.drawLine(cx - far, horizon, cx - near, roadBottom);
    ctx.drawLine(cx + far, horizon, cx + near, roadBottom);
    for (var j = 1; j <= 2; j++) {
      for (var d = 0; d < 8; d++) {
        if ((d + s.distance) % 2) continue;
        var t1 = d / 8, t2 = (d + 0.55) / 8;
        var y1 = horizon + roadH * t1 * t1, y2 = horizon + roadH * t2 * t2;
        var x1 = cx + (j * 2 / 3 - 1) * (far + (near - far) * t1 * t1);
        var x2 = cx + (j * 2 / 3 - 1) * (far + (near - far) * t2 * t2);
        ctx.setColor('#FFFFFF'); ctx.setLineWidth(Math.max(1, 1 + 3 * t2)); ctx.drawLine(x1, y1, x2, y2);
      }
    }
    for (var i = 0; i < s.obstacles.length; i++) {
      var o = s.obstacles[i], t = Math.max(0, (9 - o.z) / 9), p = t * t;
      var half = far + (near - far) * p;
      person(ctx, cx + (o.lane - 1) * half * 2 / 3, horizon + roadH * p, Math.max(10, roadH * (0.04 + p * 0.20)), o.kind === 'zombie');
    }
    person(ctx, cx + (s.lane - 1) * near * 2 / 3, roadBottom - 5, Math.min(80, roadH * 0.23), false);
    if (s.over || !s.running) {
      var msg = s.over ? s.crash : 'Paused';
      ctx.setColor('#FFFFFF'); ctx.fillRect(PAD, horizon + roadH * 0.38, w - 2 * PAD, FONT.body * 2 + gap * 2);
      ctx.setColor('#111111'); ctx.setFont(FONT.body); ctx.fillText(msg, PAD + gap, horizon + roadH * 0.38 + gap);
      ctx.fillText(s.over ? 'Tap New ride to try again.' : 'Tap Resume to ride on.', PAD + gap, horizon + roadH * 0.38 + gap + FONT.body);
    }
    var col = Math.floor((w - PAD * 2 - gap) / 2);
    drawButton(ctx, env, 'Left [A]', PAD, controlsY, col, bh, 'left', {});
    drawButton(ctx, env, 'Right [D]', PAD + col + gap, controlsY, col, bh, 'right', {});
    drawButton(ctx, env, s.running ? 'Pause [P]' : 'Resume [P]', PAD, controlsY + bh + gap, col, bh, 'pause', {});
    drawButton(ctx, env, 'New ride [N]', PAD + col + gap, controlsY + bh + gap, col, bh, 'new', {});
  }
};
