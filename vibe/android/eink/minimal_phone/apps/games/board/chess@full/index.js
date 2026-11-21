// Chess for Berrry OS. You play white against a small minimax AI.
// Move by tap-tap (select, then a highlighted square), by typing e2e4, or by
// dragging a piece.
//
// Retained tree: layout(env) returns an env.ui tree (see "Tree" below). The
// board (squares, frame, rank/file labels) is one canvas whose deps are pure
// geometry + theme; every piece is its own canvas keyed by a stable identity
// ('pc:wP3', assigned from the board at game start and carried through every
// move, see "Piece identity"), sharing one texture per piece kind. A move is
// only a new x/y on the same key: C animates it on VSYNC and lands it in one
// frame on INK; nothing repaints. A capture leaves the tree (fades out), a
// promotion swaps the piece's texture. Highlights (last move, selection,
// check, legal targets) are small per-square canvases on shared textures. The
// footer (status, captures, move field, message) is one canvas gated by its
// text. render() keeps only the header, the square hit zones and the AI step.
// Drag: the lifted piece is the same layer, moved with ui.to() per finger
// sample from onInput (no layout, no render); see "Drag".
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

// --- Pieces ------------------------------------------------------------------
// Vector silhouettes on a 100-unit cell, centered on (0, 0), drawn with ctx
// paths under a translate+scale. Each piece is a list of parts drawn in order,
// each one filled and outlined, so a later part's fill covers the outline of
// the part under it -- the classic diagram look. White pieces: white fill,
// black outline. Black pieces: black fill, with the part seams and inner
// marks drawn in white ("detail" strokes) so the shape still reads.
// Line widths are device pixels (the transform does not scale them).
var TAU = Math.PI * 2;

function rr(c, x, y, w, h, r) { c.roundRect(x, y, w, h, r); }

var PIECE_PARTS = {
  1: [ // pawn
    function(c) { c.moveTo(-9, -8); c.quadraticCurveTo(-11, 14, -22, 30); c.lineTo(22, 30);
                  c.quadraticCurveTo(11, 14, 9, -8); c.closePath(); },
    function(c) { rr(c, -15, -13, 30, 7, 3); },
    function(c) { c.moveTo(11, -24); c.arc(0, -24, 11, 0, TAU); c.closePath(); },
    function(c) { rr(c, -26, 28, 52, 11, 4); }
  ],
  2: [ // knight, facing left
    function(c) {
      c.moveTo(22, 30);
      c.bezierCurveTo(27, 6, 25, -17, 8, -28);
      c.lineTo(6, -41);
      c.lineTo(-3, -31);
      c.bezierCurveTo(-14, -30, -26, -17, -31, -3);
      c.lineTo(-33, 5);
      c.quadraticCurveTo(-32, 13, -24, 12);
      c.lineTo(-14, 8);
      c.quadraticCurveTo(-5, 5, -1, -2);
      c.bezierCurveTo(-6, 10, -18, 19, -20, 30);
      c.closePath();
    },
    function(c) { rr(c, -28, 28, 56, 11, 4); }
  ],
  3: [ // bishop
    function(c) { c.moveTo(-15, 21); c.bezierCurveTo(-27, 3, -14, -17, 0, -30);
                  c.bezierCurveTo(14, -17, 27, 3, 15, 21); c.closePath(); },
    function(c) { c.moveTo(6, -35); c.arc(0, -35, 6, 0, TAU); c.closePath(); },
    function(c) { rr(c, -19, 18, 38, 9, 3); },
    function(c) { rr(c, -27, 28, 54, 11, 4); }
  ],
  4: [ // rook
    function(c) { c.moveTo(-16, -17); c.lineTo(16, -17); c.lineTo(19, 23); c.lineTo(-19, 23); c.closePath(); },
    function(c) {
      c.moveTo(-23, -37); c.lineTo(-14, -37); c.lineTo(-14, -30); c.lineTo(-5, -30);
      c.lineTo(-5, -37); c.lineTo(5, -37); c.lineTo(5, -30); c.lineTo(14, -30);
      c.lineTo(14, -37); c.lineTo(23, -37); c.lineTo(23, -23); c.lineTo(17, -16);
      c.lineTo(-17, -16); c.lineTo(-23, -23); c.closePath();
    },
    function(c) { rr(c, -24, 21, 48, 9, 3); },
    function(c) { rr(c, -28, 29, 56, 10, 4); }
  ],
  5: [ // queen
    function(c) {
      c.moveTo(-22, 18); c.lineTo(-30, -20); c.lineTo(-15, -3); c.lineTo(-14, -28);
      c.lineTo(-5, -6); c.lineTo(0, -32); c.lineTo(5, -6); c.lineTo(14, -28);
      c.lineTo(15, -3); c.lineTo(30, -20); c.lineTo(22, 18); c.closePath();
    },
    function(c) {
      var pts = [-30, -22, -14, -30, 0, -35, 14, -30, 30, -22];
      for (var i = 0; i < pts.length; i += 2) {
        c.moveTo(pts[i] + 4.5, pts[i + 1]); c.arc(pts[i], pts[i + 1], 4.5, 0, TAU); c.closePath();
      }
    },
    function(c) { rr(c, -22, 15, 44, 11, 3); },
    function(c) { rr(c, -27, 26, 54, 13, 5); }
  ],
  6: [ // king
    function(c) {
      c.moveTo(-3.5, -47); c.lineTo(3.5, -47); c.lineTo(3.5, -42); c.lineTo(10, -42);
      c.lineTo(10, -35); c.lineTo(3.5, -35); c.lineTo(3.5, -26); c.lineTo(-3.5, -26);
      c.lineTo(-3.5, -35); c.lineTo(-10, -35); c.lineTo(-10, -42); c.lineTo(-3.5, -42);
      c.closePath();
    },
    function(c) {
      c.moveTo(-22, 18); c.bezierCurveTo(-37, -2, -25, -27, -6, -18);
      c.quadraticCurveTo(0, -31, 6, -18); c.bezierCurveTo(25, -27, 37, -2, 22, 18);
      c.closePath();
    },
    function(c) { rr(c, -22, 15, 44, 11, 3); },
    function(c) { rr(c, -27, 26, 54, 13, 5); }
  ]
};

// Inner marks: drawn in the contrast color over the parts (black on a white
// piece, white on a black one). Lines are [x1,y1,x2,y2]; dots are [x,y,r].
var PIECE_DETAIL = {
  1: { lines: [], blackLines: [[-14, -6, 14, -6], [-21, 28, 21, 28]] },
  2: { lines: [], dots: [[-13, -17, 3.4], [-27, 4, 1.8]], mane: true, blackLines: [[-26, 28, 26, 28]] },
  3: { lines: [[0, -18, 0, 4], [-7, -8, 7, -8]], blackLines: [[-18, 18, 18, 18], [-25, 28, 25, 28]] },
  4: { lines: [], blackLines: [[-21, -23, 21, -23], [-16, -16, 16, -16], [-18, 21, 18, 21], [-26, 29, 26, 29]] },
  5: { lines: [], blackLines: [[-20, 15, 20, 15], [-25, 26, 25, 26]] },
  6: { lines: [], blackLines: [[-20, 15, 20, 15], [-25, 26, 25, 26], [0, -24, 0, 14]] }
};

// size = the square's side in px; the piece fills ~86% of it.
function drawPiece(ctx, type, white, cx, cy, size) {
  var parts = PIECE_PARTS[type];
  if (!parts) return;
  var k = size / 100 * 0.9;
  var lw = Math.max(1.5, size * 0.032);
  var fill = white ? '#FFFFFF' : '#111111';
  var ink = white ? '#000000' : '#FFFFFF';
  ctx.save();
  ctx.translate(cx, cy + 3 * k);
  ctx.scale(k);
  ctx.setAntialias(true);
  ctx.setLineJoin('round');
  ctx.setLineCap('round');
  ctx.setLineWidth(lw);
  for (var i = 0; i < parts.length; i++) {
    ctx.beginPath();
    parts[i](ctx);
    ctx.setColor(fill);
    ctx.fill('nonzero');
    ctx.setColor('#000000');
    ctx.stroke();
  }
  var d = PIECE_DETAIL[type];
  ctx.setColor(ink);
  ctx.setLineWidth(Math.max(1, lw * (white ? 0.8 : 0.7)));
  var lines = white ? d.lines : d.lines.concat(d.blackLines || []);
  if (lines.length) {
    ctx.beginPath();
    for (var j = 0; j < lines.length; j++) {
      ctx.moveTo(lines[j][0], lines[j][1]);
      ctx.lineTo(lines[j][2], lines[j][3]);
    }
    ctx.stroke();
  }
  if (d.mane) {
    ctx.beginPath();
    ctx.moveTo(9, -24);
    ctx.bezierCurveTo(18, -13, 20, 6, 16, 26);
    ctx.stroke();
  }
  if (d.dots) {
    for (var q = 0; q < d.dots.length; q++) {
      ctx.beginPath();
      ctx.moveTo(d.dots[q][0] + d.dots[q][2], d.dots[q][1]);
      ctx.arc(d.dots[q][0], d.dots[q][1], d.dots[q][2], 0, TAU);
      ctx.fill('nonzero');
    }
  }
  ctx.restore();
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


// --- Theme -----------------------------------------------------------------
// env.screen.eink is the panel the host reports. E-ink: white and light-gray
// squares, black frame, marks drawn as black shapes. Otherwise a classic
// green/cream board with tinted last-move/selection squares.
var _color = false;
var BOARD_COLOR = { light: '#eeeed2', dark: '#769656', edge: '#3d4a2f' };
var BOARD_INK = { light: '#FFFFFF', dark: '#c4c4c4', edge: '#000000', hatch: null };

function colorHost(env) {
  return !!(env && env.screen && env.screen.eink === false);
}

// --- Geometry ----------------------------------------------------------------
// One function for layout() (the layers) and render() (the hit zones), so a
// tap is always resolved against the board the layers were declared at.
// Every footer row is reserved up front -- status, captures, the move field
// and the message -- so the field can never be pushed off the bottom edge.
// The board is square, so on a tall panel (1084x2412) it is width-bound; it is
// centred in the band between the header and the footer block rather than
// pinned under the header with a screenful of white above the footer.
function chessGeom(env) {
  var W = env.w, H = env.h;
  var y = uiHeaderHeight(env);
  var fileGutter = FONT.small + GAP * 2;          // room for the a..h labels
  var statusH    = FONT.body + GAP;
  var capsH      = (FONT.small + 2) * 2;
  var fieldH     = FONT.body + GAP;
  var moveH      = FONT.small + 4 + fieldH + GAP;
  var msgH       = FONT.small + GAP;
  var footerReserve = fileGutter + GAP + statusH + capsH + moveH + msgH + PAD;
  var rankGutter = FONT.small * 2 + GAP;
  var maxBoardByWidth = W - PAD * 2 - rankGutter - GAP * 2; // rank labels + frame
  var availH = Math.max(0, H - y - GAP - footerReserve);
  var boardSize = Math.floor(Math.min(maxBoardByWidth, availH) / 8) * 8;
  boardSize = Math.max(8 * 40, boardSize);
  var cell = boardSize / 8;
  var boardX = Math.floor((W - boardSize) / 2);
  var boardY = y + GAP + Math.floor(Math.max(0, availH - boardSize) / 2);
  return {
    W: W, H: H, hdrY: y, boardX: boardX, boardY: boardY, boardSize: boardSize, cell: cell,
    edge: Math.max(3, Math.round(cell * 0.06)),
    markLine: Math.max(3, Math.floor(cell * 0.05)),
    fileGutter: fileGutter, statusH: statusH, capsH: capsH, fieldH: fieldH, moveH: moveH,
    infoY: boardY + boardSize + fileGutter + GAP
  };
}

// --- Piece identity -----------------------------------------------------------
// A piece's layer key is what it IS ('pc:wN1'), never the square it stands on,
// so the reconciler sees a move as the same layer with a new x/y. The saved
// state stays a plain 64-square board: ids are derived, not saved. They are
// assigned by scanning the board (game start, a loaded save, a new game) and
// then carried through each move by trackIds(). The current set is mirrored
// into env.cache so a hot reload keeps the same keys mid-game. If the board
// ever disagrees with the ids (a state edited elsewhere) they are re-derived.
var _ids = null;        // {b: board csv, ids: [64] id|null}
var _idsCached = null;  // the _ids object last written to env.cache

function freshIds(board) {
  var n = {}, ids = [];
  for (var sq = 0; sq < 64; sq++) {
    var p = board[sq];
    if (p === EMPTY) { ids.push(null); continue; }
    var k = (isWhite(p) ? 'w' : 'b') + PIECE_DISPLAY[p];
    n[k] = n[k] || 0;
    ids.push(k + (n[k]++));
  }
  return ids;
}

// The ids after `mv` is played on `board` (the board before the move).
function trackIds(ids, board, mv, isWhiteTurn) {
  var out = ids.slice(), from = mv[0], to = mv[1], flags = mv[2];
  if (flags === 2) out[rc(row(to) + (isWhiteTurn ? 1 : -1), col(to))] = null;
  out[to] = out[from];          // a capture's id simply drops out here
  out[from] = null;
  if (flags === 1) {
    var kr = row(to);
    if (col(to) === 6) { out[rc(kr, 5)] = out[rc(kr, 7)]; out[rc(kr, 7)] = null; }
    else { out[rc(kr, 3)] = out[rc(kr, 0)]; out[rc(kr, 0)] = null; }
  }
  return out;
}

function syncIds(env, board) {
  var b = board.join(',');
  if (!_ids || _ids.b !== b) {
    var c = env.cache('chess.ids');
    _ids = c && c.b === b && c.ids && c.ids.length === 64 ? c : { b: b, ids: freshIds(board) };
  }
  if (_idsCached !== _ids) { env.cache('chess.ids', _ids); _idsCached = _ids; }
  return _ids.ids;
}

// --- Drag ------------------------------------------------------------------
// _drag is transient (never saved):
//   from/id   the lifted piece: its square and its identity
//   fx/fy     the finger, last seen
//   lift      true on a VSYNC host with layers: the piece's own layer is
//             lifted (scaled, raised) and follows the finger
// On lift, layout() re-declares the piece at the finger, on top; after that
// each finger move is one ui.to(env, 'pc:<id>', {..., duration 0}) from
// onInput -- no layout, no JS render. On release the state changes and
// layout() declares the piece on its new square (or back home) with a snap
// (or spring) transition; the reconciler animates from where the finger left
// it. On INK nothing moves while the finger is down and the move (or the
// selection) lands in the one frame after release.
var _geo = null;    // {x, y, cell} of the board the last layout declared
var _G = null;      // chessGeom() of the last layout
var _drag = null;
var _land = null;   // {id, tr}: the next layout lands this piece with tr
var _landUntil = 0; // wall clock when a landing piece has arrived (AI waits)
var LIFT = 1.15;

var MOVE = { duration: 220, ease: 'ease', enterScale: 1 };
var SNAP = { duration: 140, ease: 'ease', enterScale: 1 };
var SPRING_BACK = { duration: 260, ease: 'spring', enterScale: 1 };
var CUT = { duration: 0, ease: 'ease', enterScale: 1 };

function chessLayered(env) {
  var L = env.layers;
  return !!(L && typeof L.to === 'function' && typeof L.paint === 'function' &&
            env.ui && layersAnimate(env));
}

function sqAt(x, y) {
  var g = _geo;
  if (!g || x == null || y == null) return -1;
  var c = Math.floor((x - g.x) / g.cell), r = Math.floor((y - g.y) / g.cell);
  return onBoard(r, c) ? rc(r, c) : -1;
}

function findLegal(s, from, to) {
  if (from < 0 || to < 0) return null;
  var legal = legalMoves(s.board, s.whiteTurn, s.epSq, s.castleRights);
  for (var i = 0; i < legal.length; i++) {
    if (legal[i][0] === from && legal[i][1] === to) return legal[i];
  }
  return null;
}

// --- Tree --------------------------------------------------------------------
// z bands: board 1 < last-move 2 < selection/check 3 < pieces 10 (the piece
// that just moved 11, above a captured one fading out) < legal targets 20 <
// the lifted piece 100 < footer 5 (it never overlaps the board).
// Paint counter: PAINT_LOG = true logs every texture paint, per frame.
var PAINT_LOG = false;
var _paints = [];
function counted(name, fn) {
  return function(c, env, item) { _paints.push(name); fn(c, env, item); };
}

function boardNode(env, G) {
  var B = _color ? BOARD_COLOR : BOARD_INK, color = _color;
  var top = G.boardY - G.edge, h = G.infoY - top;
  var bx0 = G.boardX, by0 = G.boardY - top, size = G.boardSize, cell = G.cell, edge = G.edge;
  return env.ui.canvas({
    key: 'board', x: 0, y: top, w: G.W, h: h, z: 1,
    draw: counted('board', function(c) {
      c.clear('#FFFFFF');
      c.setColor(B.edge);
      c.fillRect(bx0 - edge, by0 - edge, size + edge * 2, size + edge * 2);
      for (var r = 0; r < 8; r++) {
        for (var cc = 0; cc < 8; cc++) {
          var dark = (r + cc) % 2 === 1, bx = bx0 + cc * cell, by = by0 + r * cell;
          c.setColor(dark ? B.dark : B.light);
          c.fillRect(bx, by, cell, cell);
          if (dark && B.hatch) {
            c.clip(bx, by, cell, cell);
            c.setColor(B.hatch);
            var step = Math.max(6, Math.round(cell / 7));
            for (var d = -cell; d < cell; d += step) c.drawLine(bx + d, by + cell, bx + d + cell, by);
            c.unclip();
          }
        }
      }
      if (!color) {
        // A thin grid keeps light squares apart from the white page on e-ink.
        c.setColor('#000000');
        c.setLineWidth(1);
        c.strokeRect(bx0, by0, size, size);
      }
      c.setFont(FONT.small);
      c.setColor('#000000');
      for (var rr2 = 0; rr2 < 8; rr2++) {
        var rl = '' + (8 - rr2), rm = c.measureText(rl);
        c.fillText(rl, bx0 - edge - GAP - rm.width, by0 + rr2 * cell + (cell - FONT.small) / 2);
      }
      for (var fc = 0; fc < 8; fc++) {
        var fl = String.fromCharCode(97 + fc), fm = c.measureText(fl);
        c.fillText(fl, bx0 + fc * cell + (cell - fm.width) / 2, by0 + size + edge + GAP / 2);
      }
    })
  }).deps([G.W, h, size, bx0, edge, color, 'white-bottom'])
    .transition(CUT).enter({ opacity: 1, scale: 1 });
}

function sqRect(G, sq) {
  return { x: G.boardX + col(sq) * G.cell, y: G.boardY + row(sq) * G.cell };
}

// A square mark: 'last' (inset frame / tint), 'sel' and 'chk' (heavier frame /
// tint / red). One shared texture per kind and square shade.
function markNode(env, G, kind, sq) {
  var cell = G.cell, ml = G.markLine, color = _color, dark = (row(sq) + col(sq)) % 2 === 1;
  var at = sqRect(G, sq), shade = color ? (dark ? 'd' : 'l') : 'x';
  var look = kind === 'chk' && !color ? 'sel' : kind;   // e-ink: check looks like selection
  return env.ui.canvas({
    key: 'mk:' + kind + ':' + sq, x: at.x, y: at.y, w: cell, h: cell, z: kind === 'last' ? 2 : 3,
    fill: '#00000000', border: '#00000000',
    texture: 'mk-' + look + '-' + shade,
    draw: counted('mark:' + kind, function(c) {
      if (color) {
        c.setColor(kind === 'chk' ? '#e0584c' : (dark ? '#baca2b' : '#f6f669'));
        c.fillRect(0, 0, cell, cell);
      } else if (look === 'last') {
        var inset = Math.round(ml / 2);
        c.setColor('#000000');
        c.setLineWidth(ml);
        c.strokeRect(inset, inset, cell - ml, cell - ml);
      } else {
        c.setColor('#000000');
        c.setLineWidth(ml * 2);
        c.strokeRect(ml, ml, cell - ml * 2, cell - ml * 2);
      }
    })
  }).deps([look, cell, ml, color, shade])
    .transition(CUT).enter({ opacity: 1, scale: 1 }).exit({ opacity: 0, scale: 1, duration: 0 });
}

// A legal destination: a dot on an empty square, a capture mark on an occupied one.
function targetNode(env, G, sq, occupied) {
  var cell = G.cell, color = _color, at = sqRect(G, sq);
  return env.ui.canvas({
    key: 'tg:' + sq, x: at.x, y: at.y, w: cell, h: cell, z: 20,
    fill: '#00000000', border: '#00000000',
    texture: 'tg-' + (occupied ? 'cap' : 'dot') + (color ? '-c' : '-i'),
    draw: counted(occupied ? 'target:cap' : 'target:dot', function(c) {
      var m = cell / 2;
      if (color) {
        c.setAlpha(0.28);
        c.setColor('#000000');
        c.setAntialias(true);
        if (occupied) {
          c.beginPath();
          c.arc(m, m, cell * 0.48, 0, TAU);
          c.arc(m, m, cell * 0.39, 0, TAU);
          c.fill('evenodd');
        } else {
          c.fillCircle(m, m, cell * 0.16);
        }
        c.setAntialias(false);
        c.setAlpha(1);
      } else if (occupied) {
        var t = Math.round(cell * 0.24);
        c.setColor('#000000');
        c.fillPolygon([0, 0, t, 0, 0, t]);
        c.fillPolygon([cell, 0, cell - t, 0, cell, t]);
        c.fillPolygon([0, cell, t, cell, 0, cell - t]);
        c.fillPolygon([cell, cell, cell - t, cell, cell, cell - t]);
      } else {
        var dr = Math.max(5, Math.round(cell * 0.11));
        c.setColor('#FFFFFF');
        c.fillCircle(m, m, dr + Math.max(2, Math.round(dr / 3)));
        c.setColor('#000000');
        c.fillCircle(m, m, dr);
      }
    })
  }).deps([occupied, cell, color])
    .transition(CUT).enter({ opacity: 1, scale: 1 }).exit({ opacity: 0, scale: 1, duration: 0 });
}

// One piece. Texture shared per kind ('pc-wN'); a promotion changes the kind,
// so the same layer binds the queen's texture.
function pieceNode(env, G, id, p, sq, tr, top, anim) {
  var cell = G.cell, type = pieceType(p), white = isWhite(p), at = sqRect(G, sq);
  var o = {
    key: 'pc:' + id, x: at.x, y: at.y, w: cell, h: cell, z: top ? 11 : 10,
    fill: '#00000000', border: '#00000000',
    texture: 'pc-' + PIECE_LABELS[p],
    draw: counted('piece:' + PIECE_LABELS[p], function(c) {
      drawPiece(c, type, white, cell / 2, cell / 2, cell);
    })
  };
  if (_drag && _drag.lift && _drag.id === id) {
    o.x = _drag.fx - cell / 2; o.y = _drag.fy - cell / 2;
    o.scale = LIFT; o.z = 100; tr = CUT;
  }
  return env.ui.canvas(o).deps([type, white, cell])
    .transition(tr).enter({ opacity: 1, scale: 1 })
    .exit({ opacity: 0, scale: 1, duration: anim ? 200 : 0 });
}

function statusLine(s) {
  if (s.gameOver) return s.result;
  if (s.thinking) return 'AI thinking...';
  if (s.status === 'check') return (s.whiteTurn ? 'White' : 'Black') + ' is in check!';
  return (s.whiteTurn ? 'White' : 'Black') + ' to move';
}

function footerNode(env, G, s) {
  var W = G.W, h = G.H - G.infoY;
  var status = statusLine(s);
  var wc = s.whiteCaps && s.whiteCaps.length ? 'White took: ' + capturedText(s.whiteCaps) : '';
  var bc = s.blackCaps && s.blackCaps.length ? 'Black took: ' + capturedText(s.blackCaps) : '';
  var field = !s.gameOver && s.whiteTurn;
  var shown = (s.keyboardMode || s.inputBuf) ? s.inputBuf + '_' : 'e2e4 + Enter';
  var msg = s.message || '';
  // Grows with the screen: a fixed 9-char box was a stub on the 1084px
  // phone. Never wider than the content column.
  var fieldW = Math.min(W - PAD * 2, Math.max(Math.round(FONT.body * 9), uiSize(260, env)));
  var lw = uiLine(env, 2);
  return env.ui.canvas({
    key: 'footer', x: 0, y: G.infoY, w: W, h: h, z: 5,
    draw: counted('footer', function(c) {
      c.clear('#FFFFFF');
      c.setColor('#000000');
      var y = 0;
      c.setFont(FONT.body, 'bold');
      centerText(c, status, y, W);
      y += G.statusH;
      // Captured pieces (two reserved lines, drawn or not)
      c.setFont(FONT.small);
      if (wc) c.fillText(truncateText(c, wc, W - PAD * 2), PAD, y);
      if (bc) c.fillText(truncateText(c, bc, W - PAD * 2), PAD, y + FONT.small + 2);
      y += G.capsH;
      // Move input -- its own reserved row, so it is fully on screen at every
      // geometry whether or not anything has been typed yet.
      if (field) {
        c.setColor('#000000');
        c.setFont(FONT.small);
        c.fillText('Move:', PAD, y);
        var fieldY = y + FONT.small + 4;
        c.setLineWidth(lw);
        c.strokeRect(PAD, fieldY, fieldW, G.fieldH);
        c.setLineWidth(1);
        c.setFont(FONT.body);
        c.fillText(truncateText(c, shown, fieldW - GAP), PAD + GAP / 2, fieldY + (G.fieldH - FONT.body) / 2);
      }
      y += G.moveH;
      if (msg) {
        c.setFont(FONT.small);
        centerText(c, msg, y, W);
      }
    })
  }).deps([status, wc, bc, field, shown, msg, W, h, fieldW, lw, G.statusH, G.capsH, G.moveH])
    .transition(CUT).enter({ opacity: 1, scale: 1 });
}

function chessTree(env) {
  var s = env.state;
  _color = colorHost(env);
  var G = chessGeom(env);
  _G = G;
  _geo = { x: G.boardX, y: G.boardY, cell: G.cell };
  if (_drag && _drag.lift && !chessLayered(env)) _drag = null;   // cadence changed mid-drag
  var anim = layersAnimate(env);
  var ids = syncIds(env, s.board);
  var kids = [boardNode(env, G)], sq;
  var last = s.lastMove;
  if (last) {
    kids.push(markNode(env, G, 'last', last[0]));
    if (last[1] !== last[0]) kids.push(markNode(env, G, 'last', last[1]));
  }
  if (s.selected >= 0) kids.push(markNode(env, G, 'sel', s.selected));
  var checkSq = s.status === 'check' || s.status === 'checkmate' ? findKing(s.board, s.whiteTurn) : -1;
  if (checkSq >= 0) kids.push(markNode(env, G, 'chk', checkSq));
  var moved = last ? last[1] : -1;
  for (sq = 0; sq < 64; sq++) {
    var p = s.board[sq];
    if (p === EMPTY || !ids[sq]) continue;
    var tr = MOVE;
    if (_land && _land.id === ids[sq]) tr = _land.tr;
    kids.push(pieceNode(env, G, ids[sq], p, sq, tr, sq === moved, anim));
  }
  _land = null;
  var vms = s.selected >= 0 ? getValidMovesForSq(s, s.selected) : [];
  for (var i = 0; i < vms.length; i++) kids.push(targetNode(env, G, vms[i], s.board[vms[i]] !== EMPTY));
  kids.push(footerNode(env, G, s));
  return env.ui.zstack({ key: 'chess', x: 0, y: 0, w: G.W, h: G.H }, kids);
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
    _drag = null;
    _land = null;
    _landUntil = 0;
  },

  // Input lives here; layout() and render() never read it -- with one
  // deliberate exception, the AI. _stepAI is driven by env.timer ticks, not by
  // input events, so it keeps running from render or black would simply never
  // move. Taps resolve against the base's square zones: the layers carry no
  // hit id (a hit-less layer is transparent to input), and a piece still
  // sliding in is hit-tested where the board says it is, not mid-flight.
  onInput: function(events, env) {
    var self = this;
    return eachInputEvent(env, events, function(env, ev) {
      var kind = ev && ev.kind;
      if (kind === 'drag' || kind === 'dragend' || kind === 'swipe' || kind === 'cancel') {
        var dragged = self._handleDrag(env, ev);
        if (dragged !== null) return dragged;
      }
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
        _drag = null;
        if (st.inputBuf || st.selected >= 0) {
          st.inputBuf = '';
          st.selected = -1;
          st.message = '';
          return claimed();
        }
        return true;
      }
      if (_drag) return false;
      return self._handleInput(env, env.input);
    });
  },

  // Drag events. Returns a repaint answer, or null when the event is not a
  // piece drag (a swipe on the margin, say) and should fall through.
  _handleDrag: function(env, ev) {
    var s = env.state, dr = env.input.drag || {}, kind = ev.kind;
    if (kind === 'cancel') {
      if (!_drag) return null;
      if (!_drag.lift) { _drag = null; return false; }
      return this._drop(env, -1, -1);   // nowhere: springs back
    }
    // Hosts differ on the release: a 'dragend' event, or a 'drag' with ended.
    var ended = kind === 'dragend' || kind === 'swipe' || (kind === 'drag' && !!dr.ended);
    var x, y, sx, sy;
    if (kind === 'swipe') {
      var sw = env.input.swipe || {}, t = env.input.touch || {};
      sx = sw.startX != null ? sw.startX : t.downX; sy = sw.startY != null ? sw.startY : t.downY;
      x = sw.x != null ? sw.x : t.x; y = sw.y != null ? sw.y : t.y;
    } else {
      sx = dr.startX; sy = dr.startY; x = dr.x; y = dr.y;
    }
    if (!_drag) {
      if (s.gameOver || !s.whiteTurn || s.thinking) return null;
      var from = sqAt(sx, sy);
      if (from < 0 || !isWhite(s.board[from])) return null;
      var ids = _ids && _ids.b === s.board.join(',') ? _ids.ids : null;
      _drag = { from: from, id: ids ? ids[from] : null, fx: x, fy: y,
                lift: !ended && !!ids && chessLayered(env) };
      // Lifting a piece selects it: the legal-move marks show while it is up.
      s.selected = from;
      s.message = '';
      _validMoves = null;
      _validMovesFor = -1;
      if (ended) return this._drop(env, x, y);
      return _drag.lift;   // one layout: the piece lifted at the finger, the marks
    }
    _drag.fx = x; _drag.fy = y;
    if (ended) return this._drop(env, x, y);
    if (_drag.lift) ui.to(env, 'pc:' + _drag.id, { cx: x, cy: y, scale: LIFT, duration: 0 });
    return false;
  },

  // The finger let go over (x, y): play the move if it is legal, else put the
  // piece back (it stays selected, so tap-to-place still works from here).
  _drop: function(env, x, y) {
    var s = env.state, d = _drag;
    var to = sqAt(x, y);
    var mv = findLegal(s, d.from, to);
    if (mv) {
      s.message = '';
      this._applyPlayerMove(s, mv);
      s.selected = -1;
      s.inputBuf = '';
    } else {
      s.selected = d.from;
    }
    _drag = null;
    if (d.lift) {
      // The next layout declares the piece on its square; it travels there
      // from the finger. The AI waits for it to land.
      var tr = mv ? SNAP : SPRING_BACK;
      _land = { id: d.id, tr: tr };
      _landUntil = Date.now() + tr.duration;
      if (mv) env.timeout(tr.duration + 40);
    }
    return true;
  },

  layout: function(env) {
    if (!env.ui) return null;
    return chessTree(env);
  },

  // The base under the layers: the header (with its New game action) and the
  // square hit zones. Everything else is a layer.
  render: function(ctx, env) {
    var s = env.state;
    var W = env.w;
    ctx.clear('#FFFFFF');
    ctx.setColor('#000000');

    // Header — New Game lives as a header action (top-right)
    drawHeader(ctx, env, 'Chess', { action: { label: 'New game', id: 'newgame' } });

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

    var G = _G || chessGeom(env);
    for (var sq = 0; sq < 64; sq++) {
      env.hitZone(G.boardX + col(sq) * G.cell, G.boardY + row(sq) * G.cell, G.cell, G.cell, 'sq' + sq);
    }

    if (PAINT_LOG && _paints.length) {
      env.log('[chess] paints=' + _paints.length + ' ' + _paints.join(','));
    }
    _paints = [];

    // Keep the AI search ticking. This is the one thing render still drives:
    // it advances on timer ticks, which produce no input events. Not while the
    // player's piece is still landing: the timeout _drop armed renders again
    // and the search starts then.
    if (!s.gameOver && !s.whiteTurn && Date.now() >= _landUntil) {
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
      _drag = null;
      _land = null;
      _landUntil = 0;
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
      // This runs in render, after layout() declared the frame: ask for one
      // more so the move is declared (it used to stay on 'AI thinking...'
      // with the old board until the next input).
      env.timeout(1);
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

    // Carry the pieces' identities through the move (see "Piece identity").
    if (_ids && _ids.b === board.join(',')) {
      _ids = { b: newBoard.join(','), ids: trackIds(_ids.ids, board, mv, isWhiteTurn) };
    } else {
      _ids = null;
    }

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
    _drag = null;
    _land = null;
    _geo = null;
    _G = null;
    if (typeof uiDropScope === 'function') uiDropScope(env);
    _validMoves = null;
    _validMovesFor = -1;
    _boardKey = '';
    _aiSearch = null;
  }
};
