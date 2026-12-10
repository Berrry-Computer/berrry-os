// Speed of one program as original JS vs raised (--lib output), under node or QuickJS.
//
//   node structbench.js orig|lib FILE [batches=5] [minMs=150]
//   qjs --std structbench.js orig|lib FILE [batches=5] [minMs=150]
//
// orig: FILE is the source program, compiled once with new Function and run per iteration.
// lib:  FILE is `raise.mjs --lib` output (a factory); each iteration builds a fresh instance
//       (statics reset) and runs its entry. console.log is stubbed in both.
// Prints the median ms per run over `batches` batches; each batch repeats until it takes >= minMs.
/* global std, scriptArgs */
var isQjs = typeof std !== 'undefined';
var args = isQjs ? scriptArgs.slice(1) : process.argv.slice(2);
var read = isQjs ? function (p) { return std.loadFile(p); } : function (p) { return require('fs').readFileSync(p, 'utf8'); };
var now = typeof performance !== 'undefined' ? function () { return performance.now(); } : function () { return Date.now(); };
var mode = args[0], src = read(args[1]), batches = +(args[2] || 5), minMs = +(args[3] || 150);
var realLog = console.log, sink = 0;
var stub = { log: function (x) { sink += String(x).length; } };
var runOnce;
if (mode === 'orig') {
  var f = new Function('console', src);
  runOnce = function () { f(stub); };
} else {
  var body = src.replace(/^"use strict";\s*/, '');
  var factory = (0, eval)('"use strict"; (' + body.replace(/^\/\/.*\n/, '') + ')');
  runOnce = function () { factory()(); };
}
var saved = globalThis.console;
globalThis.console = stub;
var times = [];
try {
  runOnce(); runOnce();            // warm up
  for (var b = 0; b < batches; b++) {
    var n = 0, t0 = now(), t;
    do { runOnce(); n++; t = now() - t0; } while (t < minMs);
    times.push(t / n);
  }
} finally { globalThis.console = saved; }
times.sort(function (a, c) { return a - c; });
realLog(JSON.stringify({ mode: mode, file: args[1].split('/').pop(), median_ms: +times[times.length >> 1].toFixed(4), min_ms: +times[0].toFixed(4), max_ms: +times[times.length - 1].toFixed(4) }));
