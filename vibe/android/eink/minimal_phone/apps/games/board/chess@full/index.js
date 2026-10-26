// Chess game for Berrry OS — e-ink 600x800
// Pieces: 0=empty, 1-6 white (P N B R Q K), 7-12 black (p n b r q k)
// White=1,2,3,4,5,6  Black=7,8,9,10,11,12
// WHITE_P=1 WHITE_N=2 WHITE_B=3 WHITE_R=4 WHITE_Q=5 WHITE_K=6
// BLACK_P=7 BLACK_N=8 BLACK_B=9 BLACK_R=10 BLACK_Q=11 BLACK_K=12

var EMPTY = 0;
var WHITE_P=1; var WHITE_N=2; var WHITE_B=3; var WHITE_R=4; var WHITE_Q=5; var WHITE_K=6;
var BLACK_P=7; var BLACK_N=8; var BLACK_B=9; var BLACK_R=10; var BLACK_Q=11; var BLACK_K=12;

var PIECE_LABELS = ['', 'P','N','B','R','Q','K','p','n','b','r','q','k'];
var PIECE_DISPLAY = ['', 'P','N','B','R','Q','K','P','N','B','R','Q','K'];
var PIECE_NAMES = ['', 'pawn','knight','bishop','rook','queen','king','pawn','knight','bishop','rook','queen','king'];

// "2 pawns, bishop" instead of "ppb": the ASCII font has no piece glyphs and
// bare letters read as a typo on the small info line.
function capturedText(caps) {
  var counts = {}, order = [];
  for (var i = 0; i < caps.length; i++) {
    var n = PIECE_NAMES[caps[i]] || '?';
    if (!counts[n]) { counts[n] = 0; order.push(n); }
    counts[n]++;
  }
  var parts = [];
  for (var j = 0; j < order.length; j++) {
    var c = counts[order[j]];
    parts.push(c > 1 ? c + ' ' + order[j] + 's' : order[j]);
  }
  return parts.join(', ');
}

function isWhite(p) { return p >= 1 && p <= 6; }
function isBlack(p) { return p >= 7 && p <= 12; }
function isEmpty(p) { return p === 0; }
function sameColor(a, b) { return (isWhite(a) && isWhite(b)) || (isBlack(a) && isBlack(b)); }
function pieceType(p) { return p <= 6 ? p : p - 6; }
// pieceType: 1=P 2=N 3=B 4=R 5=Q 6=K

// Draw chess piece silhouette at center cx,cy with radius r.
// type: 1=P 2=N 3=B 4=R 5=Q 6=K
function drawPieceIcon(ctx, type, cx, cy, r, fg, bg) {
  var s = r / 16; // scale factor (r=16 is base)
  function X(v) { return cx + v * s; }
  function Y(v) { return cy + v * s; }
  function rect(x, y, w, h) { ctx.fillRect(X(x), Y(y), w * s, h * s); }
  function circle(x, y, rr) { ctx.fillCircle(X(x), Y(y), rr * s); }
  function poly(points) {
    var out = [];
    for (var i=0; i<points.length; i+=2) {
      out.push(X(points[i]), Y(points[i+1]));
    }
    ctx.fillPolygon(out);
  }
  ctx.setColor(fg);
  if (type === 1) { // Pawn
    circle(0, -7, 5);
    poly([-7,-2, 7,-2, 5,7, -5,7]);
    rect(-9, 7, 18, 4);
    rect(-12, 11, 24, 4);
  } else if (type === 2) { // Knight
    poly([
      -8,12, 9,12, 7,8, 3,5, 7,1, 9,-4,
      6,-9, 1,-13, -6,-12, -10,-7, -7,-4,
      -2,-3, -5,2, -3,7, -8,8
    ]);
    rect(-11, 12, 24, 4);
    ctx.setColor(bg);
    circle(1, -9, 1.2);
    poly([5,-6, 9,-5, 6,-3]);
    ctx.setColor(fg);
  } else if (type === 3) { // Bishop
    circle(0, -12, 3.5);
    poly([0,-10, 8,-3, 5,7, -5,7, -8,-3]);
    rect(-7, 7, 14, 4);
    rect(-11, 11, 22, 4);
    ctx.setColor(bg);
    ctx.setLineWidth(Math.max(2, Math.floor(2.2 * s)));
    ctx.drawLine(X(4), Y(-8), X(-3), Y(3));
    ctx.setLineWidth(1);
    ctx.setColor(fg);
  } else if (type === 4) { // Rook
    rect(-12, -13, 5, 5);
    rect(-3, -13, 6, 5);
    rect(7, -13, 5, 5);
    rect(-12, -8, 24, 4);
    rect(-9, -4, 18, 12);
    rect(-12, 8, 24, 4);
    rect(-14, 12, 28, 4);
  } else if (type === 5) { // Queen
    circle(-10, -10, 2.8);
    circle(0, -13, 3.2);
    circle(10, -10, 2.8);
    poly([-12,-8, -5,5, 0,-9, 5,5, 12,-8, 9,7, -9,7]);
    rect(-9, 7, 18, 4);
    rect(-13, 11, 26, 4);
  } else if (type === 6) { // King
    rect(-2, -15, 4, 7);
    rect(-8, -12, 16, 3);
    rect(-5, -7, 10, 4);
    poly([-10,-3, 10,-3, 7,8, -7,8]);
    rect(-9, 8, 18, 4);
    rect(-13, 12, 26, 4);
  }
}

function rc(r, c) { return r * 8 + c; }
function row(sq) { return sq >> 3; }
function col(sq) { return sq & 7; }
function onBoard(r, c) { return r >= 0 && r < 8 && c >= 0 && c < 8; }

// Initial board setup
function initBoard() {
  var b = [];
  var i;
  for (i = 0; i < 64; i++) b.push(0);
  // Black back rank
  b[rc(0,0)]=BLACK_R; b[rc(0,1)]=BLACK_N; b[rc(0,2)]=BLACK_B; b[rc(0,3)]=BLACK_Q;
  b[rc(0,4)]=BLACK_K; b[rc(0,5)]=BLACK_B; b[rc(0,6)]=BLACK_N; b[rc(0,7)]=BLACK_R;
  for (i=0;i<8;i++) b[rc(1,i)]=BLACK_P;
  // White back rank
  b[rc(7,0)]=WHITE_R; b[rc(7,1)]=WHITE_N; b[rc(7,2)]=WHITE_B; b[rc(7,3)]=WHITE_Q;
  b[rc(7,4)]=WHITE_K; b[rc(7,5)]=WHITE_B; b[rc(7,6)]=WHITE_N; b[rc(7,7)]=WHITE_R;
  for (i=0;i<8;i++) b[rc(6,i)]=WHITE_P;
  return b;
}

// Move generation helpers
// Returns list of [from, to, flags] where flags: 0=normal,1=castle,2=ep,3=promotion
function pseudoMoves(board, isWhiteTurn, epSq, castleRights) {
  var moves = [];
  var friendly = isWhiteTurn ? isWhite : isBlack;
  var enemy = isWhiteTurn ? isBlack : isWhite;
  var pawnDir = isWhiteTurn ? -1 : 1;
  var pawnStart = isWhiteTurn ? 6 : 1;
  var promRow = isWhiteTurn ? 0 : 7;

  var i, r, c, nr, nc, sq, p, pt, d, dist;

  for (sq = 0; sq < 64; sq++) {
    p = board[sq];
    if (!friendly(p)) continue;
    pt = pieceType(p);
    r = row(sq); c = col(sq);

    if (pt === 1) { // Pawn
      // Forward
      nr = r + pawnDir;
      if (onBoard(nr, c) && isEmpty(board[rc(nr,c)])) {
        if (nr === promRow) {
          moves.push([sq, rc(nr,c), 3]);
        } else {
          moves.push([sq, rc(nr,c), 0]);
          // Double push
          if (r === pawnStart) {
            nr = r + pawnDir*2;
            if (isEmpty(board[rc(nr,c)])) moves.push([sq, rc(nr,c), 0]);
          }
        }
      }
      // Captures
      for (var dc = -1; dc <= 1; dc += 2) {
        nr = r + pawnDir; nc = c + dc;
        if (!onBoard(nr, nc)) continue;
        var tsq = rc(nr, nc);
        if (enemy(board[tsq])) {
          if (nr === promRow) moves.push([sq, tsq, 3]);
          else moves.push([sq, tsq, 0]);
        } else if (tsq === epSq) {
          moves.push([sq, tsq, 2]);
        }
      }
    } else if (pt === 2) { // Knight
      var kdrs = [[-2,-1],[-2,1],[-1,-2],[-1,2],[1,-2],[1,2],[2,-1],[2,1]];
      for (i=0;i<kdrs.length;i++) {
        nr = r+kdrs[i][0]; nc = c+kdrs[i][1];
        if (onBoard(nr,nc) && !friendly(board[rc(nr,nc)])) moves.push([sq, rc(nr,nc), 0]);
      }
    } else if (pt === 3 || pt === 5) { // Bishop or Queen (diagonal)
      var bdrs = [[-1,-1],[-1,1],[1,-1],[1,1]];
      for (d=0;d<bdrs.length;d++) {
        for (dist=1;;dist++) {
          nr = r+bdrs[d][0]*dist; nc = c+bdrs[d][1]*dist;
          if (!onBoard(nr,nc)) break;
          var bsq = rc(nr,nc);
          if (friendly(board[bsq])) break;
          moves.push([sq, bsq, 0]);
          if (enemy(board[bsq])) break;
        }
      }
    }
    if (pt === 4 || pt === 5) { // Rook or Queen (orthogonal)
      var rdrs = [[-1,0],[1,0],[0,-1],[0,1]];
      for (d=0;d<rdrs.length;d++) {
        for (dist=1;;dist++) {
          nr = r+rdrs[d][0]*dist; nc = c+rdrs[d][1]*dist;
          if (!onBoard(nr,nc)) break;
          var rsq = rc(nr,nc);
          if (friendly(board[rsq])) break;
          moves.push([sq, rsq, 0]);
          if (enemy(board[rsq])) break;
        }
      }
    }
    if (pt === 6) { // King
      var kdrs2 = [[-1,-1],[-1,0],[-1,1],[0,-1],[0,1],[1,-1],[1,0],[1,1]];
      for (i=0;i<kdrs2.length;i++) {
        nr = r+kdrs2[i][0]; nc = c+kdrs2[i][1];
        if (onBoard(nr,nc) && !friendly(board[rc(nr,nc)])) moves.push([sq, rc(nr,nc), 0]);
      }
      // Castling
      if (isWhiteTurn) {
        if (castleRights[0] && isEmpty(board[rc(7,5)]) && isEmpty(board[rc(7,6)])) {
          moves.push([sq, rc(7,6), 1]);
        }
        if (castleRights[1] && isEmpty(board[rc(7,3)]) && isEmpty(board[rc(7,2)]) && isEmpty(board[rc(7,1)])) {
          moves.push([sq, rc(7,2), 1]);
        }
      } else {
        if (castleRights[2] && isEmpty(board[rc(0,5)]) && isEmpty(board[rc(0,6)])) {
          moves.push([sq, rc(0,6), 1]);
        }
        if (castleRights[3] && isEmpty(board[rc(0,3)]) && isEmpty(board[rc(0,2)]) && isEmpty(board[rc(0,1)])) {
          moves.push([sq, rc(0,2), 1]);
        }
      }
    }
  }
  return moves;
}

function isSquareAttacked(board, sq, byWhite) {
  var r = row(sq), c = col(sq);
  var nr, nc, d, dist, p, pt;

  // Pawn attacks
  var pawnDir = byWhite ? 1 : -1;
  for (var dc = -1; dc <= 1; dc += 2) {
    nr = r + pawnDir; nc = c + dc;
    if (onBoard(nr, nc)) {
      p = board[rc(nr, nc)];
      if (byWhite && p === WHITE_P) return true;
      if (!byWhite && p === BLACK_P) return true;
    }
  }
  // Knight
  var kdrs = [[-2,-1],[-2,1],[-1,-2],[-1,2],[1,-2],[1,2],[2,-1],[2,1]];
  for (var i=0;i<kdrs.length;i++) {
    nr = r+kdrs[i][0]; nc = c+kdrs[i][1];
    if (onBoard(nr,nc)) {
      p = board[rc(nr,nc)];
      if (byWhite && p === WHITE_N) return true;
      if (!byWhite && p === BLACK_N) return true;
    }
  }
  // Bishop/Queen diagonal
  var bdrs = [[-1,-1],[-1,1],[1,-1],[1,1]];
  for (d=0;d<bdrs.length;d++) {
    for (dist=1;;dist++) {
      nr = r+bdrs[d][0]*dist; nc = c+bdrs[d][1]*dist;
      if (!onBoard(nr,nc)) break;
      p = board[rc(nr,nc)];
      if (p !== EMPTY) {
        pt = pieceType(p);
        if (byWhite && isWhite(p) && (pt===3||pt===5)) return true;
        if (!byWhite && isBlack(p) && (pt===3||pt===5)) return true;
        break;
      }
    }
  }
  // Rook/Queen orthogonal
  var rdrs = [[-1,0],[1,0],[0,-1],[0,1]];
  for (d=0;d<rdrs.length;d++) {
    for (dist=1;;dist++) {
      nr = r+rdrs[d][0]*dist; nc = c+rdrs[d][1]*dist;
      if (!onBoard(nr,nc)) break;
      p = board[rc(nr,nc)];
      if (p !== EMPTY) {
        pt = pieceType(p);
        if (byWhite && isWhite(p) && (pt===4||pt===5)) return true;
        if (!byWhite && isBlack(p) && (pt===4||pt===5)) return true;
        break;
      }
    }
  }
  // King
  var kdrs2 = [[-1,-1],[-1,0],[-1,1],[0,-1],[0,1],[1,-1],[1,0],[1,1]];
  for (i=0;i<kdrs2.length;i++) {
    nr = r+kdrs2[i][0]; nc = c+kdrs2[i][1];
    if (onBoard(nr,nc)) {
      p = board[rc(nr,nc)];
      if (byWhite && p === WHITE_K) return true;
      if (!byWhite && p === BLACK_K) return true;
    }
  }
  return false;
}

function findKing(board, white) {
  var target = white ? WHITE_K : BLACK_K;
  for (var sq=0; sq<64; sq++) if (board[sq] === target) return sq;
  return -1;
}

function isInCheck(board, white) {
  var kSq = findKing(board, white);
  if (kSq < 0) return false;
  return isSquareAttacked(board, kSq, !white);
}

// Apply a move, return new board state (does not mutate)
function applyMove(board, move, isWhiteTurn, epSq, castleRights) {
  var b = board.slice();
  var from = move[0], to = move[1], flags = move[2];
  var p = b[from];
  var pt = pieceType(p);

  b[to] = p;
  b[from] = EMPTY;

  // En passant capture
  if (flags === 2) {
    var epCaptureRow = row(to) + (isWhiteTurn ? 1 : -1);
    b[rc(epCaptureRow, col(to))] = EMPTY;
  }

  // Promotion (auto-queen)
  if (flags === 3) {
    b[to] = isWhiteTurn ? WHITE_Q : BLACK_Q;
  }

  // Castling: move rook
  if (flags === 1) {
    var kr = row(to), kc = col(to);
    if (kc === 6) { // Kingside
      b[rc(kr,5)] = b[rc(kr,7)]; b[rc(kr,7)] = EMPTY;
    } else { // Queenside
      b[rc(kr,3)] = b[rc(kr,0)]; b[rc(kr,0)] = EMPTY;
    }
  }

  return b;
}

function newEpSq(board, move, isWhiteTurn) {
  var from = move[0], to = move[1];
  var p = board[from];
  var pt = pieceType(p);
  if (pt === 1 && Math.abs(row(to) - row(from)) === 2) {
    return rc((row(from)+row(to))>>1, col(from));
  }
  return -1;
}

function newCastleRights(board, move, cr, isWhiteTurn) {
  var ncr = cr.slice();
  var from = move[0], to = move[1];
  var p = board[from];
  var pt = pieceType(p);
  // King moved
  if (pt === 6) {
    if (isWhiteTurn) { ncr[0]=false; ncr[1]=false; }
    else { ncr[2]=false; ncr[3]=false; }
  }
  // Rooks moved or captured
  if (from === rc(7,7) || to === rc(7,7)) ncr[0]=false;
  if (from === rc(7,0) || to === rc(7,0)) ncr[1]=false;
  if (from === rc(0,7) || to === rc(0,7)) ncr[2]=false;
  if (from === rc(0,0) || to === rc(0,0)) ncr[3]=false;
  return ncr;
}

function legalMoves(board, isWhiteTurn, epSq, castleRights) {
  var pseudo = pseudoMoves(board, isWhiteTurn, epSq, castleRights);
  var legal = [];
  for (var i=0; i<pseudo.length; i++) {
    var mv = pseudo[i];
    // For castling, check intermediate squares not attacked
    if (mv[2] === 1) {
      var kc = col(mv[1]);
      var kr = row(mv[0]);
      var kingFrom = mv[0];
      var kStep = kc === 6 ? 1 : -1;
      var sq1 = rc(kr, col(mv[0]));
      var sq2 = rc(kr, col(mv[0])+kStep);
      var sq3 = rc(kr, col(mv[1]));
      if (isSquareAttacked(board, sq1, !isWhiteTurn)) continue;
      if (isSquareAttacked(board, sq2, !isWhiteTurn)) continue;
      if (isSquareAttacked(board, sq3, !isWhiteTurn)) continue;
    }
    var nb = applyMove(board, mv, isWhiteTurn, epSq, castleRights);
    if (!isInCheck(nb, isWhiteTurn)) legal.push(mv);
  }
  return legal;
}

// AI evaluation
// Piece-square tables for white (row 7 = white's back rank)
var PST_P = [
   0,  0,  0,  0,  0,  0,  0,  0,
  50, 50, 50, 50, 50, 50, 50, 50,
  10, 10, 20, 30, 30, 20, 10, 10,
   5,  5, 10, 25, 25, 10,  5,  5,
   0,  0,  0, 20, 20,  0,  0,  0,
   5, -5,-10,  0,  0,-10, -5,  5,
   5, 10, 10,-20,-20, 10, 10,  5,
   0,  0,  0,  0,  0,  0,  0,  0
];
var PST_N = [
  -50,-40,-30,-30,-30,-30,-40,-50,
  -40,-20,  0,  0,  0,  0,-20,-40,
  -30,  0, 10, 15, 15, 10,  0,-30,
  -30,  5, 15, 20, 20, 15,  5,-30,
  -30,  0, 15, 20, 20, 15,  0,-30,
  -30,  5, 10, 15, 15, 10,  5,-30,
  -40,-20,  0,  5,  5,  0,-20,-40,
  -50,-40,-30,-30,-30,-30,-40,-50
];
var PST_B = [
  -20,-10,-10,-10,-10,-10,-10,-20,
  -10,  0,  0,  0,  0,  0,  0,-10,
  -10,  0,  5, 10, 10,  5,  0,-10,
  -10,  5,  5, 10, 10,  5,  5,-10,
  -10,  0, 10, 10, 10, 10,  0,-10,
  -10, 10, 10, 10, 10, 10, 10,-10,
  -10,  5,  0,  0,  0,  0,  5,-10,
  -20,-10,-10,-10,-10,-10,-10,-20
];
var PST_R = [
   0,  0,  0,  0,  0,  0,  0,  0,
   5, 10, 10, 10, 10, 10, 10,  5,
  -5,  0,  0,  0,  0,  0,  0, -5,
  -5,  0,  0,  0,  0,  0,  0, -5,
  -5,  0,  0,  0,  0,  0,  0, -5,
  -5,  0,  0,  0,  0,  0,  0, -5,
  -5,  0,  0,  0,  0,  0,  0, -5,
   0,  0,  0,  5,  5,  0,  0,  0
];
var PST_Q = [
  -20,-10,-10, -5, -5,-10,-10,-20,
  -10,  0,  0,  0,  0,  0,  0,-10,
  -10,  0,  5,  5,  5,  5,  0,-10,
   -5,  0,  5,  5,  5,  5,  0, -5,
    0,  0,  5,  5,  5,  5,  0, -5,
  -10,  5,  5,  5,  5,  5,  0,-10,
  -10,  0,  5,  0,  0,  0,  0,-10,
  -20,-10,-10, -5, -5,-10,-10,-20
];
var PST_K = [
  -30,-40,-40,-50,-50,-40,-40,-30,
  -30,-40,-40,-50,-50,-40,-40,-30,
  -30,-40,-40,-50,-50,-40,-40,-30,
  -30,-40,-40,-50,-50,-40,-40,-30,
  -20,-30,-30,-40,-40,-30,-30,-20,
  -10,-20,-20,-20,-20,-20,-20,-10,
   20, 20,  0,  0,  0,  0, 20, 20,
   20, 30, 10,  0,  0, 10, 30, 20
];

function getPST(pt) {
  if (pt===1) return PST_P;
  if (pt===2) return PST_N;
  if (pt===3) return PST_B;
  if (pt===4) return PST_R;
  if (pt===5) return PST_Q;
  if (pt===6) return PST_K;
  return null;
}

function evalBoard(board) {
  var score = 0;
  for (var sq=0; sq<64; sq++) {
    var p = board[sq];
    if (p === EMPTY) continue;
    var pt = pieceType(p);
    var white = isWhite(p);
    var matVal = [0,100,320,330,500,900,20000][pt];
    var pstRow = white ? row(sq) : 7 - row(sq);
    var pstSq = pstRow * 8 + col(sq);
    var pst = getPST(pt);
    var pstVal = pst ? pst[pstSq] : 0;
    if (white) score += matVal + pstVal;
    else score -= matVal + pstVal;
  }
  return score;
}

var _aiNodes = 0;

function minimax(board, depth, alpha, beta, maximizing, epSq, castleRights) {
  _aiNodes++;
  var moves = legalMoves(board, maximizing, epSq, castleRights);
  if (moves.length === 0) {
    if (isInCheck(board, maximizing)) {
      return maximizing ? -100000 - depth : 100000 + depth;
    }
    return 0; // stalemate
  }
  if (depth === 0) return evalBoard(board);

  var val, nb, nmv, nepSq, ncr;
  if (maximizing) {
    val = -999999;
    for (var i=0;i<moves.length;i++) {
      nmv = moves[i];
      nepSq = newEpSq(board, nmv, true);
      ncr = newCastleRights(board, nmv, castleRights, true);
      nb = applyMove(board, nmv, true, epSq, castleRights);
      val = Math.max(val, minimax(nb, depth-1, alpha, beta, false, nepSq, ncr));
      alpha = Math.max(alpha, val);
      if (alpha >= beta) break;
    }
  } else {
    val = 999999;
    for (var j=0;j<moves.length;j++) {
      nmv = moves[j];
      nepSq = newEpSq(board, nmv, false);
      ncr = newCastleRights(board, nmv, castleRights, false);
      nb = applyMove(board, nmv, false, epSq, castleRights);
      val = Math.min(val, minimax(nb, depth-1, alpha, beta, true, nepSq, ncr));
      beta = Math.min(beta, val);
      if (alpha >= beta) break;
    }
  }
  return val;
}

function bestMove(board, isWhiteTurn, epSq, castleRights) {
  var depth = 3;
  var moves = legalMoves(board, isWhiteTurn, epSq, castleRights);
  if (moves.length === 0) return null;
  var best = null;
  var bestVal = isWhiteTurn ? -999999 : 999999;
  _aiNodes = 0;
  for (var i=0;i<moves.length;i++) {
    var mv = moves[i];
    var nepSq = newEpSq(board, mv, isWhiteTurn);
    var ncr = newCastleRights(board, mv, castleRights, isWhiteTurn);
    var nb = applyMove(board, mv, isWhiteTurn, epSq, castleRights);
    var val = minimax(nb, depth-1, -999999, 999999, !isWhiteTurn, nepSq, ncr);
    if (isWhiteTurn ? (val > bestVal) : (val < bestVal)) {
      bestVal = val;
      best = mv;
    }
  }
  return best;
}

// Parse algebraic notation: e2e4, e2-e4, e4 (destination only), etc.
function parseAlgebraic(board, input, isWhiteTurn, epSq, castleRights) {
  var s = input.toLowerCase().replace(/[^a-h0-9\-]/g,'');
  var legal = legalMoves(board, isWhiteTurn, epSq, castleRights);
  var from = -1, to = -1;

  // Long form: e2e4 or e2-e4
  if (s.length >= 4) {
    var fc = s.charCodeAt(0) - 97;
    var fr = 8 - parseInt(s[1]);
    var tc, tr;
    var off = s[2] === '-' ? 3 : 2;
    tc = s.charCodeAt(off) - 97;
    tr = 8 - parseInt(s[off+1]);
    if (onBoard(fr,fc) && onBoard(tr,tc)) {
      from = rc(fr,fc); to = rc(tr,tc);
    }
  } else if (s.length >= 2) {
    // Short form: just destination square e.g. e4
    var dc2 = s.charCodeAt(0) - 97;
    var dr2 = 8 - parseInt(s[1]);
    if (onBoard(dr2, dc2)) {
      to = rc(dr2, dc2);
    }
  }

  if (from >= 0 && to >= 0) {
    for (var i=0;i<legal.length;i++) {
      if (legal[i][0]===from && legal[i][1]===to) return legal[i];
    }
  } else if (to >= 0) {
    var matches = [];
    for (var j=0;j<legal.length;j++) {
      if (legal[j][1]===to) matches.push(legal[j]);
    }
    if (matches.length === 1) return matches[0];
  }
  return null;
}

function sqLabel(sq) {
  return String.fromCharCode(97+col(sq)) + (8-row(sq));
}

function moveLabel(board, move) {
  return sqLabel(move[0]) + sqLabel(move[1]);
}

// Transient state
var _validMoves = null;
var _validMovesFor = -1;
var _boardKey = '';
var _aiThinking = false;
// Incremental AI search — spread root-move evaluation across timer ticks so the
// render thread never blocks long enough for the OS to flag the app "not responding".
var _aiSearch = null;

function getBoardKey(s) {
  return s.board.join(',') + '|' + s.whiteTurn + '|' + s.epSq + '|' + s.castleRights.join('');
}

function getValidMovesForSq(s, sq) {
  var key = getBoardKey(s) + '|' + sq;
  if (_validMovesFor === sq && _boardKey === key) return _validMoves;
  var board = s.board;
  var legal = legalMoves(board, s.whiteTurn, s.epSq, s.castleRights);
  _validMoves = [];
  for (var i=0;i<legal.length;i++) {
    if (legal[i][0] === sq) _validMoves.push(legal[i][1]);
  }
  _validMovesFor = sq;
  _boardKey = key;
  return _validMoves;
}

function getAllLegal(s) {
  return legalMoves(s.board, s.whiteTurn, s.epSq, s.castleRights);
}

module.exports = {
  name: 'app.chess',
  params: {},

  init: function(env) {
    initState(env, {
      board: initBoard(),
      whiteTurn: true,
      epSq: -1,
      castleRights: [true, true, true, true], // WK, WQ, BK, BQ
      selected: -1,
      status: '', // '', 'check', 'checkmate', 'stalemate'
      gameOver: false,
      result: '',
      whiteCaps: [],
      blackCaps: [],
      inputBuf: '',
      lastMove: null,
      moveCount: 0,
      playerWhite: true, // player is always white
      aiColor: false,    // AI plays black (false = black)
      thinking: false,
      keyboardMode: false,
      message: ''
    });
    // Transient feedback ("Invalid move: ...") is not worth restoring across
    // launches; it read as a live error on a board opened days later.
    env.state.message = '';
    env.state.inputBuf = env.state.inputBuf || '';
    _validMoves = null;
    _validMovesFor = -1;
    _boardKey = '';
    _aiSearch = null;
  },

  // Input lives here; render() is draw-only -- with one deliberate exception,
  // the AI. _stepAI is driven by env.timer ticks, not by input events, so it
  // has to keep running from render or black would simply never move. Only the
  // player-driven half moved out.
  onInput: function(events, env) {
    var self = this;
    return eachInputEvent(env, events, function(env) {
      // Order matters: handleBack() only REPORTS, and returning true here left
      // the event unclaimed, so Escape popped the game before the move buffer
      // ever saw it. A half-typed move is a sub-view -- clear it and claim --
      // and only an Escape with nothing pending means "leave".
      if (handleBack(env)) {
        // Any Back: the Escape KEY, the header Back zone, or the system back
        // gesture. Keying this on _handleInput's `key === 'Escape'` branch meant
        // a TAP on Back with a piece selected fell through unclaimed and popped
        // the game instead of clearing the selection.
        var st = env.state;
        if (st.inputBuf || st.selected >= 0) {
          st.inputBuf = '';
          st.selected = -1;
          st.message = '';
          return claimed();
        }
        return true;
      }
      return self._handleInput(env, env.input);
    });
  },

  render: function(ctx, env) {

    var s = env.state;
    var W = env.w, H = env.h;
    ctx.clear('#FFFFFF');
    ctx.setColor('#000000');

    // Header — New Game lives as a header action (top-right)
    var y = drawHeader(ctx, env, 'Chess', { action: { label: 'New game', id: 'newgame' } });

    // drawHeader lays its action out in a band FONT.back+14 tall -- 32px on the
    // phone, ~61px on a 2.6x display, both under the 48dp touch minimum. Keep
    // the drawn look and re-register the same rect as a uiTouchSize-tall zone
    // (a later zone wins the hit test, and the board zones below win back the
    // squares this may overhang).
    ctx.setFont(FONT.back);
    var actW = Math.ceil(ctx.measureText('New game').width) + 24;
    var bandH = FONT.back + 14;
    var actH = Math.max(bandH, uiTouchSize(env, 48));
    var actY = Math.max(0, uiHeaderTopInset(env) + PAD - 4 - Math.floor((actH - bandH) / 2));
    env.hitZone(W - PAD - actW, actY, actW, actH, 'newgame');

    // Board layout — footer holds status + captures + keyboard input field
    // (the New Game button moved to the header, freeing vertical room).
    // The board is square, so on a tall panel (1084x2412) it is width-bound and
    // cannot fill the screen. Rather than pinning it to the header and leaving
    // two thirds of the screen blank, take up part of the slack above the board
    // so board + status sit near the optical centre.
    // Every footer row is reserved up front -- status, captures, the move field
    // and the message -- so the field can never be pushed off the bottom edge.
    // It used to be stacked below however many capture lines happened to exist
    // and was clipped by the screen edge on the phone, taking the "Invalid
    // move" feedback with it.
    var fileGutter = FONT.small + GAP * 2;          // room for the a..h labels
    var statusH    = FONT.body + GAP;
    var capsH      = (FONT.small + 2) * 2;
    var fieldH     = FONT.body + GAP;
    var moveH      = FONT.small + 4 + fieldH + GAP;
    var msgH       = FONT.small + GAP;
    var footerReserve = fileGutter + GAP + statusH + capsH + moveH + msgH + PAD;
    var rankGutter = FONT.small * 2 + GAP;
    var maxBoardByWidth = W - PAD * 2 - rankGutter; // rank labels + edge padding
    var availH = Math.max(0, H - y - GAP - footerReserve);
    var boardSize = Math.floor(Math.min(maxBoardByWidth, availH) / 8) * 8;
    boardSize = Math.max(8 * 40, boardSize);
    var cellSize = boardSize / 8;
    var boardX = Math.floor((W - boardSize) / 2); // centered horizontally
    // Centre the board in the band between the header and the footer block. A
    // square board is width-bound on a tall panel, so without this it sat low
    // with a screenful of white above it.
    var boardY = y + GAP + Math.floor(Math.max(0, availH - boardSize) / 2);
    var gridLine = Math.max(2, Math.floor(cellSize * 0.025));
    var pieceLine = Math.max(2, Math.floor(cellSize * 0.03));
    var markLine = Math.max(3, Math.floor(cellSize * 0.045));

    // Draw board
    var sq, r, c, bx, by;
    for (r=0; r<8; r++) {
      for (c=0; c<8; c++) {
        sq = rc(r,c);
        bx = boardX + c * cellSize;
        by = boardY + r * cellSize;
        // Base square: line-grid board, no textured fills.
        ctx.setColor('#FFFFFF');
        ctx.fillRect(bx, by, cellSize, cellSize);
        ctx.setColor('#000000');

        // Highlight last move — thick black border
        if (s.lastMove && (sq === s.lastMove[0] || sq === s.lastMove[1])) {
          ctx.setColor('#000000');
          ctx.setLineWidth(markLine);
          ctx.strokeRect(bx, by, cellSize, cellSize);
          ctx.setLineWidth(1);
        }

        // Selected square — thick black border
        if (s.selected === sq) {
          ctx.setColor('#000000');
          ctx.setLineWidth(markLine);
          ctx.strokeRect(bx, by, cellSize, cellSize);
          ctx.setLineWidth(1);
        }

        // Valid move dots
        if (s.selected >= 0) {
          var vms = getValidMovesForSq(s, s.selected);
          for (var vi=0;vi<vms.length;vi++) {
            if (vms[vi] === sq) {
              ctx.setColor('#000000');
              // Move markers scale with the cell. Fixed 5px dots and 8x2 corner
              // ticks were legible on the phone's 66px cells; on the Kindle's
              // ~155px cells they were specks the e-ink panel barely resolved.
              var mk = Math.max(2, Math.round(cellSize * 0.03));
              var ml = Math.max(8, Math.round(cellSize * 0.12));
              if (s.board[sq] !== EMPTY) {
                // Capture: corner marks
                var m = Math.max(4, Math.round(cellSize * 0.06));
                ctx.fillRect(bx+m, by+m, ml, mk); ctx.fillRect(bx+m, by+m, mk, ml);
                ctx.fillRect(bx+cellSize-m-ml, by+m, ml, mk); ctx.fillRect(bx+cellSize-m-mk, by+m, mk, ml);
                ctx.fillRect(bx+m, by+cellSize-m-mk, ml, mk); ctx.fillRect(bx+m, by+cellSize-m-ml, mk, ml);
                ctx.fillRect(bx+cellSize-m-ml, by+cellSize-m-mk, ml, mk); ctx.fillRect(bx+cellSize-m-mk, by+cellSize-m-ml, mk, ml);
              } else {
                // Empty: dot
                ctx.fillCircle(bx + cellSize/2, by + cellSize/2, Math.max(5, Math.round(cellSize * 0.075)));
              }
            }
          }
        }

        // Board grid: draw top/left for every cell, plus outer right/bottom.
        ctx.setColor('#000000');
        ctx.setLineWidth(gridLine);
        ctx.drawLine(bx, by, bx + cellSize, by);
        ctx.drawLine(bx, by, bx, by + cellSize);
        if (c === 7) ctx.drawLine(bx + cellSize, by, bx + cellSize, by + cellSize);
        if (r === 7) ctx.drawLine(bx, by + cellSize, bx + cellSize, by + cellSize);
        ctx.setLineWidth(1);

        // Draw piece
        var p = s.board[sq];
        if (p !== EMPTY) {
          var white = isWhite(p);
          var pcx = bx + cellSize/2;
          var pcy = by + cellSize/2;
          var pieceR = Math.floor(cellSize * 0.36);
          var iconR = Math.floor(pieceR * 0.72);
          if (white) {
            // White piece: white fill circle with black icon
            ctx.setColor('#FFFFFF');
            ctx.fillCircle(pcx, pcy, pieceR);
            ctx.setColor('#000000');
            ctx.setLineWidth(pieceLine);
            ctx.drawCircle(pcx, pcy, pieceR);
            ctx.setLineWidth(1);
            drawPieceIcon(ctx, pieceType(p), pcx, pcy, iconR, '#000000', '#FFFFFF');
          } else {
            // Black piece: black fill circle with white icon
            ctx.setColor('#000000');
            ctx.fillCircle(pcx, pcy, pieceR);
            ctx.setColor('#FFFFFF');
            drawPieceIcon(ctx, pieceType(p), pcx, pcy, iconR, '#FFFFFF', '#000000');
          }
        }

        // Register touch zone
        env.hitZone(bx, by, cellSize, cellSize, 'sq' + sq);
      }
    }

    // Rank/file labels
    ctx.setFont(FONT.small);
    ctx.setColor('#000000');
    for (r=0;r<8;r++) {
      var rankLabel = '' + (8-r);
      var rankM = ctx.measureText(rankLabel);
      ctx.fillText(rankLabel, boardX - GAP - rankM.width, boardY + r*cellSize + (cellSize - FONT.small)/2);
    }
    for (c=0;c<8;c++) {
      var fileLabel = String.fromCharCode(97+c);
      var fileM = ctx.measureText(fileLabel);
      ctx.fillText(fileLabel, boardX + c*cellSize + (cellSize - fileM.width)/2, boardY + 8*cellSize + GAP);
    }

    // Info panel below board
    var infoY = boardY + boardSize + fileGutter + GAP;
    ctx.setColor('#000000');
    ctx.setFont(FONT.small);

    // Status line
    var statusText = '';
    if (s.gameOver) {
      statusText = s.result;
    } else if (s.thinking) {
      statusText = 'AI thinking...';
    } else if (s.status === 'check') {
      statusText = (s.whiteTurn ? 'White' : 'Black') + ' is in check!';
    } else {
      statusText = (s.whiteTurn ? 'White' : 'Black') + ' to move';
    }
    ctx.setFont(FONT.body, 'bold');
    centerText(ctx, statusText, infoY, W);
    infoY += statusH;

    // Captured pieces (two reserved lines, drawn or not)
    ctx.setFont(FONT.small);
    if (s.whiteCaps && s.whiteCaps.length > 0) {
      ctx.fillText(truncateText(ctx, 'White took: ' + capturedText(s.whiteCaps), W - PAD * 2), PAD, infoY);
    }
    if (s.blackCaps && s.blackCaps.length > 0) {
      ctx.fillText(truncateText(ctx, 'Black took: ' + capturedText(s.blackCaps), W - PAD * 2), PAD, infoY + FONT.small + 2);
    }
    infoY += capsH;

    // Move input — its own reserved row, so it is fully on screen at every
    // geometry whether or not anything has been typed yet.
    if (!s.gameOver && s.whiteTurn) {
      ctx.setColor('#000000');
      ctx.setFont(FONT.small);
      ctx.fillText('Move:', PAD, infoY);
      var fieldY = infoY + FONT.small + 4;
      // Grows with the screen: a fixed 9-char box was a stub on the 1084px
      // phone. Never wider than the content column.
      var fieldW = Math.min(W - PAD * 2, Math.max(Math.round(FONT.body * 9), uiSize(260, env)));
      ctx.setLineWidth(uiLine(env, 2));
      ctx.strokeRect(PAD, fieldY, fieldW, fieldH);
      ctx.setLineWidth(1);
      ctx.setFont(FONT.body);
      var shown = (s.keyboardMode || s.inputBuf) ? s.inputBuf + '_' : 'e2e4 + Enter';
      ctx.fillText(truncateText(ctx, shown, fieldW - GAP),
                   PAD + GAP / 2, fieldY + (fieldH - FONT.body) / 2);
    }
    infoY += moveH;

    // Message
    if (s.message) {
      ctx.setFont(FONT.small);
      centerText(ctx, s.message, infoY, W);
    }

    // Keep the AI search ticking. This is the one thing render still drives:
    // it advances on timer ticks, which produce no input events. Called last so
    // the committed move paints on the following frame, as it always did.
    if (!s.gameOver && !s.whiteTurn) {
      this._stepAI(env, s);
    }
  },

  // `inp` is the event onInput is dispatching; every input read stays inside
  // the onInput call chain.
  _handleInput: function(env, inp) {
    var s = env.state;
    var key = inp.key;
    // A letter from the on-screen keyboard arrives as input.text with no
    // input.key (only named keys like Enter set key). Gating the whole
    // algebraic-entry branch on `key` meant that on Kindle, where the soft
    // keyboard is the only keyboard, typing a move did nothing at all.
    var text = inp.text;
    var hit = inp.hit;

    // New game
    if (hit === 'newgame') {
      s.board = initBoard();
      s.whiteTurn = true;
      s.epSq = -1;
      s.castleRights = [true, true, true, true];
      s.selected = -1;
      s.status = '';
      s.gameOver = false;
      s.result = '';
      s.whiteCaps = [];
      s.blackCaps = [];
      s.inputBuf = '';
      s.lastMove = null;
      s.moveCount = 0;
      s.thinking = false;
      env.cancelTimers();
      s.keyboardMode = false;
      s.message = '';
      _validMoves = null;
      _validMovesFor = -1;
      _aiSearch = null;
      return true;
    }

    if (s.gameOver) return false;

    // Black's turn: the AI is mid-search on its own timer. Input is ignored
    // until it commits, exactly as before -- render drives _stepAI now.
    if (!s.whiteTurn) return false;

    // Touch: select square
    for (var sq=0; sq<64; sq++) {
      if (hit === 'sq' + sq) {
        this._handleSquareTap(s, sq);
        return true;
      }
    }

    // Keyboard input
    if ((key || text) && s.whiteTurn) {
      s.keyboardMode = true;
      if (key === 'Enter') {
        if (s.inputBuf.length > 0) {
          var mv = parseAlgebraic(s.board, s.inputBuf, true, s.epSq, s.castleRights);
          if (mv) {
            s.message = '';
            this._applyPlayerMove(s, mv);
            s.inputBuf = '';
            s.selected = -1;
          } else {
            s.message = 'Invalid move: ' + s.inputBuf;
            s.inputBuf = '';
          }
        }
      } else if (key === 'Backspace') {
        if (s.inputBuf.length > 0) s.inputBuf = s.inputBuf.slice(0, -1);
        s.message = '';
      } else if (key === 'Escape') {
        // Escape clears what you typed; with nothing typed it means "leave".
        // Claiming the first case is what stops the same press from popping
        // the nav stack and taking the game with the half-entered move.
        var hadInput = s.inputBuf.length > 0 || s.selected >= 0;
        s.inputBuf = '';
        s.selected = -1;
        s.message = '';
        return hadInput ? claimed() : true;
      } else {
        var ch = text || key;
        if (ch && ch.length === 1 && s.inputBuf.length < 6) {
          s.inputBuf += ch.toLowerCase();
          s.message = '';
        }
      }
      return true;
    }
    return false;
  },

  // Incremental AI search. A depth-3 minimax over a full root move list takes
  // several seconds in the JS engine on e-ink — running it in one synchronous call blocks
  // the render thread and trips the OS ANR watchdog. Instead we evaluate root
  // moves a few at a time, yielding back to the main loop between batches via a
  // timer. Root moves are independent (no alpha-beta sharing at the root, same
  // as the old bestMove), so the chosen move is identical — just spread out.
  _stepAI: function(env, s) {
    // Kick off: stand up the search, paint "AI thinking..." this frame, then
    // start stepping on the next timer tick (no compute yet, so the message shows).
    if (!_aiSearch) {
      s.thinking = true;
      _aiSearch = {
        board: s.board,
        epSq: s.epSq,
        cr: s.castleRights,
        moves: legalMoves(s.board, false, s.epSq, s.castleRights),
        idx: 0,
        best: null,
        bestVal: 999999, // AI is black → minimizes white-positive eval
        depth: 3
      };
      env.timer(30);
      return;
    }

    var srch = _aiSearch;

    // Finished evaluating every root move → commit the best one.
    if (srch.idx >= srch.moves.length) {
      var mv = srch.best;
      _aiSearch = null;
      s.thinking = false;
      env.cancelTimers();
      if (mv) this._applyPlayerMove(s, mv);
      return;
    }

    // Evaluate root moves until we blow a small wall-clock budget, then yield.
    // The budget (not a fixed count) keeps each tick short regardless of how
    // many replies a given position has or how fast the device is.
    var deadline = Date.now() + 120;
    do {
      var rmv = srch.moves[srch.idx];
      var nepSq = newEpSq(srch.board, rmv, false);
      var ncr = newCastleRights(srch.board, rmv, srch.cr, false);
      var nb = applyMove(srch.board, rmv, false, srch.epSq, srch.cr);
      var val = minimax(nb, srch.depth - 1, -999999, 999999, true, nepSq, ncr);
      if (val < srch.bestVal) { srch.bestVal = val; srch.best = rmv; }
      srch.idx++;
    } while (srch.idx < srch.moves.length && Date.now() < deadline);
    // timer is still armed; next tick continues from srch.idx
  },

  _handleSquareTap: function(s, sq) {
    var p = s.board[sq];
    if (s.selected < 0) {
      // Select a white piece
      if (isWhite(p)) {
        s.selected = sq;
        _validMoves = null;
        _validMovesFor = -1;
      }
    } else {
      if (sq === s.selected) {
        // Deselect
        s.selected = -1;
        return;
      }
      // Try to move
      var vms = getValidMovesForSq(s, s.selected);
      var found = null;
      for (var i=0;i<vms.length;i++) {
        if (vms[i] === sq) { found = sq; break; }
      }
      if (found !== null) {
        // Find the actual move object
        var legal = legalMoves(s.board, s.whiteTurn, s.epSq, s.castleRights);
        var mv = null;
        for (var j=0;j<legal.length;j++) {
          if (legal[j][0] === s.selected && legal[j][1] === sq) { mv = legal[j]; break; }
        }
        if (mv) {
          s.message = '';
          this._applyPlayerMove(s, mv);
          s.selected = -1;
        }
      } else if (isWhite(p)) {
        // Select different white piece
        s.selected = sq;
        _validMoves = null;
        _validMovesFor = -1;
      } else {
        s.selected = -1;
      }
    }
  },

  _applyPlayerMove: function(s, mv) {
    var board = s.board;
    var isWhiteTurn = s.whiteTurn;
    var captured = board[mv[1]];

    // En passant capture
    if (mv[2] === 2) {
      var epCapRow = row(mv[1]) + (isWhiteTurn ? 1 : -1);
      captured = board[rc(epCapRow, col(mv[1]))];
    }

    // Track captures
    if (captured !== EMPTY) {
      if (isWhiteTurn) {
        if (!s.whiteCaps) s.whiteCaps = [];
        s.whiteCaps.push(captured);
      } else {
        if (!s.blackCaps) s.blackCaps = [];
        s.blackCaps.push(captured);
      }
    }

    var newBoard = applyMove(board, mv, isWhiteTurn, s.epSq, s.castleRights);
    var newEp = newEpSq(board, mv, isWhiteTurn);
    var newCr = newCastleRights(board, mv, s.castleRights, isWhiteTurn);

    s.board = newBoard;
    s.epSq = newEp;
    s.castleRights = newCr;
    s.lastMove = mv;
    s.whiteTurn = !isWhiteTurn;
    s.moveCount = (s.moveCount || 0) + 1;

    // Invalidate move cache
    _validMoves = null;
    _validMovesFor = -1;
    _boardKey = '';

    // Check game state
    var nextTurn = s.whiteTurn;
    var nextLegal = legalMoves(s.board, nextTurn, s.epSq, s.castleRights);
    if (nextLegal.length === 0) {
      s.gameOver = true;
      if (isInCheck(s.board, nextTurn)) {
        s.status = 'checkmate';
        s.result = (nextTurn ? 'Black' : 'White') + ' wins by checkmate!';
      } else {
        s.status = 'stalemate';
        s.result = 'Stalemate — draw!';
      }
    } else if (isInCheck(s.board, nextTurn)) {
      s.status = 'check';
    } else {
      s.status = '';
    }
  },

  destroy: function(env) {
    env.cancelTimers();
    _validMoves = null;
    _validMovesFor = -1;
    _boardKey = '';
    _aiSearch = null;
  }
};
