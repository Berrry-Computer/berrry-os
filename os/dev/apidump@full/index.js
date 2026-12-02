// dev/apidump@full -- tier 0 of docs/web-conformance.md: the API a widget
// sees, read from the live ctx and env objects (not from C sources), so it
// covers what _stdlib.js / _runtime.js / host hooks install too.
//
// It walks ctx and env with Object.getOwnPropertyNames to depth 3 and logs
// ONE line:   APIDUMP {"v":1,"paths":{...},"caps":{...},"values":{...}}
//   paths   "ctx.arc": "fn/5", "env.w": "number", "env.layers": "object", ...
//           Members starting with "_" are engine internals and are left out.
//           env.state / env.params / env.input are data: listed as "object",
//           never walked. env.capabilities goes to `caps`, not `paths`.
//   caps    env.capabilities (null when the host leaves it unset: Android)
//   values  the geometry-dependent numbers: env.w/h, env.screen, env.metrics,
//           and the stdlib constants PAD GAP RULE FONT (apply_stdlib_scale
//           rewrites them per density)
// Portable: only env.log and ctx drawing. Pass params {write: "file.json"}
// to also write the JSON with env.fs.write (on-device / vibe-data use).
// tools/conform/api-manifest.sh turns runs at the three conformance
// geometries into docs/api/manifest.json; run-c.sh writes it per case.

var DATA = { state: 1, params: 1, input: 1, capabilities: 1 };

function kind(v) {
  if (v === null) return 'null';
  if (Array.isArray(v)) return 'array';
  if (typeof v === 'function') return 'fn/' + v.length;
  return typeof v;
}

function walk(obj, prefix, depth, out, seen) {
  var names = Object.getOwnPropertyNames(obj).sort();
  for (var i = 0; i < names.length; i++) {
    var k = names[i];
    if (k.charAt(0) === '_') continue;
    var path = prefix + '.' + k;
    var v;
    try { v = obj[k]; } catch (e) { out[path] = 'throws'; continue; }
    if (depth === 0 && prefix === 'env' && DATA[k]) {
      if (k !== 'capabilities') out[path] = kind(v);
      continue;
    }
    out[path] = kind(v);
    if (v && typeof v === 'object' && !Array.isArray(v) && depth < 2 &&
        seen.indexOf(v) < 0 && !(v instanceof Date) && !ArrayBuffer.isView(v)) {
      seen.push(v);
      walk(v, path, depth + 1, out, seen);
    }
  }
  return out;
}

function plain(v) {
  return v === undefined ? null : JSON.parse(JSON.stringify(v));
}

function dump(ctx, env) {
  var paths = {};
  walk(ctx, 'ctx', 0, paths, []);
  walk(env, 'env', 0, paths, []);
  var g = typeof globalThis !== 'undefined' ? globalThis : {};
  return {
    v: 1,
    paths: paths,
    caps: env.capabilities ? plain(env.capabilities) : null,
    values: {
      'env.w': env.w, 'env.h': env.h,
      'env.screen': plain(env.screen), 'env.metrics': plain(env.metrics),
      PAD: g.PAD, GAP: g.GAP, RULE: g.RULE, FONT: plain(g.FONT)
    }
  };
}

module.exports = {
  render: function (ctx, env) {
    var once = env.scratch('dumped');
    var d = once || dump(ctx, env);
    if (!once) {
      env.scratch('dumped', d);
      env.log('APIDUMP ' + JSON.stringify(d));
      if (env.params && env.params.write && env.fs) env.fs.write(env.params.write, JSON.stringify(d, null, 1));
    }
    var n = 0, f = 0;
    for (var p in d.paths) { n++; if (d.paths[p].indexOf('fn/') === 0) f++; }
    ctx.clear('#ffffff');
    ctx.setColor('#000000');
    ctx.setFont(FONT.title);
    ctx.fillText('API dump', PAD, PAD);
    ctx.setFont(FONT.body);
    ctx.fillText(n + ' paths, ' + f + ' functions', PAD, PAD + FONT.title + GAP * 2);
    ctx.fillText('logged as APIDUMP {json}', PAD, PAD + FONT.title + FONT.body + GAP * 4);
  }
};
