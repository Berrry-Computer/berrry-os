// objcbench: native env.* services vs their JS ports over env.objc
// (os/lib/objc, README.md there; bridge: hosts/ios/ObjcBridge.m).
//
// Open app.objcbench@full() on the DIY iOS build. Each row times the same
// side-effect-free read through (a) the native env path (JSON args, a
// dispatch_sync to main in call_native, JSON back) and (b) the lib/objc port
// or a raw env.objc call: N calls after WARMUP, timed with performance.now
// (the engine installs it on every host). Without it (an older engine) the
// 1 ms Date.now clock is used and a row repeats rounds of N until MIN_MS
// have passed (n says how many calls were timed). "first" rows
// time one call: the first in this JS context (native objects are created
// lazily, once per process), measured once and kept across reruns.
// ratio = bridge_us / native_us (above 1: the bridge is slower).
//
// Nothing here asks for a permission, turns the torch on or reads text off
// the pasteboard (that read can raise the paste prompt: clipboard.get runs
// only while the pasteboard holds no text). Results: the table, and the same
// rows as JSON in data/objcbench.json (env.fs.write; Documents/data on iOS).

var Light = require('objc/light');
var Haptics = require('objc/haptics');
var Clip = require('objc/clipboard');
var Contacts = require('objc/contacts');
var Calendar = require('objc/calendar');

var N = 200, WARMUP = 10, MIN_MS = 50, MAX_ROUNDS = 100;
var AV_MEDIA_VIDEO = 'vide';

var CLK = (typeof performance !== 'undefined' && performance && typeof performance.now === 'function')
  ? { now: function () { return performance.now(); }, name: 'performance.now', fine: true }
  : { now: function () { return Date.now(); }, name: 'Date.now (1 ms)', fine: false };

var cold = null;      // "first" rows, once per JS context
var report = null;    // the last run: what objcbench.json holds
var failed = '';

// A coarse clock starts timing on a tick edge, so the first partial
// millisecond is not counted.
function edge() {
  var t = CLK.now();
  if (CLK.fine) return t;
  var u;
  while ((u = CLK.now()) === t) { /* spin to the next ms */ }
  return u;
}

function per(fn) {
  for (var i = 0; i < WARMUP; i++) fn();
  var n = 0, t0 = edge(), dt;
  do {
    for (var j = 0; j < N; j++) fn();
    n += N;
    dt = CLK.now() - t0;
  } while (!CLK.fine && dt < MIN_MS && n < N * MAX_ROUNDS);
  return { us: dt * 1000 / n, n: n };
}

function once(fn) { var t0 = edge(); fn(); return { us: (CLK.now() - t0) * 1000, n: 1 }; }

function r2(v) { return v == null ? null : Math.round(v * 100) / 100; }

function mk(name, group, a, b, note) {
  var nus = a ? r2(a.us) : null, bus = b ? r2(b.us) : null;
  return { name: name, group: group, native_us: nus, bridge_us: bus,
           ratio: nus && bus ? r2(bus / nus) : null,
           n: b ? b.n : a ? a.n : 0, n_native: a ? a.n : 0, n_bridge: b ? b.n : 0, note: note || '' };
}

// One row; an exception becomes its note instead of ending the run.
function row(rows, name, group, measure, nat, br, note) {
  try { rows.push(mk(name, group, nat ? measure(nat) : null, br ? measure(br) : null, note)); }
  catch (e) { rows.push(mk(name, group, null, null, 'error: ' + String(e && e.message || e))); }
}

// A native env method as a thunk, or null when this host lacks it.
function nat(obj, name, arg) {
  if (!obj || typeof obj[name] !== 'function') return null;
  return arguments.length > 2 ? function () { obj[name](arg); } : function () { obj[name](); };
}

function coldRows(env) {
  var O = env.objc, rows = [];
  var coarse = CLK.fine ? '' : 'one call, 1 ms clock';
  var clip = null, textThere = true;
  row(rows, 'first clipboard.hasStrings', 'cold', once, null,
      function () { clip = Clip.get(env); textThere = clip.hasStrings(); }, coarse);
  row(rows, 'first light.status', 'cold', once, nat(env.light, 'status'),
      function () { Light.get(env).status(); }, coarse);
  row(rows, 'first haptics.supported', 'cold', once, nat(env.haptics, 'supported'),
      function () { Haptics.get(env).supported(); }, coarse);
  row(rows, 'first contacts.status', 'cold', once, nat(env.contacts, 'status'),
      function () { Contacts.get(env).status(); }, coarse);
  row(rows, 'first calendar.timezone', 'cold', once, nat(env.calendar, 'timezone'),
      function () { Calendar.get(env).timezone(); }, coarse);
  row(rows, 'first cls(EKEventStore)', 'cold', once, null, function () { O.cls('EKEventStore'); }, coarse);
  if (!textThere) row(rows, 'first clipboard.get', 'cold', once, nat(env.clipboard, 'get'), null, coarse);
  return rows;
}

function run(env) {
  failed = '';
  var O = env.objc;
  var rows = [];
  try {
    if (!cold) cold = coldRows(env);
    var clip = Clip.get(env), light = Light.get(env), hap = Haptics.get(env);
    var con = Contacts.get(env), cal = Calendar.get(env);
    var textThere = clip.hasStrings();
    row(rows, 'clipboard.get (main)', 'api', per,
        textThere ? null : nat(env.clipboard, 'get'), textThere ? null : function () { clip.get(); },
        textThere ? 'skipped: the pasteboard holds text, reading it may prompt' : '');
    row(rows, 'clipboard.hasStrings (main)', 'bridge', per, null, function () { clip.hasStrings(); });
    row(rows, 'light.status', 'api', per, nat(env.light, 'status'), function () { light.status(); });
    var Device = O.cls('AVCaptureDevice');
    var dev = Device ? Device.call('defaultDeviceWithMediaType:', AV_MEDIA_VIDEO) : null;
    row(rows, 'AVCaptureDevice torchLevel', 'bridge', per, null,
        dev ? function () { dev.call('torchLevel'); } : null, dev ? '' : 'no camera');
    row(rows, 'haptics.supported', 'api', per, nat(env.haptics, 'supported'), function () { hap.supported(); });
    row(rows, 'contacts.status', 'api', per, nat(env.contacts, 'status'), function () { con.status(); });
    var CN = O.cls('CNContactStore');
    row(rows, 'contacts.status (main)', 'main', per, nat(env.contacts, 'status'),
        function () { CN.main('authorizationStatusForEntityType:', 0); });
    row(rows, 'calendar.timezone', 'api', per, nat(env.calendar, 'timezone'), function () { cal.timezone(); });
    row(rows, 'calendar.revision', 'api', per, nat(env.calendar, 'revision'), function () { cal.revision(); });
    var EK = O.cls('EKEventStore');
    row(rows, 'EKEventStore authorizationStatus', 'bridge', per, null,
        function () { EK.call('authorizationStatusForEntityType:', 0); });
    var device = O.cls('UIDevice').main('currentDevice');
    row(rows, 'UIDevice batteryLevel (main)', 'main', per, null, function () { device.main('batteryLevel'); });
    var info = O.cls('NSProcessInfo').call('processInfo');
    row(rows, 'processorCount', 'raw', per, null, function () { info.call('processorCount'); });
    row(rows, 'processorCount (main)', 'main', per, null, function () { info.main('processorCount'); });
    var NSString = O.cls('NSString');
    row(rows, 'NSString stringWithString:', 'raw', per, null, function () { NSString.call('stringWithString:', 'berrry'); });
    row(rows, 'cls(NSProcessInfo)', 'raw', per, null, function () { O.cls('NSProcessInfo'); });
    row(rows, 'cls + processInfo + processorCount', 'raw', per, null,
        function () { O.cls('NSProcessInfo').call('processInfo').call('processorCount'); });
    row(rows, 'NSString stringWithString: (callRaw)', 'raw', per, null,
        function () { NSString.callRaw('stringWithString:', 'berrry'); });
    row(rows, 'constant(AVMediaTypeVideo)', 'raw', per, null, function () { O.constant('AVMediaTypeVideo'); });
    var ten = O.cls('NSArray').call('arrayWithArray:', [9, 8, 7, 6, 5, 4, 3, 2, 1, 0]);
    var visit = O.block('v@Q^B', function () { return false; });
    row(rows, 'enumerate 10 (v@Q^B, per array)', 'raw', per, null,
        function () { ten.call('enumerateObjectsUsingBlock:', visit); });
    var cmp = O.block('q@@', function (a, b) { return a - b; });
    row(rows, 'sort 10 (q@@, per array)', 'raw', per, null,
        function () { ten.call('sortedArrayUsingComparator:', cmp); });
  } catch (e) {
    failed = String(e && e.message || e);
    env.log('objcbench: ' + failed);
  }
  report = {
    when: new Date().toISOString(), clock: CLK.name, n: N, warmup: WARMUP,
    min_ms: CLK.fine ? null : MIN_MS, ratio: 'bridge_us / native_us',
    error: failed || null, rows: (cold || []).concat(rows)
  };
  try { env.fs.write('objcbench.json', JSON.stringify(report, null, 1)); }
  catch (e) { env.log('objcbench: write failed ' + e); }
  env.log('objcbench: ' + report.rows.length + ' rows -> objcbench.json');
}

// One call under a 1 ms clock reads 0 when it took under a millisecond.
function num(v, single) {
  if (v == null) return '-';
  if (single && !CLK.fine && v === 0) return '<1000';
  return v < 10 ? v.toFixed(2) : v < 100 ? v.toFixed(1) : String(Math.round(v));
}

module.exports = {
  _run: run,
  _report: function () { return report; },

  init: function (env) {
    if (env.objc) run(env);
  },

  onInput: function (events, env) {
    if (!env.objc) return false;
    for (var i = 0; i < events.length; i++) {
      if (events[i].hit === 'run') { run(env); return true; }
    }
    return false;
  },

  render: function (ctx, env) {
    if (!env.objc) {
      drawUnavailable(ctx, env, 'ObjC bench', 'env.objc not available: the bridge is only in the DIY iOS build.', 'Needs env.objc');
      return;
    }
    ctx.clear(THEME.bg);
    var y = drawHeader(ctx, env, 'ObjC bench');
    ctx.setColor(THEME.ink);
    ctx.setFont(FONT.small);
    ctx.fillText(CLK.name + ', n>=' + N + (failed ? ', error: ' + failed : ''), PAD, y + 10, env.w - 3 * PAD - 120);
    drawButton(ctx, env, 'Run', env.w - PAD - 120, y - 4, 120, 40, 'run');
    y += 52;
    var rows = report ? report.rows : [];
    var lineH = Math.max(20, Math.min(36, Math.floor((env.h - y - PAD) / (rows.length + 1))));
    var fs = Math.max(14, Math.min(FONT.body, lineH - 6));
    var colW = Math.max(64, Math.floor(env.w * 0.14));
    var xRatio = env.w - PAD, xBridge = xRatio - colW, xNative = xBridge - colW;
    var nameW = xNative - colW - PAD - GAP;
    function line(name, a, b, c, bold) {
      ctx.setFont(fs, bold ? 'bold' : undefined);
      ctx.setTextAlign('left');
      ctx.fillText(name, PAD, y, nameW);
      ctx.setTextAlign('right');
      ctx.fillText(a, xNative, y);
      ctx.fillText(b, xBridge, y);
      ctx.fillText(c, xRatio, y);
      ctx.setTextAlign('left');
      y += lineH;
    }
    line('call (\u00b5s per call)', 'native', 'bridge', 'ratio', true);
    ctx.fillRect(PAD, y - 4, env.w - 2 * PAD, RULE);
    for (var i = 0; i < rows.length; i++) {
      var r = rows[i];
      line(r.name + (r.note && r.note.indexOf('skipped') === 0 ? ' (skipped)' : r.note.indexOf('error') === 0 ? ' (error)' : ''),
           num(r.native_us, r.group === 'cold'), num(r.bridge_us, r.group === 'cold'), r.ratio == null ? '-' : r.ratio.toFixed(2) + 'x');
    }
  }
};
