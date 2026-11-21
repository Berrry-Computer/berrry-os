// Diorama -- a paper-cut valley you can fling, with a sky you can turn.
//
// A layer-engine showpiece: JS paints each piece of scenery ONCE into a
// texture, then only ever sets targets. Every frame of motion -- parallax pan,
// fling, the sky wheel turning, day fading into night, lanterns drifting up --
// is composed by the engine (Android GL worker, iOS Core Animation, CPU
// compositor elsewhere) with no JS render.
//
// env.layers features it leans on:
//   paint() + useTexture()  seamless scenery tiles painted once with the
//                           ordinary ctx; one texture shared by 5 tiles/plane
//   layout() + env.ui       the static skeleton (clip root, wheel pivot, moon)
//                           is a declared tree; the moving parts hang off it
//   configure({parent})     a scene graph: root (clip) > plane nodes > tiles;
//                           root > sky wheel > sun, moon, halo, 90 stars
//   configure({anchorX/Y})  2x2 invisible group nodes anchored at their origin,
//                           so a child's cx/cy is plane-local
//   configure({clip})       the root clips every descendant to the stage
//   to()                    pan = ONE to() per plane node (its 10 tiles follow);
//                           time = ONE rotation on the wheel (92 layers swing);
//                           duration 0 while the finger is down, spring fling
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

// Module scope, not env.cache: texture ids and layer slots are only valid for
// the engine that minted them, and this file re-evaluates when that engine
// does (hot reload, .so swap).
var _tex = {};
var G = null;             // geometry of the last render
var _grab = null;         // the live gesture
var _lanterns = [];       // {key, born, life, popped}
var _lanternSeq = 0;
var _sweep = null;        // chained clock sweep {points, seg, nextAt}

// Layers layout() declares through the env.ui tree. The reconciler keys them by
// tree path, so imperative code addresses them by these full keys. Only the
// layers whose transform and opacity never move away from their declared value
// live in the tree (see layout()): everything a to() drives stays imperative.
var K_ROOT = 'root/dio/dio:root';
var K_WHEEL = 'root/dio/dio:wheel';
var _top = null;          // drawHeader's real bottom, once it disagrees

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
  var chipH = 72;
  var hudH = chipH + GAP * 3 + FONT.small + GAP;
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

// paint() once per (name, size); re-paint if the engine lost the id.
function texture(env, name, w, h, fn) {
  var k = name + ':' + w + 'x' + h;
  if (_tex[k]) return _tex[k];
  var id = env.layers.paint(w, h, fn);
  if (id && env.layers.upload) env.layers.upload(id);
  _tex[k] = id;
  return id;
}

function useTex(env, key, name, w, h, fn) {
  var id = texture(env, name, w, h, fn);
  if (id && !env.layers.useTexture(key, id)) {
    delete _tex[name + ':' + w + 'x' + h];
    id = texture(env, name, w, h, fn);
    if (id) env.layers.useTexture(key, id);
  }
}

// ---- scene declaration ----------------------------------------------------

// An invisible 2x2 group node whose origin is its anchor: children use
// node-local coordinates, and to({cx, cy}) moves the whole subtree.
function node(env, key, parent, x, y, z, fresh) {
  var o = { w: 2, h: 2, radius: 0, z: z, opacity: 0, fill: '#000000', border: '#000000', label: '' };
  if (fresh) { o.cx = x; o.cy = y; }
  env.layers.card(key, o);
  env.layers.configure(key, { anchorX: 0, anchorY: 0, parent: parent });
}

// ---- the declared tree ----------------------------------------------------

// Height of drawHeader's band without drawing it: layout() runs before
// render() and needs the stage top. render() checks it against the real one.
function headerBottom(env) {
  if (isEmbedded(env)) return PAD;
  return uiHeaderTopInset(env) + PAD - 4 + FONT.back + 14 + GAP + uiPx(env, 2) + RULE + GAP * 2;
}

function noDraw() {}

// The tree's version of node(): a 2x2 group whose origin is its anchor. A tree
// card is always declared at opacity 1, so the group is a canvas with an empty
// (transparent) texture instead of an opacity-0 card. x/y are the anchor point
// in the parent's space; the reconciler centres a card on x + w/2.
function uiGroup(ui, key, parent, x, y, extra) {
  var o = { key: key, x: x - 1, y: y - 1, w: 2, h: 2, z: 0, anchorX: 0, anchorY: 0,
            draw: noDraw, deps: 0, transition: { duration: 0 } };
  if (parent) o.parent = parent;
  if (extra && extra.clip) o.clip = extra.clip;
  return ui.canvas(o).enter({ opacity: 1, scale: 1 });
}

// The scene's static skeleton: the clipping root, the sky wheel's pivot and
// the moon. These are exactly the layers whose position, scale and opacity
// stay at their declared values -- the reconciler re-targets all three on
// every pass (to({cx, cy, opacity: 1, scale: 1})), so a layer a to() fades,
// pans or pops (night sky, glow, halo, sun, stars, plane nodes and tiles,
// lanterns) cannot be a tree node without being yanked back. Those stay
// imperative in declareScene(), parented onto these keys. The wheel's
// rotation is not a field the reconciler writes, so applyTime still turns it.
function sceneTree(env, g) {
  var ui = env.ui;
  var moonS = Math.round(g.sunR * 1.5);
  var moon = ui.canvas({
    key: 'dio:moon', parent: K_WHEEL, x: -moonS / 2, y: g.orbit - moonS / 2, w: moonS, h: moonS,
    z: 6, deps: [moonS], transition: { duration: 0 },
    draw: function(c) { paintMoon(c, moonS); }
  }).enter({ opacity: 1, scale: 1 });
  var wheel = uiGroup(ui, 'dio:wheel', K_ROOT, g.wheelX, g.wheelY, null);
  var root = uiGroup(ui, 'dio:root', null, 0, g.sy, { clip: { x: 0, y: 0, w: g.W, h: g.sh } });
  // Flat, parents first. The engine scene graph comes from `parent`, not from
  // tree nesting, and the reconciler creates a nested node AFTER its children
  // (post-order flatten), so a child naming its tree parent would be
  // configured against a key that does not exist yet on the first frame.
  // A fill-less zstack is not a layer: it only scopes the keys.
  return ui.zstack({ key: 'dio' }, [root, wheel, moon]);
}

function child(env, key, parent, spec, cx, cy, fresh) {
  if (fresh) { spec.cx = cx; spec.cy = cy; }
  env.layers.card(key, spec);
  env.layers.configure(key, { parent: parent });
}

function declareScene(env, g) {
  var L = env.layers, s = env.state;
  // The root, wheel and moon come from layout()'s tree, reconciled before this
  // render, so they exist already; the night sky is the first imperative layer.
  var fresh = !L.present('dio:nightsky');
  var theta = s.theta;
  var offs = s.offs || [];

  // Sky: the day blue is the immediate-mode base; night is one card over it.
  child(env, 'dio:nightsky', K_ROOT,
        { w: g.W, h: g.sh, radius: 0, z: 2, fill: '#101c3d', border: '#101c3d', label: '' },
        g.W / 2, g.sh / 2, fresh);

  // Sunset glow: flat bands over the lower sky, faded in around the horizon.
  var glowTop = Math.round(g.sh * 0.12), glowH = Math.round(g.sh * 0.5);
  child(env, 'dio:glow', K_ROOT, { w: g.W, h: glowH, radius: 0, z: 3, fill: '#f6a26b',
        border: '#f6a26b', label: '' }, g.W / 2, glowTop + glowH / 2, fresh);
  useTex(env, 'dio:glow', 'glow', g.W, glowH, function(c) { paintGlow(c, g.W, glowH); });

  // The sky wheel (a tree node, with the moon): sun, dusk halo and the stars
  // hang off it too. Its rotation is a to() target, so it is seeded here.
  if (fresh) L.to(K_WHEEL, { rotation: theta, duration: 0 });
  var haloS = g.sunR * 7;
  child(env, 'dio:halo', K_WHEEL, { w: haloS, h: haloS, radius: 0, z: 4, fill: '#fd8a52',
        border: '#fd8a52', label: '' }, 0, -g.orbit, fresh);
  useTex(env, 'dio:halo', 'halo', haloS, haloS, function(c) { paintHalo(c, haloS); });
  var sunS = g.sunR * 2;
  child(env, 'dio:sun', K_WHEEL, { w: sunS, h: sunS, radius: 0, z: 6, fill: '#ffd54a',
        border: '#ffd54a', label: '' }, 0, -g.orbit, fresh);
  useTex(env, 'dio:sun', 'sun', sunS, sunS, function(c) { paintSun(c, sunS); });

  var R = rng(4242), rMax = Math.sqrt(g.W * g.W / 4 + g.wheelY * g.wheelY) * 1.05;
  var rMin = g.orbit * 0.25;
  for (var i = 0; i < STAR_COUNT; i++) {
    var a = R() * TAU, rr = rMin + Math.sqrt(R()) * (rMax - rMin);
    var sz = g.star + (R() < 0.15 ? g.star : 0);
    var key = 'dio:star:' + i;
    child(env, key, K_WHEEL, { w: sz, h: sz, radius: Math.floor(sz / 2), z: 5,
          fill: '#ffffff', border: '#fff7d6', label: '', opacity: 0 },
          Math.cos(a) * rr, Math.sin(a) * rr, fresh);
  }

  // Depth planes: a node per plane, five tiles sharing one texture (two with
  // the night variant crossfading on top).
  for (var p = 0; p < PLANES.length; p++) {
    var pl = PLANES[p], band = g.bands[p], pk = 'dio:plane:' + pl.id;
    var o = typeof offs[p] === 'number' ? offs[p] : 0;
    node(env, pk, K_ROOT, wrapNorm(o, g.W), band.top, 0, fresh);
    for (var vi = 0; vi < (pl.night ? 2 : 1); vi++) {
      var night = vi === 1;
      for (var k = 0; k < TILE_K.length; k++) {
        var tk = pk + (night ? ':n' : ':d') + TILE_K[k];
        child(env, tk, pk, { w: g.W, h: band.h, radius: 0, z: pl.z + vi, fill: '#000000',
              border: '#000000', label: '' }, TILE_K[k] * g.W + g.W / 2, band.h / 2, fresh);
        (function(id, nt, bh) {
          useTex(env, tk, id + (nt ? ':night' : ':day'), g.W, bh,
                 function(c) { paintPlane(c, id, nt, g.W, bh, g); });
        })(pl.id, night, band.h);
      }
    }
  }
  node(env, 'dio:lanterns', K_ROOT,
       typeof offs[PLANES.length] === 'number' ? offs[PLANES.length] : 0,
       g.bands[LANTERN_PLANE].top, 0, fresh);

  // Lanterns alive from earlier gestures: re-declare to keep them.
  var now = Date.now(), keep = [];
  for (var li = 0; li < _lanterns.length; li++) {
    var ln = _lanterns[li];
    if (now - ln.born > ln.life + 200) continue;
    keep.push(ln);
    declareLantern(env, g, ln.key, 0, 0, false);
  }
  _lanterns = keep;

  if (fresh) applyTime(env, g, theta, 0, 'linear');
  return fresh;
}

function declareLantern(env, g, key, x, y, fresh) {
  var lw = g.lantern.w, lh = g.lantern.h;
  child(env, key, 'dio:lanterns', { w: lw, h: lh, radius: 0, z: 14, fill: '#ff8f3a',
        border: '#ff8f3a', label: '', hit: 'dio_lantern:' + key }, x, y, fresh);
  useTex(env, key, 'lantern', lw, lh, function(c) { paintLantern(c, lw, lh); });
}

// ---- motion: every call below sets a target, the engine does the frames ----

function planeKey(i) { return i < PLANES.length ? 'dio:plane:' + PLANES[i].id : 'dio:lanterns'; }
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
      env.layers.to(k, { cx: x, duration: 0 });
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
    env.layers.to(planeKey(i), { cx: x, duration: duration, ease: ease });
    out.push(x);
  }
  return out;
}

function applyTime(env, g, theta, duration, ease) {
  var L = env.layers, n = nightOf(theta), d = duskOf(theta);
  L.to(K_WHEEL, { rotation: theta, duration: duration, ease: ease });
  L.to('dio:nightsky', { opacity: n * 0.96, duration: duration, ease: ease });
  L.to('dio:halo', { opacity: d * 0.55, duration: duration, ease: ease });
  L.to('dio:glow', { opacity: d * 0.9, duration: duration, ease: ease });
  L.to('dio:sun', { opacity: 1 - n * 0.6, duration: duration, ease: ease });
  for (var k = 0; k < TILE_K.length; k++)
    L.to('dio:plane:cloud:d' + TILE_K[k], { opacity: 1 - n * 0.75, duration: duration, ease: ease });
  for (var p = 1; p < PLANES.length; p++)
    for (var t = 0; t < TILE_K.length; t++)
      L.to('dio:plane:' + PLANES[p].id + ':n' + TILE_K[t], { opacity: n, duration: duration, ease: ease });
  // One to() per star. layerBatch (env.layers.buffer) would make this one
  // native commit, but buffer() crashes the QuickJS engine today (see the
  // report: shared_array passes argc 1 to JS_NewTypedArray).
  for (var i = 0; i < STAR_COUNT; i++) {
    var tw = 0.45 + ((i * 37) % 11) / 20;            // per-star brightness
    L.to('dio:star:' + i, { opacity: clampN(n * 1.3 - 0.3, 0, 1) * tw,
                            duration: duration, ease: ease });
  }
}

function currentTheta(env, fallback) {
  var p = env.layers.present(K_WHEEL);
  return p ? p.rotation : fallback;
}

function animates(env) { return layersAnimate(env); }

// Forward sweep to a chip's time, 45 degrees per linear segment, so the
// opacity tweens (which are linear between endpoints) track the sun.
function startSweep(env, g, target) {
  var from = currentTheta(env, env.state.theta);
  var delta = (((target - from) % 360) + 360) % 360;
  if (delta < 0.5) return false;
  var to = from + delta;
  env.state.theta = to;
  if (!animates(env)) { _sweep = null; applyTime(env, g, to, 0, 'linear'); return true; }
  var pts = [], steps = Math.max(1, Math.ceil(delta / 45));
  for (var i = 1; i <= steps; i++) pts.push(from + delta * i / steps);
  _sweep = { points: pts, seg: Math.round(Math.max(180, 1600 * delta / 360 / steps)) };
  stepSweep(env, g);
  return true;
}

function stepSweep(env, g) {
  if (!_sweep) return;
  var th = _sweep.points.shift();
  applyTime(env, g, th, _sweep.seg, 'linear');
  if (_sweep.points.length) {
    _sweep.nextAt = Date.now() + _sweep.seg - 12;
    env.timeout(_sweep.seg - 8);
  } else {
    _sweep = null;
  }
}

function spawnLantern(env, g, sx, sy) {
  var lp = env.layers.present('dio:lanterns');
  if (!lp) return false;
  if (_lanterns.length >= LANTERN_MAX) {
    var old = _lanterns.shift();
    env.layers.to(old.key, { opacity: 0, duration: 0 });
  }
  var key = 'dio:lantern:' + (_lanternSeq++ % 64);
  // Plane-local point under the finger: screen minus the root and node origins.
  var lx = sx - lp.cx, ly = sy - g.sy - lp.cy;
  declareLantern(env, g, key, lx, ly, true);
  env.layers.to(key, { cx: lx, cy: ly, opacity: 1, scale: 1, rotation: 0, duration: 0 });
  var drift = (lx % 7) - 3;
  if (animates(env)) {
    var life = 9000;
    env.layers.to(key, { cy: ly - g.sh * 0.9, cx: lx + drift * g.lantern.w, opacity: 0,
                         rotation: drift * 3, duration: life, ease: 'linear' });
    _lanterns.push({ key: key, born: Date.now(), life: life });
  } else {
    // INK: rise a short way and stay lit.
    env.layers.to(key, { cy: ly - g.sh * 0.12, duration: 0 });
    _lanterns.push({ key: key, born: Date.now(), life: 1e9 });
  }
  env.state.lanterns = (env.state.lanterns || 0) + 1;
  return true;
}

function popLantern(env, key) {
  for (var i = 0; i < _lanterns.length; i++) {
    var ln = _lanterns[i];
    if (ln.key !== key || ln.popped) continue;
    ln.popped = true;
    ln.born = Date.now();
    ln.life = 320;
    env.layers.to(key, { scale: 2.2, opacity: 0, duration: animates(env) ? 320 : 0, ease: 'linear' });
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
    // tree's remembered ids so the moon repaints instead of binding a stranger.
    if (env.cache) env.cache('_ui.textures', null);
  },

  // Geometry and the declared skeleton. Runs before render() on every frame;
  // the reconciler keeps the three tree layers, render() declares the rest.
  layout: function(env) {
    if (!env.ui || !env.layers || !env.layers.paint || !env.layers.configure) return null;
    var g = geometry(env, _top != null ? _top : headerBottom(env));
    if (G && G.key !== g.key) { env.layers.discard('dio:'); _tex = {}; }
    G = g;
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
          if (popLantern(env, hit.slice(12))) repaint = repaint || !anim;
          continue;
        }
        for (var c = 0; c < CHIPS.length; c++) if (CHIPS[c].id === hit) {
          handled = true;
          if (startSweep(env, g, CHIPS[c].theta)) repaint = true;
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
        if (spawnLantern(env, g, touch.x, touch.y)) repaint = repaint || !anim;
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
          applyTime(env, g, th, anim ? 700 : 0, 'spring');
          handled = true; repaint = true;
        } else if (key === 'Enter' || key === ' ' || key === 'l') {
          spawnLantern(env, g, g.W / 2, g.sy + g.sh * 0.6);
          handled = true; repaint = repaint || !anim;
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
          if (anim) applyTime(env, g, _grab.theta, 0, 'linear');   // stop a spin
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
          else if (anim && _grab.axis === 'y') applyTime(env, g, _grab.theta - dy * spin, 0, 'linear');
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
          applyTime(env, g, th2, anim ? 900 : 0, anim ? 'spring' : 'linear');
          repaint = true;                            // the clock label
        }
        _grab = null;
        continue;
      }
      if (kind === 'cancel') _grab = null;
    }
    return handled ? { handled: true, repaint: repaint } : repaint;
  },

  render: function(ctx, env) {
    if (!env.layers || !env.layers.paint || !env.layers.configure) {
      drawUnavailable(ctx, env, 'Diorama', 'This host has no retained-layer compositor (env.layers).');
      return;
    }
    var s = env.state;
    ctx.clear('#FFFFFF');
    ctx.setColor('#000000');
    var top = drawHeader(ctx, env, 'Diorama');
    var g = G;
    if (!g || g.sy !== top) {
      // headerBottom() disagreed with drawHeader: trust the drawn header from
      // now on and let the next layout() move the tree there.
      env.log('diorama: header top ' + (g && g.sy) + ' != ' + top);
      _top = top;
      g = geometry(env, top);
      if (G && G.key !== g.key) { env.layers.discard('dio:'); _tex = {}; }
      G = g;
      env.timeout(1);
    }

    // Base: the day sky under the scene, the HUD under it.
    ctx.setColor('#bfe3f5');
    ctx.fillRect(0, g.sy, g.W, g.sh);
    declareScene(env, g);
    if (_sweep && Date.now() >= _sweep.nextAt) stepSweep(env, g);

    var hy = g.hudY + GAP;
    ctx.setColor('#000000');
    ctx.fillRect(0, g.hudY, g.W, RULE);
    var arrowW = 72, gap = GAP, inner = g.W - PAD * 2 - arrowW * 2 - gap * 5;
    var chipW = Math.floor(inner / CHIPS.length), x = PAD;
    ctx.setFont(FONT.body);
    drawButton(ctx, env, '◀', x, hy, arrowW, g.chipH, 'dio_left');
    x += arrowW + gap;
    var period = periodOf(s.theta);
    for (var c = 0; c < CHIPS.length; c++) {
      drawButton(ctx, env, CHIPS[c].label, x, hy, chipW, g.chipH, CHIPS[c].id,
                 { filled: CHIPS[c].id === period });
      x += chipW + gap;
    }
    drawButton(ctx, env, '▶', g.W - PAD - arrowW, hy, arrowW, g.chipH, 'dio_right');

    var st = env.layers.stats();
    var cad = st.cadence || (animates(env) ? 'vsync' : 'ink');
    var comp = st.gpu ? 'gpu' : (st.compositor || 'cpu');
    var line = clockText(s.theta) + '   ' + st.count + ' layers · ' + cad + ' · ' + comp;
    if (cad === 'vsync' && st.fps > 0) line += ' · ' + Math.round(st.fps) + ' fps';
    ctx.setFont(FONT.small);
    ctx.setColor('#000000');
    ctx.fillText(line, PAD, hy + g.chipH + GAP, g.W - PAD * 2);
    s.stats = { count: st.count, cadence: cad, compositor: comp, damage: st.damage,
                fps: st.fps, p95: st.p95Ms, anims: st.activeAnimations };
  },

  destroy: function(env) {
    _grab = null; _sweep = null; _lanterns = []; G = null; _top = null;
  }
};
