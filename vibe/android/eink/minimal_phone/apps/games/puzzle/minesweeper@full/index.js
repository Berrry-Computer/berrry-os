// Minesweeper for Berrry OS — e-ink 600x800

var CELL_HIDDEN = 0;
var CELL_REVEALED = 1;
var CELL_FLAGGED = 2;

// Difficulty presets: [cols, rows, mines]
var DIFF = {
  easy:   [8, 10, 10],
  medium: [10, 14, 25],
  hard:   [12, 16, 45]
};

function makeBoard(cols, rows, mines, firstR, firstC) {
  var board = [];
  for (var r = 0; r < rows; r++) {
    board[r] = [];
    for (var c = 0; c < cols; c++) {
      board[r][c] = { mine: false, state: CELL_HIDDEN, adj: 0 };
    }
  }
  // Place mines avoiding first click and its neighbors
  var placed = 0;
  while (placed < mines) {
    var mr = Math.floor(Math.random() * rows);
    var mc = Math.floor(Math.random() * cols);
    if (board[mr][mc].mine) continue;
    if (Math.abs(mr - firstR) <= 1 && Math.abs(mc - firstC) <= 1) continue;
    board[mr][mc].mine = true;
    placed++;
  }
  // Compute adjacency
  for (var r = 0; r < rows; r++) {
    for (var c = 0; c < cols; c++) {
      if (board[r][c].mine) continue;
      var count = 0;
      for (var dr = -1; dr <= 1; dr++) {
        for (var dc = -1; dc <= 1; dc++) {
          var nr = r + dr, nc = c + dc;
          if (nr >= 0 && nr < rows && nc >= 0 && nc < cols && board[nr][nc].mine) count++;
        }
      }
      board[r][c].adj = count;
    }
  }
  return board;
}

function floodReveal(board, rows, cols, r, c) {
  if (r < 0 || r >= rows || c < 0 || c >= cols) return;
  var cell = board[r][c];
  if (cell.state !== CELL_HIDDEN || cell.mine) return;
  cell.state = CELL_REVEALED;
  if (cell.adj === 0) {
    for (var dr = -1; dr <= 1; dr++)
      for (var dc = -1; dc <= 1; dc++)
        if (dr !== 0 || dc !== 0) floodReveal(board, rows, cols, r + dr, c + dc);
  }
}

function checkWin(board, rows, cols, mines) {
  var hidden = 0;
  for (var r = 0; r < rows; r++)
    for (var c = 0; c < cols; c++)
      if (board[r][c].state !== CELL_REVEALED) hidden++;
  return hidden === mines;
}

function countFlags(board, rows, cols) {
  var f = 0;
  for (var r = 0; r < rows; r++)
    for (var c = 0; c < cols; c++)
      if (board[r][c].state === CELL_FLAGGED) f++;
  return f;
}

function minesLayout(ctx, env, s, topY) {
  var W = env.w, H = env.h;
  var bottomPad = uiFooterBottomPad(env);
  var footerInset = uiFooterHorizontalInset(env);
  var footerH = uiTouchSize(env, 52, { min: 48, max: 68 });
  var footerY = H - bottomPad - footerH;
  var statusH = (s.gameOver || s.won) ? FONT.title + GAP : 0;
  var statsH = Math.max(FONT.body + GAP, uiTouchSize(env, 34, { min: 32, max: 46 }));
  var gridTop = topY + statsH + GAP;
  var gridBottom = footerY - GAP - statusH;
  var maxGridW = Math.max(1, W - PAD * 2);
  var maxGridH = Math.max(1, gridBottom - gridTop);
  var cellSz = Math.max(8, Math.min(
    Math.floor(maxGridW / s.cols),
    Math.floor(maxGridH / s.rows)
  ));
  var totalW = cellSz * s.cols;
  var totalH = cellSz * s.rows;
  var ox = Math.floor((W - totalW) / 2);
  var oy = gridTop + Math.floor(Math.max(0, maxGridH - totalH) * 0.35);
  return {
    statsY: topY,
    statsH: statsH,
    gridTop: gridTop,
    gridBottom: gridBottom,
    ox: ox,
    oy: oy,
    cellSz: cellSz,
    totalW: totalW,
    totalH: totalH,
    footerY: footerY,
    footerH: footerH,
    footerInset: footerInset,
    statusY: footerY - GAP - statusH
  };
}

// Press feedback dep: drawButton inverts from where the finger landed, so a
// card with buttons repaints when a press lands inside it.
function downIn(env, x, y, w, h) {
  var t = env.input && env.input.touch;  // lint-render-input: allow
  return t && t.down && t.downX >= x && t.downX < x + w && t.downY >= y && t.downY < y + h
    ? [t.downX, t.downY] : null;
}

// The board as a string: what the grid card shows.
function boardKey(s) {
  var out = '';
  for (var r = 0; r < s.rows; r++)
    for (var c = 0; c < s.cols; c++) {
      var cell = s.board[r][c];
      out += cell.state + (cell.mine ? 'm' : '') + cell.adj;
    }
  return out;
}

function minesCard(key, x, y, w, h, deps, draw) {
  return ui.canvas({
    key: key, x: x, y: y, w: w, h: h, origin: 'widget', zones: true,
    deps: deps, transition: _UI_CUT,
    // Opaque white under the old draw code, so glyph edges blend onto paper
    // as they did in the frame (overlapping glyphs like 'ff' differ on a
    // transparent texture).
    draw: function(ctx) { ctx.setColor('#FFFFFF'); ctx.fillRect(x, y, w, h); draw(ctx); }
  }).enter({ opacity: 1, scale: 1 });
}

function minesTree(env, self) {
  var s = env.state;
  var W = env.w, H = env.h;
  var y = uiHeaderHeight(env);
  var hdr = ui.header(env, 'Mines');

  if (!s.board) {
    // Menu screen
    return ui.zstack({ key: 'mines' }, [hdr, minesCard('menu', 0, y, W, H - y,
      [W, H, y, downIn(env, 0, y, W, H - y)],
      function(ctx) { ctx.setColor('#000000'); self._drawMenu(ctx, env, y); })]);
  }

  // Timer
  if (s.started && !s.gameOver && !s.won) {
    s.time = Math.floor((Date.now() - s.startTime) / 1000);
    env.timer(1000);
  }

  var layout = minesLayout(null, env, s, y);

  var cellSz = layout.cellSz;
  var ox = layout.ox;
  var oy = layout.oy;
  var totalW = layout.totalW;
  var totalH = layout.totalH;

  // Store grid geometry for input handling
  s._ox = ox; s._oy = oy; s._cellSz = cellSz;

  var flags = countFlags(s.board, s.rows, s.cols);
  var stats = minesCard('stats', 0, layout.statsY, W, layout.statsH,
    [W, layout.statsY, layout.statsH, flags, s.mines, s.time],
    function(ctx) {
      // Info bar
      ctx.setColor('#000000');
      ctx.setFont(FONT.body);
      var infoLeft = '\u2691 ' + flags + '/' + s.mines;
      var infoRight = '\u23F1 ' + formatSec(s.time);
      var infoY = layout.statsY + Math.floor((layout.statsH - FONT.body) / 2);
      ctx.fillText(infoLeft, PAD, infoY);
      rightText(ctx, infoRight, infoY, W);
    });

  var grid = minesCard('grid', ox, oy, totalW, totalH,
    [ox, oy, cellSz, s.rows, s.cols, boardKey(s), !!s.gameOver, !!s.won],
    function(ctx) {
      ctx.setColor('#000000');
      // Single hitZone for entire grid instead of per-cell
      if (!s.gameOver && !s.won) {
        env.hitZone(ox, oy, totalW, totalH, 'grid');
      }

      for (var r = 0; r < s.rows; r++) {
        for (var c = 0; c < s.cols; c++) {
          var cell = s.board[r][c];
          var cx = ox + c * cellSz;
          var cy = oy + r * cellSz;

          if (cell.state === CELL_REVEALED) {
            ctx.setColor('#FFFFFF');
            ctx.fillRect(cx, cy, cellSz, cellSz);
            ctx.setColor('#000000');
            ctx.strokeRect(cx, cy, cellSz, cellSz);
            if (cell.mine) {
              ctx.fillCircle(cx + Math.floor(cellSz / 2), cy + Math.floor(cellSz / 2), Math.max(3, Math.floor(cellSz * 0.22)));
            } else if (cell.adj > 0) {
              ctx.setFont(clamp(Math.floor(cellSz * 0.62), FONT.small, FONT.jumbo));
              var numStr = '' + cell.adj;
              var tm = ctx.measureText(numStr);
              ctx.fillText(numStr, cx + Math.floor((cellSz - tm.width) / 2), cy + Math.floor((cellSz - tm.height) / 2));
            }
          } else if (cell.state === CELL_FLAGGED) {
            ctx.setColor('#000000');
            ctx.fillRect(cx, cy, cellSz, cellSz);
            ctx.setColor('#FFFFFF');
            ctx.setFont(clamp(Math.floor(cellSz * 0.62), FONT.small, FONT.jumbo));
            var ftm = ctx.measureText('\u2691');
            ctx.fillText('\u2691', cx + Math.floor((cellSz - ftm.width) / 2), cy + Math.floor((cellSz - ftm.height) / 2));
            ctx.setColor('#000000');
          } else {
            // Unrevealed: stippled fill with black border
            ctx.setColor('#FFFFFF');
            ctx.fillRect(cx, cy, cellSz, cellSz);
            ctx.setColor('#000000');
            fillStipple(ctx, cx + 1, cy + 1, cellSz - 2, cellSz - 2);
            ctx.strokeRect(cx, cy, cellSz, cellSz);
          }

          if (s.gameOver && cell.mine && cell.state !== CELL_REVEALED) {
            ctx.setColor('#000000');
            ctx.fillCircle(cx + Math.floor(cellSz / 2), cy + Math.floor(cellSz / 2), Math.max(3, Math.floor(cellSz * 0.22)));
          }
        }
      }
    });

  // Bottom area: status line + footer buttons
  var footY = layout.gridBottom;
  var foot = minesCard('foot', 0, footY, W, H - footY,
    [W, H, footY, layout.statusY, layout.footerY, layout.footerH, layout.footerInset,
     !!s.gameOver, !!s.won, !!s.flagMode, downIn(env, 0, footY, W, H - footY)],
    function(ctx) {
      ctx.setColor('#000000');
      if (s.gameOver) {
        ctx.setFont(FONT.title, 'bold');
        centerText(ctx, 'Game over', layout.statusY, W);
      } else if (s.won) {
        ctx.setFont(FONT.title, 'bold');
        centerText(ctx, 'You win!', layout.statusY, W);
      }

      ctx.setFont(FONT.body);
      var btnH = layout.footerH;
      var footerW = Math.max(1, W - layout.footerInset * 2);
      var colGap = GAP;
      var modeW = Math.min(uiTouchSize(env, 170, { min: 132, max: 220 }), Math.floor(footerW * 0.34));
      var sideW = Math.floor((footerW - modeW - colGap * 2) / 2);
      if (sideW < 84) {
        colGap = Math.max(2, Math.floor(GAP / 2));
        sideW = Math.floor((footerW - modeW - colGap * 2) / 2);
      }
      var fx = layout.footerInset;
      drawButton(ctx, env, 'Menu', fx, layout.footerY, sideW, btnH, 'menu', {});
      drawButton(ctx, env, s.flagMode ? 'Flag' : 'Reveal', fx + sideW + colGap, layout.footerY, modeW, btnH, 'flag_toggle', s.flagMode ? {filled: true, size: FONT.body} : {size: FONT.body});
      drawButton(ctx, env, 'New', fx + sideW + colGap + modeW + colGap, layout.footerY, sideW, btnH, 'newgame', {});
    });

  return ui.zstack({ key: 'mines' }, [hdr, stats, grid, foot]);
}

module.exports = {
  name: 'app.minesweeper',
  params: {},

  init: function(env) {
    initState(env, {
      diff: 'easy',
      board: null,
      cols: 0,
      rows: 0,
      mines: 0,
      gameOver: false,
      won: false,
      started: false,
      flagMode: false,
      time: 0,
      startTime: 0
    });
  },

  // Input lives here; render() is draw-only.
  //
  // The grid resolves a tap to a cell from geometry only render can compute, so
  // render publishes s._ox/_oy/_cellSz. Those sit in persisted state, which is
  // what makes this safe when onInput runs before the first render of a session
  // -- the values survive from the last one.
  onInput: function(events, env) {
    var self = this;
    return eachInputEvent(env, events, function(env) {
      if (handleBack(env)) return true;
      var s = env.state;
      var hit = env.input.hit;
      if (!hit) return false;

      if (!s.board) {
        // Menu screen
        if (hit === 'diff_easy') { self._startGame(env, 'easy'); return true; }
        if (hit === 'diff_medium') { self._startGame(env, 'medium'); return true; }
        if (hit === 'diff_hard') { self._startGame(env, 'hard'); return true; }
        return false;
      }

      self._handleInput(env, env.input);
      return true;
    });
  },

  // Retained tree (uiTreeMode): header card, then the menu card or the stats
  // (ticking clock), grid and footer cards. Without a layer engine render()
  // paints the same tree.
  layout: function(env) { return uiTreeMode(env) ? minesTree(env, this) : null; },

  render: function(ctx, env) {
    ctx.clear('#FFFFFF');
    if (!uiTreeMode(env)) uiPaintTree(ctx, env, minesTree(env, this));
  },

  _drawMenu: function(ctx, env, y) {
    var W = env.w;
    ctx.setFont(FONT.title, 'bold');
    var btnW = Math.min(W - PAD * 2, uiTouchSize(env, 560, { min: Math.min(560, W - PAD * 2), max: 760 }));
    var btnH = uiTouchSize(env, 62, { min: 56, max: 84 });
    var gap = uiTouchSize(env, 20, { min: GAP * 2, max: GAP * 4 });
    var blockH = FONT.title + gap * 2 + btnH * 3 + gap * 2;
    // Optically centre the block in the free area. 0.24 was tuned for the
    // 800px phone; on the 1648px Kindle it stranded the buttons in the top
    // third with ~760px of blank screen underneath.
    var by = y + Math.max(GAP * 3, Math.floor((env.h - y - blockH) * 0.38));
    centerText(ctx, 'Choose difficulty', by, W);

    var bx = Math.floor((W - btnW) / 2);
    by += FONT.title + gap * 2;
    ctx.setFont(FONT.body);

    drawButton(ctx, env, 'Easy (8x10, 10 mines)', bx, by, btnW, btnH, 'diff_easy', {});
    drawButton(ctx, env, 'Medium (10x14, 25)', bx, by + btnH + gap, btnW, btnH, 'diff_medium', {});
    drawButton(ctx, env, 'Hard (12x16, 45)', bx, by + (btnH + gap) * 2, btnW, btnH, 'diff_hard', {});
  },

  _startGame: function(env, diff) {
    var s = env.state;
    var d = DIFF[diff];
    s.diff = diff;
    s.cols = d[0];
    s.rows = d[1];
    s.mines = d[2];
    s.board = null;
    s.gameOver = false;
    s.won = false;
    s.started = false;
    s.flagMode = false;
    s.time = 0;
    s.startTime = 0;
    // Create empty board — mines placed on first click
    s.board = [];
    for (var r = 0; r < s.rows; r++) {
      s.board[r] = [];
      for (var c = 0; c < s.cols; c++) {
        s.board[r][c] = { mine: false, state: CELL_HIDDEN, adj: 0 };
      }
    }
  },

  // `inp` is the event onInput is dispatching; reading env.input in here
  // would leave an input read outside onInput, which is what the render-time
  // input this app used to do.
  _handleInput: function(env, inp) {
    var s = env.state;
    var hit = inp.hit;
    if (!hit) return;

    if (hit === 'flag_toggle') {
      s.flagMode = !s.flagMode;
      return;
    }

    if (hit === 'newgame') {
      this._startGame(env, s.diff);
      return;
    }

    if (hit === 'menu') {
      s.board = null;
      return;
    }

    if (s.gameOver || s.won) return;

    // Grid tap — resolve cell from touch position
    if (hit === 'grid') {
      var tx = env.input.touch.x;
      var ty = env.input.touch.y;
      var c = Math.floor((tx - s._ox) / s._cellSz);
      var r = Math.floor((ty - s._oy) / s._cellSz);
      if (r < 0 || r >= s.rows || c < 0 || c >= s.cols) return;
      var cell = s.board[r][c];

      if (s.flagMode) {
        // Toggle flag
        if (cell.state === CELL_HIDDEN) cell.state = CELL_FLAGGED;
        else if (cell.state === CELL_FLAGGED) cell.state = CELL_HIDDEN;
        return;
      }

      if (cell.state === CELL_FLAGGED) return; // can't reveal flagged

      // First click — place mines
      if (!s.started) {
        var d = DIFF[s.diff];
        s.board = makeBoard(s.cols, s.rows, s.mines, r, c);
        s.started = true;
        s.startTime = Date.now();
        cell = s.board[r][c];
      }

      if (cell.mine) {
        // Game over
        cell.state = CELL_REVEALED;
        s.gameOver = true;
        env.vibrate(200);
        return;
      }

      floodReveal(s.board, s.rows, s.cols, r, c);

      if (checkWin(s.board, s.rows, s.cols, s.mines)) {
        s.won = true;
        env.vibrate([0, 50, 100, 50]);
      }
    }
  },

  destroy: function(env) {}
};
