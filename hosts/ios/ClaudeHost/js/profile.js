// CLAUDE_HOST_PROFILE=<file>: startup profile of the host, written as JSON when
// the first `❯` reaches stdout and again when the run ends. Loaded by
// bootstrap.js before anything else. Records every native binding call
// (count, ms, and each call >= 1 ms or of an interesting kind with its
// argument), JS busy time per event-loop turn, child/fetch events, stdout
// writes, the host's report() phases and Claude Code's own performance marks
// (set CLAUDE_CODE_PROFILE_STARTUP=1 to get them).
(function () {
  'use strict';
  var G = globalThis, H = G.__host, out = H.env.CLAUDE_HOST_PROFILE;
  if (!out) return;
  var now = H.now, T0 = H.startMs || now(), base = { jobStartMs: +H.env.__BERRRY_JOB_START_MS || 0, hostStartMs: T0, bootMs: now() - T0, rss0: H.rss ? H.rss() : 0 };
  var stats = Object.create(null), log = [], statPaths = Object.create(null), turns = [], events = [], depth = 0, busy = 0, nativeMs = 0;
  var stdout = { first: 0, bytes: 0, writes: 0, prompt: 0 };
  var ALWAYS = { spawnSync: 1, startChild: 1, spawn: 1, fetch: 1, report: 1, compile: 1, compileFile: 1, readFileUtf8: 1, connect: 1, setRawMode: 1 };
  var writeFile = H.writeFile, orig = Object.create(null);
  function brief(args) {
    var a = [];
    for (var i = 0; i < args.length && i < 3; i++) {
      var v = args[i];
      if (typeof v === 'string') a.push(v.length > 160 ? v.slice(0, 160) + '...' : v);
      else if (Array.isArray(v)) a.push(JSON.stringify(v).slice(-300));
      else if (typeof v === 'number') a.push(v);
      else if (v && v.byteLength !== undefined) a.push('<' + v.byteLength + 'B>');
    }
    return a;
  }
  function hasPrompt(d) {
    if (typeof d === 'string') return d.indexOf('❯') >= 0;
    if (d && d.byteLength) {
      var u = d instanceof Uint8Array ? d : new Uint8Array(d.buffer || d, d.byteOffset || 0, d.byteLength);
      for (var i = 0; i + 2 < u.length; i++) if (u[i] === 0xE2 && u[i + 1] === 0x9D && u[i + 2] === 0xAF) return true;
    }
    return false;
  }
  Object.keys(H).forEach(function (k) {
    var f = H[k];
    if (typeof f !== 'function' || k === 'now' || k === 'idleLog') return;
    if (k === 'compileTimes') { orig[k] = f; return; }
    orig[k] = f;
    H[k] = function () {
      var t = now();
      depth++;
      try { return f.apply(this, arguments); }
      finally {
        depth--;
        var d = now() - t, s = stats[k] || (stats[k] = { n: 0, ms: 0 });
        s.n++; s.ms += d; nativeMs += d;
        if (k === 'stat' || k === 'realpath' || k === 'readdir' || k === 'readFileUtf8') { var sp = k + ' ' + String(arguments[0]).replace(/[^/]*$/, '*'); statPaths[sp] = (statPaths[sp] || 0) + 1; }
        if (d >= 1 || ALWAYS[k]) log.push([Math.round((t - T0) * 10) / 10, Math.round(d * 10) / 10, k, brief(arguments)]);
        if (k === 'write' && arguments[0] === 1) {
          stdout.writes++;
          var len = typeof arguments[1] === 'string' ? arguments[1].length : (arguments[1] && arguments[1].byteLength) || 0;
          stdout.bytes += len;
          if (!stdout.first) stdout.first = t - T0;
          if (!stdout.prompt && hasPrompt(arguments[1])) {
            stdout.prompt = t - T0; dump('prompt');
            if (H.env.CLAUDE_HOST_PROFILE_EXIT) G.setTimeout(function () { G.process.exit(0); }, +H.env.CLAUDE_HOST_PROFILE_EXIT || 0);
          }
        }
      }
    };
  });
  // Outermost JS turns: main (cli.js load), loop ticks, native events.
  function turn(name, f) {
    return function () {
      if (depth) return f.apply(this, arguments);
      var t = now(), n0 = nativeMs;
      depth++;
      try { return f.apply(this, arguments); }
      finally {
        depth--;
        var d = now() - t; busy += d;
        if (d >= 0.5) turns.push([Math.round((t - T0) * 10) / 10, Math.round(d * 10) / 10, name, Math.round((nativeMs - n0) * 10) / 10]);
      }
    };
  }
  G.__hostProfileInstall = function () {
    var L = G.__hostLoop;
    ['main', 'tick'].forEach(function (k) { L[k] = turn(k, L[k]); });
    var exit = L.exit;
    L.exit = function () { var r = exit.apply(this, arguments); dump('exit'); return r; };
    var ev = G.__hostEvent;
    G.__hostEvent = turn('event', function (kind, id, a) {
      if (kind !== 'stdin') events.push([Math.round((now() - T0) * 10) / 10, kind, id, typeof a === 'string' ? a.slice(0, 40) : (a && a.byteLength !== undefined ? '<' + a.byteLength + 'B>' : a)]);
      return ev.apply(this, arguments);
    });
  };
  function marks() {
    var p = G.performance;
    if (!p || !p.getEntriesByType) return [];
    return p.getEntriesByType('mark').map(function (m) { return [Math.round((p.timeOrigin + m.startTime - T0) * 10) / 10, m.name]; });
  }
  var dumped = 0;
  function dump(why) {
    var idle = H.idleLog ? H.idleLog() : [];
    var r = { why: why, rss: orig.rss ? orig.rss() : 0, warmRss: G.__hostWarmRss || 0, statPaths: statPaths, entryMs: G.__hostEntryMs ? G.__hostEntryMs - T0 : 0, compileTimes: orig.compileTimes ? orig.compileTimes() : null, idle: idle, idleMs: idle.reduce(function (a, x) { return a + x[1]; }, 0), at: now() - T0, base: base, busyMs: busy, nativeMs: nativeMs, stdout: stdout, stats: stats, turns: turns, events: events, marks: marks(), log: log,
      coldInits: G.__ccColdInits || null, cold: G.__ccCold || null,
      esm: G.__esmProf ? G.__esmProf.list.map(function (e) { return [e[0], Math.round((e[1] - T0) * 10) / 10, Math.round(e[2] * 10) / 10, Math.round(e[3] * 10) / 10, e[4]]; }) : null };
    try { writeFile(out + (dumped++ ? '.end' : ''), JSON.stringify(r), 0x601, 420); } catch (e) {}
  }
  G.__hostProfileDump = dump;
})();
