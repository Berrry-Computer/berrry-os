// Diorama -- a paper-cut valley you can fling, with a sky you can turn.
//
// A layer-engine showpiece: JS paints each piece of scenery ONCE into a
// texture, then only ever sets targets. Every frame of motion -- parallax pan,
// fling, the sky wheel turning, day fading into night, lanterns drifting up --
// is composed by the engine (Android GL worker, iOS Core Animation, CPU
// compositor elsewhere) with no JS render.
//
// The whole scene is one layout() tree (env.ui). What it leans on:
//   ui.group                invisible pivots: root (clips the stage) > sky
//                           wheel > sun, moon, halo, 90 stars; root > five
//                           plane nodes > tiles; root > lantern node > lanterns.
//                           A group's children are placed in its local space.
//   canvas texture:         one texture per plane variant, shared by its five
//                           tiles; one lantern texture for every lantern
//   declared opacity /      the time of day is a declaration: every opacity
//   rotation + transition   (night sky, glow, halo, sun, stars, night tiles)
//                           and the wheel's rotation are functions of theta,
//                           and the transition says how to get there (a 45-deg
//                           linear sweep segment, a spring, or instant on INK).
//                           Changing theta = one reconcile = one to() per layer.
//   driven + ui.to          the finger owns the pan: plane nodes and the
//                           lantern node have driven cx, moved by ui.to on
//                           every drag move with no JS render. Lanterns are
//                           driven 'all': born at the tap, then risen / popped
//                           by ui.to.
//   present()               grab mid-fling where the scene really is; drop a
//                           lantern at the tap point in a moving plane's space
//   card hit ids            tap a lantern while it rises: hit-tested in C
//                           through its parent's moving transform
//   cadence() / stats()     INK vs VSYNC policy; fps / p95 / compositor HUD
//
// VSYNC: drag sideways and the five planes slide at five speeds; let go and it
// coasts on a spring. Drag up/down to spin the sky; the chips sweep the clock
// forward through the day in 45-degree linear segments so the night fade
// stays in step with the sun. Tap the sky to release a lantern.
// INK (e-ink, Kindle): nothing moves under the finger; the release lands the
// whole scene in one refresh. Chips and arrows step it; lanterns rise a little
// and stay, so a stepwise panel still gets the scene, not a smear.

var TAU = Math.PI * 2;

// Depth planes, back to front. f = parallax factor, top/bot = band as a
// fraction of the stage, z = day tile z (night tiles sit at z + 1).
var PLANES = [
  { id: 'cloud', f: 0.10, top: 0.02, bot: 0.40, z: 7,  night: false },
  { id: 'far',   f: 0.22, top: 0.30, bot: 0.84, z: 10, night: true },
  { id: 'hill',  f: 0.45, top: 0.47, bot: 0.90, z: 12, night: true },
  { id: 'wood',  f: 0.78, top: 0.55, bot: 0.96, z: 16, night: true },
  { id: 'field', f: 1.20, top: 0.80, bot: 1.00, z: 18, night: true }
];
var LANTERN_PLANE = 2;           // lanterns drift at the hills' depth
var TILE_K = [-2, -1, 0, 1, 2];  // tiles per plane: covers offsets in [-2W, 2W]
var STAR_COUNT = 90;
var LANTERN_MAX = 14;
var CHIPS = [
  { id: 'dio_dawn',  label: 'Dawn',  theta: -90 },
  { id: 'dio_noon',  label: 'Noon',  theta: 0 },
  { id: 'dio_dusk',  label: 'Dusk',  theta: 90 },
  { id: 'dio_night', label: 'Night', theta: 180 }
];

// Full layer keys of the tree's nodes (the reconciler keys by path). ui.to
// takes these as-is: a full key is found without scanning the last tree.
var K_SCENE = 'root/dio';
var K_ROOT = K_SCENE + '/root';
var K_SKY = K_ROOT + '/nightsky';
var K_GLOW = K_ROOT + '/glow';
var K_WHEEL = K_ROOT + '/wheel';
var K_HALO = K_WHEEL + '/halo';
var K_SUN = K_WHEEL + '/sun';
var K_LANTERNS = K_ROOT + '/lanterns';
function kStar(i) { return K_WHEEL + '/star:' + i; }
function kPlane(id) { return K_ROOT + '/plane:' + id; }
function kTile(id, night, k) { return kPlane(id) + '/' + (night ? 'n' : 'd') + k; }
function kLantern(n) { return K_LANTERNS + '/lantern:' + n; }

// Module scope: gesture and sweep bookkeeping, re-made with the file.
var G = null;             // geometry of the last layout
var _grab = null;         // the live gesture
var _lanterns = [];       // {n, x, y, born, life, popped, launched}
var _lanternSeq = 0;
var _sweep = null;        // chained clock sweep {points, seg, nextAt}
var _time = null;         // the declared time: {theta, tr:{duration, ease}}
var _top = null;          // drawHeader's real bottom, once it disagrees
var _fingerTime = false;  // driveTime moved the clock layers since the last setTime
var STILL = { duration: 0 };

// ---- small math ----------------------------------------------------------

function clampN(v, a, b) { return v < a ? a : v > b ? b : v; }
function wrapNorm(o, W) {      // into (-W/2, W/2]
  var r = ((o % W) + W) % W;
  return r > W / 2 ? r - W : r;
}
function rng(seed) {
  var s = seed >>> 0 || 1;
  return function() {
    s ^= s << 13; s >>>= 0; s ^= s >>> 17; s ^= s << 5; s >>>= 0;
    return s / 4294967296;
  };
}
// Night amount and dusk glow from the wheel angle (0 = noon, 180 = midnight).
function nightOf(theta) {
  var e = Math.cos(theta * Math.PI / 180);
  var t = clampN((0.2 - e) / 0.55, 0, 1);
  return t * t * (3 - 2 * t);
}
function duskOf(theta) {
  var e = Math.cos(theta * Math.PI / 180);
  return clampN(1 - Math.abs(e - 0.05) / 0.42, 0, 1);
}
function clockText(theta) {
  var hrs = 12 + theta / 15;
  hrs = ((hrs % 24) + 24) % 24;
  var h = Math.floor(hrs), m = Math.floor((hrs - h) * 60 / 5) * 5;
  return pad2(h) + ':' + pad2(m);
}
function periodOf(theta) {
  var t = ((theta % 360) + 360) % 360;   // 0 noon, 90 dusk, 180 night, 270 dawn
  if (t < 45 || t >= 315) return 'dio_noon';
  if (t < 135) return 'dio_dusk';
  if (t < 225) return 'dio_night';
  return 'dio_dawn';
}

// ---- geometry --------------------------------------------------------------

function geometry(env, top) {
  var W = env.w, H = env.h;
  // HUD sized in dp + measured text, not raw px: at 420 dpi a 72 px chip
  // row and a FONT.small-px footer cut the arrows and overlap the stats line.
  var chipH = uiTouchSize(env, 72, { max: uiPx(env, 88), px: true });
  var M = _uiMeasurer(env);
  M.font(FONT.small);
  var footH = Math.ceil(M.measure('Mg').height);
  var hudH = chipH + GAP * 3 + footH + GAP;
  var sy = top, sh = H - top - hudH;
  var m = Math.min(W, sh);
  var g = {
    W: W, H: H, sy: sy, sh: sh, hudY: sy + sh, hudH: hudH, chipH: chipH,
    bands: [], sunR: Math.max(18, Math.round(m * 0.065)),
    wheelX: W / 2, wheelY: sh * 0.52, orbit: Math.min(sh * 0.38, W * 0.44),
    star: Math.max(3, Math.round(m / 160))
  };
  for (var i = 0; i < PLANES.length; i++) {
    var p = PLANES[i];
    var bt = Math.round(sh * p.top), bb = Math.round(sh * p.bot);
    g.bands.push({ top: bt, h: Math.max(8, bb - bt) });
  }
  g.lantern = { w: Math.max(18, Math.round(m * 0.05)), h: Math.max(24, Math.round(m * 0.07)) };
  g.key = W + 'x' + H + ':' + sy + ':' + sh;
  return g;
}

// ---- texture painting (once per geometry) ---------------------------------

function ridge(x, W, base, terms) {
  var y = base;
  for (var i = 0; i < terms.length; i++)
    y += terms[i][0] * Math.sin(TAU * terms[i][1] * x / W + terms[i][2]);
  return y;
}

function ridgePoly(c, W, bh, fn, step) {
  var pts = [];
  for (var x = 0; x <= W; x += step) pts.push(x, fn(x));
  if (pts[pts.length - 2] !== W) pts.push(W, fn(W));
  var poly = pts.slice();
  poly.push(W, bh, 0, bh);
  c.fillPolygon(poly);
  return pts;
}

// Draw at x and its wrapped twins so tiles join seamlessly.
function wrapped(W, x, r, fn) {
  fn(x);
  if (x - r < 0) fn(x + W);
  if (x + r > W) fn(x - W);
}

var PAL = {
  day:   { cloud: '#ffffff', cloudEdge: '#d6e6f0', far: '#a7bfd2', farEdge: '#6f8ba4', snow: '#f2f6f9',
           hill: '#78a66c', hillEdge: '#4f7f49', bush: '#64925a',
           wood: '#3f7a4a', woodEdge: '#2b5a35', pine: '#2f6340', wall: '#f1e3c4', roof: '#b9533a',
           window: '#38485a', field: '#2f5a33', fieldEdge: '#1f4024', post: '#6b4a2b',
           flower: '#ffffff', flower2: '#ffd34d' },
  night: { far: '#2c3a58', farEdge: '#1f2a44', snow: '#8d9ab8',
           hill: '#22393e', hillEdge: '#172a2e', bush: '#1c3236',
           wood: '#13281f', woodEdge: '#0b1b14', pine: '#0f2219', wall: '#3a3a46', roof: '#2a2230',
           window: '#ffd66b', field: '#0d1d14', fieldEdge: '#07120c', post: '#2a2018',
           flower: '#ffe98a', flower2: '#c8f070' }
};

function paintPlane(c, id, night, W, bh, g) {
  var P = night ? PAL.night : PAL.day;
  var R = rng(id.length * 7919 + (night ? 0 : 0));   // same layout day and night
  var line = Math.max(2, Math.round(g.star * 0.8));
  c.setLineWidth(line);
  if (id === 'cloud') {
    for (var n = 0; n < 5; n++) {
      var cx = (n + 0.15 + R() * 0.6) / 5 * W, cy = bh * (0.18 + R() * 0.55);
      var s = bh * (0.08 + R() * 0.06);
      var puffs = [[-1.4, 0.2, 0.8], [-0.6, -0.25, 1.05], [0.4, -0.35, 1.2], [1.3, 0.05, 0.85], [0, 0.3, 1]];
      wrapped(W, cx, s * 3, function(x) {
        c.setColor(P.cloudEdge);
        for (var q = 0; q < puffs.length; q++)
          c.fillCircle(x + puffs[q][0] * s, cy + puffs[q][1] * s + line, puffs[q][2] * s);
        c.setColor(P.cloud);
        for (var q2 = 0; q2 < puffs.length; q2++)
          c.fillCircle(x + puffs[q2][0] * s, cy + puffs[q2][1] * s, puffs[q2][2] * s);
      });
    }
    return;
  }
  if (id === 'far') {
    var fFar = function(x) {
      return ridge(x, W, bh * 0.30, [[bh * 0.13, 2, 0.4], [bh * 0.07, 5, 1.3], [bh * 0.03, 11, 2.2]]);
    };
    c.setColor(P.far);
    var pts = ridgePoly(c, W, bh, fFar, 4);
    // Snow: each run of ridge above the snow line, with a ragged lower edge.
    var snowLine = bh * 0.25, zig = bh * 0.03;
    c.setColor(P.snow);
    for (var i = 0; i < pts.length; ) {
      if (pts[i + 1] >= snowLine) { i += 2; continue; }
      var run = [];
      while (i < pts.length && pts[i + 1] < snowLine) { run.push(pts[i], pts[i + 1]); i += 2; }
      var cap = run.slice();
      for (var j = run.length - 2; j >= 0; j -= 2)
        cap.push(run[j], Math.max(run[j + 1], snowLine + zig * Math.sin(run[j] * TAU / (bh * 0.09))));
      if (cap.length >= 6) c.fillPolygon(cap);
    }
    c.setColor(P.farEdge);
    c.strokePolyline(pts, false);
    return;
  }
  if (id === 'hill') {
    var fHill = function(x) {
      return ridge(x, W, bh * 0.36, [[bh * 0.10, 3, 0.9], [bh * 0.05, 7, 0.2], [bh * 0.02, 13, 1.7]]);
    };
    c.setColor(P.hill);
    var hp = ridgePoly(c, W, bh, fHill, 4);
    c.setColor(P.bush);
    for (var b = 0; b < 26; b++) {
      var bx = R() * W, by = fHill(bx) + bh * (0.06 + R() * 0.4), br = bh * (0.025 + R() * 0.03);
      wrapped(W, bx, br, function(x) { c.fillCircle(x, by, br); });
    }
    c.setColor(P.hillEdge);
    c.strokePolyline(hp, false);
    return;
  }
  if (id === 'wood') {
    var fWood = function(x) {
      return ridge(x, W, bh * 0.52, [[bh * 0.05, 2, 2.1], [bh * 0.03, 6, 0.7]]);
    };
    // Pines behind the ground line, then the ground, then houses on it.
    c.setColor(P.pine);
    for (var t = 0; t < 34; t++) {
      var tx = R() * W, th = bh * (0.18 + R() * 0.2), tw = th * 0.42;
      var ty = fWood(tx) + bh * 0.04;
      wrapped(W, tx, tw, function(x) {
        c.fillPolygon([x, ty - th, x + tw, ty - th * 0.35, x - tw, ty - th * 0.35]);
        c.fillPolygon([x, ty - th * 0.7, x + tw * 1.25, ty, x - tw * 1.25, ty]);
      });
    }
    c.setColor(P.wood);
    var wp = ridgePoly(c, W, bh, fWood, 4);
    c.setColor(P.woodEdge);
    c.strokePolyline(wp, false);
    for (var hI = 0; hI < 3; hI++) {
      var hx = (hI + 0.3 + R() * 0.4) / 3 * W, hw = bh * (0.16 + R() * 0.05), hh = hw * 0.7;
      var hy = fWood(hx) + bh * 0.05;
      wrapped(W, hx, hw, function(x) {
        c.setColor(P.wall);
        c.fillRect(Math.round(x - hw / 2), Math.round(hy - hh), Math.round(hw), Math.round(hh));
        c.setColor(P.roof);
        c.fillPolygon([x - hw * 0.62, hy - hh, x, hy - hh - hw * 0.5, x + hw * 0.62, hy - hh]);
        c.setColor(P.window);
        var ws = Math.max(4, Math.round(hw * 0.18));
        c.fillRect(Math.round(x - hw * 0.3), Math.round(hy - hh * 0.7), ws, ws);
        c.fillRect(Math.round(x + hw * 0.3 - ws), Math.round(hy - hh * 0.7), ws, ws);
        c.setColor(P.woodEdge);
        c.fillRect(Math.round(x - ws / 2), Math.round(hy - hh * 0.55), ws, Math.round(hh * 0.55));
      });
    }
    return;
  }
  // field: grass bank, a fence, flowers (fireflies at night).
  var fField = function(x) {
    return ridge(x, W, bh * 0.28, [[bh * 0.06, 3, 0.3], [bh * 0.03, 9, 1.1], [bh * 0.015, 23, 0.5]]);
  };
  c.setColor(P.field);
  var fp = ridgePoly(c, W, bh, fField, 3);
  c.setColor(P.post);
  var posts = 8, railY1 = 0, ph = bh * 0.34, pw = Math.max(4, Math.round(bh * 0.04));
  for (var pI = 0; pI < posts; pI++) {
    var px = (pI + 0.5) / posts * W, py = fField(px) + bh * 0.08;
    c.fillRect(Math.round(px - pw / 2), Math.round(py - ph), pw, Math.round(ph));
    railY1 = py;
  }
  var railH = Math.max(3, Math.round(pw * 0.6));
  for (var rx = 0; rx < W; rx += 3) {
    var ry = fField(rx) + bh * 0.08;
    c.fillRect(rx, Math.round(ry - ph * 0.8), 3, railH);
    c.fillRect(rx, Math.round(ry - ph * 0.42), 3, railH);
  }
  c.setColor(P.fieldEdge);
  c.strokePolyline(fp, false);
  for (var fl = 0; fl < 40; fl++) {
    var fx = R() * W, fy = night ? fField(fx) - bh * (0.05 + R() * 0.25)
                                 : fField(fx) + bh * (0.15 + R() * 0.7);
    var fr = Math.max(2, Math.round(bh * (night ? 0.012 : 0.02)));
    c.setColor(fl % 3 ? P.flower : P.flower2);
    wrapped(W, fx, fr, function(x) { c.fillCircle(x, fy, fr); });
  }
}

function paintSun(c, s) {
  var r = s / 2, core = r * 0.6;
  c.setColor('#e0841f');
  for (var i = 0; i < 12; i++) {
    var a = i / 12 * TAU, a1 = a - 0.13, a2 = a + 0.13;
    c.fillPolygon([r + Math.cos(a) * r * 0.98, r + Math.sin(a) * r * 0.98,
                   r + Math.cos(a1) * core * 1.05, r + Math.sin(a1) * core * 1.05,
                   r + Math.cos(a2) * core * 1.05, r + Math.sin(a2) * core * 1.05]);
  }
  c.setColor('#b0600c');                 // a dark rim: the sun must read on gray panels
  c.fillCircle(r, r, core + Math.max(2, r * 0.07));
  c.setColor('#ffd54a');
  c.fillCircle(r, r, core);
  c.setColor('#fff1a8');
  c.fillCircle(r - core * 0.25, r - core * 0.25, core * 0.35);
}

function paintMoon(c, s) {
  var r = s / 2;
  c.setColor('#f4f1de');
  c.fillCircle(r, r, r * 0.92);
  c.setColor('#d7d2b8');
  c.fillCircle(r - r * 0.3, r - r * 0.15, r * 0.2);
  c.fillCircle(r + r * 0.28, r + r * 0.3, r * 0.14);
  c.fillCircle(r + r * 0.15, r - r * 0.4, r * 0.09);
}

function paintHalo(c, s) {
  var r = s / 2, bands = ['#f7c48a', '#f9b071', '#fb9a5c', '#fd8a52'];
  for (var i = 0; i < bands.length; i++) {
    c.setColor(bands[i]);
    c.fillCircle(r, r, r * (1 - i * 0.2));
  }
}

// Horizontal bands, lightest at the top, transparent above the first one.
function paintGlow(c, w, h) {
  var bands = ['#f3c6a5', '#f6b48a', '#f8a070', '#f98c5c', '#f47a52'];
  var bh = Math.ceil(h * 0.62 / bands.length), y = h - bh * bands.length;
  for (var i = 0; i < bands.length; i++, y += bh) {
    c.setColor(bands[i]);
    c.fillRect(0, y, w, h - y);
  }
}

function paintLantern(c, w, h) {
  var cap = Math.max(3, Math.round(h * 0.12));
  c.setColor('#7a3b12');
  c.fillRect(Math.round(w * 0.2), 0, Math.round(w * 0.6), cap);
  c.setColor('#ff8f3a');
  c.fillRoundRect(0, cap, w, h - cap * 2, Math.round(w * 0.3));
  c.setColor('#ffd27a');
  c.fillRoundRect(Math.round(w * 0.22), cap * 2, Math.round(w * 0.56), h - cap * 4, Math.round(w * 0.2));
  c.setColor('#7a3b12');
  c.fillRect(Math.round(w * 0.3), h - cap, Math.round(w * 0.4), cap);
}


// ---- time of day: one function of theta, read by the tree and the finger ----

function starTwinkle(i) { return 0.45 + ((i * 37) % 11) / 20; }   // per-star brightness

// Every layer the clock moves, by full key, with the field it sets.
function timeFields(theta) {
  var n = nightOf(theta), d = duskOf(theta), stars = clampN(n * 1.3 - 0.3, 0, 1);
  var out = {}, k;
  out[K_WHEEL] = { rotation: theta };
  out[K_SKY] = { opacity: n * 0.96 };
  out[K_HALO] = { opacity: d * 0.55 };
  out[K_GLOW] = { opacity: d * 0.9 };
  out[K_SUN] = { opacity: 1 - n * 0.6 };
  for (k = 0; k < TILE_K.length; k++)
    out[kTile('cloud', false, TILE_K[k])] = { opacity: 1 - n * 0.75 };
  for (var p = 1; p < PLANES.length; p++)
    for (k = 0; k < TILE_K.length; k++)
      out[kTile(PLANES[p].id, true, TILE_K[k])] = { opacity: n };
  for (var i = 0; i < STAR_COUNT; i++) out[kStar(i)] = { opacity: stars * starTwinkle(i) };
  return out;
}

// The declared time. The tree re-targets a clock layer when its declared
// value changes, with this transition. What it cannot see: the finger moved
// the layers (driveTime) since the last declaration. A layer whose declared
// value is the same before and after the drag (the glow is 0 at both ends of
// a spin through dusk) gets no to() from the reconciler and would stay where
// the finger left it -- so push exactly those here (stdlib gap, see report).
function setTime(env, theta, duration, ease) {
  var tr = { duration: duration, ease: ease };
  if (_fingerTime && _time) pushTime(env, theta, tr, timeFields(_time.theta));
  _fingerTime = false;
  _time = { theta: theta, tr: tr };
}

// Straight to the layers, no render. `unchangedFrom`: only the layers whose
// value there equals the new one (the rest the reconciler re-targets).
function pushTime(env, theta, tr, unchangedFrom) {
  var T = timeFields(theta);
  for (var key in T) {
    var f = T[key], o = { duration: tr.duration, ease: tr.ease || 'linear' }, skip = false;
    for (var fk in f) {
      if (unchangedFrom && unchangedFrom[key][fk] !== f[fk]) skip = true;
      o[fk] = f[fk];
    }
    if (!skip) ui.to(env, key, o);
  }
}

// The finger's path: every clock layer follows it, no render.
function driveTime(env, theta) {
  _fingerTime = true;
  pushTime(env, theta, STILL, null);
}

// ---- the declared tree ----------------------------------------------------

// Height of drawHeader's band without drawing it: layout() runs before
// render() and needs the stage top. render() checks it against the real one.
function headerBottom(env) {
  if (isEmbedded(env)) return PAD;
  return uiHeaderTopInset(env) + PAD - 4 + FONT.back + 14 + GAP + uiPx(env, 2) + RULE + GAP * 2;
}

// A node centred on (cx, cy) in its parent's space.
function at(key, cx, cy, w, h, o) {
  o.key = key; o.x = cx - w / 2; o.y = cy - h / 2; o.w = w; o.h = h;
  if (!o.transition) o.transition = STILL;
  return o;
}

// An invisible 2x2 group whose origin is its anchor: children use its local
// coordinates and moving it moves the whole subtree. (ax, ay) is the anchor
// in the parent's space; the reconciler centres a node on x + w/2.
function pivot(ui, key, parent, ax, ay, extra, kids) {
  var o = { key: key, x: ax - 1, y: ay - 1, w: 2, h: 2, z: 0, anchorX: 0, anchorY: 0,
            transition: STILL };
  if (parent) o.parent = parent;
  for (var k in extra) o[k] = extra[k];
  return ui.group(o, kids).enter(STILL);
}

function sceneTree(env, g) {
  var ui = env.ui, offs = env.state.offs || [];
  var T = timeFields(_time.theta), tr = _time.tr;
  // a clock layer: its declared opacity / rotation, reached with the time's transition
  function timed(full, o) {
    var f = T[full];
    for (var k in f) o[k] = f[k];
    o.transition = tr;
    return o;
  }
  function canvas(o) { return ui.canvas(o).enter(STILL); }

  // Sky: the day blue is the immediate-mode base; night is one card over it.
  var sky = canvas(timed(K_SKY, at('nightsky', g.W / 2, g.sh / 2, g.W, g.sh,
    { parent: K_ROOT, z: 2, fill: '#101c3d', border: '#101c3d' })));

  // Sunset glow: flat bands over the lower sky, faded in around the horizon.
  var glowTop = Math.round(g.sh * 0.12), glowH = Math.round(g.sh * 0.5);
  var glow = canvas(timed(K_GLOW, at('glow', g.W / 2, glowTop + glowH / 2, g.W, glowH,
    { parent: K_ROOT, z: 3, fill: '#f6a26b', border: '#f6a26b', deps: [g.key],
      draw: function(c) { paintGlow(c, g.W, glowH); } })));

  // The sky wheel: sun, moon, dusk halo and the stars turn with it.
  var haloS = g.sunR * 7, sunS = g.sunR * 2, moonS = Math.round(g.sunR * 1.5);
  var sky_kids = [
    canvas(timed(K_HALO, at('halo', 0, -g.orbit, haloS, haloS,
      { parent: K_WHEEL, z: 4, fill: '#fd8a52', border: '#fd8a52', deps: [haloS],
        draw: function(c) { paintHalo(c, haloS); } }))),
    canvas(timed(K_SUN, at('sun', 0, -g.orbit, sunS, sunS,
      { parent: K_WHEEL, z: 6, fill: '#ffd54a', border: '#ffd54a', deps: [sunS],
        draw: function(c) { paintSun(c, sunS); } }))),
    canvas(at('moon', 0, g.orbit, moonS, moonS,
      { parent: K_WHEEL, z: 6, deps: [moonS], draw: function(c) { paintMoon(c, moonS); } }))
  ];
  var R = rng(4242), rMax = Math.sqrt(g.W * g.W / 4 + g.wheelY * g.wheelY) * 1.05;
  var rMin = g.orbit * 0.25;
  for (var i = 0; i < STAR_COUNT; i++) {
    var a = R() * TAU, rr = rMin + Math.sqrt(R()) * (rMax - rMin);
    var sz = g.star + (R() < 0.15 ? g.star : 0);
    sky_kids.push(canvas(timed(kStar(i), at('star:' + i, Math.cos(a) * rr, Math.sin(a) * rr, sz, sz,
      { parent: K_WHEEL, z: 5, radius: Math.floor(sz / 2), fill: '#ffffff', border: '#fff7d6' }))));
  }
  var wheel = pivot(ui, 'wheel', K_ROOT, g.wheelX, g.wheelY, timed(K_WHEEL, {}), sky_kids);

  // Depth planes: a node per plane (the finger owns its cx), five tiles
  // sharing one texture (two with the night variant crossfading on top).
  var stage = [sky, glow, wheel];
  for (var p = 0; p < PLANES.length; p++) {
    var pl = PLANES[p], band = g.bands[p], tiles = [];
    for (var vi = 0; vi < (pl.night ? 2 : 1); vi++) {
      var night = vi === 1;
      for (var k = 0; k < TILE_K.length; k++) {
        var o = at((night ? 'n' : 'd') + TILE_K[k], TILE_K[k] * g.W + g.W / 2, band.h / 2, g.W, band.h,
          { parent: kPlane(pl.id), z: pl.z + vi, fill: '#000000', border: '#000000',
            texture: pl.id + (night ? ':night:' : ':day:') + g.W + 'x' + band.h,
            draw: paintTile(pl.id, night, g.W, band.h, g) });
        var full = kTile(pl.id, night, TILE_K[k]);
        tiles.push(canvas(T[full] ? timed(full, o) : o));
      }
    }
    stage.push(pivot(ui, 'plane:' + pl.id, K_ROOT,
      wrapNorm(typeof offs[p] === 'number' ? offs[p] : 0, g.W), band.top, { driven: ['cx'] }, tiles));
  }

  // Lanterns ride their own node at the hills' depth; each is born where it
  // was tapped and from then on moved only by ui.to (driven: 'all').
  var lw = g.lantern.w, lh = g.lantern.h, lights = [];
  for (var li = 0; li < _lanterns.length; li++) {
    var ln = _lanterns[li];
    lights.push(canvas(at('lantern:' + ln.n, ln.x, ln.y, lw, lh,
      { parent: K_LANTERNS, z: 14, fill: '#ff8f3a', border: '#ff8f3a', driven: 'all',
        hit: 'dio_lantern:' + ln.n, texture: 'lantern:' + lw + 'x' + lh,
        draw: function(c) { paintLantern(c, lw, lh); } })).exit(STILL));
  }
  stage.push(pivot(ui, 'lanterns', K_ROOT,
    typeof offs[PLANES.length] === 'number' ? offs[PLANES.length] : 0,
    g.bands[LANTERN_PLANE].top, { driven: ['cx'] }, lights));

  // The root clips every descendant to the stage. A fill-less zstack is not a
  // layer: it only scopes the keys under 'root/dio'.
  var root = pivot(ui, 'root', null, 0, g.sy, { clip: { x: 0, y: 0, w: g.W, h: g.sh } }, stage);
  return ui.zstack({ key: 'dio' }, [root]);
}

function paintTile(id, night, W, bh, g) {
  return function(c) { paintPlane(c, id, night, W, bh, g); };
}

// ---- motion: every call below sets a target, the engine does the frames ----

function planeKey(i) { return i < PLANES.length ? kPlane(PLANES[i].id) : K_LANTERNS; }
function planeFactor(i) { return i < PLANES.length ? PLANES[i].f : PLANES[LANTERN_PLANE].f; }

// Where each plane really is now (mid-fling included), re-seated into
// (-W/2, W/2] -- invisible, since tiles repeat every W. The lantern node is
// never wrapped: its children would jump with it.
function grabPlanes(env, g) {
  var offs = [];
  for (var i = 0; i <= PLANES.length; i++) {
    var k = planeKey(i), p = env.layers.present(k);
    var x = p ? p.cx : 0;
    if (i < PLANES.length) {
      x = wrapNorm(x, g.W);
      ui.to(env, k, { cx: x, duration: 0 });
    }
    offs.push(x);
  }
  return offs;
}

function panPlanes(env, g, base, dx, duration, ease) {
  var maxShift = g.W * 1.45;   // tiles cover +-2W around a re-seated plane
  var out = [];
  for (var i = 0; i <= PLANES.length; i++) {
    var shift = clampN(dx * planeFactor(i), -maxShift, maxShift);
    var x = base[i] + shift;
    ui.to(env, planeKey(i), { cx: x, duration: duration, ease: ease });
    out.push(x);
  }
  return out;
}

function currentTheta(env, fallback) {
  var p = env.layers.present(K_WHEEL);
  return p ? p.rotation : fallback;
}

function animates(env) { return layersAnimate(env); }

// Forward sweep to a chip's time, 45 degrees per linear segment, so the
// opacity tweens (which are linear between endpoints) track the sun.
function startSweep(env, target) {
  var from = currentTheta(env, env.state.theta);
  var delta = (((target - from) % 360) + 360) % 360;
  if (delta < 0.5) return false;
  var to = from + delta;
  env.state.theta = to;
  if (!animates(env)) { _sweep = null; setTime(env, to, 0, 'linear'); return true; }
  var pts = [], steps = Math.max(1, Math.ceil(delta / 45));
  for (var i = 1; i <= steps; i++) pts.push(from + delta * i / steps);
  _sweep = { points: pts, seg: Math.round(Math.max(180, 1600 * delta / 360 / steps)) };
  stepSweep(env);
  return true;
}

// Declare the next segment; the render that follows reconciles it.
function stepSweep(env) {
  if (!_sweep) return;
  setTime(env, _sweep.points.shift(), _sweep.seg, 'linear');
  if (_sweep.points.length) {
    _sweep.nextAt = Date.now() + _sweep.seg - 12;
    env.timeout(_sweep.seg - 8);
  } else {
    _sweep = null;
  }
}

// A lantern is a tree node, so it is born in the next layout pass (the caller
// repaints); render() then sends it up (launchLanterns).
function spawnLantern(env, g, sx, sy) {
  var lp = env.layers.present(K_LANTERNS);
  if (!lp) return false;
  if (_lanterns.length >= LANTERN_MAX) _lanterns.shift();   // its exit is instant
  // Plane-local point under the finger: screen minus the root and node origins.
  _lanterns.push({ n: _lanternSeq++ % 64, x: sx - lp.cx, y: sy - g.sy - lp.cy,
                   born: Date.now(), life: animates(env) ? 9000 : 1e9 });
  env.state.lanterns = (env.state.lanterns || 0) + 1;
  return true;
}

function launchLanterns(env, g) {
  for (var i = 0; i < _lanterns.length; i++) {
    var ln = _lanterns[i];
    if (ln.launched) continue;
    var key = kLantern(ln.n), lx = ln.x, ly = ln.y;
    ln.launched = true;
    ui.to(env, key, { cx: lx, cy: ly, opacity: 1, scale: 1, rotation: 0, duration: 0 });
    var drift = (lx % 7) - 3;
    if (animates(env)) {
      ui.to(env, key, { cy: ly - g.sh * 0.9, cx: lx + drift * g.lantern.w, opacity: 0,
                        rotation: drift * 3, duration: ln.life, ease: 'linear' });
    } else {
      // INK: rise a short way and stay lit.
      ui.to(env, key, { cy: ly - g.sh * 0.12, duration: 0 });
    }
  }
}

function popLantern(env, n) {
  for (var i = 0; i < _lanterns.length; i++) {
    var ln = _lanterns[i];
    if (ln.n !== n || ln.popped) continue;
    ln.popped = true;
    ln.born = Date.now();
    ln.life = 320;
    ui.to(env, kLantern(n), { scale: 2.2, opacity: 0, duration: animates(env) ? 320 : 0, ease: 'linear' });
    env.state.popped = (env.state.popped || 0) + 1;
    return true;
  }
  return false;
}

function stepPan(env, g, dx) {
  var base = grabPlanes(env, g);
  var anim = animates(env);
  env.state.offs = panPlanes(env, g, base, dx, anim ? 620 : 0, 'spring');
}

// ---- widget ---------------------------------------------------------------

module.exports = {
  init: function(env) {
    initState(env, { theta: -40, offs: null, lanterns: 0, popped: 0 });
    // Texture ids do not survive an engine reload but env.cache does: drop the
    // tree's remembered ids so every canvas repaints instead of binding a stranger.
    if (env.cache) env.cache('_ui.textures', null);
  },

  // The whole scene. Runs before render() on every frame.
  layout: function(env) {
    if (!env.ui || !env.layers || !env.layers.paint || !env.layers.configure) return null;
    var g = geometry(env, _top != null ? _top : headerBottom(env));
    // A new stage size: drop the layers so the tree re-creates every node where
    // it settles (instead of animating there) and repaints at the new size.
    if (G && G.key !== g.key) { env.layers.discard(K_SCENE + '/'); _lanterns = []; _grab = null; }
    G = g;
    if (!_time) _time = { theta: env.state.theta, tr: STILL };
    if (_sweep && Date.now() >= _sweep.nextAt) stepSweep(env);
    var now = Date.now(), keep = [];
    for (var i = 0; i < _lanterns.length; i++)
      if (now - _lanterns[i].born <= _lanterns[i].life + 200) keep.push(_lanterns[i]);
    _lanterns = keep;
    return sceneTree(env, g);
  },

  onInput: function(events, env) {
    if (!env.layers || !G) return false;
    var g = G, s = env.state, anim = animates(env), repaint = false, handled = false;
    for (var i = 0; i < events.length; i++) {
      var ev = events[i] || {}, kind = ev.kind, hit = ev.hit || '';
      var drag = ev.drag || null, touch = ev.touch || null;

      if (kind === 'tap' && hit) {
        if (hit.indexOf('dio_lantern:') === 0) {
          handled = true;
          if (popLantern(env, +hit.slice(12))) repaint = repaint || !anim;
          continue;
        }
        for (var c = 0; c < CHIPS.length; c++) if (CHIPS[c].id === hit) {
          handled = true;
          if (startSweep(env, CHIPS[c].theta)) repaint = true;
        }
        if (hit === 'dio_left' || hit === 'dio_right') {
          handled = true;
          stepPan(env, g, (hit === 'dio_left' ? 1 : -1) * g.W / 3);
          repaint = repaint || !anim;
        }
        continue;
      }
      if (kind === 'tap' && touch && touch.y >= g.sy && touch.y < g.sy + g.sh) {
        handled = true;
        if (spawnLantern(env, g, touch.x, touch.y)) repaint = true;   // a new tree node
        continue;
      }
      if (kind === 'key') {
        var key = ev.key;
        if (key === 'ArrowLeft' || key === 'ArrowRight') {
          stepPan(env, g, (key === 'ArrowLeft' ? 1 : -1) * g.W / 3);
          handled = true; repaint = repaint || !anim;
        } else if (key === 'ArrowUp' || key === 'ArrowDown') {
          _sweep = null;
          var th = currentTheta(env, s.theta) + (key === 'ArrowUp' ? 45 : -45);
          s.theta = th;
          setTime(env, th, anim ? 700 : 0, 'spring');
          handled = true; repaint = true;
        } else if (key === 'Enter' || key === ' ' || key === 'l') {
          spawnLantern(env, g, g.W / 2, g.sy + g.sh * 0.6);
          handled = true; repaint = true;
        }
        continue;
      }

      if ((kind === 'drag' || kind === 'dragend') && drag) {
        if (!_grab && drag.startY != null && (drag.startY < g.sy || drag.startY >= g.sy + g.sh)) continue;
        handled = true;
        var t = drag.timeMs || Date.now();
        if (!_grab) {
          _sweep = null;
          _grab = { sx: drag.startX, sy: drag.startY, axis: '', base: grabPlanes(env, g),
                    theta: currentTheta(env, s.theta), samples: [] };
          if (anim) driveTime(env, _grab.theta);   // stop a spin
        }
        var dx = (drag.x || 0) - _grab.sx, dy = (drag.y || 0) - _grab.sy;
        _grab.samples.push({ x: drag.x || 0, y: drag.y || 0, t: t });
        if (_grab.samples.length > 4) _grab.samples.shift();
        if (!_grab.axis && Math.abs(dx) + Math.abs(dy) > 14)
          _grab.axis = Math.abs(dx) >= Math.abs(dy) ? 'x' : 'y';
        var ended = kind === 'dragend' || drag.ended || !drag.active;
        var spin = 180 / g.sh;                       // degrees per pixel
        if (!ended) {
          // VSYNC: the scene follows the finger, no JS render. INK: nothing
          // moves until release.
          if (anim && _grab.axis === 'x') panPlanes(env, g, _grab.base, dx, 0, 'linear');
          else if (anim && _grab.axis === 'y') driveTime(env, _grab.theta - dy * spin);
          continue;
        }
        // Release: velocity over the last samples, then one target.
        var sm = _grab.samples, v0 = sm[0], v1 = sm[sm.length - 1], dt = Math.max(1, v1.t - v0.t);
        var vx = sm.length > 1 ? (v1.x - v0.x) / dt : 0, vy = sm.length > 1 ? (v1.y - v0.y) / dt : 0;
        if (_grab.axis === 'x') {
          var coast = anim ? clampN(vx * 320, -g.W * 0.8, g.W * 0.8) : 0;
          s.offs = panPlanes(env, g, _grab.base, dx + coast, anim ? 1100 : 0, anim ? 'spring' : 'linear');
          if (anim) env.timeout(1200);               // HUD stats after the coast
          repaint = repaint || !anim;
        } else if (_grab.axis === 'y') {
          var spinV = anim ? clampN(-vy * 320 * spin, -60, 60) : 0;
          var th2 = _grab.theta - dy * spin + spinV;
          s.theta = th2;
          setTime(env, th2, anim ? 900 : 0, anim ? 'spring' : 'linear');
          repaint = true;                            // the clock label + the tree
        }
        _grab = null;
        continue;
      }
      if (kind === 'cancel') _grab = null;
    }
    return handled ? { handled: true, repaint: repaint } : repaint;
  },

  // Immediate-mode base under the layers: header, day sky, HUD.
  render: function(ctx, env) {
    if (!env.layers || !env.layers.paint || !env.layers.configure) {
      drawUnavailable(ctx, env, 'Diorama', 'This host has no retained-layer compositor (env.layers).');
      return;
    }
    var s = env.state;
    ctx.clear(THEME.bg);
    ctx.setColor(THEME.ink);
    var top = drawHeader(ctx, env, 'Diorama');
    var g = G;
    if (!g || g.sy !== top) {
      // headerBottom() disagreed with drawHeader: trust the drawn header from
      // now on and let the next layout() rebuild the tree there.
      env.log('diorama: header top ' + (g && g.sy) + ' != ' + top);
      _top = top;
      g = geometry(env, top);
      env.timeout(1);
    } else {
      launchLanterns(env, g);
    }

    // Base: the day sky under the scene, the HUD under it.
    // Blue on a color panel; plain paper on e-ink, where the light tint only
    // dithers into a gray wash.
    ctx.setColor(env.screen && env.screen.eink ? '#FFFFFF' : '#bfe3f5');
    ctx.fillRect(0, g.sy, g.W, g.sh);

    var hy = g.hudY + GAP;
    ctx.setColor(THEME.ink);
    ctx.fillRect(0, g.hudY, g.W, RULE);
    // Arrows just wide enough for the glyph (touch floor still applies via
    // chipH height); the chips share the rest at a size every label fits.
    ctx.setFont(FONT.body);
    var arrowW = Math.min(g.chipH, Math.max(uiMinTouchPx(env), buttonWidth(ctx, '\u25C0') + GAP * 2));
    var gap = GAP, inner = g.W - PAD * 2 - arrowW * 2 - gap * 5;
    var chipW = Math.floor(inner / CHIPS.length), x = PAD;
    var chipSize = FONT.body;
    for (; chipSize > FONT.small; chipSize--) {
      ctx.setFont(chipSize, 'bold');
      var widest = 0;
      for (var ci = 0; ci < CHIPS.length; ci++) widest = Math.max(widest, ctx.measureText(CHIPS[ci].label).width);
      if (widest <= chipW - GAP * 2) break;
    }
    ctx.setFont(FONT.body);
    drawButton(ctx, env, '◀', x, hy, arrowW, g.chipH, 'dio_left');
    x += arrowW + gap;
    var period = periodOf(s.theta);
    for (var c = 0; c < CHIPS.length; c++) {
      drawButton(ctx, env, CHIPS[c].label, x, hy, chipW, g.chipH, CHIPS[c].id,
                 { filled: CHIPS[c].id === period, size: chipSize });
      x += chipW + gap;
    }
    drawButton(ctx, env, '▶', g.W - PAD - arrowW, hy, arrowW, g.chipH, 'dio_right');

    var st = env.layers.stats();
    var cad = st.cadence || (animates(env) ? 'vsync' : 'ink');
    var comp = st.gpu ? 'gpu' : (st.compositor || 'cpu');
    var line = clockText(s.theta) + '   ' + st.count + ' layers · ' + cad + ' · ' + comp;
    if (cad === 'vsync' && st.fps > 0) line += ' · ' + Math.round(st.fps) + ' fps';
    ctx.setFont(FONT.small);
    ctx.setColor(THEME.ink);
    ctx.fillText(line, PAD, hy + g.chipH + GAP, g.W - PAD * 2);
    s.stats = { count: st.count, cadence: cad, compositor: comp, damage: st.damage,
                fps: st.fps, p95: st.p95Ms, anims: st.activeAnimations };
  },

  destroy: function(env) {
    _grab = null; _sweep = null; _lanterns = []; G = null; _top = null; _time = null; _fingerTime = false;
    uiDropScope(env);
  }
};
