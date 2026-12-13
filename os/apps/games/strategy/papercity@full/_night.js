// Paper City at Night: the city in 3D, for GL hosts on a VSYNC panel.
//
// The same state the 2D map edits (s.kind, s.lvl, s.terrain), drawn as one
// depth-buffered app GL surface (docs/gpu-layer-engine.md, "App GL: 3D")
// shown in a card over the map rect:
//   sky      a full-screen quad: gradient, sun, stars, moon (world directions
//            from the inverse view-projection, so they turn with the camera)
//   meshes   ground (terrain, roads, water) and buildings in four row chunks:
//            boxes, gable roofs, tanks and stacks from the game's CATALOG,
//            the stadium bowl, the runway; windows are drawn by the fragment
//            shader (lit fraction by zone, level and the hour)
//   glow     additive quads: streetlight pools and bulbs, traffic moving
//            along the roads, aviation beacons, stadium floodlights, runway
//            chase lights
// Day and night come from one clock in the shaders (a 96 s day starting at
// dusk, off the engine's time slot), the batch repeats, so a still camera
// costs no JS per frame. A camera move commits a new batch; a city change
// rewrites the chunk buffers with gl.updateBuffer (resources are never
// freed, so geometry reuses its buffers).
//
// Input (handled by the game while s.night is on): one-finger drag orbits,
// pinch zooms, double tap resets the camera, a tap picks the cell under the
// finger (a ray marched through the cell heights) for the inspector.
// Keys: arrows orbit / tilt, +/- zoom, 0 resets, t skips ahead three hours.

var M = require('_mat4');

var G = null;          // the game's tables and helpers (setup)
var _r = null;         // GL resources on the live engine
var _surfaces = {};    // 'w×h' -> surface, reused across sizes on this engine
var _batchSig = '';
var _geoSig = '';
var _heights = null;   // per cell: the top of what stands there
var _aabbs = [];       // picking: [x0, y0, z0, x1, y1, z1, c, r] per solid box
var _cam = null;       // last camera {vp, ivp, eye, rect}
var _orbit = null;     // live drag/pinch start
var CHUNKS = 4, CHUNK_ROWS = 8, MAX_V = 65000;
var STRIDE = 11;       // pos3 normal3 colour3 win2 (floats)
var GSTRIDE = 16;      // centre3 corner2 move4 param4 colour3

function setup(tables) { G = tables; }

function available(env) {
  var Ly = env.layers;
  if (!Ly || !Ly.gl || !Ly.gl.createIndexBuffer || !Ly.gl.attrib || !Ly.gl.updateBuffer) return false;
  if (!hostSupports(env, 'appGl') || !layersAnimate(env)) return false;
  var st = Ly.stats && Ly.stats();
  return !!(st && st.gpu);
}

// ── Camera ──────────────────────────────────────────────────────────────
function defaultCam(s, L) {
  return { yaw: 0.65, pitch: 0.34, dist: 20,
           tx: s.camX + L.vc / 2, tz: s.camY + L.vr / 2 };
}
function camState(s, L) {
  if (!s.ncam || typeof s.ncam.yaw !== 'number') s.ncam = defaultCam(s, L);
  var c = s.ncam;
  c.pitch = Math.max(0.12, Math.min(1.45, c.pitch));
  c.dist = Math.max(5, Math.min(64, c.dist));
  c.tx = Math.max(0, Math.min(G.COLS, c.tx)); c.tz = Math.max(0, Math.min(G.ROWS, c.tz));
  return c;
}
function camera(s, L, rect) {
  var c = camState(s, L);
  var cp = Math.cos(c.pitch);
  var eye = [c.tx + c.dist * cp * Math.sin(c.yaw), c.dist * Math.sin(c.pitch), c.tz + c.dist * cp * Math.cos(c.yaw)];
  var proj = M.perspective(Math.PI * 0.3, rect.w / rect.h, 0.25, 400);
  var view = M.lookAt(eye, [c.tx, 0, c.tz], [0, 1, 0]);
  var vp = M.multiply(proj, view);
  // Billboard axes: the view's right and up rows
  var right = [view[0], view[4], view[8]], up = [view[1], view[5], view[9]];
  return { vp: vp, ivp: M.invert(vp), eye: eye, right: right, up: up, rect: rect };
}

// ── Geometry ────────────────────────────────────────────────────────────
function hex(h) {
  var v = parseInt(h.slice(1), 16);
  return [((v >> 16) & 255) / 255, ((v >> 8) & 255) / 255, (v & 255) / 255];
}
function shade(c, k) { return [c[0] * k, c[1] * k, c[2] * k]; }

function Mesh() { this.v = []; this.i = []; this.n = 0; }
Mesh.prototype.vert = function (p, n, col, win) {
  this.v.push(p[0], p[1], p[2], n[0], n[1], n[2], col[0], col[1], col[2], win[0], win[1]);
};
// A planar quad a b c d (in order around it), wound so its front faces `out`.
Mesh.prototype.quad = function (a, b, c, d, out, col, win) {
  if (this.n + 4 > MAX_V) return;
  var n = M.norm(M.cross(M.sub(b, a), M.sub(c, a)));
  if (M.dot(n, out) < 0) { var t = b; b = d; d = t; n = [-n[0], -n[1], -n[2]]; }
  var base = this.n;
  this.vert(a, n, col, win); this.vert(b, n, col, win); this.vert(c, n, col, win); this.vert(d, n, col, win);
  this.n += 4;
  this.i.push(base, base + 1, base + 2, base, base + 2, base + 3);
};
Mesh.prototype.tri = function (a, b, c, out, col, win) {
  if (this.n + 3 > MAX_V) return;
  var n = M.norm(M.cross(M.sub(b, a), M.sub(c, a)));
  if (M.dot(n, out) < 0) { var t = b; b = c; c = t; n = [-n[0], -n[1], -n[2]]; }
  var base = this.n;
  this.vert(a, n, col, win); this.vert(b, n, col, win); this.vert(c, n, col, win);
  this.n += 3;
  this.i.push(base, base + 1, base + 2);
};
var W0 = [0, 0];
Mesh.prototype.box = function (x0, z0, x1, z1, y0, y1, wall, roof, win, noTop) {
  var Q = this;
  if (!noTop) Q.quad([x0, y1, z0], [x1, y1, z0], [x1, y1, z1], [x0, y1, z1], [0, 1, 0], roof, W0);
  Q.quad([x0, y0, z0], [x1, y0, z0], [x1, y1, z0], [x0, y1, z0], [0, 0, -1], wall, win);
  Q.quad([x0, y0, z1], [x1, y0, z1], [x1, y1, z1], [x0, y1, z1], [0, 0, 1], wall, win);
  Q.quad([x0, y0, z0], [x0, y0, z1], [x0, y1, z1], [x0, y1, z0], [-1, 0, 0], wall, win);
  Q.quad([x1, y0, z0], [x1, y0, z1], [x1, y1, z1], [x1, y1, z0], [1, 0, 0], wall, win);
};
// A gable roof over x0..x1, z0..z1 from y0, ridge rh above it along the
// longer side.
Mesh.prototype.gable = function (x0, z0, x1, z1, y0, rh, roof, gableCol) {
  var o = 0.025, Q = this, yr = y0 + rh;
  x0 -= o; z0 -= o; x1 += o; z1 += o;
  if (x1 - x0 >= z1 - z0) {
    var zm = (z0 + z1) / 2;
    Q.quad([x0, y0, z0], [x1, y0, z0], [x1, yr, zm], [x0, yr, zm], [0, 1, -1], roof, W0);
    Q.quad([x0, y0, z1], [x1, y0, z1], [x1, yr, zm], [x0, yr, zm], [0, 1, 1], roof, W0);
    Q.tri([x0, y0, z0], [x0, yr, zm], [x0, y0, z1], [-1, 0, 0], gableCol, W0);
    Q.tri([x1, y0, z0], [x1, yr, zm], [x1, y0, z1], [1, 0, 0], gableCol, W0);
  } else {
    var xm = (x0 + x1) / 2;
    Q.quad([x0, y0, z0], [x0, y0, z1], [xm, yr, z1], [xm, yr, z0], [-1, 1, 0], roof, W0);
    Q.quad([x1, y0, z0], [x1, y0, z1], [xm, yr, z1], [xm, yr, z0], [1, 1, 0], roof, W0);
    Q.tri([x0, y0, z0], [xm, yr, z0], [x1, y0, z0], [0, 0, -1], gableCol, W0);
    Q.tri([x0, y0, z1], [xm, yr, z1], [x1, y0, z1], [0, 0, 1], gableCol, W0);
  }
};
// An n-sided prism (r1 = 0: a cone) standing on cx, cz.
Mesh.prototype.cyl = function (cx, cz, r0, r1, y0, y1, sides, wall, top, win) {
  var Q = this;
  for (var k = 0; k < sides; k++) {
    var a0 = k / sides * Math.PI * 2, a1 = (k + 1) / sides * Math.PI * 2, am = (a0 + a1) / 2;
    var c0 = Math.cos(a0), s0 = Math.sin(a0), c1 = Math.cos(a1), s1 = Math.sin(a1);
    var out = [Math.cos(am), (r0 - r1) / Math.max(0.01, y1 - y0), Math.sin(am)];
    if (r1 > 0.001) {
      Q.quad([cx + c0 * r0, y0, cz + s0 * r0], [cx + c1 * r0, y0, cz + s1 * r0],
             [cx + c1 * r1, y1, cz + s1 * r1], [cx + c0 * r1, y1, cz + s0 * r1], out, wall, win);
      if (top) Q.tri([cx, y1, cz], [cx + c0 * r1, y1, cz + s0 * r1], [cx + c1 * r1, y1, cz + s1 * r1], [0, 1, 0], top, W0);
    } else {
      Q.tri([cx + c0 * r0, y0, cz + s0 * r0], [cx + c1 * r0, y0, cz + s1 * r0], [cx, y1, cz], out, wall, win);
    }
  }
};

var COL = {
  grass: hex('#6A9550'), grass2: hex('#5F8A48'), hill: hex('#8C9A5C'), forest: hex('#4A7539'),
  water: hex('#2B5C88'), bank: hex('#6B5B45'), road: hex('#3A3C41'), bridge: hex('#5A5C60'),
  park: hex('#7CB35E'), base: hex('#557F42'),
  lotR: hex('#86A866'), lotC: hex('#7E9DA6'), lotI: hex('#A39B72'),
  trunk: hex('#5A4030'), leaf: hex('#2F5C2C'), leaf2: hex('#3D6E33'),
  pole: hex('#2A2A2E')
};
var WALL = {
  house: hex('#E6D6B4'), windows: hex('#CFC9BE'), bands: hex('#B7C3CC'), stripes: hex('#9FB0BE'),
  awning: hex('#D9CDB4'), door: hex('#9C907E'), ribs: hex('#B2AEA4'), solid: hex('#8E4A3A'),
  garage: hex('#B23A2E')
};
var ROOF = {
  gable: hex('#A3533E'), flat: hex('#7A7D80'), dark: hex('#3B4048'), sign: hex('#7A7D80'),
  saw: hex('#857866'), tank: hex('#B9B6AC'), stack: hex('#7A3B2E'), letter: hex('#5B6E8C')
};
var KIND_TINT = {};   // per kind, a nudge to the wall colour
function zoneCode(G, kind) {
  return kind === G.K_RES ? 1 : kind === G.K_COM ? 2 : kind === G.K_IND ? 3 : 4;
}

// The world: x = column, z = row, one cell = one unit, y up.
function buildGeometry(s) {
  var COLS = G.COLS, ROWS = G.ROWS, K = s.kind, Lv = s.lvl, T = s.terrain;
  var ground = new Mesh(), chunks = [], glow = [], gq = 0;
  for (var ci = 0; ci < CHUNKS; ci++) chunks.push(new Mesh());
  var heights = new Float32Array(COLS * ROWS);
  _aabbs = [];
  var pop = 0;
  for (var i = 0; i < K.length; i++) if (K[i] === G.K_RES) pop += G.POP[Lv[i]];

  function addGlow(x, y, z, size, type, col, mx, mz, speed, phase) {
    if (gq * 4 + 4 > MAX_V) return;
    var cr = [[-1, -1], [1, -1], [1, 1], [-1, 1]];
    for (var k = 0; k < 4; k++)
      glow.push(x, y, z, cr[k][0], cr[k][1], mx || 0, mz || 0, speed || 0, phase || 0,
                size, type, 0, 0, col[0], col[1], col[2]);
    gq++;
  }
  function isRoad(c, r) { return G.inMap(c, r) && K[G.idx(c, r)] === G.K_ROAD; }

  // Base plane under and around the map, then the cells
  ground.quad([-300, -0.09, -300], [COLS + 300, -0.09, -300], [COLS + 300, -0.09, ROWS + 300], [-300, -0.09, ROWS + 300],
              [0, 1, 0], COL.base, W0);
  var c, r;
  for (r = 0; r < ROWS; r++) for (c = 0; c < COLS; c++) {
    var id = G.idx(c, r), k = K[id], t = T[id], v = G.hash(c, r);
    var col, win = W0, y = 0;
    if (k === G.K_ROAD) {
      var h = isRoad(c - 1, r) || isRoad(c + 1, r), vv = isRoad(c, r - 1) || isRoad(c, r + 1);
      win = [30, h && vv ? 2 : vv ? 1 : 0];
      col = t === G.G_WATER ? COL.bridge : COL.road;
      if (t === G.G_WATER) y = 0.07;
    } else if (t === G.G_WATER) { col = COL.water; win = [31, 0]; y = -0.05; }
    else if (k === G.K_PARK) col = COL.park;
    else if (k === G.K_RES && !Lv[id]) col = COL.lotR;
    else if (k === G.K_COM && !Lv[id]) col = COL.lotC;
    else if (k === G.K_IND && !Lv[id]) col = COL.lotI;
    else if (t === G.G_FOREST) col = COL.forest;
    else if (t === G.G_HILL) col = COL.hill;
    else col = (v & 64) ? COL.grass : COL.grass2;
    ground.quad([c, y, r], [c + 1, y, r], [c + 1, y, r + 1], [c, y, r + 1], [0, 1, 0], col, win);
    if (t === G.G_WATER) {
      // Banks down to the water from land neighbours; a bridge deck's sides
      var nb = [[0, -1, [0, 0, 1]], [0, 1, [0, 0, -1]], [-1, 0, [1, 0, 0]], [1, 0, [-1, 0, 0]]];
      for (var q = 0; q < 4; q++) {
        var nc = c + nb[q][0], nr = r + nb[q][1];
        var land = G.inMap(nc, nr) && T[G.idx(nc, nr)] !== G.G_WATER;
        if (k === G.K_ROAD) {
          // deck edge facing out over the water
          var dOut = [-nb[q][2][0], 0, -nb[q][2][2]];
          if (land || isRoad(nc, nr)) continue;
          var ex0 = nb[q][0] === 1 ? c + 1 : c, ez0 = nb[q][1] === 1 ? r + 1 : r;
          if (nb[q][0] === 0) ground.quad([c, 0.07, ez0], [c + 1, 0.07, ez0], [c + 1, -0.05, ez0], [c, -0.05, ez0], dOut, COL.bridge, W0);
          else ground.quad([ex0, 0.07, r], [ex0, 0.07, r + 1], [ex0, -0.05, r + 1], [ex0, -0.05, r], dOut, COL.bridge, W0);
          continue;
        }
        if (!land) continue;
        var bx = nb[q][0] === 1 ? c + 1 : c, bz = nb[q][1] === 1 ? r + 1 : r;
        if (nb[q][0] === 0) ground.quad([c, 0, bz], [c + 1, 0, bz], [c + 1, -0.05, bz], [c, -0.05, bz], nb[q][2], COL.bank, W0);
        else ground.quad([bx, 0, r], [bx, 0, r + 1], [bx, -0.05, r + 1], [bx, -0.05, r], nb[q][2], COL.bank, W0);
      }
    }
  }

  // Objects, chunked by row
  for (r = 0; r < ROWS; r++) for (c = 0; c < COLS; c++) {
    var Q = chunks[Math.min(CHUNKS - 1, Math.floor(r / CHUNK_ROWS))];
    var i2 = G.idx(c, r), k2 = K[i2], hv = G.hash(c, r);
    if (k2 === G.K_ROAD) roadDecor(Q, c, r, hv, pop, addGlow, isRoad, T[i2] === G.G_WATER);
    else if ((k2 === G.K_RES || k2 === G.K_COM || k2 === G.K_IND) && Lv[i2] > 0) {
      heights[i2] = building(Q, k2, Lv[i2], c, r, 1, hv, addGlow);
    } else if (G.isCivic(k2) && Lv[i2] !== 2) {
      var S = G.civicSize(k2), top = building(Q, k2, 1, c, r, S, 0, addGlow);
      for (var dr = 0; dr < S; dr++) for (var dc = 0; dc < S; dc++)
        if (G.inMap(c + dc, r + dr)) heights[G.idx(c + dc, r + dr)] = top;
    } else if (k2 === G.K_PARK) {
      tree(Q, c + 0.3 + ((hv >> 3) & 7) / 40, r + 0.35, 0.8, hv);
      if (hv & 2) tree(Q, c + 0.72, r + 0.7 - ((hv >> 6) & 7) / 50, 0.65, hv >> 4);
      heights[i2] = 0.4;
    } else if (k2 === G.K_EMPTY && T[i2] === G.G_FOREST) {
      var n = 2 + (hv & 1);
      for (var j = 0; j < n; j++) {
        var hx = G.hash(c * 3 + j, r * 5 + j);
        tree(Q, c + 0.18 + (hx & 15) / 23, r + 0.18 + ((hx >> 4) & 15) / 23, 0.8 + ((hx >> 8) & 7) / 20, hx);
      }
      heights[i2] = 0.5;
    }
  }
  _heights = heights;
  return { ground: ground, chunks: chunks, glow: glow, gq: gq };
}

function tree(Q, x, z, sc, v) {
  Q.box(x - 0.025, z - 0.025, x + 0.025, z + 0.025, 0, 0.12 * sc, COL.trunk, COL.trunk, W0, true);
  Q.cyl(x, z, 0.15 * sc, 0, 0.1 * sc, 0.55 * sc, 6, (v & 1) ? COL.leaf : COL.leaf2, null, W0);
}

var LAMP = hex('#FFD9A0'), POOL = [0.8, 0.58, 0.28], HEAD = [1.0, 0.93, 0.78], TAIL = [1.0, 0.16, 0.10];
var BEACON = [1.0, 0.12, 0.08], FLOOD = [0.95, 0.97, 1.0], RUNWAY = [1.0, 0.82, 0.45];

function roadDecor(Q, c, r, v, pop, addGlow, isRoad, bridge) {
  var h = isRoad(c - 1, r) || isRoad(c + 1, r), vv = isRoad(c, r - 1) || isRoad(c, r + 1);
  if (!h && !vv) h = true;
  var y = bridge ? 0.07 : 0;
  // A streetlight on about a third of the cells, at the kerb
  if ((c * 7 + r * 3) % 3 === 0) {
    var lx = vv && !h ? c + 0.08 : c + 0.5, lz = vv && !h ? r + 0.5 : r + 0.08;
    Q.box(lx - 0.015, lz - 0.015, lx + 0.015, lz + 0.015, y, y + 0.34, COL.pole, COL.pole, W0);
    addGlow(lx, y + 0.02, lz, 0.85, 0, POOL);
    addGlow(lx, y + 0.35, lz, 0.07, 3, LAMP);
  }
  // Traffic: one car per lane per cell at most; every cell's cars sit at the
  // same point of the cycle, so along a road they read as a moving stream
  var dens = Math.max(0.2, Math.min(0.85, pop / 2500));
  var speed = 0.42;
  function car(mx, mz, ox, oz, salt) {
    if (((G.hash(c * 13 + salt, r * 7 + salt) >>> 3) & 255) / 255 > dens) return;
    var col = (mx + mz) > 0 ? HEAD : TAIL;
    addGlow(c + 0.5 + ox, y + 0.06, r + 0.5 + oz, 0.06, 1, col, mx, mz, speed, 0);
  }
  if (h) { car(1, 0, 0, 0.14, 1); car(-1, 0, 0, -0.14, 2); }
  if (vv) { car(0, 1, -0.14, 0, 3); car(0, -1, 0.14, 0, 4); }
}

// One building (or a civic landmark of S×S cells) from the game's CATALOG.
// -> the height of its top.
function building(Q, kind, lvl, c, r, S, v, addGlow) {
  var boxes = G.buildingBoxes(kind, lvl, v), zc = zoneCode(G, kind), top = 0;
  var hs = S > 1 ? S * 0.7 : 1;
  for (var b = 0; b < boxes.length; b++) {
    var o = boxes[b];
    if (o.tree) {
      var tx = c + o.fx * S, tz = r + o.fy * S;
      tree(Q, tx, tz, 0.7, v + b); top = Math.max(top, 0.4);
      _aabbs.push([tx - 0.1, 0, tz - 0.1, tx + 0.1, 0.4, tz + 0.1, c, r]);
      continue;
    }
    var x0 = c + o.fx * S, z0 = r + o.fy * S, x1 = x0 + o.fw * S, z1 = z0 + o.fd * S, h = o.h * hs;
    _aabbs.push([x0, 0, z0, x1, Math.max(0.03, h + (o.roof === 'gable' ? Math.min(x1 - x0, z1 - z0) * 0.42 : 0) + (o.mast ? 0.3 : 0)), z1, c, r]);
    var wall = WALL[o.wall] || WALL.windows, roof = ROOF[o.roof] || ROOF.flat;
    if (kind === G.K_POLICE) wall = hex('#C8CFDA');
    if (kind === G.K_SCHOOL) wall = hex('#E4CF8E');
    if (kind === G.K_UNI) wall = hex('#C9A988');
    if (kind === G.K_AIRPORT && o.roof !== 'runway') wall = hex('#C6CED6');
    // Taller towers get a touch darker and cooler
    if (h > 1) wall = shade(wall, 0.92);
    var win = (o.wall === 'solid' || o.wall === 'ribs' || !o.wall) ? W0 : [zc * 4 + lvl, (v % 97) / 97 + b * 0.31];
    if (o.roof === 'lot') {
      Q.quad([x0, 0.012, z0], [x1, 0.012, z0], [x1, 0.012, z1], [x0, 0.012, z1], [0, 1, 0], hex('#55575C'), W0);
      continue;
    }
    if (o.roof === 'runway') {
      Q.quad([x0, 0.015, z0], [x1, 0.015, z0], [x1, 0.015, z1], [x0, 0.015, z1], [0, 1, 0], hex('#2E3034'), [32, (z0 + z1) / 2]);
      for (var e = 0; e <= 12; e++) {
        var ex = x0 + (x1 - x0) * e / 12;
        addGlow(ex, 0.03, z0 + 0.02, 0.05, 5, RUNWAY, 0, 0, 0, e / 12);
        addGlow(ex, 0.03, z1 - 0.02, 0.05, 5, RUNWAY, 0, 0, 0, e / 12);
      }
      continue;
    }
    if (o.roof === 'oval') { stadium(Q, x0, z0, x1, z1, h, addGlow); top = Math.max(top, h); continue; }
    if (o.roof === 'tank') {
      var rr = Math.min(x1 - x0, z1 - z0) / 2;
      Q.cyl((x0 + x1) / 2, (z0 + z1) / 2, rr, rr, 0, h, 10, ROOF.tank, shade(ROOF.tank, 0.85), W0);
      top = Math.max(top, h); continue;
    }
    if (o.roof === 'stack') {
      var sr = Math.min(x1 - x0, z1 - z0) / 2, scx = (x0 + x1) / 2, scz = (z0 + z1) / 2;
      Q.cyl(scx, scz, sr, sr * 0.8, 0, h, 8, ROOF.stack, hex('#3A2A26'), W0);
      Q.cyl(scx, scz, sr * 0.82, sr * 0.82, h * 0.78, h * 0.86, 8, hex('#E8E4DA'), null, W0);
      addGlow(scx, h + 0.04, scz, 0.11, 2, BEACON, 0, 0, 0, (v % 13) / 13);
      top = Math.max(top, h); continue;
    }
    if (o.roof === 'gable') {
      Q.box(x0, z0, x1, z1, 0, h, wall, roof, win, true);
      Q.gable(x0, z0, x1, z1, h, Math.min(x1 - x0, z1 - z0) * 0.42, roof, wall);
      top = Math.max(top, h + Math.min(x1 - x0, z1 - z0) * 0.42);
    } else if (o.roof === 'saw') {
      Q.box(x0, z0, x1, z1, 0, h, wall, roof, win);
      var teeth = Math.max(2, Math.round((x1 - x0) / 0.22));
      for (var tt = 0; tt < teeth; tt++) {
        var tx0 = x0 + (x1 - x0) * tt / teeth, tx1 = x0 + (x1 - x0) * (tt + 1) / teeth;
        Q.quad([tx0, h, z0], [tx0, h, z1], [tx1, h + 0.08, z1], [tx1, h + 0.08, z0], [-1, 2, 0], roof, W0);
        Q.quad([tx1, h, z0], [tx1, h, z1], [tx1, h + 0.08, z1], [tx1, h + 0.08, z0], [1, 0, 0], hex('#C7D3DA'), W0);
        Q.tri([tx0, h, z0], [tx1, h, z0], [tx1, h + 0.08, z0], [0, 0, -1], wall, W0);
        Q.tri([tx0, h, z1], [tx1, h, z1], [tx1, h + 0.08, z1], [0, 0, 1], wall, W0);
      }
      top = Math.max(top, h + 0.08);
    } else {
      Q.box(x0, z0, x1, z1, 0, h, wall, roof, win);
      if (o.roof === 'sign') Q.box(x0 + 0.1, (z0 + z1) / 2 - 0.01, x1 - 0.1, (z0 + z1) / 2 + 0.01, h, h + 0.1, hex('#D0453A'), hex('#D0453A'), W0);
      top = Math.max(top, h);
    }
    if (o.mast) {
      var mx = (x0 + x1) / 2, mz = (z0 + z1) / 2;
      Q.box(mx - 0.012, mz - 0.012, mx + 0.012, mz + 0.012, h, h + 0.3, COL.pole, COL.pole, W0);
      addGlow(mx, h + 0.31, mz, 0.1, 2, BEACON, 0, 0, 0, (v % 7) / 7);
      top = Math.max(top, h + 0.3);
    }
    if (o.flag) {
      var fx = x0 + 0.06, fz = (z0 + z1) / 2, fh = h + (o.roof === 'gable' ? 0.25 : 0.18);
      Q.box(fx - 0.01, fz - 0.01, fx + 0.01, fz + 0.01, h, fh + 0.05, COL.pole, COL.pole, W0);
      Q.quad([fx, fh - 0.06, fz], [fx + 0.14, fh - 0.06, fz], [fx + 0.14, fh + 0.04, fz], [fx, fh + 0.04, fz], [0, 0, 1], hex('#C0392B'), W0);
      Q.quad([fx, fh - 0.06, fz], [fx + 0.14, fh - 0.06, fz], [fx + 0.14, fh + 0.04, fz], [fx, fh + 0.04, fz], [0, 0, -1], hex('#C0392B'), W0);
    }
    if (kind === G.K_AIRPORT && o.roof === 'dark') addGlow((x0 + x1) / 2, h + 0.06, (z0 + z1) / 2, 0.13, 2, [0.3, 1.0, 0.45], 0, 0, 0, 0.5);
  }
  return top;
}

// A bowl of seats around a floodlit pitch
function stadium(Q, x0, z0, x1, z1, h, addGlow) {
  var cx = (x0 + x1) / 2, cz = (z0 + z1) / 2, rx = (x1 - x0) / 2, rz = (z1 - z0) / 2, ir = 0.66, n = 28;
  var seat = hex('#C9C6BC'), rim = hex('#9C2F2F'), inner = hex('#8A8B90');
  for (var k = 0; k < n; k++) {
    var a0 = k / n * Math.PI * 2, a1 = (k + 1) / n * Math.PI * 2, am = (a0 + a1) / 2;
    var o0 = [cx + Math.cos(a0) * rx, cz + Math.sin(a0) * rz], o1 = [cx + Math.cos(a1) * rx, cz + Math.sin(a1) * rz];
    var i0 = [cx + Math.cos(a0) * rx * ir, cz + Math.sin(a0) * rz * ir], i1 = [cx + Math.cos(a1) * rx * ir, cz + Math.sin(a1) * rz * ir];
    var out = [Math.cos(am), 0, Math.sin(am)];
    Q.quad([o0[0], 0, o0[1]], [o1[0], 0, o1[1]], [o1[0], h, o1[1]], [o0[0], h, o0[1]], out, seat, [16, k * 0.1]);
    Q.quad([o0[0], h, o0[1]], [o1[0], h, o1[1]], [i1[0], h * 0.35, i1[1]], [i0[0], h * 0.35, i0[1]], [-out[0], 1.5, -out[2]], (k & 1) ? inner : rim, W0);
    Q.tri([cx, 0.02, cz], [i0[0], 0.02, i0[1]], [i1[0], 0.02, i1[1]], [0, 1, 0], hex('#4F9A45'), [33, 0]);
  }
  var masts = [[x0 + 0.08, z0 + 0.08], [x1 - 0.08, z0 + 0.08], [x0 + 0.08, z1 - 0.08], [x1 - 0.08, z1 - 0.08]];
  for (var m = 0; m < 4; m++) {
    var mx = masts[m][0], mz = masts[m][1];
    Q.box(mx - 0.02, mz - 0.02, mx + 0.02, mz + 0.02, 0, h + 0.6, COL.pole, COL.pole, W0);
    addGlow(mx, h + 0.62, mz, 0.3, 4, FLOOD);
  }
  addGlow(cx, 0.04, cz, Math.min(rx, rz) * 0.9, 0, [0.35, 0.42, 0.3]);
}

// ── Shaders ─────────────────────────────────────────────────────────────
var PREC = '#ifdef GL_FRAGMENT_PRECISION_HIGH\nprecision highp float;\n#else\nprecision mediump float;\n#endif\n';
var CLOCK =
  'uniform float u_time;\nuniform float u_skew;\n' +
  'float T(){ return u_time+u_skew; }\n' +
  // 0 = midnight, 0.5 = noon; a 96 s day that starts at dusk
  'float ph(){ return fract(T()/96.0+0.74); }\n' +
  'float sunH(){ return -cos(6.2831853*ph()); }\n' +
  'float nightK(){ return 1.0-smoothstep(-0.14,0.2,sunH()); }\n' +
  'vec3 sunDir(){ float a=6.2831853*ph(); return normalize(vec3(sin(a),-cos(a),0.35)); }\n' +
  'vec3 horizonCol(float n){ float dusk=1.0-smoothstep(0.0,0.3,abs(sunH()+0.03));\n' +
  ' return mix(mix(vec3(0.74,0.84,0.93),vec3(0.06,0.07,0.15),n),vec3(0.98,0.55,0.32),dusk*0.65); }\n' +
  'float h21(vec2 p){ p=fract(p*vec2(123.34,456.21)); p+=dot(p,p+45.32); return fract(p.x*p.y); }\n';
var MOON = 'vec3(-0.55,0.085,-0.7)';

var VS_SKY = 'attribute vec2 a_xy;\nvarying vec2 v_ndc;\n' +
  'void main(){ v_ndc=a_xy; gl_Position=vec4(a_xy,0.9999,1.0); }\n';
var FS_SKY = PREC + CLOCK +
  'varying vec2 v_ndc;\nuniform mat4 u_ivp;\nuniform vec3 u_eye;\n' +
  'void main(){\n' +
  ' vec4 p=u_ivp*vec4(v_ndc,1.0,1.0); vec3 d=normalize(p.xyz/p.w-u_eye);\n' +
  ' float n=nightK(); vec3 sd=sunDir(); vec3 hor=horizonCol(n);\n' +
  ' vec3 zen=mix(vec3(0.24,0.46,0.80),vec3(0.006,0.01,0.04),n);\n' +
  ' float y=max(d.y,0.0); vec3 col=mix(hor,zen,pow(y,0.5));\n' +
  ' float sdot=max(dot(d,sd),0.0);\n' +
  ' col+=vec3(1.0,0.6,0.3)*pow(sdot,8.0)*0.45*(1.0-n)+vec3(1.0,0.96,0.85)*smoothstep(0.9985,0.999,sdot)*(1.0-n);\n' +
  ' vec2 sc=vec2(atan(d.z,d.x)*48.0,d.y*90.0); vec2 id=floor(sc); vec2 f=fract(sc)-0.5;\n' +
  ' float h=h21(id); float tw=0.55+0.45*sin(T()*2.3+h*60.0);\n' +
  ' col+=vec3(0.9,0.92,1.0)*step(0.972,h)*smoothstep(0.16,0.0,length(f))*tw*n*smoothstep(0.03,0.25,d.y);\n' +
  ' vec3 md=normalize(' + MOON + '); float mdot=dot(d,md);\n' +
  ' if(d.y<0.0) col=hor;\n' +
  ' float disk=smoothstep(0.99994,0.99997,mdot);\n' +
  ' float crater=0.82+0.18*h21(floor((d.xy-md.xy)*1600.0));\n' +
  ' col=mix(col,vec3(0.96,0.94,0.86)*crater,disk*n)+vec3(0.3,0.36,0.52)*pow(max(mdot,0.0),160.0)*0.5*n;\n' +
  ' gl_FragColor=vec4(col,1.0);\n' +
  '}\n';

var VS_MESH = 'attribute vec3 a_pos;\nattribute vec3 a_nrm;\nattribute vec3 a_col;\nattribute vec2 a_win;\n' +
  'uniform mat4 u_vp;\nvarying vec3 v_pos;\nvarying vec3 v_nrm;\nvarying vec3 v_col;\nvarying vec2 v_win;\n' +
  'void main(){ v_pos=a_pos; v_nrm=a_nrm; v_col=a_col; v_win=a_win; gl_Position=u_vp*vec4(a_pos,1.0); }\n';
var FS_MESH = PREC + CLOCK +
  'varying vec3 v_pos;\nvarying vec3 v_nrm;\nvarying vec3 v_col;\nvarying vec2 v_win;\n' +
  'uniform vec4 u_pick;\nuniform vec3 u_eye;\n' +
  'void main(){\n' +
  ' float n=nightK(); float sh=sunH(); vec3 N=normalize(v_nrm); vec3 sd=sunDir();\n' +
  ' float sunUp=smoothstep(-0.05,0.25,sh);\n' +
  ' vec3 sunC=mix(vec3(1.0,0.6,0.35),vec3(1.0,0.96,0.88),smoothstep(0.05,0.45,sh));\n' +
  ' vec3 amb=mix(vec3(0.50,0.54,0.60),vec3(0.07,0.09,0.17),n);\n' +
  ' float moonD=max(dot(N,normalize(' + MOON + ')),0.0);\n' +
  ' vec3 light=amb+sunC*max(dot(N,sd),0.0)*sunUp*0.85+vec3(0.10,0.13,0.25)*moonD*n;\n' +
  ' vec3 col=v_col*light;\n' +
  ' float k=v_win.x;\n' +
  ' if(k>3.5&&k<19.5&&abs(N.y)<0.5){\n' +
  '  float zone=floor(k/4.0); float lvl=k-zone*4.0;\n' +
  '  vec2 t=vec2(-N.z,N.x); float u=dot(v_pos.xz,t);\n' +
  '  float sx=(zone<1.5&&lvl<1.5)?0.17:0.1;\n' +
  '  vec2 g=vec2(u/sx,v_pos.y/0.12); vec2 cid=floor(g); vec2 f=fract(g);\n' +
  '  float w=step(0.24,f.x)*step(f.x,0.76)*step(0.3,f.y)*step(f.y,0.8)*step(0.5,cid.y);\n' +
  '  float tn=fract(ph()-0.75);\n' +
  '  float lit=zone<1.5?0.66-tn*0.9:zone<2.5?0.62-tn*1.1:zone<3.5?0.34:0.5;\n' +
  '  lit=clamp(lit+lvl*0.05,0.06,0.95);\n' +
  '  float rnd=h21(cid+vec2(v_win.y*17.0,v_win.y*3.1)+N.xz*7.0);\n' +
  '  float flick=h21(cid*1.7+vec2(floor(T()/11.0+v_win.y*9.0)))-0.5;\n' +
  '  float on=step(rnd,lit+flick*0.16);\n' +
  '  vec3 wc=zone<1.5?vec3(1.0,0.72,0.36):zone<2.5?vec3(0.76,0.9,1.0):zone<3.5?vec3(1.0,0.56,0.26):vec3(1.0,0.88,0.6);\n' +
  '  vec3 glass=vec3(0.2,0.25,0.32)*light+vec3(0.18)*sunUp;\n' +
  '  col=mix(col,glass,w*0.75);\n' +
  '  float tint=h21(cid*3.1+vec2(v_win.y*5.0));\n' +
  '  wc=mix(wc,vec3(1.0,0.8,0.5),step(0.7,tint)*0.6)*(0.75+0.35*h21(cid+7.0));\n' +
  '  col+=wc*w*on*n*1.25;\n' +
  ' }\n' +
  ' if(k>29.5&&k<30.5){\n' +
  '  vec2 q=fract(v_pos.xz); float o=v_win.y; float m=0.0;\n' +
  '  if(o<0.5) m=step(abs(q.y-0.5),0.022)*step(fract(v_pos.x*2.0),0.5);\n' +
  '  else if(o<1.5) m=step(abs(q.x-0.5),0.022)*step(fract(v_pos.z*2.0),0.5);\n' +
  '  col=mix(col,vec3(0.9,0.84,0.55)*(light+0.15*n),m*0.85);\n' +
  ' }\n' +
  ' if(k>30.5&&k<31.5){\n' +
  '  vec2 p=v_pos.xz*3.0; float tt=T();\n' +
  '  vec3 wn=normalize(vec3(0.045*sin(p.x*2.1+tt*1.3)+0.025*sin(p.y*3.7-tt),1.0,0.045*cos(p.y*2.3+tt*1.1)));\n' +
  '  vec3 V=normalize(u_eye-v_pos); vec3 R=reflect(-V,wn);\n' +
  '  float sp=pow(max(dot(R,normalize(' + MOON + ')),0.0),300.0)*n*0.55;\n' +
  '  float ss=pow(max(dot(R,sd),0.0),160.0)*sunUp*0.8;\n' +
  '  col=mix(col,horizonCol(n)*0.65,0.35)+vec3(0.85,0.9,1.0)*sp+sunC*ss;\n' +
  ' }\n' +
  ' if(k>31.5&&k<32.5){\n' +
  '  float m=step(abs(v_pos.z-v_win.y),0.025)*step(fract(v_pos.x*2.5),0.55);\n' +
  '  col=mix(col,vec3(0.92)*(light+0.1),m);\n' +
  ' }\n' +
  ' if(k>32.5&&k<33.5){ col*=0.9+0.12*step(fract(v_pos.x*4.0),0.5); col+=v_col*0.7*n; }\n' +
  ' if(u_pick.w>0.5){\n' +
  '  vec2 d=v_pos.xz-u_pick.xy;\n' +
  '  if(d.x>=-0.001&&d.y>=-0.001&&d.x<=u_pick.z+0.001&&d.y<=u_pick.z+0.001){\n' +
  '   float e=min(min(d.x,d.y),min(u_pick.z-d.x,u_pick.z-d.y));\n' +
  '   float pulse=0.5+0.5*sin(T()*4.0);\n' +
  '   col=mix(col,vec3(1.0,0.8,0.2),0.18+0.12*pulse+0.6*step(e,0.035)*step(v_pos.y,0.12));\n' +
  '  }\n' +
  ' }\n' +
  ' float dist=length(u_eye-v_pos);\n' +
  ' col=mix(col,horizonCol(n),smoothstep(30.0,150.0,dist));\n' +
  ' gl_FragColor=vec4(col,1.0);\n' +
  '}\n';

var VS_GLOW = CLOCK.replace('float h21', 'float h21_unused') +
  'attribute vec3 a_ctr;\nattribute vec2 a_crn;\nattribute vec4 a_mov;\nattribute vec4 a_prm;\nattribute vec3 a_col;\n' +
  'uniform mat4 u_vp;\nuniform vec3 u_right;\nuniform vec3 u_up;\n' +
  'varying vec2 v_uv;\nvarying vec3 v_c;\nvarying float v_ty;\n' +
  'void main(){\n' +
  ' float n=nightK(); float ty=a_prm.y; vec3 p=a_ctr; float I=n;\n' +
  ' if(ty>0.5&&ty<1.5){ p.xz+=a_mov.xy*(fract(T()*a_mov.z+a_mov.w)-0.5); I=0.1+0.9*n; }\n' +
  ' else if(ty>1.5&&ty<2.5){ I=(0.3+0.7*n)*step(0.72,fract(T()*0.7+a_mov.w)); }\n' +
  ' else if(ty>4.5){ I=n*(0.3+1.1*pow(fract(a_mov.w-T()*0.45),10.0)); }\n' +
  ' vec3 off=ty<0.5?vec3(a_crn.x,0.0,a_crn.y)*a_prm.x:(u_right*a_crn.x+u_up*a_crn.y)*a_prm.x;\n' +
  ' v_uv=a_crn; v_c=a_col*I; v_ty=ty;\n' +
  ' gl_Position=I<0.002?vec4(2.0,2.0,2.0,1.0):u_vp*vec4(p+off,1.0);\n' +
  '}\n';
var FS_GLOW = 'precision mediump float;\nvarying vec2 v_uv;\nvarying vec3 v_c;\nvarying float v_ty;\n' +
  'void main(){ float d=length(v_uv); if(d>1.0) discard; float g=1.0-d;\n' +
  ' float a=v_ty<0.5?g*g*0.6:g*g*g*1.7+g*0.18;\n' +
  ' gl_FragColor=vec4(v_c*a,1.0); }\n';

// ── Resources ───────────────────────────────────────────────────────────
function resources(env, sw, sh) {
  var gl = env.layers.gl;
  if (!_r) {
    var r = { chunks: [], glowBuf: 0, glowIbo: 0, glowCount: 0 };
    r.sky = gl.createProgram(VS_SKY, FS_SKY);
    r.mesh = gl.createProgram(VS_MESH, FS_MESH);
    r.glow = gl.createProgram(VS_GLOW, FS_GLOW);
    if (!r.sky || !r.mesh || !r.glow) return null;
    r.quad = gl.createBuffer(new Float32Array([-1, -1, 1, -1, -1, 1, 1, 1]));
    r.sXY = gl.attrib(r.sky, 'a_xy');
    r.sIvp = gl.uniform(r.sky, 'u_ivp'); r.sEye = gl.uniform(r.sky, 'u_eye');
    r.sTime = gl.uniform(r.sky, 'u_time'); r.sSkew = gl.uniform(r.sky, 'u_skew');
    r.aPos = gl.attrib(r.mesh, 'a_pos'); r.aNrm = gl.attrib(r.mesh, 'a_nrm');
    r.aCol = gl.attrib(r.mesh, 'a_col'); r.aWin = gl.attrib(r.mesh, 'a_win');
    r.mVp = gl.uniform(r.mesh, 'u_vp'); r.mEye = gl.uniform(r.mesh, 'u_eye'); r.mPick = gl.uniform(r.mesh, 'u_pick');
    r.mTime = gl.uniform(r.mesh, 'u_time'); r.mSkew = gl.uniform(r.mesh, 'u_skew');
    r.gCtr = gl.attrib(r.glow, 'a_ctr'); r.gCrn = gl.attrib(r.glow, 'a_crn'); r.gMov = gl.attrib(r.glow, 'a_mov');
    r.gPrm = gl.attrib(r.glow, 'a_prm'); r.gCol = gl.attrib(r.glow, 'a_col');
    r.gVp = gl.uniform(r.glow, 'u_vp'); r.gRight = gl.uniform(r.glow, 'u_right'); r.gUp = gl.uniform(r.glow, 'u_up');
    r.gTime = gl.uniform(r.glow, 'u_time'); r.gSkew = gl.uniform(r.glow, 'u_skew');
    _r = r; _geoSig = ''; _batchSig = ''; _surfaces = {};
  }
  var key = sw + 'x' + sh;
  if (!_surfaces[key]) {
    var made = gl.createSurface(sw, sh, { depth: true });
    if (!made) return null;
    _surfaces[key] = made;
    _batchSig = '';
  }
  _r.surf = _surfaces[key];
  return _r;
}

// Write a mesh into a buffer pair, creating it on first use.
function upload(gl, slot, verts, idx) {
  var vf = verts.length ? new Float32Array(verts) : new Float32Array(STRIDE);
  var ib = idx.length ? new Uint16Array(idx) : new Uint16Array([0, 0, 0]);
  if (!slot.vbo) { slot.vbo = gl.createBuffer(vf); slot.ibo = gl.createIndexBuffer(ib); }
  else { gl.updateBuffer(slot.vbo, vf); gl.updateBuffer(slot.ibo, ib); }
  slot.count = idx.length;
}

function citySig(s) {
  var h = 0, K = s.kind, Lv = s.lvl, T = s.terrain;
  for (var i = 0; i < K.length; i++) h = (Math.imul(h, 31) + K[i] * 16 + Lv[i] * 4 + T[i]) | 0;
  return String(h);
}

function syncGeometry(env, s) {
  var sig = citySig(s);
  if (sig === _geoSig && _r.ground) return false;
  var gl = env.layers.gl, geo = buildGeometry(s);
  _r.ground = _r.ground || {};
  upload(gl, _r.ground, geo.ground.v, geo.ground.i);
  for (var c = 0; c < CHUNKS; c++) {
    _r.chunks[c] = _r.chunks[c] || {};
    upload(gl, _r.chunks[c], geo.chunks[c].v, geo.chunks[c].i);
  }
  var gi = [];
  for (var q = 0; q < geo.gq; q++) { var b = q * 4; gi.push(b, b + 1, b + 2, b, b + 2, b + 3); }
  _r.glowSlot = _r.glowSlot || {};
  upload(gl, _r.glowSlot, geo.glow, gi);
  _geoSig = sig;
  _r.stats = { verts: geo.ground.n + geo.chunks.reduce(function (a, m) { return a + m.n; }, 0), lights: geo.gq };
  return true;
}

// ── Frame ───────────────────────────────────────────────────────────────
// Declare the card over rect and keep its batch current. pick: {c, r, size}
// or null. -> false when GL failed (the caller draws the 2D map).
function render(env, s, L, rect, pick) {
  var k = Math.min(1, 1280 / Math.max(rect.w, rect.h));
  var sw = Math.max(64, Math.round(rect.w * k)), sh = Math.max(64, Math.round(rect.h * k));
  var r = resources(env, sw, sh);
  if (!r) return false;
  env.layers.card('pc_night', { cx: rect.x + rect.w / 2, cy: rect.y + rect.h / 2, w: rect.w, h: rect.h,
                                z: 1, radius: 0, fill: '#0B1020', border: '#0B1020' });
  if (!env.layers.useTexture('pc_night', r.surf.texture)) { _r = null; return false; }
  var changed = syncGeometry(env, s);
  var cam = camera(s, L, rect);
  _cam = cam;
  var skew = +s.nskew || 0;
  var pk = pick ? [pick.c, pick.r, pick.size || 1, 1] : [0, 0, 0, 0];
  var sig = [r.surf.surface, _geoSig, cam.vp.map(function (x) { return x.toFixed(4); }).join(','), skew, pk.join(',')].join('|');
  if (!changed && sig === _batchSig) return true;
  var b = layerGL(env);
  if (!b || !b.has3d) return false;
  var TRI = b.modes.TRIANGLES;
  b.repeat(true);
  b.target(r.surf.surface).clear(0, 0, 0, 1)
    .depth(false).cull(false).blend(false)
    .use(r.sky).attrib(r.sXY, r.quad, 2, 2, 0)
    .mat4(r.sIvp, cam.ivp).uniform(r.sEye, cam.eye).uniformTime(r.sTime).uniform(r.sSkew, skew)
    .draw(b.modes.TRIANGLE_STRIP, 0, 4)
    .depth(true).cull(true)
    .use(r.mesh).mat4(r.mVp, cam.vp).uniform(r.mEye, cam.eye).uniform(r.mPick, pk)
    .uniformTime(r.mTime).uniform(r.mSkew, skew);
  var meshes = [r.ground].concat(r.chunks);
  for (var m = 0; m < meshes.length; m++) {
    var sl = meshes[m];
    if (!sl || !sl.count) continue;
    b.attrib(r.aPos, sl.vbo, 3, STRIDE, 0).attrib(r.aNrm, sl.vbo, 3, STRIDE, 3)
     .attrib(r.aCol, sl.vbo, 3, STRIDE, 6).attrib(r.aWin, sl.vbo, 2, STRIDE, 9)
     .index(sl.ibo).drawElements(TRI, 0, sl.count);
  }
  var gs = r.glowSlot;
  if (gs && gs.count) {
    b.depth(true, true).cull(false).blend('additive')
     .use(r.glow).mat4(r.gVp, cam.vp).uniform(r.gRight, cam.right).uniform(r.gUp, cam.up)
     .uniformTime(r.gTime).uniform(r.gSkew, skew)
     .attrib(r.gCtr, gs.vbo, 3, GSTRIDE, 0).attrib(r.gCrn, gs.vbo, 2, GSTRIDE, 3)
     .attrib(r.gMov, gs.vbo, 4, GSTRIDE, 5).attrib(r.gPrm, gs.vbo, 4, GSTRIDE, 9)
     .attrib(r.gCol, gs.vbo, 3, GSTRIDE, 13)
     .index(gs.ibo).drawElements(TRI, 0, gs.count);
  }
  b.commit();
  _batchSig = sig;
  return true;
}

function stats() { return _r && _r.stats; }

// ── Input ───────────────────────────────────────────────────────────────
// The cell under window point (x, y), marching the ray through the cells'
// heights; null off the map.
// The nearest of: a building box the ray enters (slab test against every
// recorded box), or the ground cell under the ray. -> {c, r, ground, x, z}
function rayHit(o, d, groundOnly) {
  var best = Infinity, hit = null;
  if (!groundOnly) for (var i = 0; i < _aabbs.length; i++) {
    var b = _aabbs[i], t0 = 0, t1 = best, ok = true;
    for (var a = 0; a < 3 && ok; a++) {
      if (Math.abs(d[a]) < 1e-9) { if (o[a] < b[a] || o[a] > b[a + 3]) ok = false; continue; }
      var ta = (b[a] - o[a]) / d[a], tb = (b[a + 3] - o[a]) / d[a];
      if (ta > tb) { var tt = ta; ta = tb; tb = tt; }
      if (ta > t0) t0 = ta;
      if (tb < t1) t1 = tb;
      if (t0 > t1) ok = false;
    }
    if (ok && t0 < best) { best = t0; hit = { c: b[6], r: b[7], ground: false }; }
  }
  if (d[1] < -1e-6) {
    var tg = -o[1] / d[1];
    if (tg < best) {
      var gx = o[0] + d[0] * tg, gz = o[2] + d[2] * tg, gc = Math.floor(gx), gr = Math.floor(gz);
      if (G.inMap(gc, gr)) hit = { c: gc, r: gr, ground: true, x: gx, z: gz };
    }
  }
  return hit;
}
function rayAt(x, y) {
  if (!_cam) return null;
  var R = _cam.rect, nx = (x - R.x) / R.w * 2 - 1, ny = 1 - (y - R.y) / R.h * 2;
  var ray = M.ray(_cam.ivp, nx, ny);
  return ray && ray.o && ray.d ? ray : null;
}
function pickAt(x, y) {
  var ray = rayAt(x, y);
  return ray ? rayHit(ray.o, ray.d, false) : null;
}
// The ground cell under a window point (editing): buildings ignored.
function groundAt(x, y) {
  var ray = rayAt(x, y);
  return ray ? rayHit(ray.o, ray.d, true) : null;
}

// One input event while the night view is up. -> true (repaint), 'pick'
// with s.inspect set, or null when it is not ours.
function input(env, ev, s, L, rect) {
  var inp = env.input, c = camState(s, L);
  var tg = tapGesture(env, ev);
  if (tg && tg.kind === 'doubletap' && inRect(rect, tg.x, tg.y)) { s.ncam = defaultCam(s, L); s.inspect = null; return true; }
  if (ev.kind === 'pinch' && ev.pinch) {
    var p = ev.pinch;
    if (p.began || !_orbit || !_orbit.pinch) _orbit = { pinch: true, dist: c.dist };
    c.dist = _orbit.dist / Math.max(0.2, +p.scale || 1);
    if (p.ended || p.cancelled) _orbit = null;
    return true;
  }
  var d = inp.drag;
  if (d && (ev.kind === 'drag' || ev.kind === 'dragend') && inRect(rect, d.startX, d.startY)) {
    var gid = inp.touch && inp.touch.gestureId;
    if (!_orbit || _orbit.g !== gid) _orbit = { g: gid, yaw: c.yaw, pitch: c.pitch };
    if (_orbit.pinch) return false;
    var px = Math.max(rect.w, 1);
    c.yaw = _orbit.yaw - (d.x - d.startX) / px * Math.PI * 1.4;
    c.pitch = _orbit.pitch + (d.y - d.startY) / Math.max(rect.h, 1) * 1.6;
    if (ev.kind === 'dragend' || d.ended) _orbit = null;
    return true;
  }
  if (ev.kind === 'cancel') { _orbit = null; return false; }
  if (inp.hit === 'map') {
    var cell = pickAt(inp.touch.x, inp.touch.y);
    if (!cell) { s.inspect = null; return true; }
    s.inspect = (s.inspect && s.inspect.c === cell.c && s.inspect.r === cell.r) ? null : cell;
    return true;
  }
  var k = inp.key, t = inp.text || '';
  if (k === 'ArrowLeft') { c.yaw += 0.2; return true; }
  if (k === 'ArrowRight') { c.yaw -= 0.2; return true; }
  if (k === 'ArrowUp') { c.pitch += 0.12; return true; }
  if (k === 'ArrowDown') { c.pitch -= 0.12; return true; }
  if (t === '+' || t === '=') { c.dist /= 1.2; return true; }
  if (t === '-') { c.dist *= 1.2; return true; }
  if (t === '0') { s.ncam = defaultCam(s, L); return true; }
  if (t === 't' || t === 'T') { s.nskew = ((+s.nskew || 0) + 12) % 96; return true; }
  return null;
}
function inRect(R, x, y) { return x >= R.x && y >= R.y && x < R.x + R.w && y < R.y + R.h; }

module.exports = { setup: setup, available: available, render: render, input: input, stats: stats, pickAt: pickAt, groundAt: groundAt };
