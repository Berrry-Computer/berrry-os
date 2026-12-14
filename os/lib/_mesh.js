// _mesh.js -- load 3D models for env.layers.gl: Wavefront OBJ (+ MTL) and
// glTF 2.0 (.gltf JSON with its buffers as data: URIs or handed in).
//
// Both parse to the same model: one part per material, each an indexed
// triangle list with a normal per vertex, plus the bounds.
//
//   var Mesh = require('_mesh');
//   var m = Mesh.parseOBJ(objText, Mesh.parseMTL(mtlText));
//   var g = Mesh.parseGLTF(gltfJsonOrText, {buffers: [bytes]});   // same shape
//   m = Mesh.fit(m, [x0, y0, z0, x1, y1, z1]);    // scale + move into a box
//   m.parts[i] = {material, color: [r, g, b], emissive: [r, g, b],
//                 positions: [x, y, z, ...], normals: [...], indices: [...]}
//   m.bounds = [minX, minY, minZ, maxX, maxY, maxZ]
//
// What is read:
//   OBJ   v, vn, f (any polygon, fanned; v, v/t, v//n, v/t/n, negative
//         indices), usemtl. vt, o, g, s, mtllib, l and p are skipped. A face
//         without normals gets its own flat normal.
//   MTL   newmtl, Kd (color), Ke (emissive).
//   glTF  the default scene's node tree (matrix or TRS), mode 4 (triangle)
//         primitives, POSITION, NORMAL (flat normals when absent), indices
//         (u8/u16/u32), float/normalized accessors, sparse not supported;
//         materials: name, pbrMetallicRoughness.baseColorFactor,
//         emissiveFactor. Textures, skins, morph targets and animations
//         are not read. .glb is not read (pass the JSON chunk and the
//         binary chunk as buffers[0]).
// Models come in through code (a require'd module that holds the text) or
// env.fs reads; nothing here touches the filesystem.

function newPart(name, mat) {
  return { material: name, color: (mat && mat.color) || [0.8, 0.8, 0.8],
           emissive: (mat && mat.emissive) || [0, 0, 0], positions: [], normals: [], indices: [] };
}

function faceNormal(a, b, c) {
  var ux = b[0] - a[0], uy = b[1] - a[1], uz = b[2] - a[2];
  var vx = c[0] - a[0], vy = c[1] - a[1], vz = c[2] - a[2];
  var nx = uy * vz - uz * vy, ny = uz * vx - ux * vz, nz = ux * vy - uy * vx;
  var l = Math.sqrt(nx * nx + ny * ny + nz * nz) || 1;
  return [nx / l, ny / l, nz / l];
}

function bounds(parts) {
  var b = [Infinity, Infinity, Infinity, -Infinity, -Infinity, -Infinity];
  for (var i = 0; i < parts.length; i++) {
    var p = parts[i].positions;
    for (var k = 0; k < p.length; k += 3) for (var a = 0; a < 3; a++) {
      if (p[k + a] < b[a]) b[a] = p[k + a];
      if (p[k + a] > b[a + 3]) b[a + 3] = p[k + a];
    }
  }
  return b[0] === Infinity ? [0, 0, 0, 0, 0, 0] : b;
}

// ── OBJ ────────────────────────────────────────────────────────────────
function parseMTL(text) {
  var out = {}, cur = null, lines = String(text || '').split('\n');
  for (var i = 0; i < lines.length; i++) {
    var t = lines[i].trim().split(/\s+/);
    if (t[0] === 'newmtl') { cur = out[t.slice(1).join(' ')] = { color: [0.8, 0.8, 0.8], emissive: [0, 0, 0] }; }
    else if (cur && t[0] === 'Kd') cur.color = [+t[1], +t[2], +t[3]];
    else if (cur && t[0] === 'Ke') cur.emissive = [+t[1], +t[2], +t[3]];
  }
  return out;
}

function parseOBJ(text, mtl) {
  var P = [], N = [], parts = {}, order = [], mat = 'default';
  mtl = mtl || {};
  function part() {
    if (!parts[mat]) { parts[mat] = newPart(mat, mtl[mat]); parts[mat]._map = {}; order.push(mat); }
    return parts[mat];
  }
  function idx(s, n) { var v = parseInt(s, 10); return v < 0 ? n + v : v - 1; }
  var lines = String(text || '').split('\n');
  for (var li = 0; li < lines.length; li++) {
    var line = lines[li], h = line.indexOf('#');
    if (h >= 0) line = line.slice(0, h);
    var t = line.trim().split(/\s+/);
    if (t[0] === 'v') P.push([+t[1], +t[2], +t[3]]);
    else if (t[0] === 'vn') N.push([+t[1], +t[2], +t[3]]);
    else if (t[0] === 'usemtl') mat = t.slice(1).join(' ') || 'default';
    else if (t[0] === 'f' && t.length >= 4) {
      var cs = [], flat = false;
      for (var k = 1; k < t.length; k++) {
        var f = t[k].split('/'), pi = idx(f[0], P.length), ni = f.length > 2 && f[2] !== '' ? idx(f[2], N.length) : -1;
        if (!(pi >= 0 && pi < P.length)) { cs = null; break; }
        if (!(ni >= 0 && ni < N.length)) flat = true;
        cs.push([pi, ni]);
      }
      if (!cs) continue;
      var pt = part(), fn = flat ? faceNormal(P[cs[0][0]], P[cs[1][0]], P[cs[2][0]]) : null;
      var ids = [];
      for (var c = 0; c < cs.length; c++) {
        var key = flat ? null : cs[c][0] + '/' + cs[c][1], id = key != null ? pt._map[key] : undefined;
        if (id === undefined) {
          id = pt.positions.length / 3;
          var p = P[cs[c][0]], n = flat ? fn : N[cs[c][1]];
          pt.positions.push(p[0], p[1], p[2]); pt.normals.push(n[0], n[1], n[2]);
          if (key != null) pt._map[key] = id;
        }
        ids.push(id);
      }
      for (var q = 1; q + 1 < ids.length; q++) pt.indices.push(ids[0], ids[q], ids[q + 1]);
    }
  }
  var list = order.map(function (m) { var p = parts[m]; delete p._map; return p; });
  return { parts: list, bounds: bounds(list) };
}

// ── glTF ───────────────────────────────────────────────────────────────
var B64 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';
function base64(s) {
  var map = {}, i;
  for (i = 0; i < 64; i++) map[B64[i]] = i;
  map['-'] = 62; map['_'] = 63;
  s = s.replace(/[^A-Za-z0-9+/_-]/g, '');
  var out = new Uint8Array(Math.floor(s.length * 3 / 4)), o = 0, acc = 0, bits = 0;
  for (i = 0; i < s.length; i++) {
    acc = (acc << 6) | map[s[i]]; bits += 6;
    if (bits >= 8) { bits -= 8; out[o++] = (acc >> bits) & 255; }
  }
  return out.subarray(0, o);
}

var COMPS = { SCALAR: 1, VEC2: 2, VEC3: 3, VEC4: 4, MAT4: 16 };
function accessor(g, bufs, i) {
  var a = g.accessors && g.accessors[i];
  if (!a || a.bufferView == null) return null;
  var bv = g.bufferViews[a.bufferView], buf = bufs[bv.buffer];
  if (!buf) return null;
  var n = COMPS[a.type] || 1, size = { 5120: 1, 5121: 1, 5122: 2, 5123: 2, 5125: 4, 5126: 4 }[a.componentType] || 4;
  var stride = bv.byteStride || n * size, base = (bv.byteOffset || 0) + (a.byteOffset || 0);
  var dv = new DataView(buf.buffer, buf.byteOffset, buf.byteLength), out = new Array(a.count * n);
  for (var e = 0; e < a.count; e++) for (var c = 0; c < n; c++) {
    var at = base + e * stride + c * size, v;
    switch (a.componentType) {
      case 5126: v = dv.getFloat32(at, true); break;
      case 5125: v = dv.getUint32(at, true); break;
      case 5123: v = dv.getUint16(at, true); if (a.normalized) v /= 65535; break;
      case 5122: v = dv.getInt16(at, true); if (a.normalized) v = Math.max(v / 32767, -1); break;
      case 5121: v = dv.getUint8(at); if (a.normalized) v /= 255; break;
      default: v = dv.getInt8(at); if (a.normalized) v = Math.max(v / 127, -1);
    }
    out[e * n + c] = v;
  }
  return out;
}

function mul(a, b) {
  var o = new Array(16);
  for (var c = 0; c < 4; c++) for (var r = 0; r < 4; r++)
    o[c * 4 + r] = a[r] * b[c * 4] + a[4 + r] * b[c * 4 + 1] + a[8 + r] * b[c * 4 + 2] + a[12 + r] * b[c * 4 + 3];
  return o;
}
function nodeMatrix(n) {
  if (n.matrix) return n.matrix.slice();
  var t = n.translation || [0, 0, 0], q = n.rotation || [0, 0, 0, 1], s = n.scale || [1, 1, 1];
  var x = q[0], y = q[1], z = q[2], w = q[3];
  return [(1 - 2 * (y * y + z * z)) * s[0], 2 * (x * y + z * w) * s[0], 2 * (x * z - y * w) * s[0], 0,
          2 * (x * y - z * w) * s[1], (1 - 2 * (x * x + z * z)) * s[1], 2 * (y * z + x * w) * s[1], 0,
          2 * (x * z + y * w) * s[2], 2 * (y * z - x * w) * s[2], (1 - 2 * (x * x + y * y)) * s[2], 0,
          t[0], t[1], t[2], 1];
}

function parseGLTF(json, opts) {
  var g = typeof json === 'string' ? JSON.parse(json) : json;
  var given = (opts && opts.buffers) || [], bufs = [];
  (g.buffers || []).forEach(function (b, i) {
    var u = b.uri || '', c = u.indexOf(',');
    bufs[i] = given[i] || (u.indexOf('data:') === 0 && c > 0 ? base64(u.slice(c + 1)) : null);
  });
  var mats = (g.materials || []).map(function (m, i) {
    var pb = m.pbrMetallicRoughness || {}, bc = pb.baseColorFactor || [1, 1, 1, 1];
    return { name: m.name || 'material' + i, color: [bc[0], bc[1], bc[2]], emissive: (m.emissiveFactor || [0, 0, 0]).slice(0, 3) };
  });
  var parts = {}, order = [];
  function partFor(mi) {
    var m = mi != null && mats[mi] ? mats[mi] : { name: 'default' };
    if (!parts[m.name]) { parts[m.name] = newPart(m.name, m); order.push(m.name); }
    return parts[m.name];
  }
  function emit(mesh, M) {
    (mesh.primitives || []).forEach(function (pr) {
      if ((pr.mode == null ? 4 : pr.mode) !== 4 || !pr.attributes || pr.attributes.POSITION == null) return;
      var pos = accessor(g, bufs, pr.attributes.POSITION);
      if (!pos) return;
      var nrm = pr.attributes.NORMAL != null ? accessor(g, bufs, pr.attributes.NORMAL) : null;
      var ind = pr.indices != null ? accessor(g, bufs, pr.indices) : null;
      if (!ind) { ind = []; for (var k = 0; k < pos.length / 3; k++) ind.push(k); }
      var pt = partFor(pr.material);
      function P(i) {
        var x = pos[i * 3], y = pos[i * 3 + 1], z = pos[i * 3 + 2];
        return [M[0] * x + M[4] * y + M[8] * z + M[12], M[1] * x + M[5] * y + M[9] * z + M[13], M[2] * x + M[6] * y + M[10] * z + M[14]];
      }
      function Nm(i) {
        var x = nrm[i * 3], y = nrm[i * 3 + 1], z = nrm[i * 3 + 2];
        var v = [M[0] * x + M[4] * y + M[8] * z, M[1] * x + M[5] * y + M[9] * z, M[2] * x + M[6] * y + M[10] * z];
        var l = Math.sqrt(v[0] * v[0] + v[1] * v[1] + v[2] * v[2]) || 1;
        return [v[0] / l, v[1] / l, v[2] / l];
      }
      // A mirroring transform flips the winding
      var det = M[0] * (M[5] * M[10] - M[9] * M[6]) - M[4] * (M[1] * M[10] - M[9] * M[2]) + M[8] * (M[1] * M[6] - M[5] * M[2]);
      if (nrm) {
        var base = pt.positions.length / 3, cnt = pos.length / 3;
        for (var v = 0; v < cnt; v++) { var p = P(v), n = Nm(v); pt.positions.push(p[0], p[1], p[2]); pt.normals.push(n[0], n[1], n[2]); }
        for (var t = 0; t + 2 < ind.length; t += 3)
          if (det < 0) pt.indices.push(base + ind[t], base + ind[t + 2], base + ind[t + 1]);
          else pt.indices.push(base + ind[t], base + ind[t + 1], base + ind[t + 2]);
      } else {
        for (var f = 0; f + 2 < ind.length; f += 3) {
          var a = P(ind[f]), b = P(ind[f + 1]), c = P(ind[f + 2]);
          if (det < 0) { var sw = b; b = c; c = sw; }
          var fn = faceNormal(a, b, c), id = pt.positions.length / 3;
          [a, b, c].forEach(function (q) { pt.positions.push(q[0], q[1], q[2]); pt.normals.push(fn[0], fn[1], fn[2]); });
          pt.indices.push(id, id + 1, id + 2);
        }
      }
    });
  }
  function walk(ni, parent, depth) {
    var n = g.nodes && g.nodes[ni];
    if (!n || depth > 64) return;
    var M = mul(parent, nodeMatrix(n));
    if (n.mesh != null && g.meshes[n.mesh]) emit(g.meshes[n.mesh], M);
    (n.children || []).forEach(function (c) { walk(c, M, depth + 1); });
  }
  var I = [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1];
  var sc = g.scenes && g.scenes[g.scene || 0];
  if (sc) (sc.nodes || []).forEach(function (n) { walk(n, I, 0); });
  else if (g.nodes) g.nodes.forEach(function (n, i) { walk(i, I, 0); });
  else (g.meshes || []).forEach(function (m) { emit(m, I); });
  var list = order.map(function (m) { return parts[m]; });
  return { parts: list, bounds: bounds(list) };
}

// ── Placing ────────────────────────────────────────────────────────────
// A copy of the model scaled by s ([sx, sy, sz] or one number) then moved by
// [dx, dy, dz]. (Non-uniform scales re-normalize the normals.)
function transform(model, s, d) {
  if (typeof s === 'number') s = [s, s, s];
  d = d || [0, 0, 0];
  var parts = model.parts.map(function (p) {
    var q = { material: p.material, color: p.color, emissive: p.emissive, indices: p.indices.slice(),
              positions: new Array(p.positions.length), normals: new Array(p.normals.length) };
    for (var i = 0; i < p.positions.length; i += 3) {
      for (var a = 0; a < 3; a++) q.positions[i + a] = p.positions[i + a] * s[a] + d[a];
      var nx = p.normals[i] / s[0], ny = p.normals[i + 1] / s[1], nz = p.normals[i + 2] / s[2];
      var l = Math.sqrt(nx * nx + ny * ny + nz * nz) || 1;
      q.normals[i] = nx / l; q.normals[i + 1] = ny / l; q.normals[i + 2] = nz / l;
    }
    if (s[0] * s[1] * s[2] < 0) for (var t = 0; t < q.indices.length; t += 3) { var x = q.indices[t + 1]; q.indices[t + 1] = q.indices[t + 2]; q.indices[t + 2] = x; }
    return q;
  });
  return { parts: parts, bounds: bounds(parts) };
}

// Scale the model uniformly so it fits box [x0, y0, z0, x1, y1, z1], centred
// in x and z and standing on y0.
function fit(model, box) {
  var b = model.bounds, sx = (box[3] - box[0]) / ((b[3] - b[0]) || 1), sy = (box[4] - box[1]) / ((b[4] - b[1]) || 1),
      sz = (box[5] - box[2]) / ((b[5] - b[2]) || 1), s = Math.min(sx, sy, sz);
  var cx = (box[0] + box[3]) / 2 - (b[0] + b[3]) / 2 * s, cz = (box[2] + box[5]) / 2 - (b[2] + b[5]) / 2 * s;
  return transform(model, s, [cx, box[1] - b[1] * s, cz]);
}

// Counts, for a stats line.
function count(model) {
  var v = 0, t = 0;
  model.parts.forEach(function (p) { v += p.positions.length / 3; t += p.indices.length / 3; });
  return { verts: v, tris: t, parts: model.parts.length };
}

module.exports = { parseOBJ: parseOBJ, parseMTL: parseMTL, parseGLTF: parseGLTF,
                   transform: transform, fit: fit, count: count, base64: base64 };
