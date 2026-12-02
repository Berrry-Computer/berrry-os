// _jsprof.js -- where the JS thread's time goes in a long gap between audio
// pumps (app param jsprof=1; docs/berrry-wine.md, Audio).
//
// The app marks phases (render, the guest slice, compose, drawImage,
// onInput) in a ring. When the mixer sees a gap between two pumps over
// GAP_MS it asks gap(t0, t1): the span is split by the innermost phase open
// at each moment ("host" when no JS of ours ran: the host's present, the
// timer, the runtime kernel between calls), logged, and counted under the
// phase that took the most of it. A cyclic sentinel on a FinalizationRegistry
// tells when QuickJS ran its cycle collector (its callback runs as a job
// right after the JS call that contained the collection); a gap with one
// near it is flagged `gc`.
//
//   var P = JsProf.create(log);   P.mark(PH.RENDER, 0) ... P.mark(PH.RENDER, 1)
//   P.gap(t0, t1)  -> one line;  P.summary() -> 'g=3 h=1/80 s=2/170 gc=1'

var PH = { HOST: 0, RENDER: 1, SLICE: 2, COMPOSE: 3, DRAW: 4, INPUT: 5,
  TICK: 6, WIN: 7, CHROME: 8, CTRL: 9, ACCT: 10, REL: 11 };
// tick: pad/mouse into the guest; win: placeWindows/mainWindow (export calls
// that take thread 0's instance lock); chrome: header/desktop; ctrl: the
// pointer and pad overlay; acct: the perf line; rel: N.release.
var NAMES = ['host', 'render', 'slice', 'compose', 'draw', 'input', 'tick', 'win', 'chrome', 'ctrl', 'acct', 'rel'];
var KEYS = ['h', 'r', 's', 'c', 'd', 'i', 't', 'w', 'x', 'p', 'a', 'l'];
var GAP_MS = 70, RING = 4096;

function z() { return 0; }

function create(log) {
  var T = new Float64Array(RING), K = new Uint8Array(RING), n = 0;
  var gcs = [], by = NAMES.map(z), ms = NAMES.map(z), worst = NAMES.map(z);
  var P = { gaps: 0, gcGaps: 0, gcCount: 0 };
  P.mark = function (phase, leave) {
    var i = n % RING;
    T[i] = Date.now(); K[i] = phase * 2 + (leave ? 1 : 0); n++;
  };
  // The cycle collector: a self-referencing object is freed only by it.
  var fr = typeof FinalizationRegistry === 'function' ? new FinalizationRegistry(function () {
    P.gcCount++;
    gcs.push(Date.now());
    if (gcs.length > 64) gcs.shift();
    arm();
  }) : null;
  function arm() { if (!fr) return; var a = {}; a.self = a; fr.register(a, 0); }
  arm();

  // Split [t0, t1] by the innermost open phase.
  P.gap = function (t0, t1) {
    var span = NAMES.map(z), stack = [], last = -1;
    var first = Math.max(0, n - RING);
    for (var j = first; j < n; j++) {
      var i = j % RING, t = T[i], k = K[i];
      if (t > t1) break;
      if (last >= 0 && t > t0) {
        var a = Math.max(last, t0), cur = stack.length ? stack[stack.length - 1] : PH.HOST;
        span[cur] += t - a;
      }
      last = t;
      var ph = k >> 1;
      if (k & 1) { var at = stack.lastIndexOf(ph); if (at >= 0) stack.length = at; }
      else stack.push(ph);
    }
    if (last >= 0 && last < t1) span[stack.length ? stack[stack.length - 1] : PH.HOST] += t1 - Math.max(last, t0);
    var top = 0;
    for (var p = 1; p < span.length; p++) if (span[p] > span[top]) top = p;
    var gc = false;
    for (var g = 0; g < gcs.length; g++) if (gcs[g] > t0 && gcs[g] <= t1 + 40) gc = true;
    P.gaps++; by[top]++; ms[top] += t1 - t0;
    if (t1 - t0 > worst[top]) worst[top] = t1 - t0;
    if (gc) P.gcGaps++;
    var parts = [];
    for (p = 0; p < span.length; p++) if (span[p] >= 1) parts.push(NAMES[p] + ' ' + Math.round(span[p]));
    var line = '[jsprof] pump gap ' + Math.round(t1 - t0) + ' ms: ' + parts.join(', ') + (gc ? ' (gc)' : '');
    if (log) log(line);
    return line;
  };
  // For a stat zone: gaps, then per phase count/worst ms, then gc-flagged.
  P.summary = function () {
    var s = 'g=' + P.gaps;
    for (var p = 0; p < by.length; p++) if (by[p]) s += ' ' + KEYS[p] + '=' + by[p] + '/' + Math.round(worst[p]);
    return s + ' gc=' + P.gcGaps + '/' + P.gcCount;
  };
  return P;
}

module.exports = { create: create, PH: PH, GAP_MS: GAP_MS };
