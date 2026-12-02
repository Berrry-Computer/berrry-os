// app.testbed_runner — scriptable widget harness. Triggered by writing
// /sdcard/berry-os/vibe/testbed.json = {"spec":"app.testbed_runner@full"};
// the runner then reads its real request from testbed-run.json and plays it
// back deterministically, capturing one PNG per frame.
//
// It seeds everything the plain testbed can't (params, cacheShared) and steps
// an input-event timeline against a virtual clock, using the native primitives
// env._tbTime / _tbInput / _tbClearZones / _tbSavePng.
//
// testbed-run.json schema:
// {
//   "spec": "view.gallery.image@full()",   // target widget (required)
//   "params": { "index": 3 },              // env.params for the target
//   "cacheShared": { "galleryRoll": [ {path,name}, ... ] },
//   "clock": { "start": 1780000000000, "dt": 100 },  // virtual epoch ms + step
//   "events": [                            // applied in order, one render each
//     { "t": 0 },                          // t = ms offset from clock.start
//     { "t": 100, "tap": "del" },          // tap a hit zone by id
//     { "t": 150, "tapAt": [300, 700] },   // or by coordinate
//     { "t": 200, "swipe": "left" },
//     { "t": 250, "key": "ArrowRight" },
//     { "t": 300, "gesture": 2,            // finger id (touch.gestureId)
//       "drag": [900,1200, 200,1200],      // [startX,startY, x,y]
//       "dragEnd": true }                  // omit while the finger is down
//   ],                                     // gesture is sticky: a swipe event
//                                          // after a drag keeps the same id,
//                                          // which is how the runtime reports
//                                          // the end of one gesture twice
//   "output": "/sdcard/.../shot-{n}.png",  // {n}=frame index, {t}=virtual ms
//   "resultKeys": ["_result:pick"]          // optional cacheShared keys to copy
// }
//
// Always captures an initial frame (n=0) before the first event. Writes a
// summary to testbed-run-result.json listing the PNGs produced.

var REQ = VIBE_ROOT + '/testbed-run.json';
// Result summary lands in the data sandbox (env.fs.write is sandboxed there):
// /sdcard/berry-os/vibe/data/testbed-run-result.json
var RESULT = 'testbed-run-result.json';

function outPath(tmpl, n, t) {
  if (tmpl.indexOf('{n}') >= 0 || tmpl.indexOf('{t}') >= 0) {
    return tmpl.replace(/\{n\}/g, n).replace(/\{t\}/g, t);
  }
  var dot = tmpl.lastIndexOf('.');
  return dot < 0 ? tmpl + '-' + n : tmpl.slice(0, dot) + '-' + n + tmpl.slice(dot);
}

function run(env, req) {
  var W = (env.screen && env.screen.w) || 600;
  var H = (env.screen && env.screen.h) || 800;
  var spec = req.spec;
  var params = req.params || {};
  var targetOpts = { x: 0, y: 0, w: W, h: H, params: params, embedded: false };
  var clock = req.clock || {};
  var start = clock.start || Date.now();
  var events = req.events || [{ t: 0 }];
  var tmpl = req.output || (VIBE_ROOT + '/testbed-{n}.png');
  var shots = [];

  // A run starts from clean results. cacheShared outlives the widget under
  // test, so without this a fixture that appends to its own published log
  // carries the previous run's entries into this one's assertions.
  var resultKeys = req.resultKeys || [];
  for (var ck = 0; ck < resultKeys.length; ck++) env.cacheShared(resultKeys[ck], null);

  // Seed cross-widget cache before anything renders.
  if (req.cacheShared) {
    for (var k in req.cacheShared) {
      if (req.cacheShared.hasOwnProperty(k)) env.cacheShared(k, req.cacheShared[k]);
    }
  }

  function renderTarget(t) {
    env._tbTime(start + t);
    env._tbClearZones();
    env.render(spec, targetOpts);
  }

  var n = 0;
  // Initial frame: registers hit zones so the first tapAt can resolve.
  renderTarget(0);
  var p0 = outPath(tmpl, n, 0);
  if (env._tbSavePng(p0)) shots.push(p0);
  n++;

  for (var i = 0; i < events.length; i++) {
    var e = events[i];
    var t = e.t || 0;
    env._tbInput(e);        // resolve tap/tapAt vs zones from the prior render
    var handled = env._tbOnInput ? env._tbOnInput(spec, targetOpts) : null;
    if (handled !== null) env._tbInput({});
    renderTarget(t);        // target reacts; re-registers zones
    env._tbInput({});       // clear synthetic input for the next clean frame
    var p = outPath(tmpl, n, t);
    if (env._tbSavePng(p)) shots.push(p);
    n++;
  }

  env._tbTime(0);           // restore the wall clock
  var results = {};
  var keys = req.resultKeys || [];
  for (var rk = 0; rk < keys.length; rk++) results[keys[rk]] = env.cacheShared(keys[rk]);
  return { shots: shots, results: results };
}

module.exports = {
  name: 'app.testbed_runner',

  render: function (ctx, env) {
    ctx.clear('#FFFFFF');
    ctx.setColor('#000000');

    var reqStr = env.fs.readAbs(REQ);
    if (!reqStr) {
      ctx.setFont(FONT.body);
      centerText(ctx, 'testbed runner: no testbed-run.json', H_(env) / 2, W_(env));
      return;
    }
    env.fs.unlink(REQ);   // consume the request

    var out = { shots: [], results: {} }, err = null;
    try {
      var req = JSON.parse(reqStr);
      out = run(env, req);
    } catch (ex) {
      err = String(ex && ex.message ? ex.message : ex);
      env.log('testbed runner error: ' + err);
    }

    env.fs.write(RESULT,
      JSON.stringify({ ok: !err, error: err, shots: out.shots, results: out.results }, null, 2));
    env.log('testbed runner: ' + out.shots.length + ' frame(s)' + (err ? ' ERROR ' + err : ''));
    // Leave the last captured frame on screen.
  }
};

function W_(env) { return (env.screen && env.screen.w) || 600; }
function H_(env) { return (env.screen && env.screen.h) || 800; }
