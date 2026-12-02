// Paper Lantern -- a bedtime story book.
//
// Eight pages of a short story, every picture drawn from shapes (no image
// assets). The reader carries a lantern: drag it over the picture and the
// dark page warms up where the light falls, showing things that hide in the
// night -- fireflies, a fox in the grass, writing in the stars.
//
// How it is put together (and what each host gets):
//   page        env.layer('lp:<n>', band, version, fn) -- the picture and its
//               text are drawn once and replayed; on VSYNC both neighbours are
//               prefetched, and pageSwipeInput({layerKey}) slides the cached
//               neighbour in with no JS render under the finger.
//   characters  layout() cards (Mira, the fox, the owl). They are left out of
//               the tree while a page is sliding and enter from the side of
//               travel once it settles (spring on VSYNC, one cut on INK).
//   lantern     appGl hosts: one GL surface bound to a layer card over the
//               picture. The fragment shader is the mask: night tones outside
//               the pool, clear paper with grain and a warm rim inside, and the
//               page's hidden strokes and fireflies (baked into the program as
//               segment/disc SDFs) only where the light falls. VSYNC repeats
//               the batch so fireflies flicker with no JS; INK compiles a 1-bit
//               program (diagonal hatch for night, Bayer-dithered pool edge)
//               and commits once per finger lift.
//               Everywhere else (Kindle, the host runner, GL off): the same
//               hidden data is clipped to the pool on the CPU, night is a
//               translucent even-odd ring (LCD) or a hatch (e-ink).
//   handle      a small lantern card at the centre of the pool; a VSYNC drag
//               moves it with ui.to() and re-commits the GL uniforms only.

var TITLE = 'Paper Lantern';
var CUT = { duration: 0, ease: 'linear', enterScale: 1, exitScale: 1 };
var CHAR_IN = { duration: 560, ease: 'spring', enterScale: 1, exitScale: 1 };
var LAMP_IN = { duration: 260, ease: 'ease', enterScale: 1, exitScale: 1 };
var HATCH = 7;          // e-ink night: one diagonal line every HATCH px

// ---- story -------------------------------------------------------------------

// chars: fx = centre x, fy = feet y (fractions of the picture), sz = height in
// K units (K = min(picture w, h) / 100), flip = faces left.
var PAGES = [
  { title: TITLE,
    text: 'A bedtime story. Drag the lantern over the picture to see what hides in the dark. Swipe the words to turn the page.',
    scene: sceneCover,
    chars: [{ id: 'mira', fx: 0.27, fy: 0.9, sz: 46 }] },
  { text: 'When the house went quiet, Mira lit her paper lantern and tiptoed out into the garden.',
    scene: sceneGarden,
    chars: [{ id: 'mira', fx: 0.66, fy: 0.93, sz: 36 }] },
  { text: 'The path curled past the old oak, where a sleepy owl kept watch over the roots.',
    scene: sceneOak,
    chars: [{ id: 'owl', fx: 0.71, fy: 0.37, sz: 15 },
            { id: 'mira', fx: 0.24, fy: 0.94, sz: 34 }] },
  { text: 'In the tall grass something rustled. Two bright eyes blinked. "You found me," whispered the fox.',
    scene: sceneGrass,
    chars: [{ id: 'mira', fx: 0.22, fy: 0.94, sz: 34 }] },
  { text: 'Together they hopped across the stepping stones, while silver fish dreamed in the brook.',
    scene: sceneBrook,
    chars: [{ id: 'mira', fx: 0.36, fy: 0.75, sz: 30 },
            { id: 'fox', fx: 0.64, fy: 0.69, sz: 14 }] },
  { text: 'On top of the hill the stars spelled out secrets that only a lantern could read.',
    scene: sceneHill,
    chars: [{ id: 'mira', fx: 0.43, fy: 0.67, sz: 26 },
            { id: 'fox', fx: 0.59, fy: 0.665, sz: 12 }] },
  { text: 'The fox showed Mira its den, soft with moss and thistledown, where three small cubs were yawning.',
    scene: sceneDen,
    chars: [{ id: 'mira', fx: 0.22, fy: 0.94, sz: 34 },
            { id: 'fox', fx: 0.45, fy: 0.9, sz: 14 }] },
  { text: 'Then Mira walked home, the lantern swinging low, and the whole garden whispered goodnight.',
    scene: sceneHome,
    chars: [{ id: 'mira', fx: 0.7, fy: 0.93, sz: 32, flip: true },
            { id: 'fox', fx: 0.9, fy: 0.9, sz: 12, flip: true }] }
];

var CHAR_ASPECT = { mira: 0.62, fox: 1.5, owl: 0.8 };

// ---- small helpers -----------------------------------------------------------

function clamp(v, a, b) { return v < a ? a : v > b ? b : v; }

function rng(seed) {
  var s = seed | 0 || 1;
  return function() { s = (s * 1103515245 + 12345) & 0x7fffffff; return s / 0x7fffffff; };
}

function ink(env) { return isEinkSlow(env); }

function palette(e) {
  return e ? {
    ink: true, bg: '#FFFFFF', paper: '#FFFFFF', sky: '#FFFFFF', far: '#E2E2E2', near: '#FFFFFF',
    dark: '#000000', line: '#000000', water: '#FFFFFF', moon: '#000000', house: '#FFFFFF',
    roof: '#000000', warm: '#FFFFFF', text: '#000000', path: '#FFFFFF', stone: '#FFFFFF'
  } : {
    ink: false, bg: '#F4EBD6', paper: '#F4EBD6', sky: '#E3E2D4', far: '#C3CBB0', near: '#A3B48C',
    dark: '#3D4A3B', line: '#3B3127', water: '#A9C4C6', moon: '#FFF3C4', house: '#D9BB93',
    roof: '#8A5A44', warm: '#F2B84B', text: '#2A2118', path: '#D8C79F', stone: '#B9B2A2'
  };
}

// Fill a polygon; on e-ink, outline it too (white shapes vanish otherwise).
function poly(c, pts, fill, P, lw) {
  c.setColor(fill);
  c.fillPolygon(pts);
  if (P.ink && lw !== 0) {
    c.setColor('#000000');
    c.setLineWidth(lw || 2);
    c.strokePolyline(pts, true);
    c.setLineWidth(1);
  }
}

function disc(c, x, y, r, fill, P, lw) {
  c.setColor(fill);
  c.fillCircle(x, y, r);
  if (P.ink && lw !== 0) {
    c.setColor('#000000');
    c.setLineWidth(lw || 2);
    c.drawCircle(x, y, r);
    c.setLineWidth(1);
  }
}

function oval(c, x, y, rx, ry, fill, P, lw) {
  c.setColor(fill);
  c.beginPath(); c.ellipse(x, y, rx, ry, 0, 0, Math.PI * 2, false); c.fill();
  if (P.ink && lw !== 0) {
    c.setColor('#000000'); c.setLineWidth(lw || 2);
    c.beginPath(); c.ellipse(x, y, rx, ry, 0, 0, Math.PI * 2, false); c.stroke();
    c.setLineWidth(1);
  }
}

function line(c, x1, y1, x2, y2, col, lw) {
  c.setColor(col); c.setLineWidth(Math.max(1, Math.round(lw)));
  c.drawLine(Math.round(x1), Math.round(y1), Math.round(x2), Math.round(y2));
  c.setLineWidth(1);
}

// ---- scene kit (picture-local: A = {x, y, w, h, k}) --------------------------

function X(A, f) { return A.x + f * A.w; }
function Y(A, f) { return A.y + f * A.h; }

function sky(c, A, P) {
  c.setColor(P.sky); c.fillRect(A.x, A.y, A.w, A.h);
  if (!P.ink) {
    // Paper grain: a few hundred specks, seeded, so the page replays the same.
    var R = rng(7);
    c.setColor('#CDBF9C');
    for (var i = 0; i < 260; i++)
      c.fillRect(Math.round(A.x + R() * A.w), Math.round(A.y + R() * A.h), 2, 1);
  }
}

function hill(c, A, base, amp, freq, phase, fill, P) {
  var pts = [A.x - 4, A.y + A.h + 4];
  for (var i = 0; i <= 36; i++) {
    var t = i / 36;
    pts.push(A.x + t * A.w, A.y + A.h * (base - amp * Math.sin(t * Math.PI * freq + phase)));
  }
  pts.push(A.x + A.w + 4, A.y + A.h + 4);
  poly(c, pts, fill, P);
}

function moon(c, A, fx, fy, r, P) {
  var x = X(A, fx), y = Y(A, fy);
  if (P.ink) {
    c.setColor('#000000'); c.fillCircle(x, y, r);
    c.setColor('#FFFFFF'); c.fillCircle(x + r * 0.42, y - r * 0.18, r * 0.86);
  } else {
    c.setColor(P.moon); c.fillCircle(x, y, r);
    c.setColor(P.sky); c.fillCircle(x + r * 0.42, y - r * 0.18, r * 0.86);
  }
}

function stars(c, A, n, seed, maxFy, P) {
  var R = rng(seed);
  c.setColor(P.ink ? '#000000' : '#8C8466');
  for (var i = 0; i < n; i++) {
    var x = Math.round(A.x + (0.04 + R() * 0.92) * A.w), y = Math.round(A.y + (0.04 + R() * (maxFy - 0.04)) * A.h);
    var s = Math.max(2, Math.round(A.k * (0.5 + R() * 0.9)));
    c.fillRect(x - s, y - 1, s * 2 + 1, 2);
    c.fillRect(x - 1, y - s, 2, s * 2 + 1);
  }
}

function house(c, A, fx, gy, s, P, lit) {
  var x = X(A, fx), g = Y(A, gy), w = s * 1.1, h = s * 0.72;
  poly(c, [x - w / 2, g, x - w / 2, g - h, x + w / 2, g - h, x + w / 2, g], P.house, P);
  poly(c, [x - w / 2 - s * 0.1, g - h, x, g - h - s * 0.55, x + w / 2 + s * 0.1, g - h], P.roof, P);
  // chimney
  poly(c, [x + w * 0.22, g - h - s * 0.28, x + w * 0.22, g - h - s * 0.5, x + w * 0.34, g - h - s * 0.5,
           x + w * 0.34, g - h - s * 0.16], P.roof, P);
  // window and door
  var ww = s * 0.26;
  c.setColor(lit ? (P.ink ? '#FFFFFF' : '#F6CF6A') : P.dark);
  c.fillRect(Math.round(x - w * 0.36), Math.round(g - h * 0.78), Math.round(ww), Math.round(ww));
  if (P.ink) {
    c.setColor('#000000'); c.setLineWidth(2);
    c.strokeRect(Math.round(x - w * 0.36), Math.round(g - h * 0.78), Math.round(ww), Math.round(ww));
    c.setLineWidth(1);
    if (lit) {
      // a lit window on paper: radiating strokes
      var wx = x - w * 0.36 + ww / 2, wy = g - h * 0.78 + ww / 2;
      for (var r = 0; r < 8; r++) {
        var a = r * Math.PI / 4;
        line(c, wx + Math.cos(a) * ww * 0.75, wy + Math.sin(a) * ww * 0.75,
             wx + Math.cos(a) * ww * 1.05, wy + Math.sin(a) * ww * 1.05, '#000000', 2);
      }
    }
  }
  c.setColor(P.ink ? '#000000' : P.roof);
  c.fillRect(Math.round(x + w * 0.1), Math.round(g - h * 0.62), Math.round(s * 0.22), Math.round(h * 0.62));
}

function oak(c, A, fx, gy, s, P) {
  var x = X(A, fx), g = Y(A, gy);
  poly(c, [x - s * 0.14, g, x - s * 0.08, g - s * 0.7, x + s * 0.08, g - s * 0.7, x + s * 0.16, g,
           x + s * 0.3, g + s * 0.03, x - s * 0.3, g + s * 0.03], P.dark, P, 0);
  var blobs = [[0, -0.95, 0.42], [-0.32, -0.8, 0.3], [0.33, -0.82, 0.32], [-0.18, -1.2, 0.3],
               [0.2, -1.18, 0.3], [0.48, -1.02, 0.22], [-0.48, -1.0, 0.22]];
  c.setColor(P.dark);
  for (var i = 0; i < blobs.length; i++)
    c.fillCircle(x + blobs[i][0] * s, g + blobs[i][1] * s, blobs[i][2] * s);
}

function bush(c, A, fx, gy, s, P) {
  var x = X(A, fx), g = Y(A, gy);
  c.setColor(P.dark);
  c.fillCircle(x - s * 0.3, g - s * 0.22, s * 0.3);
  c.fillCircle(x + s * 0.05, g - s * 0.36, s * 0.38);
  c.fillCircle(x + s * 0.4, g - s * 0.2, s * 0.28);
  c.fillRect(Math.round(x - s * 0.58), Math.round(g - s * 0.22), Math.round(s * 1.24), Math.round(s * 0.22));
}

function fence(c, A, fx1, fx2, gy, hpx, P) {
  var x1 = X(A, fx1), x2 = X(A, fx2), g = Y(A, gy), lw = Math.max(3, A.k * 0.8);
  var col = P.ink ? '#000000' : '#6E5A44';
  line(c, x1, g - hpx * 0.75, x2, g - hpx * 0.75, col, lw);
  line(c, x1, g - hpx * 0.35, x2, g - hpx * 0.35, col, lw);
  var n = Math.max(3, Math.round((x2 - x1) / (A.k * 9)));
  for (var i = 0; i <= n; i++) {
    var px = x1 + (x2 - x1) * i / n;
    poly(c, [px - lw, g, px - lw, g - hpx + lw, px, g - hpx, px + lw, g - hpx + lw, px + lw, g], col, P, 0);
  }
}

function grass(c, A, fx1, fx2, gy, hpx, n, seed, P) {
  var R = rng(seed), g = Y(A, gy);
  c.setColor(P.dark);
  for (var i = 0; i < n; i++) {
    var x = X(A, fx1 + (fx2 - fx1) * R()), h = hpx * (0.55 + R() * 0.45), lean = (R() - 0.5) * hpx * 0.5;
    var bw = Math.max(2, A.k * (0.5 + R() * 0.7));
    c.fillPolygon([x - bw, g + 2, x + lean, g - h, x + bw, g + 2]);
  }
}

// ---- scenes ------------------------------------------------------------------

function sceneCover(c, A, P) {
  sky(c, A, P);
  stars(c, A, 26, 11, 0.55, P);
  moon(c, A, 0.78, 0.2, A.k * 9, P);
  hill(c, A, 0.74, 0.06, 1.6, 0.4, P.far, P);
  hill(c, A, 0.86, 0.05, 2.4, 1.9, P.near, P);
  bush(c, A, 0.14, 0.86, A.k * 14, P);
  bush(c, A, 0.86, 0.87, A.k * 11, P);
}

function sceneGarden(c, A, P) {
  sky(c, A, P);
  stars(c, A, 14, 21, 0.4, P);
  moon(c, A, 0.84, 0.16, A.k * 7, P);
  hill(c, A, 0.8, 0.03, 1.2, 0.2, P.near, P);
  house(c, A, 0.24, 0.8, A.k * 34, P, false);
  fence(c, A, 0.46, 0.98, 0.8, A.k * 12, P);
  bush(c, A, 0.5, 0.83, A.k * 10, P);
}

function sceneOak(c, A, P) {
  sky(c, A, P);
  stars(c, A, 12, 31, 0.3, P);
  moon(c, A, 0.14, 0.14, A.k * 6, P);
  hill(c, A, 0.78, 0.03, 1.4, 1.0, P.near, P);
  // the path curling away behind the oak
  var pts = [X(A, 0.02), Y(A, 1.02), X(A, 0.4), Y(A, 1.02), X(A, 0.52), Y(A, 0.86), X(A, 0.64), Y(A, 0.8),
             X(A, 0.58), Y(A, 0.79), X(A, 0.42), Y(A, 0.85), X(A, 0.24), Y(A, 0.94)];
  poly(c, pts, P.path, P);
  oak(c, A, 0.68, 0.79, A.k * 46, P);
}

function sceneGrass(c, A, P) {
  sky(c, A, P);
  stars(c, A, 18, 41, 0.45, P);
  moon(c, A, 0.8, 0.18, A.k * 6, P);
  hill(c, A, 0.72, 0.05, 1.1, 2.2, P.far, P);
  hill(c, A, 0.84, 0.03, 2.0, 0.7, P.near, P);
  grass(c, A, 0.42, 1.0, 0.86, A.k * 26, 70, 5, P);
  grass(c, A, 0.0, 0.14, 0.9, A.k * 16, 14, 9, P);
}

function sceneBrook(c, A, P) {
  sky(c, A, P);
  stars(c, A, 12, 51, 0.32, P);
  moon(c, A, 0.2, 0.15, A.k * 6, P);
  hill(c, A, 0.6, 0.03, 1.3, 0.3, P.far, P);
  c.setColor(P.near); c.fillRect(A.x, Math.round(Y(A, 0.6)), A.w, Math.round(A.h * 0.41));
  // the brook: a band across the meadow, ripples drawn as short strokes
  var top = 0.68, bot = 0.86, pts = [], i, t;
  for (i = 0; i <= 24; i++) { t = i / 24; pts.push(X(A, t), Y(A, top + 0.02 * Math.sin(t * 7))); }
  for (i = 24; i >= 0; i--) { t = i / 24; pts.push(X(A, t), Y(A, bot + 0.02 * Math.sin(t * 5 + 1))); }
  poly(c, pts, P.water, P);
  var R = rng(77), col = P.ink ? '#000000' : '#6F95A0';
  for (i = 0; i < 18; i++) {
    var rx = X(A, 0.03 + R() * 0.94), ry = Y(A, top + 0.04 + R() * (bot - top - 0.07));
    line(c, rx, ry, rx + A.k * (3 + R() * 4), ry, col, 2);
  }
  var stones = [[0.12, 0.79], [0.36, 0.765], [0.62, 0.745], [0.86, 0.73]];
  for (i = 0; i < stones.length; i++)
    oval(c, X(A, stones[i][0]), Y(A, stones[i][1]), A.k * 7, A.k * 2.6, P.stone, P);
  grass(c, A, 0.0, 1.0, 0.98, A.k * 9, 40, 13, P);
}

function sceneHill(c, A, P) {
  sky(c, A, P);
  stars(c, A, 40, 61, 0.55, P);
  moon(c, A, 0.86, 0.12, A.k * 5, P);
  // one round hill, Mira and the fox stand on its crown
  var pts = [A.x - 4, A.y + A.h + 4];
  for (var i = 0; i <= 36; i++) {
    var t = i / 36, d = (t - 0.5) / 0.55;
    pts.push(A.x + t * A.w, A.y + A.h * (0.66 + 0.4 * d * d));
  }
  pts.push(A.x + A.w + 4, A.y + A.h + 4);
  poly(c, pts, P.near, P);
  grass(c, A, 0.0, 1.0, 1.0, A.k * 8, 30, 17, P);
}

function sceneDen(c, A, P) {
  sky(c, A, P);
  stars(c, A, 16, 71, 0.35, P);
  moon(c, A, 0.12, 0.14, A.k * 6, P);
  hill(c, A, 0.84, 0.02, 1.0, 0.0, P.near, P);
  // the hillside rising on the right, the den mouth dug into it
  var pts = [X(A, 0.42), Y(A, 1.02)], i, t;
  for (i = 0; i <= 20; i++) { t = i / 20; pts.push(X(A, 0.42 + 0.6 * t), Y(A, 0.86 - 0.5 * Math.sin(t * Math.PI * 0.62))); }
  pts.push(X(A, 1.02), Y(A, 1.02));
  poly(c, pts, P.far, P);
  var dx = X(A, 0.72), dy = Y(A, 0.75), rw = A.k * 13, rh = A.k * 10;
  // On paper the den is a white arch with a heavy rim, so the cubs' eyes
  // (black on e-ink) still show inside it when the lantern finds them.
  c.setColor(P.ink ? '#FFFFFF' : '#2B2620');
  c.beginPath(); c.ellipse(dx, dy, rw, rh, 0, Math.PI, Math.PI * 2, false);
  c.lineTo(dx + rw, dy + rh * 0.45); c.lineTo(dx - rw, dy + rh * 0.45); c.closePath(); c.fill();
  if (P.ink) {
    c.setColor('#000000'); c.setLineWidth(Math.max(3, Math.round(A.k * 0.9)));
    c.beginPath(); c.ellipse(dx, dy, rw, rh, 0, Math.PI, Math.PI * 2, false); c.stroke();
    c.setLineWidth(1);
  }
  bush(c, A, 0.94, 0.62, A.k * 8, P);
  grass(c, A, 0.0, 0.4, 0.96, A.k * 10, 18, 23, P);
}

function sceneHome(c, A, P) {
  sky(c, A, P);
  stars(c, A, 16, 81, 0.36, P);
  moon(c, A, 0.5, 0.12, A.k * 6, P);
  hill(c, A, 0.8, 0.02, 1.2, 0.5, P.near, P);
  var pts = [X(A, 0.3), Y(A, 0.8), X(A, 0.4), Y(A, 0.8), X(A, 0.8), Y(A, 1.02), X(A, 0.5), Y(A, 1.02)];
  poly(c, pts, P.path, P);
  house(c, A, 0.32, 0.8, A.k * 38, P, true);
  bush(c, A, 0.08, 0.83, A.k * 9, P);
  fence(c, A, 0.6, 0.99, 0.8, A.k * 10, P);
}

// ---- characters (card-local, w x h) ------------------------------------------

function drawChar(c, id, w, h, P, flip) {
  var fx = function(f) { return flip ? w - f * w : f * w; };
  var fy = function(f) { return f * h; };
  if (id === 'mira') drawMira(c, w, h, P, fx, fy);
  else if (id === 'fox') drawFox(c, w, h, P, fx, fy);
  else drawOwl(c, w, h, P, fx, fy);
}

function drawMira(c, w, h, P, fx, fy) {
  var dark = P.ink ? '#000000' : '#2F3346', dress = P.ink ? '#000000' : '#56679A';
  var lw = Math.max(2, h * 0.014);
  // lantern on its pole
  line(c, fx(0.6), fy(0.43), fx(0.9), fy(0.06), P.ink ? '#000000' : '#6E5A44', lw);
  line(c, fx(0.9), fy(0.06), fx(0.9), fy(0.11), dark, Math.max(1, lw * 0.6));
  var lx = fx(0.9), ly = fy(0.17), rx = w * 0.085, ry = h * 0.06;
  if (!P.ink) { c.setAlpha(0.28); c.setColor(P.warm); c.fillCircle(lx, ly, ry * 1.9); c.setAlpha(1); }
  oval(c, lx, ly, rx, ry, P.ink ? '#FFFFFF' : P.warm, P, 2);
  c.setColor(P.ink ? '#000000' : '#B5741F');
  c.fillRect(Math.round(lx - rx * 0.6), Math.round(ly - ry - 2), Math.round(rx * 1.2), 3);
  c.fillRect(Math.round(lx - rx * 0.6), Math.round(ly + ry - 1), Math.round(rx * 1.2), 3);
  line(c, lx, ly - ry, lx, ly + ry, P.ink ? '#000000' : '#C98A2E', 1);
  // body
  c.setColor(dark);
  c.fillCircle(fx(0.42), fy(0.15), h * 0.075);
  c.fillCircle(fx(0.33), fy(0.1), h * 0.042);
  poly(c, [fx(0.36), fy(0.24), fx(0.5), fy(0.24), fx(0.7), fy(0.72), fx(0.14), fy(0.72)], dress, P, 0);
  line(c, fx(0.47), fy(0.28), fx(0.6), fy(0.43), dark, lw * 1.6);
  c.setColor(dark);
  var lg = Math.max(2, Math.round(w * 0.07));
  c.fillRect(Math.round(Math.min(fx(0.3), fx(0.37))), Math.round(fy(0.72)), lg, Math.round(h * 0.24));
  c.fillRect(Math.round(Math.min(fx(0.46), fx(0.53))), Math.round(fy(0.72)), lg, Math.round(h * 0.24));
  // scarf: a light stripe so the silhouette reads as a person
  c.setColor(P.ink ? '#FFFFFF' : '#C9573E');
  c.fillPolygon([fx(0.36), fy(0.25), fx(0.5), fy(0.25), fx(0.49), fy(0.29), fx(0.37), fy(0.29)]);
}

function drawFox(c, w, h, P, fx, fy) {
  var fur = P.ink ? '#000000' : '#C0622F', tip = P.ink ? '#FFFFFF' : '#F4EBD6';
  var legs = P.ink ? '#000000' : '#3A2418';
  // tail, sweeping up behind
  c.setColor(fur);
  c.fillPolygon([fx(0.3), fy(0.5), fx(0.12), fy(0.38), fx(0.02), fy(0.18), fx(0.1), fy(0.2),
                 fx(0.22), fy(0.36), fx(0.34), fy(0.66)]);
  poly(c, [fx(0.02), fy(0.18), fx(0.1), fy(0.2), fx(0.09), fy(0.3), fx(0.0), fy(0.26)], tip, P, 2);
  // legs
  c.setColor(legs);
  var lg = Math.max(2, Math.round(w * 0.035)), xs = [0.32, 0.4, 0.54, 0.6];
  for (var i = 0; i < xs.length; i++)
    c.fillRect(Math.round(Math.min(fx(xs[i]), fx(xs[i] + 0.035))), Math.round(fy(0.66)), lg, Math.round(h * 0.32));
  // body and head
  c.setColor(fur);
  c.beginPath(); c.ellipse(fx(0.46), fy(0.56), w * 0.21, h * 0.19, 0, 0, Math.PI * 2, false); c.fill();
  c.fillCircle(fx(0.7), fy(0.38), h * 0.16);
  c.fillPolygon([fx(0.74), fy(0.3), fx(0.97), fy(0.45), fx(0.74), fy(0.52)]);
  c.fillPolygon([fx(0.6), fy(0.3), fx(0.63), fy(0.04), fx(0.71), fy(0.25)]);
  c.fillPolygon([fx(0.71), fy(0.25), fx(0.8), fy(0.05), fx(0.82), fy(0.3)]);
  // chest and eye
  c.setColor(tip);
  c.fillPolygon([fx(0.66), fy(0.5), fx(0.78), fy(0.5), fx(0.68), fy(0.66)]);
  c.fillCircle(fx(0.76), fy(0.36), Math.max(1.5, h * 0.035));
  c.setColor(P.ink ? '#000000' : '#1B120C');
  c.fillCircle(fx(0.97), fy(0.45), Math.max(1.5, h * 0.03));
}

function drawOwl(c, w, h, P, fx, fy) {
  var body = P.ink ? '#000000' : '#7A6450', eye = P.ink ? '#FFFFFF' : '#F4EBD6';
  line(c, fx(0.0), fy(0.97), fx(1.0), fy(0.94), P.ink ? '#000000' : '#3D4A3B', Math.max(3, h * 0.05));
  c.setColor(body);
  c.beginPath(); c.ellipse(fx(0.5), fy(0.58), w * 0.36, h * 0.37, 0, 0, Math.PI * 2, false); c.fill();
  c.fillPolygon([fx(0.18), fy(0.36), fx(0.2), fy(0.06), fx(0.38), fy(0.26)]);
  c.fillPolygon([fx(0.82), fy(0.36), fx(0.8), fy(0.06), fx(0.62), fy(0.26)]);
  // sleepy eyes: one shut
  c.setColor(eye);
  c.fillCircle(fx(0.36), fy(0.4), h * 0.11);
  c.fillCircle(fx(0.64), fy(0.4), h * 0.11);
  c.setColor(P.ink ? '#000000' : '#1B120C');
  c.fillCircle(fx(0.36), fy(0.4), h * 0.05);
  c.fillRect(Math.round(Math.min(fx(0.56), fx(0.72))), Math.round(fy(0.39)), Math.round(w * 0.16), Math.max(2, Math.round(h * 0.03)));
  c.setColor(P.ink ? '#FFFFFF' : '#D9A441');
  c.fillPolygon([fx(0.46), fy(0.5), fx(0.54), fy(0.5), fx(0.5), fy(0.6)]);
}

// The grab handle at the centre of the pool.
function drawLamp(c, w, h, P) {
  var cx = w / 2, lw = Math.max(2, Math.round(w * 0.06));
  line(c, cx, 0, cx, h * 0.16, '#000000', lw);
  var ry = h * 0.32, rx = w * 0.36, cy = h * 0.52;
  oval(c, cx, cy, rx, ry, P.ink ? '#FFFFFF' : '#F6C35A', P, lw);
  if (!P.ink) { c.setColor('#7A4A12'); c.setLineWidth(lw);
    c.beginPath(); c.ellipse(cx, cy, rx, ry, 0, 0, Math.PI * 2, false); c.stroke(); c.setLineWidth(1); }
  c.setColor(P.ink ? '#000000' : '#7A4A12');
  c.fillRect(Math.round(cx - rx * 0.7), Math.round(cy - ry - lw), Math.round(rx * 1.4), lw * 2);
  c.fillRect(Math.round(cx - rx * 0.7), Math.round(cy + ry - lw), Math.round(rx * 1.4), lw * 2);
  line(c, cx - rx * 0.45, cy - ry * 0.8, cx - rx * 0.45, cy + ry * 0.8, P.ink ? '#000000' : '#C98A2E', Math.max(1, lw / 2));
  line(c, cx + rx * 0.45, cy - ry * 0.8, cx + rx * 0.45, cy + ry * 0.8, P.ink ? '#000000' : '#C98A2E', Math.max(1, lw / 2));
}

// ---- hidden details ----------------------------------------------------------
// One data model, two renderers: segments [x1,y1,x2,y2] and discs [x,y,r,phase]
// in picture pixels. The CPU path clips them to the pool; the GL path bakes them
// into the fragment shader as SDFs.

var GLYPHS = {
  A: [[0, 1, 0.32, 0, 0.64, 1], [0.13, 0.62, 0.51, 0.62]],
  D: [[0, 0, 0, 1, 0.4, 1, 0.6, 0.75, 0.6, 0.25, 0.4, 0, 0, 0]],
  E: [[0.6, 0, 0, 0, 0, 1, 0.6, 1], [0, 0.5, 0.45, 0.5]],
  F: [[0, 1, 0, 0, 0.6, 0], [0, 0.5, 0.45, 0.5]],
  G: [[0.6, 0.15, 0.5, 0, 0.1, 0, 0, 0.15, 0, 0.85, 0.1, 1, 0.5, 1, 0.6, 0.85, 0.6, 0.55, 0.35, 0.55]],
  H: [[0, 0, 0, 1], [0.6, 0, 0.6, 1], [0, 0.5, 0.6, 0.5]],
  I: [[0.1, 0, 0.5, 0], [0.3, 0, 0.3, 1], [0.1, 1, 0.5, 1]],
  K: [[0, 0, 0, 1], [0.6, 0, 0, 0.58], [0.2, 0.42, 0.6, 1]],
  L: [[0, 0, 0, 1, 0.55, 1]],
  M: [[0, 1, 0, 0, 0.35, 0.55, 0.7, 0, 0.7, 1]],
  N: [[0, 1, 0, 0, 0.6, 1, 0.6, 0]],
  O: [[0.1, 0, 0.5, 0, 0.6, 0.15, 0.6, 0.85, 0.5, 1, 0.1, 1, 0, 0.85, 0, 0.15, 0.1, 0]],
  R: [[0, 1, 0, 0, 0.45, 0, 0.6, 0.15, 0.6, 0.35, 0.45, 0.5, 0, 0.5], [0.25, 0.5, 0.6, 1]],
  T: [[0, 0, 0.64, 0], [0.32, 0, 0.32, 1]],
  W: [[0, 0, 0.15, 1, 0.35, 0.4, 0.55, 1, 0.7, 0]]
};

function polyline(out, pts, closed) {
  for (var i = 0; i + 3 < pts.length; i += 2) out.push([pts[i], pts[i + 1], pts[i + 2], pts[i + 3]]);
  if (closed && pts.length >= 6) out.push([pts[pts.length - 2], pts[pts.length - 1], pts[0], pts[1]]);
}

function word(out, text, x, y, hpx) {
  for (var i = 0; i < text.length; i++) {
    var g = GLYPHS[text[i]];
    if (g) for (var s = 0; s < g.length; s++) {
      var pts = [];
      for (var j = 0; j < g[s].length; j += 2) pts.push(x + g[s][j] * hpx, y + g[s][j + 1] * hpx);
      polyline(out, pts, false);
    }
    x += hpx * (text[i] === ' ' ? 0.6 : (text[i] === 'M' || text[i] === 'W' ? 0.98 : 0.86));
  }
}

function wordWidth(text, hpx) {
  var w = 0;
  for (var i = 0; i < text.length; i++) w += hpx * (text[i] === ' ' ? 0.6 : (text[i] === 'M' || text[i] === 'W' ? 0.98 : 0.86));
  return w - hpx * 0.2;
}

function fireflies(dots, n, seed, fx1, fy1, fx2, fy2, pw, ph, k) {
  var R = rng(seed);
  for (var i = 0; i < n; i++)
    dots.push([(fx1 + R() * (fx2 - fx1)) * pw, (fy1 + R() * (fy2 - fy1)) * ph, k * (0.9 + R() * 0.6), R() * 6.28]);
}

function ovalPts(cx, cy, rx, ry, n) {
  var pts = [];
  for (var i = 0; i < n; i++) { var a = i / n * Math.PI * 2; pts.push(cx + Math.cos(a) * rx, cy + Math.sin(a) * ry); }
  return pts;
}

var _hiddenMemo = {};
function hiddenFor(p, pw, ph) {
  var key = p + ':' + pw + 'x' + ph;
  if (_hiddenMemo[key]) return _hiddenMemo[key];
  var k = Math.min(pw, ph) / 100, segs = [], dots = [], hpx, ww, x, y;
  if (p === 0) {
    fireflies(dots, 7, 101, 0.1, 0.35, 0.9, 0.8, pw, ph, k);
    hpx = k * 7; word(segs, 'LOOK', pw * 0.66 - wordWidth('LOOK', hpx) / 2, ph * 0.56, hpx);
  } else if (p === 1) {
    fireflies(dots, 6, 202, 0.42, 0.5, 0.95, 0.75, pw, ph, k);
    hpx = k * 5.5; ww = wordWidth('FOLLOW', hpx);
    word(segs, 'FOLLOW', pw * 0.73 - ww / 2, ph * 0.8 - k * 12 * 0.75 + (k * 12 * 0.4 - hpx) / 2, hpx);
  } else if (p === 2) {
    // a tiny door in the roots of the oak
    x = pw * 0.55; y = ph * 0.8; var dw = k * 4.5, dh = k * 9;
    polyline(segs, [x - dw, y, x - dw, y - dh * 0.6, x - dw * 0.7, y - dh * 0.88, x, y - dh,
                    x + dw * 0.7, y - dh * 0.88, x + dw, y - dh * 0.6, x + dw, y], false);
    segs.push([x, y - dh, x, y]);
    dots.push([x + dw * 0.55, y - dh * 0.45, k * 0.9, 0]);
    fireflies(dots, 4, 303, 0.4, 0.25, 0.95, 0.7, pw, ph, k);
  } else if (p === 3) {
    // the fox, hiding in the grass: ears, the long face, two bright eyes
    x = pw * 0.7; y = ph * 0.64; var s = k * 9;
    polyline(segs, [x - s, y - s * 0.2, x - s * 0.8, y - s * 1.3, x - s * 0.3, y - s * 0.6], false);
    polyline(segs, [x + s, y - s * 0.2, x + s * 0.8, y - s * 1.3, x + s * 0.3, y - s * 0.6], false);
    polyline(segs, [x - s * 0.3, y - s * 0.6, x + s * 0.3, y - s * 0.6], false);
    polyline(segs, [x - s, y - s * 0.2, x - s * 0.55, y + s * 0.45, x, y + s * 0.95,
                    x + s * 0.55, y + s * 0.45, x + s, y - s * 0.2], false);
    dots.push([x - s * 0.38, y, k * 1.5, 0]);
    dots.push([x + s * 0.38, y, k * 1.5, 0.4]);
    dots.push([x, y + s * 0.95, k * 1.1, 1.2]);
    fireflies(dots, 3, 404, 0.45, 0.3, 0.95, 0.5, pw, ph, k);
  } else if (p === 4) {
    var fish = [[0.24, 0.8, 1], [0.76, 0.795, -1]];
    for (var f = 0; f < fish.length; f++) {
      x = pw * fish[f][0]; y = ph * fish[f][1]; var d = fish[f][2], fr = k * 5.5;
      polyline(segs, ovalPts(x, y, fr, fr * 0.42, 10), true);
      polyline(segs, [x - d * fr, y, x - d * fr * 1.6, y - fr * 0.45, x - d * fr * 1.6, y + fr * 0.45, x - d * fr, y], false);
      dots.push([x + d * fr * 0.55, y - fr * 0.08, k * 0.8, f]);
    }
    fireflies(dots, 4, 505, 0.05, 0.3, 0.95, 0.6, pw, ph, k);
  } else if (p === 5) {
    // a constellation in the shape of a lantern, and the word it spells
    var cs = [[0.18, 0.12], [0.26, 0.22], [0.2, 0.34], [0.1, 0.3], [0.08, 0.18], [0.18, 0.12], [0.18, 0.05]];
    var cp = [];
    for (var i = 0; i < cs.length; i++) cp.push(cs[i][0] * pw, cs[i][1] * ph);
    polyline(segs, cp, false);
    for (i = 0; i < cs.length - 2; i++) dots.push([cs[i][0] * pw, cs[i][1] * ph, k * 1.3, i]);
    hpx = k * 7; word(segs, 'DREAM', pw * 0.62 - wordWidth('DREAM', hpx) / 2, ph * 0.3, hpx);
    fireflies(dots, 3, 606, 0.1, 0.55, 0.9, 0.75, pw, ph, k);
  } else if (p === 6) {
    x = pw * 0.72; y = ph * 0.71;
    var eyes = [[-0.55, 0.1], [0, -0.25], [0.55, 0.12]];
    for (var e = 0; e < eyes.length; e++) {
      var ex = x + eyes[e][0] * k * 13, ey = y + eyes[e][1] * k * 6;
      dots.push([ex - k * 1.6, ey, k * 0.95, e]);
      dots.push([ex + k * 1.6, ey, k * 0.95, e + 0.3]);
    }
    fireflies(dots, 5, 707, 0.05, 0.3, 0.6, 0.75, pw, ph, k);
  } else {
    hpx = k * 6.5; ww = wordWidth('GOODNIGHT', hpx);
    word(segs, 'GOODNIGHT', (pw - ww) / 2, ph * 0.1, hpx);   // above the resting light: found, not half-shown
    fireflies(dots, 6, 808, 0.05, 0.4, 0.95, 0.78, pw, ph, k);
  }
  return (_hiddenMemo[key] = { segs: segs, dots: dots });
}

// ---- geometry ----------------------------------------------------------------

function measureWith(env, c, text, size, face) {
  var ctx = c || env._ctx;
  if (!ctx || !ctx.measureText) return String(text).length * size * 0.56;
  if (c) { ctx.setFont(size, face); return ctx.measureText(text).width; }
  ctx.save(); ctx.setFont(size, face);
  var w = ctx.measureText(text).width;
  ctx.restore();
  return w;
}

function wrap(env, c, text, size, maxW, face) {
  var words = String(text).split(' '), lines = [], cur = '';
  for (var i = 0; i < words.length; i++) {
    var t = cur ? cur + ' ' + words[i] : words[i];
    if (cur && measureWith(env, c, t, size, face) > maxW) { lines.push(cur); cur = words[i]; }
    else cur = t;
  }
  if (cur) lines.push(cur);
  return lines;
}

var _geo = null;
function geom(env, c) {
  var W = env.w, H = env.h, measured = !!(c || env._ctx);
  if (_geo && _geo.W === W && _geo.H === H && _geo.measured) return _geo;
  var top = uiHeaderHeight(env);
  var base = Math.round(uiSize(22, env, { min: 18 }));
  var btnH = uiTouchSize(env, 52, { min: 48, max: 84 });
  var footY = H - btnH - GAP * 2;
  var textW = W - PAD * 4;
  var pw0 = W - PAD * 2, bandH = footY - GAP - top;
  // The words at the largest size that still leaves the picture its full
  // height: a tall phone gets a bigger story font instead of an empty band.
  var fs, titleFs, lineH, maxH, wraps;
  var sizes = [Math.round(base * 1.6), Math.round(base * 1.35), Math.round(base * 1.15), base];
  for (var si = 0; si < sizes.length; si++) {
    fs = sizes[si]; titleFs = Math.round(fs * 1.55); lineH = Math.round(fs * 1.4);
    maxH = 0; wraps = [];
    for (var p = 0; p < PAGES.length; p++) {
      var lines = wrap(env, c, PAGES[p].text, fs, textW);
      var th = lines.length * lineH + (PAGES[p].title ? Math.round(titleFs * 1.35) + GAP : 0);
      wraps.push(lines);
      if (th > maxH) maxH = th;
    }
    if (maxH + PAD * 2 <= bandH - GAP - Math.round(pw0 * 1.2)) break;
  }
  var band = { x: 0, y: top, w: W, h: footY - GAP - top };
  var textH = maxH + PAD * 2;
  var pw = W - PAD * 2;
  var picH = band.h - textH - GAP;
  // A tall phone: keep the picture at most a little taller than wide and give
  // the rest to the words.
  var cap = Math.round(pw * 1.2);
  if (picH > cap) { textH += picH - cap; picH = cap; }
  picH = Math.max(Math.round(pw * 0.4), picH);
  var pic = { x: PAD, y: top, w: pw, h: picH };
  var text = { x: PAD, y: top + picH + GAP, w: pw, h: band.y + band.h - (top + picH + GAP) };
  _geo = { W: W, H: H, measured: measured, top: top, band: band, pic: pic, text: text,
           fs: fs, titleFs: titleFs, lineH: lineH, wraps: wraps, btnH: btnH, footY: footY,
           k: Math.min(pic.w, pic.h) / 100, R: Math.round(Math.min(pic.w, pic.h) * 0.25) };
  return _geo;
}

function pageOf(env) { return clamp(env.state.page | 0, 0, PAGES.length - 1); }

// Where the light is, in picture pixels: the live drag (cache) or the state.
function lightAt(env, G) {
  var live = env.cache && env.cache('lanternLive');
  var u = live ? live.u : env.state.lu, v = live ? live.v : env.state.lv;
  if (u == null) u = 0.62;
  if (v == null) v = 0.48;
  return { x: u * G.pic.w, y: v * G.pic.h, u: u, v: v };
}

function swiping(env) {
  return !!(env.cache && env.cache('_pageSwipe:page')) ||
         !!(env.layers && env.layers.settling && env.layers.settling());
}

// ---- GL lantern ----------------------------------------------------------------

// Module scope: GL handles belong to the engine that minted them and die with
// this JS context (see present_lab's note on env.cache and stale handles).
var _gl = null;

function glLive(env) {
  return uiTreeMode(env) && hostSupports(env, 'appGl') && !!env.layers.gl &&
         !!env.layers.gl.createProgram && !!(env.layers.stats && env.layers.stats().gpu);
}

function f1(v) { var s = (Math.round(v * 10) / 10).toFixed(1); return s; }

// One branch per page, the page's hidden strokes and discs written out as
// constant SDF calls: no uniform arrays, no loops, four uniforms in all.
function hiddenGLSL(pw, ph) {
  var src = '';
  for (var p = 0; p < PAGES.length; p++) {
    var h = hiddenFor(p, pw, ph), body = '';
    for (var i = 0; i < h.segs.length; i++) {
      var s = h.segs[i];
      body += '  d=min(d,sg(P,vec2(' + f1(s[0]) + ',' + f1(s[1]) + '),vec2(' + f1(s[2]) + ',' + f1(s[3]) + ')));\n';
    }
    for (i = 0; i < h.dots.length; i++) {
      var o = h.dots[i];
      body += '  fl=max(fl,ff(P,vec2(' + f1(o[0]) + ',' + f1(o[1]) + '),' + f1(Math.max(1, o[2])) + ',' + f1(o[3]) + '));\n';
    }
    src += (p ? ' else ' : ' ') + (p < PAGES.length - 1 ? 'if(pg<' + (p + 0.5).toFixed(1) + ')' : '') + '{\n' + body + ' }';
  }
  return src + '\n';
}

function glResources(env, G, e) {
  var gl = env.layers && env.layers.gl;
  if (!gl || !gl.createProgram || !gl.createSurface) return null;
  var pw = G.pic.w, ph = G.pic.h;
  var key = (e ? 'ink' : 'lcd') + ':' + pw + 'x' + ph;
  if (_gl && _gl.key === key) return _gl;
  // INK: one surface pixel per screen pixel, so the 1-bit dither is not
  // blurred by the compositor's filter. LCD: at most 640 px on the long side.
  var sc = e ? 1 : Math.min(1, 640 / Math.max(pw, ph));
  var sw = Math.max(16, Math.round(pw * sc)), sh = Math.max(16, Math.round(ph * sc));
  var vs = 'attribute vec2 a_position;\nvarying vec2 v_uv;\n' +
           'void main(){ v_uv=a_position*.5+.5; gl_Position=vec4(a_position,0.,1.); }\n';
  var head = 'precision highp float;\n' +
    'uniform vec4 u_light; uniform vec2 u_size; uniform float u_time;\n' +
    'varying vec2 v_uv;\n' +
    'float sg(vec2 p,vec2 a,vec2 b){ vec2 pa=p-a, ba=b-a;' +
    ' float h=clamp(dot(pa,ba)/max(dot(ba,ba),.0001),0.,1.); return length(pa-ba*h); }\n';
  var ffLcd = 'float ff(vec2 p,vec2 c,float r,float ph){ float d=length(p-c);' +
    ' float k=.6+.4*sin(u_time*2.7+ph);' +
    ' return k*(1.-smoothstep(r*.35,r,d)+.5*exp(-d/(r*2.2))); }\n';
  var ffInk = 'float ff(vec2 p,vec2 c,float r,float ph){ return 1.-step(r,length(p-c)); }\n';
  // Shared: the pixel in picture space (y down), the page's hidden detail as
  // a stroke distance d and a firefly field fl, and the pool mask m.
  var mainHead = 'void main(){\n' +
    ' vec2 P=vec2(v_uv.x,1.-v_uv.y)*u_size;\n' +
    ' float pg=u_light.w; float d=100000.; float fl=0.;\n' +
    hiddenGLSL(pw, ph) +
    ' float R=u_light.z; float r=length(P-u_light.xy);\n' +
    ' float m=1.-smoothstep(R*.62,R,r);\n' +
    ' float sw=max(2.,u_size.x*.0045);\n';
  var fs = e
    ? head + ffInk +
      // 4x4 Bayer threshold from the bit-interleaved 2x2 matrix.
      'float b2(vec2 q){ return mod(2.*q.x+3.*q.y,4.); }\n' +
      'float by(vec2 q){ return 4.*b2(mod(q,2.))+b2(mod(floor(q*.5),2.)); }\n' +
      mainHead +
      ' float th=(by(floor(gl_FragCoord.xy))+.5)/16.;\n' +
      ' float hatch=1.-step(2.,mod(P.x+P.y,' + HATCH.toFixed(1) + '));\n' +
      ' float pen=hatch*step(th,1.-m);\n' +
      ' pen=max(pen,(1.-step(sw*.5+.5,d))*step(th,m));\n' +
      ' pen=max(pen,step(.5,fl)*step(th,m));\n' +
      ' pen=max(pen,1.-step(1.,abs(r-R)));\n' +
      ' gl_FragColor=vec4(0.,0.,0.,pen);\n}\n'
    : head + ffLcd +
      'float hs(vec2 p){ return fract(sin(dot(p,vec2(12.9898,78.233)))*43758.5453); }\n' +
      // straight-alpha "over"
      'vec4 ov(vec4 d,vec3 c,float a){ float o=a+d.a*(1.-a);' +
      ' return vec4((c*a+d.rgb*d.a*(1.-a))/max(o,.0001),o); }\n' +
      mainHead +
      ' float inkc=1.-smoothstep(sw*.5,sw*.5+1.2,d);\n' +
      ' vec4 c=vec4(.035,.05,.13,.74*(1.-m));\n' +
      ' float rim=clamp(m*(1.-m)*4.,0.,1.);\n' +
      ' c=ov(c,vec3(1.,.76,.38),.2*rim);\n' +
      ' c=ov(c,vec3(.42,.3,.16),.08*m*step(.86,hs(floor(P*.5))));\n' +
      ' c=ov(c,vec3(.33,.16,.06),inkc*m);\n' +
      ' c=ov(c,vec3(1.,.93,.55),clamp(fl,0.,1.)*m);\n' +
      ' gl_FragColor=c;\n}\n';
  var surface = gl.createSurface(sw, sh);
  if (!surface) return null;
  var program = gl.createProgram(vs, fs);
  if (!program) return null;
  var r = {
    key: key, ink: e, program: program,
    vertices: gl.createBuffer(new Float32Array([-1, -1, -1, 1, 1, -1, 1, 1])),
    surface: surface.surface, texture: surface.texture
  };
  r.uLight = gl.uniform(program, 'u_light');
  r.uSize = gl.uniform(program, 'u_size');
  r.uTime = gl.uniform(program, 'u_time');
  _gl = r;
  env.log('lantern: GL lantern ' + key + ' surface ' + sw + 'x' + sh);
  return r;
}

// Rewrite the command stream: the pool's centre and page. No JS frame needed;
// on VSYNC the worker repeats it with a fresh u_time (firefly flicker).
function paintGL(env, G) {
  var e = ink(env), r = glResources(env, G, e), batch = layerGL(env);
  if (!r || !batch) return false;
  var L = lightAt(env, G);
  batch.target(r.surface)
    .clear(0, 0, 0, 0)
    .use(r.program)
    .bind(r.vertices, 2, 0)
    .uniform(r.uLight, [L.x, L.y, G.R, pageOf(env)])
    .uniform(r.uSize, [G.pic.w, G.pic.h])
    .uniformTime(r.uTime)
    .draw(batch.modes.TRIANGLE_STRIP, 0, 4)
    .commit();
  if (batch.repeat) batch.repeat(!e && layersAnimate(env));
  return true;
}

// ---- CPU lantern ---------------------------------------------------------------

// Part of segment a-b inside the circle (cx, cy, R), or null.
function clipSeg(s, cx, cy, R) {
  var dx = s[2] - s[0], dy = s[3] - s[1], fx = s[0] - cx, fy = s[1] - cy;
  var a = dx * dx + dy * dy, b = 2 * (fx * dx + fy * dy), c = fx * fx + fy * fy - R * R;
  if (a < 1e-6) return c <= 0 ? s : null;
  var disc = b * b - 4 * a * c;
  if (disc <= 0) return null;
  var q = Math.sqrt(disc), t1 = (-b - q) / (2 * a), t2 = (-b + q) / (2 * a);
  t1 = Math.max(0, t1); t2 = Math.min(1, t2);
  if (t2 <= t1) return null;
  return [s[0] + dx * t1, s[1] + dy * t1, s[0] + dx * t2, s[1] + dy * t2];
}

function drawHiddenCPU(c, env, G, L, P) {
  var A = G.pic, h = hiddenFor(pageOf(env), A.w, A.h), Rin = G.R * 0.82;
  var lx = L.x, ly = L.y, sw = Math.max(2, Math.round(A.w * 0.0045));
  var col = P.ink ? '#000000' : '#54290F';
  for (var i = 0; i < h.segs.length; i++) {
    var s = clipSeg(h.segs[i], lx, ly, Rin);
    if (s) line(c, A.x + s[0], A.y + s[1], A.x + s[2], A.y + s[3], col, sw);
  }
  for (i = 0; i < h.dots.length; i++) {
    var o = h.dots[i], dd = Math.sqrt((o[0] - lx) * (o[0] - lx) + (o[1] - ly) * (o[1] - ly));
    if (dd > Rin) continue;
    var x = A.x + o[0], y = A.y + o[1], r = Math.max(2, o[2]);
    if (P.ink) {
      c.setColor('#000000'); c.fillCircle(x, y, r);
      for (var q = 0; q < 4; q++) {
        var a = q * Math.PI / 2 + 0.4;
        line(c, x + Math.cos(a) * r * 1.8, y + Math.sin(a) * r * 1.8, x + Math.cos(a) * r * 3, y + Math.sin(a) * r * 3, '#000000', 2);
      }
    } else {
      c.setAlpha(0.35); c.setColor('#FFE98A'); c.fillCircle(x, y, r * 2.6);
      c.setAlpha(1); c.setColor('#FFF4B0'); c.fillCircle(x, y, r);
    }
  }
}

function drawNightCPU(c, env, G, L, P) {
  var A = G.pic, cx = A.x + L.x, cy = A.y + L.y, R = G.R;
  c.clip(A.x, A.y, A.w, A.h);
  if (P.ink) {
    // Night is a diagonal hatch; near the pool every other line stops early,
    // so the edge thins out instead of ending on a hard wall.
    var n = 0;
    for (var k = 0; k < A.w + A.h; k += HATCH, n++) {
      var seg = [A.x + k, A.y, A.x + k - A.h, A.y + A.h];
      var stop = n % 2 ? R : R * 1.16;
      var inner = clipSeg(seg, cx, cy, stop);
      if (!inner) { line(c, seg[0], seg[1], seg[2], seg[3], '#000000', 2); continue; }
      line(c, seg[0], seg[1], inner[0], inner[1], '#000000', 2);
      line(c, inner[2], inner[3], seg[2], seg[3], '#000000', 2);
    }
    // the pool's rim
    c.setColor('#000000'); c.setLineWidth(2); c.drawCircle(cx, cy, R); c.setLineWidth(1);
  } else {
    var night = '#0A0D22', base = 0.74, steps = 5, r0 = R * 0.62;
    c.setColor(night);
    c.setAlpha(base);
    c.beginPath(); c.rect(A.x, A.y, A.w, A.h); c.arc(cx, cy, R, 0, Math.PI * 2, false); c.fill('evenodd');
    // the soft edge: rings with smoothstep alpha
    for (var i = 0; i < steps; i++) {
      var ro = R - (R - r0) * i / steps, ri = R - (R - r0) * (i + 1) / steps;
      var t = 1 - (i + 0.5) / steps, sm = t * t * (3 - 2 * t);
      c.setAlpha(base * sm);
      c.beginPath(); c.arc(cx, cy, ro, 0, Math.PI * 2, false); c.arc(cx, cy, ri, 0, Math.PI * 2, false);
      c.fill('evenodd');
    }
    c.setAlpha(0.12); c.setColor('#FFC25E');
    c.beginPath(); c.arc(cx, cy, R * 0.9, 0, Math.PI * 2, false); c.arc(cx, cy, R * 0.55, 0, Math.PI * 2, false);
    c.fill('evenodd');
    c.setAlpha(1);
  }
  drawHiddenCPU(c, env, G, L, P);
  c.unclip();
}

// ---- page drawing --------------------------------------------------------------

function drawPage(c, env, G, p, P) {
  var A = { x: G.pic.x, y: G.pic.y, w: G.pic.w, h: G.pic.h, k: G.k };
  c.save();
  c.clip(A.x, A.y, A.w, A.h);
  PAGES[p].scene(c, A, P);
  c.unclip();
  c.restore();
  c.setColor(P.ink ? '#000000' : P.line);
  c.setLineWidth(RULE);
  c.strokeRect(A.x, A.y, A.w, A.h);
  c.setLineWidth(1);
  // words
  var T = G.text, y = T.y + PAD, lines = G.wraps[p];
  var used = lines.length * G.lineH + (PAGES[p].title ? Math.round(G.titleFs * 1.35) + GAP : 0);
  y = T.y + Math.max(PAD, Math.round((T.h - used) / 2));
  c.setColor(P.text);
  if (PAGES[p].title) {
    c.setFont(G.titleFs, 'bold');
    centerText(c, PAGES[p].title, y, env.w);
    y += Math.round(G.titleFs * 1.35) + GAP;
  }
  c.setFont(G.fs);
  for (var i = 0; i < lines.length; i++) {
    if (PAGES[p].title) centerText(c, lines[i], y, env.w);
    else c.fillText(lines[i], T.x + PAD, y);
    y += G.lineH;
  }
}

function pageVersion(env, G, p) { return ['lantern', 2, p, G.W, G.H, ink(env)]; }

// ---- retained tree -------------------------------------------------------------

var _charsHeld = false;

function charNodes(env, G, P) {
  var p = pageOf(env), list = PAGES[p].chars, out = [];
  var dir = env.state.dir || 1;
  for (var i = 0; i < list.length; i++) {
    var ch = list[i], h = Math.round(ch.sz * G.k), w = Math.round(h * CHAR_ASPECT[ch.id]);
    var x = Math.round(G.pic.x + ch.fx * G.pic.w - w / 2), y = Math.round(G.pic.y + ch.fy * G.pic.h - h);
    (function(ch, w, h) {
      out.push(ui.canvas({
        key: 'c' + p + ch.id, x: x, y: y, w: w, h: h, z: 4,
        deps: [ch.id, w, h, !!ch.flip, P.ink],
        transition: CHAR_IN,
        draw: function(c) { drawChar(c, ch.id, w, h, P, !!ch.flip); }
      }).enter({ x: dir * Math.round(G.pic.w * 0.22), opacity: 0, scale: 1 }));
    })(ch, w, h);
  }
  return out;
}

function lampRect(env, G) {
  var L = lightAt(env, G), s = Math.max(16, Math.round(G.k * 7));
  var h = Math.round(s * 1.35);
  return { x: Math.round(G.pic.x + L.x - s / 2), y: Math.round(G.pic.y + L.y - h * 0.55), w: s, h: h };
}

function tree(env) {
  var G = geom(env), P = palette(ink(env)), kids = [];
  _charsHeld = swiping(env);
  // The pool and its handle stay in the tree for good and only fade while a
  // page slides (re-adding a key whose exit is still pending loses the new
  // card); the characters are per-page keys and re-enter when it lands.
  var shown = _charsHeld ? 0 : 1;
  if (glLive(env) && G.measured) {
    var r = glResources(env, G, ink(env));
    if (r) kids.push(ui.image(r.texture, {
      key: 'lamp', x: G.pic.x, y: G.pic.y, w: G.pic.w, h: G.pic.h, z: 2, opacity: shown,
      label: ' ', fill: '#000000', border: '#000000', transition: LAMP_IN
    }).enter({ opacity: 0, scale: 1 }));
  }
  if (!_charsHeld) kids = kids.concat(charNodes(env, G, P));
  var lr = lampRect(env, G);
  kids.push(ui.canvas({
    key: 'lampicon', x: lr.x, y: lr.y, w: lr.w, h: lr.h, z: 6, opacity: shown,
    deps: [lr.w, lr.h, P.ink], transition: CUT,
    draw: function(c) { drawLamp(c, lr.w, lr.h, P); }
  }).enter({ opacity: 0, scale: 1 }));
  return ui.zstack({ key: 'lantern' }, kids);
}

// ---- input ---------------------------------------------------------------------

function nearLamp(env, G, x, y) {
  var L = lightAt(env, G), dx = x - (G.pic.x + L.x), dy = y - (G.pic.y + L.y);
  return dx * dx + dy * dy <= Math.pow(G.R * 1.1, 2);
}

function inPic(G, x, y) {
  return x >= G.pic.x && x < G.pic.x + G.pic.w && y >= G.pic.y && y < G.pic.y + G.pic.h;
}

function moveLight(env, G, x, y, commit) {
  var u = clamp((x - G.pic.x) / G.pic.w, 0.02, 0.98), v = clamp((y - G.pic.y) / G.pic.h, 0.02, 0.98);
  if (commit) {
    env.state.lu = Math.round(u * 1000) / 1000;
    env.state.lv = Math.round(v * 1000) / 1000;
    env.cache('lanternLive', null);
  } else {
    env.cache('lanternLive', { u: u, v: v });
  }
}

// Hide the cards that ride over the picture while a page slides under them.
function hideCards(env) {
  if (!uiTreeMode(env)) return;
  var p = pageOf(env), list = PAGES[p].chars, keys = ['lamp', 'lampicon'];
  for (var i = 0; i < list.length; i++) keys.push('c' + p + list[i].id);
  // release: the reconciler forgets the target it last sent, so the next
  // layout re-declares opacity 1 instead of seeing "unchanged" and leaving
  // the card at the 0 this to() set.
  for (i = 0; i < keys.length; i++) { ui.to(env, keys[i], { opacity: 0, duration: 90 }); ui.release(env, keys[i]); }
}

function turn(env, step) {
  var s = env.state, to = clamp(pageOf(env) + step, 0, PAGES.length - 1);
  if (to === pageOf(env)) return false;
  s.dir = step > 0 ? 1 : -1;
  s.page = to;
  return true;
}

function lanternEvent(env, G, ev) {
  var t = ev.touch || {}, dr = ev.drag || {}, k = ev.kind;
  var x = dr.x != null && (k === 'drag' || k === 'dragend') ? dr.x : t.x;
  var y = dr.y != null && (k === 'drag' || k === 'dragend') ? dr.y : t.y;
  if (x == null || y == null) return null;
  var live = layersAnimate(env);
  var gl = glLive(env);
  if (k === 'drag' && !dr.ended) {
    if (!live) return { handled: true, repaint: false };   // INK: nothing moves until lift
    moveLight(env, G, x, y, false);
    if (gl) {
      // VSYNC + GL: no JS frame. The handle card follows by to(), the shader
      // by new uniforms in the command stream.
      var lr = lampRect(env, G);
      ui.to(env, 'lampicon', { cx: lr.x + lr.w / 2, cy: lr.y + lr.h / 2, duration: 0 });
      paintGL(env, G);
      return { handled: true, repaint: false };
    }
    return { handled: true, repaint: true };
  }
  moveLight(env, G, x, y, true);
  return { handled: true, repaint: true };
}

module.exports = {
  name: 'app.lantern',

  init(env) {
    initState(env, { page: 0, lu: 0.62, lv: 0.48, dir: 1 });
    _gl = null;
    _geo = null;
    if (env.cache) { env.cache('lanternLive', null); env.cache('lanternGesture', null); }
  },

  onInput(events, env) {
    var G = geom(env);
    return eachInputEvent(env, events, function(env, ev) {
      var k = ev.kind, t = ev.touch || {}, dr = ev.drag || {};
      if (ev.hit === 'prev' && k === 'tap') return turn(env, -1);
      if (ev.hit === 'next' && k === 'tap') return turn(env, 1);
      if (k === 'key') {
        if (ev.key === 'n' || ev.key === ' ') return turn(env, 1);
        if (ev.key === 'p') return turn(env, -1);
      }
      // A finger that went down on the lantern carries it (tap = move it).
      // A gesture is its id plus where it went down (a host without ids
      // reports 0 for every finger). Only a drag's own start counts: a tap
      // can carry a stale drag object.
      var isDrag = k === 'drag' || k === 'dragend';
      var sx = isDrag && dr.startX != null ? dr.startX : (t.downX != null ? t.downX : t.x);
      var sy = isDrag && dr.startY != null ? dr.startY : (t.downY != null ? t.downY : t.y);
      var gid = (t.gestureId || 0) + ':' + sx + ',' + sy, g = env.cache('lanternGesture');
      var motion = isDrag || k === 'swipe' || k === 'tap';
      if (motion && !env.cache('_pageSwipe:page')) {
        if (!(g && g.gid === gid)) {
          var mine = sx != null && inPic(G, sx, sy) && (k === 'tap' || nearLamp(env, G, sx, sy));
          g = { gid: gid, mine: mine };
          env.cache('lanternGesture', g);
        }
        if (g.mine) {
          var res = lanternEvent(env, G, ev);
          if (res) { if (k !== 'drag') spendGesture(env); return res; }
        }
      }
      // Page turns: the live slide on VSYNC, a swipe / release / arrow on INK.
      var before = pageOf(env);
      var live = pageSwipeInput(env, { stateKey: 'page', total: PAGES.length,
                                       y: G.band.y, h: G.band.h,
                                       layerKey: function(p) { return 'lp:' + p; } });
      if (live) {
        if (live.changed) { env.state.dir = env.state.page > before ? 1 : -1; hideCards(env); }
        return { handled: live.handled, repaint: live.repaint };
      }
      var nav = pageListInput(env, { stateKey: 'page', totalPages: PAGES.length });
      if (nav.changed) env.state.dir = nav.page > before ? 1 : -1;
      return { handled: nav.handled, repaint: nav.changed || nav.repaint };
    });
  },

  layout(env) {
    return uiTreeMode(env) ? tree(env) : null;
  },

  render(ctx, env) {
    var G = geom(env, ctx), e = ink(env), P = palette(e), p = pageOf(env);
    if (env.state.page !== p) env.state.page = p;
    env.cache('_pageList:page', { totalPages: PAGES.length, y: G.band.y, h: G.band.h, wrap: false });
    ctx.clear(P.bg);
    drawHeader(ctx, env, TITLE);

    // The page: kept as a layer, its neighbours drawn ahead on VSYNC.
    if (env.layer) {
      env.layer('lp:' + p, G.band, pageVersion(env, G, p), function() { drawPage(ctx, env, G, p, P); });
      if (layersAnimate(env)) {
        for (var nb = p - 1; nb <= p + 1; nb += 2) {
          if (nb < 0 || nb >= PAGES.length) continue;
          (function(n) {
            env.layer('lp:' + n, G.band, pageVersion(env, G, n), function() { drawPage(ctx, env, G, n, P); },
                      { prefetch: true });
          })(nb);
        }
      }
    } else {
      drawPage(ctx, env, G, p, P);
    }
    env.hitZone(G.pic.x, G.pic.y, G.pic.w, G.pic.h, 'pic');

    // The lantern: a shader layer where the host runs app GL, else painted.
    var L = lightAt(env, G);
    if (!(glLive(env) && paintGL(env, G))) drawNightCPU(ctx, env, G, L, P);

    // Footer: Prev / page dots / Next.
    var bw = Math.round(uiSize(120, env, { min: 104 })), by = G.footY;
    // drawButton paints with the current colour and font, which the night
    // pass (drawNightCPU / drawHiddenCPU) leaves at whatever it drew last, so
    // Prev and Next came out in that colour (white on e-ink): reset both.
    ctx.setAlpha(1);
    ctx.setFont(FONT.body);
    ctx.setColor(P.text);
    if (p > 0) drawButton(ctx, env, 'Prev', PAD, by, bw, G.btnH, 'prev');
    ctx.setColor(P.text);
    if (p < PAGES.length - 1) drawButton(ctx, env, 'Next', env.w - PAD - bw, by, bw, G.btnH, 'next', { filled: true });
    var dr = Math.max(6, Math.round(G.k * 0.9)), gap = dr * 4;
    var dx = Math.round(env.w / 2 - (PAGES.length - 1) * gap / 2), dy = by + Math.round(G.btnH / 2);
    for (var i = 0; i < PAGES.length; i++) {
      ctx.setColor(P.text);
      if (i === p) ctx.fillCircle(dx + i * gap, dy, dr);
      else { ctx.setLineWidth(2); ctx.drawCircle(dx + i * gap, dy, dr - 1); ctx.setLineWidth(1); }
    }

    if (!uiTreeMode(env)) uiPaintTree(ctx, env, tree(env));
    // Cards wait while a page slides; come back for them once it has landed.
    if (_charsHeld) env.timeout(160);
  },

  destroy(env) {
    var gl = env.layers && env.layers.gl;
    if (gl && gl.repeat) gl.repeat(false);
    if (env.layers && env.layers.clear) env.layers.clear();
  }
};
