// tools/conform/trace_format.js -- one line of calls.jsonl (tier 1 of
// docs/web-conformance.md). Shared by both hosts so the two traces cannot
// differ by how a value is written down:
//   C    engine/trace.c evaluates this source (embedded in engine/conform_js.h)
//        when BERRRY_TRACE_CALLS is set, and calls __berrryTraceLine from its
//        trampoline after every ctx/env call returns.
//   web  the web host's trampoline calls the same function.
// Plain ES5, no module syntax.
//
// Line: {"f":frame,"i":seq,"d":depth,"fn":"ctx.fillText","a":[args],"r":ret}
//   f   the JS frame the call ran in (0 = before the first render: init)
//   i   call number at entry, from 1, over the whole run
//   d   nesting depth at entry (a ctx call inside a child render that
//       env.render started is d=1); lines are written when a call returns,
//       so a nested call's line comes before its parent's
//   fn  the member's path from the object the widget got: ctx.*, env.*,
//       env.fs.*, env.layers.*, env.layers.gl.*, env.midi.*, ...
//   a   the arguments, encoded below
//   r   the return value, encoded below; absent when the call threw
//   x   the thrown error's message, only when the call threw
//
// Value encoding (values JSON cannot hold become tagged objects with "$"):
//   undefined            {"$":"u"}
//   NaN, +-Infinity      {"$":"n","v":"NaN"|"Infinity"|"-Infinity"}
//   function             {"$":"fn"}
//   typed array          {"$":"Uint8Array","n":length,"h":"<fnv1a32 hex of its bytes>"}
//   ArrayBuffer          {"$":"ArrayBuffer","n":byteLength,"h":"..."}
//   Date                 {"$":"date","v":epoch ms}
//   Error                {"$":"error","m":message}
//   array > 64 items     {"$":"array","n":length,"h":"<fnv1a32 of the encoded items>"}
//                        (numbers in it rounded to 1e-3 before hashing)
//   object > 64 keys     {"$":"object","n":keys,"h":"..."}
//   depth > 6 / a cycle  {"$":"deep"} / {"$":"cycle"}
//   everything else      itself (numbers are not rounded here; diff.mjs
//                        rounds floats to 1e-3 when comparing)
(function (g) {
  var MAX_ITEMS = 64, MAX_DEPTH = 6;

  function fnvBytes(u8) {
    var h = 0x811c9dc5;
    for (var i = 0; i < u8.length; i++) {
      h ^= u8[i];
      h = Math.imul(h, 0x01000193) >>> 0;
    }
    return ('0000000' + h.toString(16)).slice(-8);
  }
  function fnvString(s) {
    var h = 0x811c9dc5;
    for (var i = 0; i < s.length; i++) {
      h ^= s.charCodeAt(i) & 0xff;
      h = Math.imul(h, 0x01000193) >>> 0;
      h ^= s.charCodeAt(i) >>> 8;
      h = Math.imul(h, 0x01000193) >>> 0;
    }
    return ('0000000' + h.toString(16)).slice(-8);
  }
  function round3(v) {
    if (typeof v !== 'number' || v === Math.floor(v) || !isFinite(v)) return v;
    return Math.round(v * 1000) / 1000;
  }
  function isTyped(v) {
    return typeof ArrayBuffer !== 'undefined' && ArrayBuffer.isView && ArrayBuffer.isView(v);
  }
  function typedName(v) {
    var c = v && v.constructor;
    return (c && c.name) || 'TypedArray';
  }

  function enc(v, depth, seen) {
    var t = typeof v;
    if (v === undefined) return { $: 'u' };
    if (v === null || t === 'boolean' || t === 'string') return v;
    if (t === 'number') {
      if (v !== v) return { $: 'n', v: 'NaN' };
      if (v === Infinity) return { $: 'n', v: 'Infinity' };
      if (v === -Infinity) return { $: 'n', v: '-Infinity' };
      return v === 0 ? 0 : v;
    }
    if (t === 'bigint') return { $: 'bigint', v: String(v) };
    if (t === 'function') return { $: 'fn' };
    if (t === 'symbol') return { $: 'symbol' };
    if (isTyped(v)) {
      return { $: typedName(v), n: v.length !== undefined ? v.length : v.byteLength,
               h: fnvBytes(new Uint8Array(v.buffer, v.byteOffset, v.byteLength)) };
    }
    if (typeof ArrayBuffer !== 'undefined' && v instanceof ArrayBuffer) {
      return { $: 'ArrayBuffer', n: v.byteLength, h: fnvBytes(new Uint8Array(v)) };
    }
    if (v instanceof Date) return { $: 'date', v: v.getTime() };
    if (v instanceof Error) return { $: 'error', m: String(v.message) };
    if (depth >= MAX_DEPTH) return { $: 'deep' };
    if (seen.indexOf(v) >= 0) return { $: 'cycle' };
    seen.push(v);
    var out;
    if (Array.isArray(v)) {
      if (v.length > MAX_ITEMS) {
        var parts = [];
        for (var i = 0; i < v.length; i++) parts.push(JSON.stringify(enc(round3(v[i]), depth + 1, seen)));
        out = { $: 'array', n: v.length, h: fnvString(parts.join(',')) };
      } else {
        out = [];
        for (var j = 0; j < v.length; j++) out.push(enc(v[j], depth + 1, seen));
      }
    } else {
      var keys = Object.keys(v);
      if (keys.length > MAX_ITEMS) {
        var kp = [];
        for (var k = 0; k < keys.length; k++) {
          kp.push(keys[k] + ':' + JSON.stringify(enc(round3(v[keys[k]]), depth + 1, seen)));
        }
        out = { $: 'object', n: keys.length, h: fnvString(kp.join(',')) };
      } else {
        out = {};
        for (var m = 0; m < keys.length; m++) {
          var val;
          try { val = v[keys[m]]; } catch (e) { val = { $: 'throws' }; }
          out[keys[m]] = enc(val, depth + 1, seen);
        }
      }
    }
    seen.pop();
    return out;
  }

  g.__berrryTraceValue = function (v) { return enc(v, 0, []); };

  // threw: true when the call threw; ret is then the thrown value.
  g.__berrryTraceLine = function (frame, seq, depth, name, args, ret, threw) {
    var a = [];
    for (var i = 0; i < args.length; i++) a.push(enc(args[i], 1, []));
    var line = { f: frame, i: seq, d: depth, fn: name, a: a };
    if (threw) line.x = ret && ret.message !== undefined ? String(ret.message) : String(ret);
    else line.r = enc(ret, 1, []);
    return JSON.stringify(line);
  };

  if (typeof module !== 'undefined' && module.exports) {
    module.exports = { traceValue: g.__berrryTraceValue, traceLine: g.__berrryTraceLine };
  }
})(typeof globalThis !== 'undefined' ? globalThis : this);
