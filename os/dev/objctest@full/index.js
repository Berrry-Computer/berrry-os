// env.objc self-test (hosts/ios/ObjcBridge.m, docs/ios-berrry-os.md "env.objc").
// Open app.objctest@full() on the DIY iOS build: every line is PASS or FAIL;
// the async ones (blocks, delegate) fill in a moment later. "Run again" reruns.
// Elsewhere (no env.objc) it says so. The checks are exported as `_run` so a
// host-side harness can drive the same code with a bare env.

var results = [];   // {name, ok, detail}
var written = false;
var pending = 0;
var keep = [];      // handles a weak delegate or a pending block must outlive
var timeouts = [];  // {fn, at}: an async check that never answered fails
var TIMEOUT_MS = 3000;

// Runs the time-outs that are due (render calls it; so can a harness).
function expire(now) {
  var due = timeouts.filter(function (t) { return now >= t.at; });
  timeouts = timeouts.filter(function (t) { return now < t.at; });
  due.forEach(function (t) { t.fn(); });
}

function check(name, fn) {
  var r = { name: name, ok: false, detail: '' };
  results.push(r);
  try {
    var v = fn();
    if (v === true) r.ok = true;
    else r.detail = 'got ' + JSON.stringify(v);
  } catch (e) { r.detail = String(e && e.message || e); }
  return r;
}

// An async check: fn(done) calls done(true|detail) once; FAIL after ms.
function later(name, ms, fn, env) {
  var r = { name: name, ok: false, detail: 'waiting', wait: true };
  results.push(r);
  pending++;
  var finished = false;
  function done(v) {
    if (finished) return;
    finished = true; pending--; r.wait = false;
    r.ok = v === true;
    r.detail = v === true ? '' : String(v);
  }
  try { fn(done); } catch (e) { done(String(e && e.message || e)); }
  timeouts.push({ fn: function () { done('timed out'); }, at: Date.now() + ms });
  return done;
}

function throws(fn, needle) {
  try { fn(); } catch (e) { return String(e.message || e).indexOf(needle) >= 0 || String(e); }
  return 'no throw';
}

function run(env) {
  results = []; written = false; pending = 0; keep = []; timeouts = [];
  var O = env.objc;
  check('cls NSString', function () { var c = O.cls('NSString'); return !!c && O.isHandle(c) && c.className() !== null; });
  check('cls missing -> null', function () { return O.cls('NoSuchClassBerrry') === null; });
  check('string arg + int return', function () { return O.cls('NSString').call('stringWithString:', 'héllo') === 'héllo'; });
  check('instance call', function () {
    var a = O.cls('NSMutableArray').call('new');
    a.call('addObject:', 'a'); a.call('addObject:', 'b');
    return a.call('count') === 2 && a.call('componentsJoinedByString:', '+') === 'a+b';
  });
  check('alloc + init (ownership)', function () {
    var a = O.cls('NSMutableArray').call('alloc').call('initWithCapacity:', 4);
    a.call('addObject:', 'x'); a.call('addObject:', 7);
    return a.call('count') === 2 && a.call('objectAtIndex:', 1) === 7;
  });
  check('BOOL return', function () {
    var a = O.cls('NSArray').call('arrayWithArray:', ['x']);
    return O.call(a, 'containsObject:', 'x') === true && a.call('containsObject:', 'y') === false;
  });
  check('double return', function () {
    var n = O.cls('NSNumber').call('numberWithDouble:', 2.5);
    return n === 2.5;
  });
  check('scalar args', function () {
    var N = O.cls('NSNumber');
    return N.call('numberWithFloat:', 1.5) === 1.5 && N.call('numberWithInt:', -7) === -7 &&
      N.call('numberWithUnsignedLongLong:', 5) === 5 && N.call('numberWithBool:', true) === true &&
      N.call('numberWithChar:', 65) === 65;
  });
  check('array -> NSArray', function () {
    var a = O.cls('NSArray').call('arrayWithArray:', [1, 'two', true, null]);
    var js = a.toJS();
    return js.length === 4 && js[0] === 1 && js[1] === 'two' && js[2] === true && js[3] === null;
  });
  check('object -> NSDictionary', function () {
    var d = O.cls('NSDictionary').call('dictionaryWithDictionary:', { a: 1, b: { c: 'd' } });
    return d.call('objectForKey:', 'a') === 1 && d.toJS().b.c === 'd';
  });
  check('Uint8Array -> NSData', function () {
    var data = O.cls('NSData').call('dataWithData:', new Uint8Array([1, 2, 3]));
    var back = data.toJS();
    return data.call('length') === 3 && back[2] === 3;
  });
  check('struct CGRect', function () {
    // UIKit's names; the Mac (host harness) has valueWithRect:/rectValue.
    var V = O.cls('NSValue'), ui = V.responds('valueWithCGRect:');
    var v = V.call(ui ? 'valueWithCGRect:' : 'valueWithRect:', { x: 1, y: 2, w: 30, h: 40 });
    var r = v.call(ui ? 'CGRectValue' : 'rectValue');
    return r.x === 1 && r.y === 2 && r.w === 30 && r.h === 40;
  });
  check('struct NSRange', function () {
    var r = O.cls('NSValue').call('valueWithRange:', { location: 6, length: 5 }).call('rangeValue');
    // NSString results arrive as JS strings.
    var s = O.cls('NSArray').call('arrayWithArray:', ['hello world']).call('firstObject');
    return r.location === 6 && r.length === 5 && s === 'hello world';
  });
  check('struct CGPoint/CGSize', function () {
    var V = O.cls('NSValue'), ui = V.responds('valueWithCGPoint:');
    var p = V.call(ui ? 'valueWithCGPoint:' : 'valueWithPoint:', { x: 3, y: 4 }).call(ui ? 'CGPointValue' : 'pointValue');
    var z = V.call(ui ? 'valueWithCGSize:' : 'valueWithSize:', { w: 5, h: 6 }).call(ui ? 'CGSizeValue' : 'sizeValue');
    return p.x === 3 && p.y === 4 && z.w === 5 && z.h === 6;
  });
  check('SEL arg', function () { return O.cls('NSString').call('instancesRespondToSelector:', 'length') === true; });
  check('responds', function () {
    var a = O.cls('NSMutableArray').call('new');
    return O.responds(a, 'addObject:') === true && a.responds('noSuchSelector:') === false;
  });
  check('NSError out param', function () {
    var err = [];
    var url = O.cls('NSURL').call('fileURLWithPath:', '/nonexistent/berrry-objctest');
    var data = O.cls('NSData').call('dataWithContentsOfURL:options:error:', url, 0, err);
    return data === null && O.isHandle(err[0]) && typeof err[0].call('localizedDescription') === 'string';
  });
  check('wrong arg count throws', function () { return throws(function () { O.cls('NSString').call('stringWithString:'); }, 'takes 1'); });
  check('unknown selector throws', function () { return throws(function () { O.cls('NSString').call('noSuch:', 1); }, 'does not respond'); });
  check('JS function as block throws', function () {
    return throws(function () { O.cls('NSOperationQueue').call('mainQueue').call('addOperationWithBlock:', function () {}); }, 'block');
  });
  check('NSException -> JS error', function () {
    return throws(function () { O.cls('NSArray').call('array').call('objectAtIndex:', 5); }, 'NSRangeException');
  });
  check('pin / fromPin / release', function () {
    var m = O.cls('NSMutableArray').call('new'); m.call('addObject:', 'p');
    var n = O.pin(m);
    var back = O.fromPin(n);
    var ok = typeof n === 'number' && back.call('count') === 1;
    return ok && O.release(n) === true && O.release(n) === false && O.fromPin(n) === null;
  });
  check('main(): UIKit on main', function () {
    var dev = O.cls('UIDevice');
    var name = dev ? dev.main('currentDevice').main('systemName')
      : O.cls('NSProcessInfo').main('processInfo').main('processName');   // Mac harness
    return typeof name === 'string' && name.length > 0;
  });

  later('block v (NSOperationQueue main)', TIMEOUT_MS, function (done) {
    var blk = O.block('v', function () { done(true); });
    O.cls('NSOperationQueue').call('mainQueue').call('addOperationWithBlock:', blk);
  }, env);
  later('block v@ (notification)', TIMEOUT_MS, function (done) {
    var center = O.cls('NSNotificationCenter').call('defaultCenter');
    var obs = null;
    var blk = O.block('v@', function (note) {
      if (obs) center.call('removeObserver:', obs);
      done(O.isHandle(note) && note.call('name') === 'BerrryObjcTest' ? true : 'bad note ' + note);
    });
    obs = center.call('addObserverForName:object:queue:usingBlock:', 'BerrryObjcTest', null, null, blk);
    keep.push(obs);
    center.call('postNotificationName:object:', 'BerrryObjcTest', null);
  }, env);
  later('block vB (UIView animate completion, main)', TIMEOUT_MS, function (done) {
    var view = O.cls('UIView');
    if (!view) { done('no UIView (not iOS)'); return; }
    var anim = O.block('v', function () {});
    var fin = O.block('vB', function (finished) { done(typeof finished === 'boolean' ? true : 'arg ' + finished); });
    view.main('animateWithDuration:animations:completion:', 0, anim, fin);
  }, env);
  later('delegate NSCacheDelegate', TIMEOUT_MS, function (done) {
    var cache = O.cls('NSCache').call('new');
    var del = O.delegate('NSCacheDelegate', {
      'cache:willEvictObject:': function (c, obj) { done(obj === 'evicted' ? true : 'obj ' + obj); }
    });
    keep.push(cache, del);   // NSCache holds its delegate weakly
    cache.call('setDelegate:', del);
    cache.call('setObject:forKey:', 'evicted', 'k');
    cache.call('removeAllObjects');
  }, env);
  check('delegate rejects unknown method', function () {
    return throws(function () { O.delegate('NSCacheDelegate', { 'nope:': function () {} }); }, 'not a method');
  });

  // ---- answering blocks, CF handles, constants, raw results, clocks ----
  check('stop block v@Q^B (NSArray enumerate, stop at 2)', function () {
    var seen = [];
    O.cls('NSArray').call('arrayWithArray:', ['a', 'b', 'c', 'd']).call('enumerateObjectsUsingBlock:',
      O.block('v@Q^B', function (o, i) { seen.push(o + i); return i === 2; }));
    return seen.join(',') === 'a0,b1,c2' || seen.join(',');
  });
  check('stop block v@^B (NSSet enumerate, stop at once)', function () {
    var n = 0;
    O.cls('NSSet').call('setWithArray:', [1, 2, 3]).call('enumerateObjectsUsingBlock:',
      O.block('v@^B', function (o) { n++; return typeof o === 'number'; }));
    return n === 1 || n;
  });
  check('stop block v@@^B (NSDictionary enumerate)', function () {
    var got = {};
    O.cls('NSDictionary').call('dictionaryWithDictionary:', { x: 1, y: 2 }).call('enumerateKeysAndObjectsUsingBlock:',
      O.block('v@@^B', function (k, v) { got[k] = v; return false; }));
    return (got.x === 1 && got.y === 2) || JSON.stringify(got);
  });
  check('stop block: a throw stops and rethrows', function () {
    var n = 0;
    var arr = O.cls('NSArray').call('arrayWithArray:', [1, 2, 3, 4]);
    var r = throws(function () {
      arr.call('enumerateObjectsUsingBlock:', O.block('v@Q^B', function () { n++; if (n === 2) throw new Error('boom'); }));
    }, 'boom');
    return (r === true && n === 2) || ('n=' + n + ' ' + r);
  });
  check('comparator q@@ (sortedArrayUsingComparator:)', function () {
    var sorted = O.cls('NSArray').call('arrayWithArray:', [3, 1, 2, 5, 4])
      .call('sortedArrayUsingComparator:', O.block('q@@', function (a, b) { return b - a; })).toJS();
    return sorted.join(',') === '5,4,3,2,1' || sorted.join(',');
  });
  later('stop block off the JS thread is posted (concurrent)', TIMEOUT_MS, function (done) {
    var items = [], n = 0;
    for (var i = 0; i < 64; i++) items.push(i);
    // NSEnumerationConcurrent: other threads call the block; those run later.
    O.cls('NSArray').call('arrayWithArray:', items).call('enumerateObjectsWithOptions:usingBlock:', 1,
      O.block('v@Q^B', function () { if (++n === 64) done(true); }));
  }, env);
  check('CGColor handle + color()', function () {
    var UIColor = O.cls('UIColor');
    if (!UIColor) return 'no UIColor (not iOS)';
    var cg = UIColor.call('colorWithRed:green:blue:alpha:', 1, 0.5, 0, 0.25).call('CGColor');
    if (!O.isHandle(cg)) return 'CGColor not a handle: ' + cg;
    var c = O.color(cg), back = O.color(UIColor.call('colorWithCGColor:', cg));
    function near(a, b) { return Math.abs(a - b) < 0.002; }
    return (c && near(c.r, 1) && near(c.g, 0.5) && near(c.b, 0) && near(c.a, 0.25) && back && near(back.g, 0.5)) ||
      JSON.stringify([c, back]);
  });
  check('color() of a gray converts to RGB', function () {
    var UIColor = O.cls('UIColor');
    if (!UIColor) return 'no UIColor (not iOS)';
    var c = O.color(UIColor.call('colorWithWhite:alpha:', 0.5, 1));
    return (c && Math.abs(c.r - c.b) < 0.002 && c.a === 1) || JSON.stringify(c);
  });
  check('constant(AVMediaTypeVideo)', function () { return O.constant('AVMediaTypeVideo') === 'vide' || O.constant('AVMediaTypeVideo'); });
  check('constant(UIApplicationDidBecomeActiveNotification)', function () {
    var v = O.constant('UIApplicationDidBecomeActiveNotification');
    return v === 'UIApplicationDidBecomeActiveNotification' || v;
  });
  check('constant missing -> null; constantNumber', function () {
    var lvl = O.constantNumber('AVCaptureMaxAvailableTorchLevel', 'f');
    return (O.constant('BerrryNoSuchSymbol') === null && lvl > 1e38 &&
            Math.abs(O.constantNumber('UIFontWeightBold', 'd') - 0.4) < 1e-6) ||
           ('torch ' + lvl + ' missing ' + JSON.stringify(O.constant('BerrryNoSuchSymbol')) +
            ' bold ' + O.constantNumber('UIFontWeightBold', 'd'));
  });
  check('raw NSString handle (callRaw, raw)', function () {
    var h = O.cls('NSString').callRaw('stringWithString:', 'abc');
    if (!O.isHandle(h)) return 'not a handle: ' + h;
    var up = O.raw(h, 'uppercaseString');
    var r = h.call('rangeOfString:options:', 'B', 1);
    return (h.call('length') === 3 && O.isHandle(up) && up.toJS() === 'ABC' && r.location === 1 && r.length === 1) ||
      JSON.stringify(r);
  });
  check('unsigned 64-bit arg above 2^63', function () {
    var big = 18446744073709549568;   // 2^64 - 2048, exact as a double
    return O.cls('NSNumber').call('numberWithUnsignedLongLong:', big) === big ||
      O.cls('NSNumber').call('numberWithUnsignedLongLong:', big);
  });
  check('NaN / Infinity / 1e300 -> NSNumber', function () {
    var js = O.cls('NSArray').call('arrayWithArray:', [NaN, Infinity, 1e300, -0.5]).toJS();
    return (js[0] !== js[0] && js[1] === Infinity && js[2] === 1e300 && js[3] === -0.5) || JSON.stringify(js);
  });
  check('performance.now monotonic, sub-ms', function () {
    if (typeof performance === 'undefined' || typeof performance.now !== 'function') return 'no performance.now';
    var a = performance.now(), b = a, d = 0;
    for (var i = 0; i < 100000 && d === 0; i++) { b = performance.now(); d = b - a; }
    var c = performance.now();
    return (d > 0 && d < 1 && c >= b) || ('step ' + d);
  });
  return results;
}

function summary() {
  var pass = 0, fail = 0, wait = 0;
  results.forEach(function (r) { if (r.wait) wait++; else if (r.ok) pass++; else fail++; });
  return { pass: pass, fail: fail, wait: wait };
}

// Answers arrive through env.objc callbacks, which repaint by themselves; one
// timeout after the deadline repaints to fail what never answered.
function start(env) {
  run(env);
  env.timeout(TIMEOUT_MS + 100);
  var s = summary();
  env.log('objctest: ' + s.pass + ' pass, ' + s.fail + ' fail, ' + s.wait + ' waiting');
}

module.exports = {
  _run: run,
  _summary: summary,
  _results: function () { return results; },
  _expire: expire,

  init: function (env) {
    if (env.objc) start(env);
  },

  onInput: function (events, env) {
    for (var i = 0; i < events.length; i++) {
      if (events[i].hit === 'rerun' && env.objc) { start(env); return true; }
    }
    return false;
  },

  render: function (ctx, env) {
    if (!env.objc) { drawUnavailable(ctx, env, 'ObjC bridge', 'env.objc is only in the DIY iOS build.'); return; }
    expire(Date.now());
    ctx.clear(THEME.bg);
    var y = drawHeader(ctx, env, 'env.objc test');
    var s = summary();
    // Readable from a computer (devicectl copy from Documents/data/objctest.json).
    if (!s.wait && results.length && !written) {
      written = true;
      env.fs.write('objctest.json', JSON.stringify({ at: Date.now(), summary: s, results: results }));
    }
    ctx.setColor(THEME.ink);
    ctx.setFont(FONT.body);
    ctx.fillText(s.pass + ' pass  ' + s.fail + ' fail' + (s.wait ? '  ' + s.wait + ' waiting' : ''), PAD, y + 4);
    drawButton(ctx, env, 'Run again', env.w - PAD - 150, y - 4, 150, 40, 'rerun');
    y += 48;
    var lineH = Math.max(20, Math.floor((env.h - y - PAD) / Math.max(results.length, 1)));
    var fs = Math.max(14, Math.min(FONT.small + 2, lineH - 4));
    ctx.setFont(fs);
    for (var i = 0; i < results.length; i++) {
      var r = results[i];
      var tag = r.wait ? '....' : r.ok ? 'PASS' : 'FAIL';
      ctx.fillText(tag + '  ' + r.name + (r.ok || !r.detail ? '' : ' - ' + r.detail), PAD, y, env.w - 2 * PAD);
      y += lineH;
    }
  }
};
