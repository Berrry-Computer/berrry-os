// objc/_common.js -- what the env.objc ports in lib/objc share (README.md).
//
//   var C = require('./_common.js');
//   C.observe(env, slot, name, object, fn)   NSNotificationCenter observer whose
//                                            block calls fn on the JS thread; one
//                                            per slot, replaced (not leaked) on
//                                            hot reload: the pin number lives in
//                                            env.cacheShared(slot)
//   C.access(env, store, sel, args, denied, fn)  Promise: ask the store for
//                                            access with a vB@ completion, then
//                                            resolve fn() or reject its message
//   C.has(obj, key)                          own key, not undefined (a JSON
//                                            field the native side would see)
//   C.text(v)                                v if a string, else ''
//   C.message(e, fallback)                   an Error/string as reject text
//   C.frameService(name, stop)               touch(): stop() runs at the end of
//                                            a frame that did not touch after
//                                            one that did (lib/_runtime.js);
//                                            a no-op touch without the kernel

var Objc = require('_objc');

function observe(env, slot, name, object, fn) {
  var O = env.objc;
  var center = O.cls('NSNotificationCenter').call('defaultCenter');
  var old = env.cacheShared ? env.cacheShared(slot) : null;
  if (typeof old === 'number') {
    var prev = O.fromPin(old);
    if (prev) center.call('removeObserver:', prev);
    O.release(old);
  }
  var obs = center.call('addObserverForName:object:queue:usingBlock:', name, object || null, null,
                        O.block('v@', function () { fn(); }));
  if (env.cacheShared) env.cacheShared(slot, O.pin(obs));
  return obs;
}

function message(e, fallback) {
  if (e == null) return fallback;
  if (typeof e === 'string') return e;
  return String(e.message || e) || fallback;
}

// The native providers ask for access on every request (no dialog once the
// user answered) and reject with a plain string; so do these.
function access(env, store, sel, args, denied, fn) {
  return new Promise(function (resolve, reject) {
    var blk = env.objc.block('vB@', function (granted, err) {
      if (!granted) { reject(Objc.errorText(err) || denied); return; }
      try { resolve(fn()); } catch (e) { reject(message(e, denied)); }
    });
    try { store.call.apply(store, [sel].concat(args, [blk])); }
    catch (e) { reject(message(e, denied)); }
  });
}

function has(obj, key) {
  return !!obj && Object.prototype.hasOwnProperty.call(obj, key) && obj[key] !== undefined;
}

function text(v) { return typeof v === 'string' ? v : ''; }

function frameService(name, stop) {
  if (typeof __runtime !== 'undefined' && __runtime && typeof __runtime.frameService === 'function')
    return __runtime.frameService(name, stop);
  return function () {};
}

module.exports = { observe: observe, access: access, has: has, text: text, message: message,
                   frameService: frameService };
