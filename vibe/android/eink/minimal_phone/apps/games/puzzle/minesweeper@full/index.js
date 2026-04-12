// Minesweeper for Vibe OS — e-ink 600x800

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

  render: function(ctx, env) {
    if (handleBack(env)) return;
    var s = env.state;
    var W = env.w, H = env.h;
    ctx.clear('#FFFFFF');
    ctx.setColor('#000000');

    var y = drawHeader(ctx, env, 'MINESWEEPER');

    if (!s.board) {
      // Menu screen
      this._drawMenu(ctx, env, y);
      return;
    }

    // Timer
    if (s.started && !s.gameOver && !s.won) {
      s.time = Math.floor((Date.now() - s.startTime) / 1000);
      env.timer(1000);
    }

    // Info bar
    ctx.setFont(FONT.body);
    var flags = countFlags(s.board, s.rows, s.cols);
    var infoLeft = '\u2691 ' + flags + '/' + s.mines;
    var infoRight = '\u23F1 ' + formatSec(s.time);
    ctx.fillText(infoLeft, PAD, y + 2);
    rightText(ctx, infoRight, y + 2, W);

    // Flag mode toggle
    var flagBtnW = 100, flagBtnH = 48;
    var flagBtnX = Math.floor((W - flagBtnW) / 2);
    var flagBtnY = y - 2;
    drawButton(ctx, env, s.flagMode ? '[FLAG]' : 'Flag', flagBtnX, flagBtnY, flagBtnW, flagBtnH, 'flag_toggle', s.flagMode ? {filled: true} : {});
    y += flagBtnH + GAP;

    // Draw grid — reserve 100px at bottom for status + buttons
    var bottomReserve = 100;
    var gridW = W - PAD * 2;
    var gridH = H - y - bottomReserve;
    var cellW = Math.floor(gridW / s.cols);
    var cellH = Math.floor(gridH / s.rows);
    var cellSz = Math.min(cellW, cellH);

    var totalW = cellSz * s.cols;
    var totalH = cellSz * s.rows;
    var ox = Math.floor((W - totalW) / 2);
    var oy = y;

    // Store grid geometry for input handling
    s._ox = ox; s._oy = oy; s._cellSz = cellSz;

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
            ctx.fillCircle(cx + Math.floor(cellSz / 2), cy + Math.floor(cellSz / 2), Math.floor(cellSz / 4));
          } else if (cell.adj > 0) {
            ctx.setFont(Math.max(FONT.small, cellSz - 10));
            var numStr = '' + cell.adj;
            var tm = ctx.measureText(numStr);
            ctx.fillText(numStr, cx + Math.floor((cellSz - tm.width) / 2), cy + Math.floor((cellSz - tm.height) / 2));
          }
        } else if (cell.state === CELL_FLAGGED) {
          ctx.setColor('#000000');
          ctx.fillRect(cx, cy, cellSz, cellSz);
          ctx.setColor('#FFFFFF');
          ctx.setFont(Math.max(FONT.small, cellSz - 10));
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
          ctx.fillCircle(cx + Math.floor(cellSz / 2), cy + Math.floor(cellSz / 2), Math.floor(cellSz / 4));
        }
      }
    }

    // Bottom area
    var bottomY = H - PAD - 50;
    if (s.gameOver) {
      ctx.setFont(FONT.title);
      centerText(ctx, 'GAME OVER', bottomY - 10, W);
    } else if (s.won) {
      ctx.setFont(FONT.title);
      centerText(ctx, 'YOU WIN!', bottomY - 10, W);
    }

    ctx.setFont(FONT.body);
    var btnH = 44;
    var newW = ctx.measureText('New Game').width + PAD * 2;
    var menuW = ctx.measureText('Menu').width + PAD * 2;
    drawButton(ctx, env, 'Menu', PAD, bottomY, menuW, btnH, 'menu', {});
    drawButton(ctx, env, 'New Game', W - PAD - newW, bottomY, newW, btnH, 'newgame', {});

    // Handle input
    this._handleInput(env);
  },

  _drawMenu: function(ctx, env, y) {
    var W = env.w;
    ctx.setFont(FONT.title);
    centerText(ctx, 'Choose Difficulty', y + 40, W);

    var btnW = W - PAD * 2, btnH = 60;
    var bx = PAD;
    var by = y + 100;

    drawButton(ctx, env, 'Easy (8x10, 10 mines)', bx, by, btnW, btnH, 'diff_easy', {});
    drawButton(ctx, env, 'Medium (10x14, 25)', bx, by + 80, btnW, btnH, 'diff_medium', {});
    drawButton(ctx, env, 'Hard (12x16, 45)', bx, by + 160, btnW, btnH, 'diff_hard', {});

    var hit = env.input.hit;
    if (hit === 'diff_easy') this._startGame(env, 'easy');
    else if (hit === 'diff_medium') this._startGame(env, 'medium');
    else if (hit === 'diff_hard') this._startGame(env, 'hard');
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

  _handleInput: function(env) {
    var s = env.state;
    var hit = env.input.hit;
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
