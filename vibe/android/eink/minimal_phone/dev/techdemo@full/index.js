var MAZE_COLS = 15;
var MAZE_ROWS = 19;
var LIFE_COLS = 40;
var LIFE_ROWS = 40;
var SKETCH_COLS = 30;
var SKETCH_ROWS = 35;

// Transient data (not persisted in state). _rev[i] counts changes to demo i
// that state does not show (grids, ripples), for its kept layer's version.
var _rev = [0, 0, 0, 0, 0, 0, 0, 0];
var _maze = null;
var _lifeGrid = null;
var _mazeSeed = -1;
var _lifeSeed = -1;
var _sketchGrid = null;
var _treeCache = null;
var _treeCacheKey = '';
var _spiroProgress = 0;
var _ripples = [];
var EINK_ANIM_MS = 900;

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

// Physical keys? env.system.hardwareKeyboard when the host reports it (Android,
// iOS), else the capability (the Kindle runner: false). Key hints only then.
function hasKeys(env) {
  var sys = env.system;
  if (sys && typeof sys.hardwareKeyboard === 'boolean') return sys.hardwareKeyboard;
  return !(env.capabilities && env.capabilities.hardwareKeyboard === false);
}

module.exports = {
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
      sketchX: 15,
      sketchY: 17,
      treeAngle: 25,
      treeDepth: 9,
      treeBranch: 70,
      mazePlayerX: 0,
      mazePlayerY: 0,
      mazeSolved: false,
      scopePhase: 0,
      scopeA: 3,
      scopeB: 4
    });
    // Texture ids do not survive an engine reload but env.cache does: drop the
    // tree's remembered ids so the tabs repaint instead of binding a stranger.
    if (env.cache) env.cache('_ui.textures', null);
  },

  // The tab strip is declared as a retained tree: one canvas card per tab,
  // repainted only when its own active/pressed state changes. The demo pages
  // stay env.layer page layers drawn in render() (see the note there).
  layout(env) {
    if (!treeTabs(env)) return null;
    var s = env.state;
    var active = clamp(s.demo == null ? 0 : s.demo, 0, DEMOS.length - 1);
    var t = tabGeometry(env);
    return env.ui.zstack({ key: 'tabs' }, t.cells.map(function (c, i) {
      return tabNode(env, c, i, active, t);
    }));
  },

  onInput(events, env) {
    var s = env.state;
    var n = DEMO_NAMES.length;
    return eachInputEvent(env, events, function (env) {
      var input = env.input || {};
      var box = env.cache('demoBox');
      var digit = input.text;
      if (digit >= '1' && digit <= '9' && parseInt(digit, 10) <= n) {
        s.demo = parseInt(digit, 10) - 1;
        return true;
      }
      if (input.hit && input.hit.indexOf('tab_') === 0) {
        s.demo = clamp(parseInt(input.hit.slice(4), 10), 0, n - 1);
        return true;
      }
      // A drag that starts on the sketch grid paints; anywhere else in the
      // band it slides the demos (LCD), or pages on release (e-ink).
      var field = box && DEMOS[s.demo].field ? DEMOS[s.demo].field(env, s, box) : null;
      var start = input.drag && input.drag.startX != null ? input.drag
                : input.touch ? { startX: input.touch.downX, startY: input.touch.downY } : null;
      var onField = field && start && inRect(start.startX, start.startY, field);
      if (!onField) {
        var live = box && pageSwipeInput(env, { stateKey: 'demo', total: n, wrap: true,
                                                y: box.bandY, h: box.bandH, layerKey: pageKey });
        if (live) return { handled: live.handled, repaint: live.repaint };
        var sw = input.swipe;
        if (sw && sw.active && !gestureSpent(env) && (sw.dir === 'left' || sw.dir === 'right')) {
          spendGesture(env);
          s.demo = (s.demo + (sw.dir === 'left' ? 1 : n - 1)) % n;
          return true;
        }
      }
      if (box && DEMOS[s.demo].input) {
        DEMOS[s.demo].input(env, s, box);
        _rev[s.demo]++;
      }
      return true;
    });
  },

  render(ctx, env) {
    var s = env.state;
    var W = env.w;
    var H = env.h;
    if (s.demo == null) s.demo = 0;
    if (s.seed == null) s.seed = 42;
    s.demo = clamp(s.demo, 0, DEMOS.length - 1);

    ctx.clear('#FFFFFF');
    var contentTop = drawHeader(ctx, env, DEMOS[s.demo].name);
    var tabs = tabGeometry(env);
    var tabY = tabs.y;
    var box = { x: PAD, y: contentTop + GAP, w: W - PAD * 2, h: tabY - GAP - contentTop - GAP,
                bandY: contentTop, bandH: tabY - contentTop };
    env.cache('demoBox', box);

    // Only the demo on screen moves; a neighbour drawn for a swipe is still.
    env.cancelTimers();
    if (DEMOS[s.demo].advance && DEMOS[s.demo].advance(env, s)) _rev[s.demo]++;

    // Each demo is a kept layer of the band; its neighbours are drawn off
    // screen so a swipe starts from their pixels (the home launcher's pattern).
    var band = { x: 0, y: box.bandY, w: W, h: box.bandH };
    var animate = layersAnimate(env);
    var n = DEMOS.length;
    for (var i = 0; i < n; i++) {
      var near = i === (s.demo + 1) % n || i === (s.demo + n - 1) % n;
      if (i !== s.demo && !(animate && near)) continue;
      env.layer(pageKey(i), band, i === s.demo ? undefined : [i, W, H, s.seed, _rev[i], hasKeys(env)],
                drawDemo(ctx, env, s, i, band, box),
                i === s.demo ? undefined : { prefetch: true });
    }
    if (!treeTabs(env)) drawDemoTabs(ctx, env, DEMOS, s.demo, PAD, tabY, W - PAD * 2, tabs.h);
  },

  destroy(env) {
    env.cancelTimers();
  }
};

var DEMOS = [
  { name: 'Maze', draw: renderMaze, input: inputMaze },
  { name: 'Life', draw: renderLife, input: inputLife, advance: advanceLife },
  { name: 'Spiro', draw: renderSpirograph, input: inputSpiro, advance: advanceSpiro },
  { name: 'Sketch', draw: renderSketch, input: inputSketch, field: sketchField },
  { name: 'Tree', draw: renderTree, input: inputTree },
  { name: 'Halftone', draw: renderHalftone, input: inputHalftone },
  { name: 'Ripples', draw: renderRipples, input: inputRipples, advance: advanceRipples },
  { name: 'Scope', draw: renderScope, input: inputScope }
];
var DEMO_NAMES = DEMOS.map(function (d) { return d.name; });

function pageKey(i) { return i >= 0 && i < DEMOS.length ? 'demo:' + i : null; }

function inRect(x, y, r) {
  return x != null && y != null && x >= r.x && x < r.x + r.w && y >= r.y && y < r.y + r.h;
}

function drawDemo(ctx, env, s, i, band, box) {
  return function () {
    // A prefetch draws over the demo already in the band.
    ctx.setColor('#FFFFFF');
    ctx.fillRect(band.x, band.y, band.w, band.h);
    DEMOS[i].draw(ctx, env, s, box.x, box.y, box.w, box.h);
  };
}

function demoAction(ctx, env, label, x, y, w, id, opts) {
  var h = uiTouchSize(env, 64, { min: 60, max: 86 });
  drawButton(ctx, env, label, x, y, w, h, id, opts);
  return h;
}

function demoButtonH(env) {
  return uiTouchSize(env, 64, { min: 60, max: 86 });
}

// The tabs are tree cards wherever there is a layer engine to hold them;
// without one render() draws them as before.
function treeTabs(env) {
  return !!(env.ui && env.layers && env.layers.paint && env.layers.useTexture);
}

// Same cells drawDemoTabs lays out: equal widths, the last takes the remainder.
function tabGeometry(env) {
  var h = uiTouchSize(env, 78, { min: 72, max: 104 });
  var bottomInset = uiSize(34, env, { min: 28, max: 48 });
  var y = env.h - bottomInset - h;
  var x = PAD, w = env.w - PAD * 2, n = DEMOS.length;
  var gap = Math.max(4, Math.floor(GAP / 2));
  var cellW = Math.floor((w - gap * (n - 1)) / n);
  var cells = [];
  for (var i = 0; i < n; i++) {
    var tx = x + i * (cellW + gap);
    cells.push({ x: tx, w: i === n - 1 ? x + w - tx : cellW });
  }
  return { y: y, h: h, cells: cells };
}

// One tab. The card covers the tab's TOUCH rect (drawButton's hit zone grows a
// narrow button to the minimum touch size), the button is painted inside it,
// and z rises with i so an overlap goes to the later tab -- the same winner as
// the last-registered hit zone had.
function tabNode(env, c, i, active, t) {
  var r = _touchRect(env, c.x, t.y, c.w, t.h);
  var bx = c.x - r.x, by = t.y - r.y, bw = c.w, bh = t.h;
  var filled = i === active;
  var pressed = pressing(env, c.x, t.y, c.w, t.h);
  return env.ui.canvas({
    key: 'tab:' + i, x: r.x, y: r.y, w: r.w, h: r.h, z: 40 + i, hit: 'tab_' + i,
    deps: [filled, pressed, bw, bh, bx, by],
    transition: { duration: 0 },
    draw: function (c2) {
      c2.setColor('#000000');
      c2.setFont(FONT.small);
      drawButton(c2, env, String(i + 1), bx, by, bw, bh, null, { filled: filled, pressed: pressed });
    }
  }).enter({ opacity: 1, scale: 1 });
}

function drawDemoTabs(ctx, env, demos, active, x, y, w, h) {
  var n = demos.length;
  var gap = Math.max(4, Math.floor(GAP / 2));
  var cellW = Math.floor((w - gap * (n - 1)) / n);
  ctx.setFont(FONT.small);
  for (var i = 0; i < n; i++) {
    var tx = x + i * (cellW + gap);
    var tw = i === n - 1 ? x + w - tx : cellW;
    var filled = i === active;
    drawButton(ctx, env, String(i + 1), tx, y, tw, h, 'tab_' + i, { filled: filled });
  }
}

// === SEEDED RANDOM ===
function mkRng(seed) {
  var s = seed | 0;
  return function() {
    s = (s * 1103515245 + 12345) & 0x7fffffff;
    return (s >>> 16) / 32768;
  };
}

// === PLAYABLE MAZE ===
function mazeLayout(env, ox, oy, aw, ah) {
  var actionH = demoButtonH(env);
  var footerH = actionH + FONT.small + GAP * 3;
  var cell = Math.min(Math.floor(aw / MAZE_COLS), Math.floor((ah - footerH) / MAZE_ROWS));
  var mw = MAZE_COLS * cell;
  return { cell: cell, mw: mw, mh: MAZE_ROWS * cell, mx: ox + Math.floor((aw - mw) / 2), my: oy };
}

function ensureMaze(s) {
  if (s.mazeSolved == null) s.mazeSolved = false;
  if (s.mazePlayerX == null) s.mazePlayerX = 0;
  if (s.mazePlayerY == null) s.mazePlayerY = 0;
  if (!_maze || _mazeSeed !== s.seed) {
    _maze = generateMaze(MAZE_COLS, MAZE_ROWS, s.seed);
    _mazeSeed = s.seed;
  }
}

function inputMaze(env, s, box) {
  ensureMaze(s);
  if (env.input.hit === 'regen' || env.input.key === ' ') {
    s.seed = (s.seed + 7) | 0;
    _maze = null;
    s.mazePlayerX = 0;
    s.mazePlayerY = 0;
    s.mazeSolved = false;
    return;
  }
  var cols = MAZE_COLS;
  var rows = MAZE_ROWS;
  var m = mazeLayout(env, box.x, box.y, box.w, box.h);
  var cell = m.cell, mx = m.mx, my = m.my;

  // Player movement with wall collision
  var k = env.input.key;
  // Touch hosts: a tap on the maze steps the dot toward it (dominant axis).
  if (!k && env.input.hit === 'maze_tap' && env.input.touch) {
    var tdx = env.input.touch.x - (mx + s.mazePlayerX * cell + cell / 2);
    var tdy = env.input.touch.y - (my + s.mazePlayerY * cell + cell / 2);
    if (Math.abs(tdx) > cell / 2 || Math.abs(tdy) > cell / 2) {
      k = Math.abs(tdx) > Math.abs(tdy) ? (tdx > 0 ? 'd' : 'a') : (tdy > 0 ? 's' : 'w');
    }
  }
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
}

function renderMaze(ctx, env, s, ox, oy, aw, ah) {
  ctx.setColor('#000000');
  ensureMaze(s);
  var cols = MAZE_COLS;
  var rows = MAZE_ROWS;
  var m = mazeLayout(env, ox, oy, aw, ah);
  var cell = m.cell, mw = m.mw, mh = m.mh, mx = m.mx, my = m.my;
  env.hitZone(mx, my, mw, mh, 'maze_tap');

  // Draw maze walls
  ctx.setLineWidth(uiControlStroke(env));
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
  ctx.setLineWidth(1);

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
  ctx.fillText(hasKeys(env) ? 'WASD or tap to move' : 'Tap toward a path to move', ox, btnY);
  btnY += FONT.small + GAP;

  ctx.setFont(FONT.body);
  demoAction(ctx, env, 'New', ox + Math.floor((aw - 220) / 2), btnY, 220, 'regen');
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
function lifeLayout(env, ox, oy, aw, ah) {
  var actionH = demoButtonH(env);
  var cell = Math.min(Math.floor(aw / LIFE_COLS), Math.floor((ah - actionH - FONT.small - GAP * 4) / LIFE_ROWS));
  var gw = LIFE_COLS * cell;
  return { cell: cell, gw: gw, gh: LIFE_ROWS * cell, gx: ox + Math.floor((aw - gw) / 2), gy: oy, actionH: actionH };
}

function ensureLife(s) {
  if (s.lifeRunning == null) s.lifeRunning = true;
  if (s.lifeGen == null) s.lifeGen = 0;
  if (s.lifePreset == null) s.lifePreset = 0;
  if (!_lifeGrid || _lifeSeed !== s.seed) {
    _lifeGrid = makeLifeGrid(LIFE_COLS, LIFE_ROWS, s.seed, LIFE_PRESET_NAMES[s.lifePreset]);
    s.lifeGen = 0;
    _lifeSeed = s.seed;
  }
}

var _lifeStepAt = 0;
function advanceLife(env, s) {
  ensureLife(s);
  if (!s.lifeRunning) return false;
  env.timer(EINK_ANIM_MS);
  // A tap repaints too; the colony steps on its own clock.
  var now = Date.now();
  if (now - _lifeStepAt < EINK_ANIM_MS - 50) return false;
  _lifeStepAt = now;
  _lifeGrid = stepLife(_lifeGrid, LIFE_COLS, LIFE_ROWS);
  s.lifeGen++;
  return true;
}

function inputLife(env, s, box) {
  ensureLife(s);
  var cols = LIFE_COLS;
  var rows = LIFE_ROWS;
  var L = lifeLayout(env, box.x, box.y, box.w, box.h);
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
  if (env.input.hit === 'life_tap' && env.input.touch) {
    var tx = Math.floor((env.input.touch.x - L.gx) / L.cell);
    var ty = Math.floor((env.input.touch.y - L.gy) / L.cell);
    if (tx >= 0 && tx < cols && ty >= 0 && ty < rows) {
      _lifeGrid[ty * cols + tx] = _lifeGrid[ty * cols + tx] ? 0 : 1;
    }
  }
}

function renderLife(ctx, env, s, ox, oy, aw, ah) {
  ensureLife(s);
  var cols = LIFE_COLS;
  var rows = LIFE_ROWS;
  var L = lifeLayout(env, ox, oy, aw, ah);
  var cell = L.cell, gw = L.gw, gh = L.gh, gx = L.gx, gy = L.gy, actionH = L.actionH;
  env.hitZone(gx, gy, gw, gh, 'life_tap');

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
  ctx.setLineWidth(uiControlStroke(env));
  ctx.strokeRect(gx, gy, gw, gh);
  ctx.setLineWidth(1);

  ctx.setFont(FONT.small);
  var preset = LIFE_PRESET_NAMES[s.lifePreset];
  ctx.fillText('Gen:' + s.lifeGen + '  [' + preset + ']  Tap to draw', ox, gy + gh + GAP);

  ctx.setFont(FONT.body);
  var btnY = gy + gh + GAP + FONT.small + GAP;
  var btnW = Math.floor((aw - GAP * 2) / 3);
  drawButton(ctx, env, s.lifeRunning ? 'Pause' : 'Play', ox, btnY, btnW, actionH, 'playpause');
  drawButton(ctx, env, 'Preset', ox + btnW + GAP, btnY, btnW, actionH, 'preset_life');
  drawButton(ctx, env, 'Reset', ox + (btnW + GAP) * 2, btnY, btnW, actionH, 'reset_life');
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

  var actionH = demoButtonH(env);
  var footerH = actionH + FONT.small + GAP * 3;
  var artH = ah - footerH;
  var cx = ox + Math.floor(aw / 2);
  var cy = oy + Math.floor(artH * 0.47);

  var maxR = Math.floor(Math.min(aw - GAP * 2, artH - GAP * 2) * 0.49);
  var R = maxR;
  var rawR = Math.floor(s.spirR2 * R / Math.max(1, s.spirR1));
  var r = clamp(rawR, Math.floor(R * 0.18), Math.floor(R * 0.42));
  var d = r * 0.8;
  var totalSteps = SPIRO_STEPS;
  var maxT = Math.PI * 2 * r / gcd(R, r);
  ctx.setColor('#000000');

  // Outer reference circle
  ctx.drawCircle(cx, cy, R);

  // Animate or draw full
  var drawSteps = s.spiroAnimating ? Math.min(_spiroProgress, totalSteps) : totalSteps;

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
  ctx.fillText(info, ox + Math.floor((aw - im.width) / 2), oy + ah - actionH - GAP - FONT.small);

  ctx.setFont(FONT.body);
  demoAction(ctx, env, 'Draw', ox + Math.floor((aw - 220) / 2), oy + ah - actionH, 220, 'regen_spiro');
}

function inputSpiro(env, s) {
  if (env.input.key === ' ' || env.input.hit === 'regen_spiro') {
    s.spirR1 = 80 + Math.floor(mkRng(s.seed + s.spirAngle)() * 80);
    s.spirR2 = 20 + Math.floor(mkRng(s.seed + s.spirAngle + 1)() * 60);
    s.spirAngle++;
    s.spiroAnimating = true;
    _spiroProgress = 0;
    _spiroStepAt = 0;
  }
}

var SPIRO_STEPS = 2000;
var _spiroStepAt = 0;
function advanceSpiro(env, s) {
  if (!s.spiroAnimating) return false;
  var now = Date.now();
  if (now - _spiroStepAt < EINK_ANIM_MS - 50) { env.timer(EINK_ANIM_MS); return false; }
  _spiroStepAt = now;
  _spiroProgress += 260;
  if (_spiroProgress >= SPIRO_STEPS) {
    _spiroProgress = SPIRO_STEPS;
    s.spiroAnimating = false;
  } else {
    env.timer(EINK_ANIM_MS);
  }
  return true;
}

function gcd(a, b) {
  a = Math.abs(a); b = Math.abs(b);
  while (b) { var t = b; b = a % b; a = t; }
  return a;
}

// === ETCH-A-SKETCH WITH DRAG ===
function sketchLayout(env, ox, oy, aw, ah) {
  var actionH = demoButtonH(env);
  var cell = Math.min(Math.floor(aw / SKETCH_COLS), Math.floor((ah - actionH - FONT.small - GAP * 5) / SKETCH_ROWS));
  var gw = SKETCH_COLS * cell;
  return { cell: cell, gw: gw, gh: SKETCH_ROWS * cell, gx: ox + Math.floor((aw - gw) / 2), gy: oy };
}

function sketchField(env, s, box) {
  var L = sketchLayout(env, box.x, box.y, box.w, box.h);
  return { x: L.gx, y: L.gy, w: L.gw, h: L.gh };
}

function ensureSketch(s) {
  var cols = SKETCH_COLS;
  if (s.sketchX == null) s.sketchX = Math.floor(cols / 2);
  if (s.sketchY == null) s.sketchY = Math.floor(SKETCH_ROWS / 2);
  if (!_sketchGrid) {
    _sketchGrid = [];
    for (var i = 0; i < cols * SKETCH_ROWS; i++) _sketchGrid[i] = 0;
    _sketchGrid[s.sketchY * cols + s.sketchX] = 1;
  }
}

function inputSketch(env, s, box) {
  ensureSketch(s);
  var cols = SKETCH_COLS;
  var rows = SKETCH_ROWS;
  var L = sketchLayout(env, box.x, box.y, box.w, box.h);
  var cell = L.cell, gx = L.gx, gy = L.gy;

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
  }
}

function renderSketch(ctx, env, s, ox, oy, aw, ah) {
  ensureSketch(s);
  var cols = SKETCH_COLS;
  var rows = SKETCH_ROWS;
  var L = sketchLayout(env, ox, oy, aw, ah);
  var cell = L.cell, gw = L.gw, gh = L.gh, gx = L.gx, gy = L.gy;

  // Draw grid
  ctx.setColor('#000000');
  ctx.setLineWidth(uiControlStroke(env));
  ctx.strokeRect(gx, gy, gw, gh);
  ctx.setLineWidth(1);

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
  var sketchHintY = gy + gh + GAP;
  ctx.fillText(hasKeys(env) ? 'WASD draw, drag to paint' : 'Drag to paint', ox, sketchHintY);

  ctx.setFont(FONT.body);
  demoAction(ctx, env, 'Clear', ox + Math.floor((aw - 190) / 2), sketchHintY + FONT.small + GAP, 190, 'clear_sketch');
}

// === FRACTAL TREE ===
function renderTree(ctx, env, s, ox, oy, aw, ah) {
  if (s.treeAngle == null) s.treeAngle = 25;
  if (s.treeDepth == null) s.treeDepth = 9;
  if (s.treeBranch == null) s.treeBranch = 70;

  ctx.setColor('#000000');
  drawTree(ctx, env, s, ox, oy, aw, ah);
}

function inputTree(env, s) {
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
}

function drawTree(ctx, env, s, ox, oy, aw, ah) {
  var actionH = demoButtonH(env);
  var fieldH = ah - actionH - FONT.small - GAP * 4;
  var targetX = ox + Math.floor(aw * 0.04);
  var targetY = oy + GAP;
  var targetW = Math.floor(aw * 0.92);
  var targetH = fieldH - GAP * 2;

  var cacheKey = s.treeAngle + ',' + s.treeDepth + ',' + targetW + ',' + targetH;
  if (_treeCacheKey !== cacheKey) {
    var raw = [];
    drawBranch(raw, 0, 0, -90, 100, s.treeDepth, s.treeAngle);
    _treeCache = fitLines(raw, targetX, targetY, targetW, targetH);
    _treeCacheKey = cacheKey;
  }

  for (var i = 0; i < _treeCache.length; i++) {
    var ln = _treeCache[i];
    ctx.drawLine(ln[0], ln[1], ln[2], ln[3]);
  }

  ctx.setFont(FONT.small);
  ctx.fillText('Angle:' + s.treeAngle + '  Depth:' + s.treeDepth + '  Len:' + s.treeBranch, ox, oy + ah - actionH - GAP * 2);

  ctx.setFont(FONT.body);
  demoAction(ctx, env, 'Random', ox + aw - 190, oy + ah - actionH, 190, 'rand_tree');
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

function fitLines(lines, x, y, w, h) {
  var minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
  for (var i = 0; i < lines.length; i++) {
    var ln = lines[i];
    minX = Math.min(minX, ln[0], ln[2]);
    minY = Math.min(minY, ln[1], ln[3]);
    maxX = Math.max(maxX, ln[0], ln[2]);
    maxY = Math.max(maxY, ln[1], ln[3]);
  }
  var srcW = Math.max(1, maxX - minX);
  var srcH = Math.max(1, maxY - minY);
  var scale = Math.min(w / srcW, h / srcH);
  var dx = x + Math.floor((w - srcW * scale) / 2);
  var dy = y + Math.floor((h - srcH * scale) / 2);
  var out = [];
  for (var j = 0; j < lines.length; j++) {
    var l = lines[j];
    out.push([
      Math.round(dx + (l[0] - minX) * scale),
      Math.round(dy + (l[1] - minY) * scale),
      Math.round(dx + (l[2] - minX) * scale),
      Math.round(dy + (l[3] - minY) * scale)
    ]);
  }
  return out;
}

// === HALFTONE ===
function renderHalftone(ctx, env, s, ox, oy, aw, ah) {
  ctx.setColor('#000000');
  ctx.setFont(FONT.small);
  ctx.fillText('Halftone gradient', ox, oy);
  oy += FONT.small + GAP;

  var actionH = demoButtonH(env);
  var dotSpacing = uiSize(16, env, { min: 14, max: 22 });
  var cols = Math.floor(aw / dotSpacing);
  var rows = Math.floor((ah - actionH - FONT.small - GAP * 4) / dotSpacing);
  var gridW = cols * dotSpacing;
  var gridH = rows * dotSpacing;
  var startX = ox + Math.floor((aw - gridW) / 2);
  var startY = oy;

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
  demoAction(ctx, env, 'Change', ox + Math.floor((aw - 190) / 2), startY + gridH + GAP * 2 - 4, 190, 'regen_half');
}

function inputHalftone(env, s) {
  if (env.input.key === ' ' || env.input.hit === 'regen_half') {
    s.seed = (s.seed + 3) | 0;
  }
}

// === TOUCH RIPPLES ===
function renderRipples(ctx, env, s, ox, oy, aw, ah) {
  var actionH = demoButtonH(env);
  var fieldH = ah - actionH - FONT.small - GAP * 5;
  var fieldY = oy;
  var fieldW = aw;
  env.hitZone(ox, fieldY, fieldW, fieldH, 'ripple_tap');

  ctx.setColor('#000000');
  ctx.setLineWidth(uiControlStroke(env));
  ctx.strokeRect(ox, fieldY, fieldW, fieldH);
  ctx.setLineWidth(1);

  ctx.clip(ox, fieldY, fieldW, fieldH);
  if (!_ripples.length) {
    drawRipplePreview(ctx, ox + Math.floor(aw * 0.32), fieldY + Math.floor(fieldH * 0.36), Math.floor(Math.min(fieldW, fieldH) * 0.16));
    drawRipplePreview(ctx, ox + Math.floor(aw * 0.66), fieldY + Math.floor(fieldH * 0.58), Math.floor(Math.min(fieldW, fieldH) * 0.20));
  }
  for (var i = 0; i < _ripples.length; i++) {
    var rp = _ripples[i];
    var age = rp.t;
    var maxR = Math.floor(Math.min(fieldW, fieldH) * 0.45);
    for (var ring = 0; ring < 4; ring++) {
      var rr = Math.floor((age * 9 + ring * 26) % maxR);
      if (rr > 4) ctx.drawCircle(rp.x, rp.y, rr);
    }
  }
  ctx.unclip();

  ctx.setFont(FONT.small);
  var hintY = fieldY + fieldH + GAP;
  ctx.fillText('Tap the field to make waves', ox, hintY);
  demoAction(ctx, env, 'Burst', ox + Math.floor((aw - 180) / 2), hintY + FONT.small + GAP, 180, 'burst_ripples');
}

function inputRipples(env, s, box) {
  var actionH = demoButtonH(env);
  var fieldH = box.h - actionH - FONT.small - GAP * 5;
  var t = env.input.touch;
  var tap = env.input.hit === 'ripple_tap' && t;
  if (tap || env.input.hit === 'burst_ripples' || env.input.key === ' ') {
    _ripples.push({ x: tap ? t.x : box.x + Math.floor(box.w / 2),
                    y: tap ? t.y : box.y + Math.floor(fieldH / 2), t: 0 });
    if (_ripples.length > 8) _ripples.shift();
    _rippleStepAt = Date.now();
  }
}

var _rippleStepAt = 0;
function advanceRipples(env) {
  if (!_ripples.length) return false;
  env.timer(EINK_ANIM_MS);
  var now = Date.now();
  if (now - _rippleStepAt < EINK_ANIM_MS - 50) return false;
  _rippleStepAt = now;
  for (var i = 0; i < _ripples.length; i++) _ripples[i].t += 4;
  while (_ripples.length && _ripples[0].t > 44) _ripples.shift();
  return true;
}

function drawRipplePreview(ctx, x, y, baseR) {
  for (var i = 1; i <= 4; i++) {
    ctx.drawCircle(x, y, Math.floor(baseR * i / 4));
  }
}

// === OSCILLOSCOPE / LISSAJOUS ===
function renderScope(ctx, env, s, ox, oy, aw, ah) {
  var actionH = demoButtonH(env);
  var fieldH = ah - actionH - FONT.small - GAP * 5;
  var cx = ox + Math.floor(aw / 2);
  var cy = oy + Math.floor(fieldH / 2);
  var rx = Math.floor(aw * 0.42);
  var ry = Math.floor(fieldH * 0.42);

  if (s.scopePhase == null) s.scopePhase = 0;
  if (s.scopeA == null) s.scopeA = 3;
  if (s.scopeB == null) s.scopeB = 4;

  ctx.setColor('#000000');
  ctx.setLineWidth(uiControlStroke(env));
  ctx.strokeRect(ox, oy, aw, fieldH);
  ctx.drawLine(ox, cy, ox + aw, cy);
  ctx.drawLine(cx, oy, cx, oy + fieldH);
  ctx.setLineWidth(1);

  var prevX = null, prevY = null;
  var phase = s.scopePhase;
  for (var i = 0; i <= 360; i++) {
    var t = i / 360 * Math.PI * 2;
    var x = cx + Math.floor(Math.sin(s.scopeA * t + phase) * rx);
    var y = cy + Math.floor(Math.sin(s.scopeB * t) * ry);
    if (prevX != null) ctx.drawLine(prevX, prevY, x, y);
    prevX = x; prevY = y;
  }
  ctx.setFont(FONT.small);
  var hintY = oy + fieldH + GAP;
  ctx.fillText('A:' + s.scopeA + '  B:' + s.scopeB, ox, hintY);
  demoAction(ctx, env, 'Shift', ox + Math.floor((aw - 180) / 2), hintY + FONT.small + GAP, 180, 'shift_scope');
}

function inputScope(env, s) {
  if (env.input.hit === 'shift_scope' || env.input.key === ' ') {
    s.scopeA = s.scopeA % 5 + 2;
    s.scopeB = s.scopeB % 6 + 3;
    s.scopePhase += 0.7;
  }
}
