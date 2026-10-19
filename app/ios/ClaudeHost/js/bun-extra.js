// Host-specific tweaks on top of the shared Bun shim (vibe/claude-node/bun-shim.js),
// mirroring what vibe/claude-node/launch.cjs does on Android.
'use strict';
var G = globalThis, env = G.process.env;
if (G.Bun) G.Bun.isStandaloneExecutable = true;
function dflt(k, v) { if (env[k] === undefined) env[k] = v; }
dflt('DISABLE_AUTOUPDATER', '1');
dflt('USE_BUILTIN_RIPGREP', '0');
// Skip telemetry/metrics side traffic (it goes through axios/http).
dflt('CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC', '1');
dflt('SHELL', '/bin/sh');
// JSContext has no WebAssembly. Keep `typeof WebAssembly` checks working and
// make instantiation fail as a normal exception (callers fall back to JS).
if (typeof G.WebAssembly === 'undefined') {
  var msg = 'WebAssembly is not available in the Berrry iOS host';
  var noWasm = function () { throw new Error(msg); };
  G.WebAssembly = {
    Module: function Module() { noWasm(); }, Instance: function Instance() { noWasm(); },
    Memory: function Memory() { noWasm(); }, Table: function Table() { noWasm(); },
    compile: function () { return Promise.reject(new Error(msg)); },
    instantiate: function () { return Promise.reject(new Error(msg)); },
    validate: function () { return false; },
    CompileError: Error, LinkError: Error, RuntimeError: Error,
  };
}
