var MAZE_COLS = 15;
var MAZE_ROWS = 19;
var LIFE_COLS = 40;
var LIFE_ROWS = 40;
var SKETCH_COLS = 30;
var SKETCH_ROWS = 35;

// Transient data (not persisted in state)
var _maze = null;
var _lifeGrid = null;
var _mazeSeed = -1;
var _lifeSeed = -1;
var _sketchGrid = null;
var _treeCache = null;
var _treeCacheKey = '';
var _sierpinski = null;
var _sierpCount = 0;
var _spiroProgress = 0;
var _lissProgress = 0;

// Life presets
var LIFE_PRESETS = {
  random: null,
  glider: [[0,1],[1,2],[2,0],[2,1],[2,2]],
  lwss: [[0,1],[0,3],[1,4],[2,0],[2,4],[3,1],[3,2],[3,3],[3,4]],
  pulsar: (function() {
    var p = [];
    var pat = [[2,0],[3,0],[4,0],[0,2],[0,3],[0,4],[5,2],[5,3],[5,4],[2,5],[3,5],[4,5]];
    for (var q = 0; q < 4; q++) {
      var sx = (q & 1) ? -1 : 1;
      var sy = (q & 2) ? -1 : 1;
      for (var i = 0; i < pat.length; i++) {
        p.push([(pat[i][0]) * sx, (pat[i][1]) * sy]);
      }
    }
    return p;
  })(),
  rpentomino: [[0,0],[1,0],[-1,1],[0,1],[0,2]],
  acorn: [[0,0],[1,0],[1,2],[3,1],[4,0],[5,0],[6,0]]
};
var LIFE_PRESET_NAMES = ['random', 'glider', 'lwss', 'pulsar', 'rpentomino', 'acorn'];

export default {
  name: 'app.techdemo',
  params: {},

  init(env) {
    initState(env, {
      demo: 0,
      seed: 42,
      lifeGen: 0,
      lifeRunning: true,
      lifePreset: 0,
      spirAngle: 0,
      spirR1: 120,
      spirR2: 45,
      spiroAnimating: false,
      moireOff: 0,
      sketchX: 15,
      sketchY: 17,
      treeAngle: 25,
      treeDepth: 9,
      treeBranch: 70,
      lissA: 3,
      lissB: 4,
      lissDelta: 0,
      lissAnimating: false,
      mazePlayerX: 0,
      mazePlayerY: 0,
      mazeSolved: false,
      sierpSeed: 42
    });
  },

  render(ctx, env) {
    if (handleBack(env)) return;

    var s = env.state;
    var W = env.w;
    var H = env.h;

    if (s.demo == null) s.demo = 0;
    if (s.seed == null) s.seed = 42;

    var demos = ['Maze', 'Life', 'Spirograph', 'Sketch', 'Tree', 'Lissajous', 'Sierpinski', 'Halftone', 'Moire'];

    // Navigation
    var k = env.input.key;
    if (k === 'Tab' || env.input.hit === 'next_demo') {
      s.demo = (s.demo + 1) % demos.length;
    }
    var digit = env.input.text;
    if (digit >= '1' && digit <= '9' && parseInt(digit) <= demos.length) {
      s.demo = parseInt(digit) - 1;
    }

    ctx.clear('#FFFFFF');
    var y = drawHeader(ctx, env, demos[s.demo]);
    y += GAP;

    var contentH = H - y - 60;

    if (s.demo === 0) renderMaze(ctx, env, s, PAD, y, W - PAD * 2, contentH);
    else if (s.demo === 1) renderLife(ctx, env, s, PAD, y, W - PAD * 2, contentH);
    else if (s.demo === 2) renderSpirograph(ctx, env, s, PAD, y, W - PAD * 2, contentH);
    else if (s.demo === 3) renderSketch(ctx, env, s, PAD, y, W - PAD * 2, contentH);
    else if (s.demo === 4) renderTree(ctx, env, s, PAD, y, W - PAD * 2, contentH);
    else if (s.demo === 5) renderLissajous(ctx, env, s, PAD, y, W - PAD * 2, contentH);
    else if (s.demo === 6) renderSierpinski(ctx, env, s, PAD, y, W - PAD * 2, contentH);
    else if (s.demo === 7) renderHalftone(ctx, env, s, PAD, y, W - PAD * 2, contentH);
    else if (s.demo === 8) renderMoire(ctx, env, s, PAD, y, W - PAD * 2, contentH);

    // Bottom bar
    var btnH = 44;
    var navY = H - btnH - GAP;
    ctx.setColor('#000000');
    ctx.fillRect(PAD, navY - GAP, W - PAD * 2, RULE);
    ctx.setFont(FONT.body);
    drawButton(ctx, env, 'Next Demo [Tab]', Math.floor(W / 2) - 100, navY, 200, btnH, 'next_demo');

    ctx.setFont(FONT.label);
    var label = (s.demo + 1) + '/' + demos.length;
    var lm = ctx.measureText(label);
    ctx.fillText(label, W - lm.width - PAD, navY + Math.floor((btnH - lm.height) / 2));
  },

  icon(ctx, env) {
    var w = env.w;
    var h = env.h;
    ctx.clear('#FFFFFF');
    ctx.setColor('#000000');
    var cx = Math.floor(w / 2);
    var cy = Math.floor(h / 2);
    var r = Math.floor(Math.min(w, h) / 2) - 8;
    ctx.fillCircle(cx, cy, r);
    ctx.setColor('#FFFFFF');
    ctx.fillCircle(cx, cy, r - 4);
    ctx.setColor('#000000');
    ctx.fillCircle(cx, cy, r - 8);
    ctx.setColor('#FFFFFF');
    ctx.fillCircle(cx, cy, r - 12);
  },

  destroy(env) {
    env.cancelTimers();
  }
};

// === SEEDED RANDOM ===
function mkRng(seed) {
  var s = seed | 0;
  return function() {
    s = (s * 1103515245 + 12345) & 0x7fffffff;
    return (s >>> 16) / 32768;
  };
}

// === PLAYABLE MAZE ===
function renderMaze(ctx, env, s, ox, oy, aw, ah) {
  ctx.setColor('#000000');

  if (s.mazeSolved == null) s.mazeSolved = false;
  if (s.mazePlayerX == null) s.mazePlayerX = 0;
  if (s.mazePlayerY == null) s.mazePlayerY = 0;

  if (env.input.hit === 'regen' || env.input.key === ' ') {
    s.seed = (s.seed + 7) | 0;
    _maze = null;
    s.mazePlayerX = 0;
    s.mazePlayerY = 0;
    s.mazeSolved = false;
  }

  var cols = MAZE_COLS;
  var rows = MAZE_ROWS;
  var cellW = Math.floor(aw / cols);
  var cellH = Math.floor((ah - 60) / rows);
  var cell = Math.min(cellW, cellH);
  var mw = cols * cell;
  var mh = rows * cell;
  var mx = ox + Math.floor((aw - mw) / 2);
  var my = oy;

  if (!_maze || _mazeSeed !== s.seed) {
    _maze = generateMaze(cols, rows, s.seed);
    _mazeSeed = s.seed;
  }

  // Player movement with wall collision
  var k = env.input.key;
  var px = s.mazePlayerX;
  var py = s.mazePlayerY;
  var idx = py * cols + px;
  var walls = _maze[idx];

  if (!s.mazeSolved) {
    if ((k === 'w' || k === 'i') && !(walls & 1)) { s.mazePlayerY--; }
    if ((k === 's' || k === 'k') && !(walls & 4)) { s.mazePlayerY++; }
    if ((k === 'a' || k === 'j') && !(walls & 8)) { s.mazePlayerX--; }
    if ((k === 'd' || k === 'l') && !(walls & 2)) { s.mazePlayerX++; }

    // Check win
    if (s.mazePlayerX === cols - 1 && s.mazePlayerY === rows - 1) {
      s.mazeSolved = true;
      env.vibrate(200);
    }
  }

  // Draw maze walls
  for (var r = 0; r < rows; r++) {
    for (var c = 0; c < cols; c++) {
      var wi = r * cols + c;
      var x = mx + c * cell;
      var y = my + r * cell;
      var w = _maze[wi];
      if (w & 1) ctx.drawLine(x, y, x + cell, y);
      if (w & 2) ctx.drawLine(x + cell, y, x + cell, y + cell);
      if (w & 4) ctx.drawLine(x, y + cell, x + cell, y + cell);
      if (w & 8) ctx.drawLine(x, y, x, y + cell);
    }
  }

  // Exit marker
  ctx.drawCircle(mx + (cols - 1) * cell + Math.floor(cell / 2), my + (rows - 1) * cell + Math.floor(cell / 2), Math.floor(cell / 4));

  // Player dot
  var playerPx = mx + s.mazePlayerX * cell + Math.floor(cell / 2);
  var playerPy = my + s.mazePlayerY * cell + Math.floor(cell / 2);
  ctx.fillCircle(playerPx, playerPy, Math.floor(cell / 3));

  // Status
  ctx.setFont(FONT.body);
  var btnY = my + mh + GAP;
  if (s.mazeSolved) {
    ctx.setFont(FONT.section);
    centerText(ctx, 'MAZE SOLVED!', btnY, aw + ox * 2);
    btnY += 28;
  }
  ctx.setFont(FONT.small);
  ctx.fillText('WASD to move', ox, btnY);
  btnY += 18;

  ctx.setFont(FONT.body);
  drawButton(ctx, env, 'New Maze [Space]', ox + Math.floor((aw - 190) / 2), btnY, 190, 44, 'regen');
}

function generateMaze(cols, rows, seed) {
  var total = cols * rows;
  var walls = [];
  for (var i = 0; i < total; i++) walls[i] = 15;
  var visited = [];
  for (var i = 0; i < total; i++) visited[i] = false;

  var rng = mkRng(seed);
  var stack = [0];
  visited[0] = true;

  while (stack.length > 0) {
    var cur = stack[stack.length - 1];
    var cr = Math.floor(cur / cols);
    var cc = cur % cols;
    var neighbors = [];
    if (cr > 0 && !visited[cur - cols]) neighbors.push(cur - cols);
    if (cr < rows - 1 && !visited[cur + cols]) neighbors.push(cur + cols);
    if (cc > 0 && !visited[cur - 1]) neighbors.push(cur - 1);
    if (cc < cols - 1 && !visited[cur + 1]) neighbors.push(cur + 1);

    if (neighbors.length === 0) {
      stack.pop();
    } else {
      var next = neighbors[Math.floor(rng() * neighbors.length)];
      var nr = Math.floor(next / cols);
      var nc = next % cols;
      if (nr < cr) { walls[cur] &= ~1; walls[next] &= ~4; }
      if (nr > cr) { walls[cur] &= ~4; walls[next] &= ~1; }
      if (nc < cc) { walls[cur] &= ~8; walls[next] &= ~2; }
      if (nc > cc) { walls[cur] &= ~2; walls[next] &= ~8; }
      visited[next] = true;
      stack.push(next);
    }
  }
  return walls;
}

// === GAME OF LIFE WITH PRESETS ===
function renderLife(ctx, env, s, ox, oy, aw, ah) {
  var cols = LIFE_COLS;
  var rows = LIFE_ROWS;
  var cell = Math.min(Math.floor(aw / cols), Math.floor((ah - 70) / rows));
  var gw = cols * cell;
  var gh = rows * cell;
  var gx = ox + Math.floor((aw - gw) / 2);
  var gy = oy;

  if (s.lifeRunning == null) s.lifeRunning = true;
  if (s.lifeGen == null) s.lifeGen = 0;
  if (s.lifePreset == null) s.lifePreset = 0;

  if (!_lifeGrid || _lifeSeed !== s.seed) {
    _lifeGrid = makeLifeGrid(cols, rows, s.seed, LIFE_PRESET_NAMES[s.lifePreset]);
    s.lifeGen = 0;
    _lifeSeed = s.seed;
  }

  if (env.input.key === ' ' || env.input.hit === 'playpause') {
    s.lifeRunning = !s.lifeRunning;
  }
  if (env.input.hit === 'reset_life') {
    s.seed = (s.seed + 13) | 0;
    _lifeGrid = null;
    s.lifeRunning = true;
    s.lifeGen = 0;
    return;
  }
  if (env.input.hit === 'preset_life') {
    s.lifePreset = (s.lifePreset + 1) % LIFE_PRESET_NAMES.length;
    s.seed = (s.seed + 1) | 0;
    _lifeGrid = null;
    s.lifeRunning = true;
    s.lifeGen = 0;
    return;
  }

  // Tap to toggle cells
  if (env.input.touch && env.input.touch.active) {
    var tx = Math.floor((env.input.touch.x - gx) / cell);
    var ty = Math.floor((env.input.touch.y - gy) / cell);
    if (tx >= 0 && tx < cols && ty >= 0 && ty < rows) {
      _lifeGrid[ty * cols + tx] = _lifeGrid[ty * cols + tx] ? 0 : 1;
    }
  }

  if (s.lifeRunning && _lifeGrid) {
    _lifeGrid = stepLife(_lifeGrid, cols, rows);
    s.lifeGen++;
    env.timer(600);
  }

  ctx.setColor('#000000');
  if (_lifeGrid) {
    for (var r = 0; r < rows; r++) {
      for (var c = 0; c < cols; c++) {
        if (_lifeGrid[r * cols + c]) {
          ctx.fillRect(gx + c * cell, gy + r * cell, cell - 1, cell - 1);
        }
      }
    }
  }
  ctx.strokeRect(gx, gy, gw, gh);

  ctx.setFont(FONT.small);
  var preset = LIFE_PRESET_NAMES[s.lifePreset];
  ctx.fillText('Gen:' + s.lifeGen + '  [' + preset + ']  Tap to draw', ox, gy + gh + GAP);

  ctx.setFont(FONT.body);
  var btnY = gy + gh + GAP + 12;
  var btnW = Math.floor((aw - GAP * 2) / 3);
  drawButton(ctx, env, s.lifeRunning ? 'Pause' : 'Play', ox, btnY, btnW, 44, 'playpause');
  drawButton(ctx, env, 'Preset', ox + btnW + GAP, btnY, btnW, 44, 'preset_life');
  drawButton(ctx, env, 'Reset', ox + (btnW + GAP) * 2, btnY, btnW, 44, 'reset_life');
}

function makeLifeGrid(cols, rows, seed, preset) {
  var grid = [];
  for (var i = 0; i < cols * rows; i++) grid[i] = 0;

  if (preset === 'random') {
    var rng = mkRng(seed);
    for (var i = 0; i < cols * rows; i++) {
      grid[i] = rng() < 0.3 ? 1 : 0;
    }
  } else {
    var pattern = LIFE_PRESETS[preset];
    if (pattern) {
      var cx = Math.floor(cols / 2);
      var cy = Math.floor(rows / 2);
      for (var i = 0; i < pattern.length; i++) {
        var px = cx + pattern[i][0];
        var py = cy + pattern[i][1];
        if (px >= 0 && px < cols && py >= 0 && py < rows) {
          grid[py * cols + px] = 1;
        }
      }
    }
  }
  return grid;
}

function stepLife(grid, cols, rows) {
  var next = [];
  for (var r = 0; r < rows; r++) {
    for (var c = 0; c < cols; c++) {
      var n = 0;
      for (var dr = -1; dr <= 1; dr++) {
        for (var dc = -1; dc <= 1; dc++) {
          if (dr === 0 && dc === 0) continue;
          var nr = r + dr;
          var nc = c + dc;
          if (nr >= 0 && nr < rows && nc >= 0 && nc < cols) {
            n += grid[nr * cols + nc];
          }
        }
      }
      var alive = grid[r * cols + c];
      next[r * cols + c] = (alive && (n === 2 || n === 3)) || (!alive && n === 3) ? 1 : 0;
    }
  }
  return next;
}

// === SPIROGRAPH WITH ANIMATION ===
function renderSpirograph(ctx, env, s, ox, oy, aw, ah) {
  if (s.spirR1 == null) s.spirR1 = 120;
  if (s.spirR2 == null) s.spirR2 = 45;
  if (s.spirAngle == null) s.spirAngle = 0;
  if (s.spiroAnimating == null) s.spiroAnimating = false;

  var cx = ox + Math.floor(aw / 2);
  var cy = oy + Math.floor((ah - 60) / 2);

  if (env.input.key === ' ' || env.input.hit === 'regen_spiro') {
    s.spirR1 = 80 + Math.floor(mkRng(s.seed + s.spirAngle)() * 80);
    s.spirR2 = 20 + Math.floor(mkRng(s.seed + s.spirAngle + 1)() * 60);
    s.spirAngle++;
    s.spiroAnimating = true;
    _spiroProgress = 0;
  }

  var R = s.spirR1;
  var r = s.spirR2;
  var d = r * 0.8;
  var totalSteps = 2000;
  var maxT = Math.PI * 2 * r / gcd(R, r);
  ctx.setColor('#000000');

  // Outer reference circle
  ctx.drawCircle(cx, cy, R);

  // Animate or draw full
  var drawSteps;
  if (s.spiroAnimating) {
    _spiroProgress += 80;
    if (_spiroProgress >= totalSteps) {
      _spiroProgress = totalSteps;
      s.spiroAnimating = false;
    } else {
      env.timer(50);
    }
    drawSteps = _spiroProgress;
  } else {
    drawSteps = totalSteps;
  }

  var prevX = cx + (R - r) + d;
  var prevY = cy;
  for (var i = 1; i <= drawSteps; i++) {
    var t = (i / totalSteps) * maxT;
    var nx = cx + Math.floor((R - r) * Math.cos(t) + d * Math.cos((R - r) / r * t));
    var ny = cy + Math.floor((R - r) * Math.sin(t) - d * Math.sin((R - r) / r * t));
    ctx.drawLine(prevX, prevY, nx, ny);
    prevX = nx;
    prevY = ny;
  }

  // Drawing pen indicator during animation
  if (s.spiroAnimating) {
    ctx.fillCircle(prevX, prevY, 4);
  }

  ctx.setFont(FONT.small);
  var info = 'R=' + R + ' r=' + r;
  var im = ctx.measureText(info);
  ctx.fillText(info, ox + Math.floor((aw - im.width) / 2), oy + ah - 70);

  ctx.setFont(FONT.body);
  drawButton(ctx, env, 'Randomize [Space]', ox + Math.floor((aw - 200) / 2), oy + ah - 54, 200, 44, 'regen_spiro');
}

function gcd(a, b) {
  a = Math.abs(a); b = Math.abs(b);
  while (b) { var t = b; b = a % b; a = t; }
  return a;
}

// === ETCH-A-SKETCH WITH DRAG ===
function renderSketch(ctx, env, s, ox, oy, aw, ah) {
  var cols = SKETCH_COLS;
  var rows = SKETCH_ROWS;
  var cell = Math.min(Math.floor(aw / cols), Math.floor((ah - 60) / rows));
  var gw = cols * cell;
  var gh = rows * cell;
  var gx = ox + Math.floor((aw - gw) / 2);
  var gy = oy;

  if (s.sketchX == null) s.sketchX = Math.floor(cols / 2);
  if (s.sketchY == null) s.sketchY = Math.floor(rows / 2);

  if (!_sketchGrid) {
    _sketchGrid = [];
    for (var i = 0; i < cols * rows; i++) _sketchGrid[i] = 0;
    _sketchGrid[s.sketchY * cols + s.sketchX] = 1;
  }

  // Keyboard movement
  var k = env.input.key;
  var moved = false;
  if (k === 'w' || k === 'i') { if (s.sketchY > 0) { s.sketchY--; moved = true; } }
  if (k === 's' || k === 'k') { if (s.sketchY < rows - 1) { s.sketchY++; moved = true; } }
  if (k === 'a' || k === 'j') { if (s.sketchX > 0) { s.sketchX--; moved = true; } }
  if (k === 'd' || k === 'l') { if (s.sketchX < cols - 1) { s.sketchX++; moved = true; } }
  if (k === 'q' || k === 'u') { if (s.sketchX > 0 && s.sketchY > 0) { s.sketchX--; s.sketchY--; moved = true; } }
  if (k === 'e' || k === 'o') { if (s.sketchX < cols - 1 && s.sketchY > 0) { s.sketchX++; s.sketchY--; moved = true; } }
  if (k === 'z' || k === 'n') { if (s.sketchX > 0 && s.sketchY < rows - 1) { s.sketchX--; s.sketchY++; moved = true; } }
  if (k === 'c' || k === 'm') { if (s.sketchX < cols - 1 && s.sketchY < rows - 1) { s.sketchX++; s.sketchY++; moved = true; } }

  if (moved) {
    _sketchGrid[s.sketchY * cols + s.sketchX] = 1;
  }

  // Tap to draw
  if (env.input.touch && env.input.touch.active) {
    var tx = Math.floor((env.input.touch.x - gx) / cell);
    var ty = Math.floor((env.input.touch.y - gy) / cell);
    if (tx >= 0 && tx < cols && ty >= 0 && ty < rows) {
      _sketchGrid[ty * cols + tx] = 1;
      s.sketchX = tx;
      s.sketchY = ty;
    }
  }

  // Drag to draw continuously
  if (env.input.drag && env.input.drag.active) {
    var dx = Math.floor((env.input.drag.x - gx) / cell);
    var dy = Math.floor((env.input.drag.y - gy) / cell);
    if (dx >= 0 && dx < cols && dy >= 0 && dy < rows) {
      _sketchGrid[dy * cols + dx] = 1;
      s.sketchX = dx;
      s.sketchY = dy;
    }
  }

  // Clear
  if (env.input.key === ' ' || env.input.hit === 'clear_sketch') {
    _sketchGrid = null;
    s.sketchX = Math.floor(cols / 2);
    s.sketchY = Math.floor(rows / 2);
    env.vibrate(50);
    return;
  }

  // Draw grid
  ctx.setColor('#000000');
  ctx.strokeRect(gx, gy, gw, gh);

  for (var r = 0; r < rows; r++) {
    for (var c = 0; c < cols; c++) {
      if (_sketchGrid[r * cols + c]) {
        ctx.fillRect(gx + c * cell, gy + r * cell, cell, cell);
      }
    }
  }

  // Cursor
  var curX = gx + s.sketchX * cell;
  var curY = gy + s.sketchY * cell;
  if (!_sketchGrid[s.sketchY * cols + s.sketchX]) {
    ctx.strokeRect(curX + 1, curY + 1, cell - 2, cell - 2);
  } else {
    ctx.setColor('#FFFFFF');
    ctx.fillRect(curX + 2, curY + 2, cell - 4, cell - 4);
    ctx.setColor('#000000');
  }

  ctx.setFont(FONT.small);
  ctx.fillText('WASD draw, QEZC diagonal, drag to paint', ox, gy + gh + GAP);

  ctx.setFont(FONT.body);
  drawButton(ctx, env, 'Clear [Space]', ox + Math.floor((aw - 160) / 2), gy + gh + GAP * 2 + 8, 160, 44, 'clear_sketch');
}

// === FRACTAL TREE ===
function renderTree(ctx, env, s, ox, oy, aw, ah) {
  if (s.treeAngle == null) s.treeAngle = 25;
  if (s.treeDepth == null) s.treeDepth = 9;
  if (s.treeBranch == null) s.treeBranch = 70;

  var k = env.input.key;
  if (k === 'a') s.treeAngle = Math.max(5, s.treeAngle - 5);
  if (k === 'd') s.treeAngle = Math.min(60, s.treeAngle + 5);
  if (k === 'w') s.treeDepth = Math.min(12, s.treeDepth + 1);
  if (k === 's') s.treeDepth = Math.max(1, s.treeDepth - 1);
  if (k === 'q') s.treeBranch = Math.max(30, s.treeBranch - 5);
  if (k === 'e') s.treeBranch = Math.min(100, s.treeBranch + 5);
  if (k === ' ' || env.input.hit === 'rand_tree') {
    var rng = mkRng(s.seed++);
    s.treeAngle = 10 + Math.floor(rng() * 45);
    s.treeDepth = 6 + Math.floor(rng() * 5);
    s.treeBranch = 40 + Math.floor(rng() * 50);
  }

  ctx.setColor('#000000');

  var startX = ox + Math.floor(aw / 2);
  var startY = oy + ah - 70;

  var cacheKey = s.treeAngle + ',' + s.treeDepth + ',' + s.treeBranch;
  if (_treeCacheKey !== cacheKey) {
    _treeCache = [];
    drawBranch(_treeCache, startX, startY, -90, s.treeBranch, s.treeDepth, s.treeAngle);
    _treeCacheKey = cacheKey;
  }

  for (var i = 0; i < _treeCache.length; i++) {
    var ln = _treeCache[i];
    ctx.drawLine(ln[0], ln[1], ln[2], ln[3]);
  }

  ctx.setFont(FONT.small);
  ctx.fillText('Angle:' + s.treeAngle + '  Depth:' + s.treeDepth + '  Len:' + s.treeBranch, ox, oy + ah - 54);
  ctx.fillText('A/D angle  W/S depth  Q/E length', ox, oy + ah - 38);

  ctx.setFont(FONT.body);
  drawButton(ctx, env, 'Random [Space]', ox + aw - 180, oy + ah - 58, 180, 44, 'rand_tree');
}

function drawBranch(lines, x, y, angle, len, depth, spread) {
  if (depth === 0 || len < 2) return;
  var rad = angle * Math.PI / 180;
  var ex = Math.round(x + Math.cos(rad) * len);
  var ey = Math.round(y + Math.sin(rad) * len);
  lines.push([x, y, ex, ey]);
  var newLen = len * 0.72;
  drawBranch(lines, ex, ey, angle - spread, newLen, depth - 1, spread);
  drawBranch(lines, ex, ey, angle + spread, newLen, depth - 1, spread);
}

// === LISSAJOUS WITH ANIMATION ===
function renderLissajous(ctx, env, s, ox, oy, aw, ah) {
  if (s.lissA == null) s.lissA = 3;
  if (s.lissB == null) s.lissB = 4;
  if (s.lissDelta == null) s.lissDelta = 0;
  if (s.lissAnimating == null) s.lissAnimating = false;

  var k = env.input.key;
  if (k === 'w') { s.lissA = Math.min(12, s.lissA + 1); s.lissAnimating = true; _lissProgress = 0; }
  if (k === 's') { s.lissA = Math.max(1, s.lissA - 1); s.lissAnimating = true; _lissProgress = 0; }
  if (k === 'd') { s.lissB = Math.min(12, s.lissB + 1); s.lissAnimating = true; _lissProgress = 0; }
  if (k === 'a') { s.lissB = Math.max(1, s.lissB - 1); s.lissAnimating = true; _lissProgress = 0; }
  if (k === ' ' || env.input.hit === 'shift_liss') {
    s.lissDelta = (s.lissDelta + 1) % 8;
    s.lissAnimating = true;
    _lissProgress = 0;
  }

  var cx = ox + Math.floor(aw / 2);
  var cy = oy + Math.floor((ah - 80) / 2);
  var rx = Math.floor(aw / 2) - 20;
  var ry = Math.floor((ah - 80) / 2) - 20;

  var a = s.lissA;
  var b = s.lissB;
  var delta = s.lissDelta * Math.PI / 8;
  var totalSteps = 1000;
  ctx.setColor('#000000');

  // Bounding box
  ctx.strokeRect(cx - rx, cy - ry, rx * 2, ry * 2);

  var drawSteps;
  if (s.lissAnimating) {
    _lissProgress += 40;
    if (_lissProgress >= totalSteps) {
      _lissProgress = totalSteps;
      s.lissAnimating = false;
    } else {
      env.timer(50);
    }
    drawSteps = _lissProgress;
  } else {
    drawSteps = totalSteps;
  }

  var prevX = cx + Math.floor(rx * Math.sin(delta));
  var prevY = cy;
  for (var i = 1; i <= drawSteps; i++) {
    var t = (i / totalSteps) * Math.PI * 2;
    var nx = cx + Math.floor(rx * Math.sin(a * t + delta));
    var ny = cy + Math.floor(ry * Math.sin(b * t));
    ctx.drawLine(prevX, prevY, nx, ny);
    prevX = nx;
    prevY = ny;
  }

  // Pen indicator during animation
  if (s.lissAnimating) {
    ctx.fillCircle(prevX, prevY, 4);
  }

  ctx.setFont(FONT.small);
  var info = 'A=' + a + '  B=' + b + '  Phase=' + s.lissDelta + '/8pi';
  var im = ctx.measureText(info);
  ctx.fillText(info, ox + Math.floor((aw - im.width) / 2), oy + ah - 54);
  ctx.fillText('W/S freq A  A/D freq B  Space phase', ox, oy + ah - 38);

  ctx.setFont(FONT.body);
  drawButton(ctx, env, 'Phase [Space]', ox + aw - 170, oy + ah - 58, 170, 44, 'shift_liss');
}

// === SIERPINSKI CHAOS GAME ===
function renderSierpinski(ctx, env, s, ox, oy, aw, ah) {
  if (s.sierpSeed == null) s.sierpSeed = 42;

  var triH = ah - 80;
  var triW = Math.min(aw, Math.floor(triH * 1.15));
  var triX = ox + Math.floor((aw - triW) / 2);
  var triY = oy;

  // Triangle vertices
  var ax = triX + Math.floor(triW / 2);
  var ay = triY;
  var bx = triX;
  var by = triY + triH;
  var vx = triX + triW;
  var vy = triY + triH;

  if (env.input.key === ' ' || env.input.hit === 'regen_sierp') {
    s.sierpSeed = (s.sierpSeed + 7) | 0;
    _sierpinski = null;
    _sierpCount = 0;
  }

  // Generate points incrementally
  if (!_sierpinski) {
    _sierpinski = [];
    _sierpCount = 0;
  }

  var batchSize = 500;
  var maxPoints = 8000;
  if (_sierpCount < maxPoints) {
    var rng = mkRng(s.sierpSeed + _sierpCount);
    var px, py;
    if (_sierpCount === 0) {
      px = ax;
      py = ay;
    } else {
      var last = _sierpinski[_sierpinski.length - 1];
      px = last[0];
      py = last[1];
    }
    for (var i = 0; i < batchSize && _sierpCount < maxPoints; i++) {
      var vertex = Math.floor(rng() * 3);
      var tx, ty;
      if (vertex === 0) { tx = ax; ty = ay; }
      else if (vertex === 1) { tx = bx; ty = by; }
      else { tx = vx; ty = vy; }
      px = Math.floor((px + tx) / 2);
      py = Math.floor((py + ty) / 2);
      _sierpinski.push([px, py]);
      _sierpCount++;
    }
    env.timer(100);
  }

  // Draw outline triangle
  ctx.setColor('#000000');
  ctx.drawLine(ax, ay, bx, by);
  ctx.drawLine(bx, by, vx, vy);
  ctx.drawLine(vx, vy, ax, ay);

  // Draw all accumulated points
  for (var i = 0; i < _sierpinski.length; i++) {
    var pt = _sierpinski[i];
    ctx.fillRect(pt[0], pt[1], 1, 1);
  }

  ctx.setFont(FONT.small);
  var pct = Math.floor(_sierpCount / maxPoints * 100);
  ctx.fillText('Points: ' + _sierpCount + '/' + maxPoints + ' (' + pct + '%)', ox, oy + ah - 54);
  ctx.fillText('Chaos game: jump halfway to random vertex', ox, oy + ah - 38);

  ctx.setFont(FONT.body);
  drawButton(ctx, env, 'Restart [Space]', ox + aw - 190, oy + ah - 58, 190, 44, 'regen_sierp');
}

// === HALFTONE ===
function renderHalftone(ctx, env, s, ox, oy, aw, ah) {
  ctx.setColor('#000000');
  ctx.setFont(FONT.small);
  ctx.fillText('Halftone gradient -- dot size encodes value', ox, oy);
  oy += 24;

  var dotSpacing = 14;
  var cols = Math.floor(aw / dotSpacing);
  var rows = Math.floor((ah - 80) / dotSpacing);
  var gridW = cols * dotSpacing;
  var gridH = rows * dotSpacing;
  var startX = ox + Math.floor((aw - gridW) / 2);
  var startY = oy;

  if (env.input.key === ' ' || env.input.hit === 'regen_half') {
    s.seed = (s.seed + 3) | 0;
  }

  var mode = s.seed % 3;

  for (var r = 0; r < rows; r++) {
    for (var c = 0; c < cols; c++) {
      var nx = c / (cols - 1);
      var ny = r / (rows - 1);
      var val;
      if (mode === 0) {
        var dx = nx - 0.5;
        var dy = ny - 0.5;
        val = 1 - Math.sqrt(dx * dx + dy * dy) * 2;
      } else if (mode === 1) {
        val = (nx + ny) / 2;
      } else {
        val = (Math.sin(nx * Math.PI * 3) * Math.cos(ny * Math.PI * 2) + 1) / 2;
      }
      val = Math.max(0, Math.min(1, val));
      var radius = Math.floor(val * (dotSpacing / 2 - 1));
      if (radius > 0) {
        var px = startX + c * dotSpacing + Math.floor(dotSpacing / 2);
        var py = startY + r * dotSpacing + Math.floor(dotSpacing / 2);
        ctx.fillCircle(px, py, radius);
      }
    }
  }

  var modes = ['Radial', 'Diagonal', 'Wave'];
  ctx.setFont(FONT.small);
  ctx.fillText('Pattern: ' + modes[mode], ox, startY + gridH + GAP * 2);

  ctx.setFont(FONT.body);
  drawButton(ctx, env, 'Change [Space]', ox + Math.floor((aw - 170) / 2), startY + gridH + GAP * 2 - 4, 170, 44, 'regen_half');
}

// === MOIRE ===
function renderMoire(ctx, env, s, ox, oy, aw, ah) {
  if (s.moireOff == null) s.moireOff = 0;

  ctx.setColor('#000000');
  ctx.setFont(FONT.small);
  ctx.fillText('Moire interference -- overlapping circle grids', ox, oy);
  oy += 24;

  if (env.input.key === ' ' || env.input.hit === 'shift_moire') {
    s.moireOff = (s.moireOff + 1) % 12;
  }

  var cx = ox + Math.floor(aw / 2);
  var cy = oy + Math.floor((ah - 80) / 2);
  var maxR = Math.min(Math.floor(aw / 2), Math.floor((ah - 80) / 2));

  var spacing1 = 8;
  for (var r = spacing1; r <= maxR; r += spacing1) {
    ctx.drawCircle(cx, cy, r);
  }

  var offX = 10 + s.moireOff * 5;
  var offY = 5 + s.moireOff * 3;
  for (var r = spacing1; r <= maxR + 40; r += spacing1) {
    ctx.drawCircle(cx + offX, cy + offY, r);
  }

  ctx.setFont(FONT.small);
  ctx.fillText('Offset: ' + offX + ',' + offY, ox, cy + maxR + GAP * 2);

  ctx.setFont(FONT.body);
  drawButton(ctx, env, 'Shift [Space]', ox + Math.floor((aw - 160) / 2), cy + maxR + GAP * 2 - 4, 160, 44, 'shift_moire');
}
