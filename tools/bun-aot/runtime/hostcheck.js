// Which builtins of an inventory (hostinventory.mjs --out) this host provides, before and after
// the raised-program runtime (bunhost.js). Runs on node and claude-qjs (needs require + fs):
//
//   node runtime/hostcheck.js INV.json [--json] [--names]
//   tools/bun-aot/runprog.sh cq runtime/hostcheck.js INV.json
//
// before = the raise prelude's own $B (a path from globalThis, raise's %intrinsics%, @module),
// after  = bunhost.js. Prints referenced names and reference counts resolved, per group and overall;
// --names lists the names still missing (stays local: an inventory of someone else's image is theirs).
'use strict';
var fs = require('fs');
var G = globalThis;
var args = (G.process.argv || []).slice(2).filter(function (a) { return !/hostcheck\.js$/.test(a); });
var inv = JSON.parse(fs.readFileSync(args[0], 'utf8'));
var INTR = ['%ArrayIterator%', '%StringIterator%', '%MapIterator%', '%SetIterator%', '%RegExpStringIterator%', '%Generator%', '%AsyncGenerator%', '%GeneratorFunction%', '%IteratorConsumers%', '%AsyncFunction%', '%TypedArray%'];
function before(name) {
  try {
    var ps = name.split('.'), v;
    if (ps[0][0] === '%') { if (INTR.indexOf(ps[0]) < 0) return false; v = { '%Generator%': Object.getPrototypeOf(function* () {}), '%AsyncGenerator%': Object.getPrototypeOf(async function* () {}), '%TypedArray%': Object.getPrototypeOf(Uint8Array) }[ps.shift()] || { prototype: {} }; }
    else v = G;
    for (var i = 0; i < ps.length; i++) { if (v == null) return false; v = v[ps[i]]; }
    return v !== undefined;
  } catch (e) { return false; }
}
// group = the namespace a host provides it from
function group(n) { var p = n.split('.'); return /^(node|bun|internal|native):/.test(p[0]) ? p[0].replace(/\/.*/, '') : p[0].replace(/^%LinkTimeConstant:\w+%$/, '%LinkTimeConstant%'); }
var bOk = {};
Object.keys(inv.builtins).forEach(function (n) { bOk[n] = before(n); });
var hostArg = args.indexOf("--host"), hostPath = hostArg >= 0 ? args[hostArg + 1] : null;
if (!G.__bunAotHost) require(hostPath || "./bunhost.js");
var H = G.__bunAotHost;
var rows = {}, tot = { names: 0, refs: 0, bNames: 0, bRefs: 0, aNames: 0, aRefs: 0, allNames: 0, allB: 0, allA: 0 }, miss = [];
Object.keys(inv.builtins).forEach(function (n) {
  var b = inv.builtins[n], a = H.has(n), bo = bOk[n];
  tot.allNames++; if (bo) tot.allB++; if (a) tot.allA++;
  if (!b.refs) return;
  var g = group(n), r = rows[g] || (rows[g] = { names: 0, refs: 0, bRefs: 0, aRefs: 0 });
  r.names++; r.refs += b.refs; tot.names++; tot.refs += b.refs;
  if (bo) { r.bRefs += b.refs; tot.bNames++; tot.bRefs += b.refs; }
  if (a) { r.aRefs += b.refs; tot.aNames++; tot.aRefs += b.refs; } else miss.push([n, b.refs]);
});
if (args.indexOf('--json') >= 0) { console.log(JSON.stringify({ total: tot, groups: rows })); }
else {
  var pct = function (x, y) { return y ? (100 * x / y).toFixed(1) + '%' : '-'; };
  console.log('referenced names ' + tot.names + ', refs ' + tot.refs + ' | before ' + pct(tot.bRefs, tot.refs) + ' of refs (' + tot.bNames + ' names) | after ' + pct(tot.aRefs, tot.refs) + ' (' + tot.aNames + ' names)');
  console.log('all table names ' + tot.allNames + ' | before ' + pct(tot.allB, tot.allNames) + ' | after ' + pct(tot.allA, tot.allNames));
  Object.keys(rows).sort(function (x, y) { return rows[y].refs - rows[x].refs; }).forEach(function (g) {
    var r = rows[g]; if (r.bRefs === r.refs && r.aRefs === r.refs) return;
    console.log('  ' + g + ': ' + r.names + ' names, ' + r.refs + ' refs, before ' + pct(r.bRefs, r.refs) + ', after ' + pct(r.aRefs, r.refs));
  });
}
if (args.indexOf('--names') >= 0) miss.sort(function (x, y) { return y[1] - x[1]; }).forEach(function (m) { console.log('  missing ' + m[1] + ' ' + m[0]); });
