// tools/conform/determinism_prelude.js -- the clock and random number source
// of a conformance run (docs/web-conformance.md, "Determinism").
//
// One file, two hosts: the C engine embeds it (engine/conform_js.h, generated
// by tools/conform/gen-conform-header.mjs) and evaluates it before the stdlib
// when BERRRY_CONFORM=1; the web host evaluates the same source. Plain ES5 +
// BigInt, no module syntax, so QuickJS and V8 run it unchanged.
//
// Host contract, set up BEFORE this file runs:
//   globalThis.__berrryConform = { seed: <int>, start: <epoch ms> }
//   globalThis.__berrryClockMs = function () -> virtual ms since the run began
//     (C: the engine's virtual monotonic clock, which the timeline loop moves;
//      web: the web host's virtual clock, moved by the same timeline)
//
// What it fixes:
//   Date      new Date(), Date(), Date.now() read start + __berrryClockMs().
//             new Date(x) with arguments, Date.UTC, Date.parse are untouched.
//             Local-time methods still use the process time zone: both
//             runners use TZ=UTC (C: env TZ=UTC; web: CDP
//             Emulation.setTimezoneOverride UTC).
//   random    Math.random is xorshift128+ seeded through splitmix64 from
//             seed. The same seed gives the same sequence on both hosts
//             (BigInt arithmetic, 53-bit doubles).
(function (g) {
  if (g.__berrryConformInstalled) return;
  var cfg = g.__berrryConform || {};
  var start = Number(cfg.start);
  if (!isFinite(start)) start = 1780000000000;
  var seed = Number(cfg.seed);
  if (!isFinite(seed)) seed = 1;
  var clock = typeof g.__berrryClockMs === 'function' ? g.__berrryClockMs : function () { return 0; };

  function now() { return start + Math.floor(Number(clock()) || 0); }

  var RealDate = g.Date;
  var FakeDate = new Proxy(RealDate, {
    construct: function (target, args, newTarget) {
      return Reflect.construct(target, args.length ? args : [now()], newTarget);
    },
    apply: function () { return new RealDate(now()).toString(); },
    get: function (target, prop, receiver) {
      if (prop === 'now') return now;
      return Reflect.get(target, prop, receiver);
    }
  });
  g.Date = FakeDate;

  // xorshift128+ (Vigna), state seeded by splitmix64(seed).
  var M64 = (BigInt(1) << BigInt(64)) - BigInt(1);
  var sm = BigInt.asUintN(64, BigInt(Math.floor(seed)));
  function splitmix() {
    sm = (sm + BigInt('0x9E3779B97F4A7C15')) & M64;
    var z = sm;
    z = ((z ^ (z >> BigInt(30))) * BigInt('0xBF58476D1CE4E5B9')) & M64;
    z = ((z ^ (z >> BigInt(27))) * BigInt('0x94D049BB133111EB')) & M64;
    return (z ^ (z >> BigInt(31))) & M64;
  }
  var s0 = splitmix(), s1 = splitmix();
  var S23 = BigInt(23), S17 = BigInt(17), S26 = BigInt(26), S11 = BigInt(11);
  var TWO53 = 9007199254740992;
  Math.random = function random() {
    var x = s0, y = s1;
    s0 = y;
    x = (x ^ (x << S23)) & M64;
    s1 = (x ^ y ^ (x >> S17) ^ (y >> S26)) & M64;
    var r = (s1 + y) & M64;
    return Number(r >> S11) / TWO53;
  };

  g.__berrryConformInstalled = true;
})(typeof globalThis !== 'undefined' ? globalThis : this);
