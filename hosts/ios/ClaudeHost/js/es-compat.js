// Berrry Claude host: built-ins newer than the oldest JavaScriptCore we run on.
// The app targets iOS 16, whose JSC (Safari 16.x) lacks several ES2023-2025
// library features that current Claude Code bundles call at startup
// (Promise.withResolvers first). Syntax cannot be polyfilled; only library
// functions. Every definition is guarded, so newer iOS keeps its native one.
(function () {
  'use strict';
  var G = globalThis;

  function define(obj, name, value) {
    if (obj && typeof obj[name] === 'undefined') {
      Object.defineProperty(obj, name, { value: value, writable: true, configurable: true, enumerable: false });
    }
  }

  // --- Promise (ES2024 withResolvers: iOS 17.4; Promise.try: iOS 18.2) ---
  define(Promise, 'withResolvers', function withResolvers() {
    var out = {};
    out.promise = new this(function (resolve, reject) { out.resolve = resolve; out.reject = reject; });
    return out;
  });
  define(Promise, 'try', function (fn) {
    var args = Array.prototype.slice.call(arguments, 1);
    return new this(function (resolve) { resolve(fn.apply(undefined, args)); });
  });

  // --- grouping (ES2024: iOS 17.4) ---
  define(Object, 'groupBy', function groupBy(items, fn) {
    var out = Object.create(null), i = 0;
    for (var it of items) {
      var k = fn(it, i++);
      (out[k] || (out[k] = [])).push(it);
    }
    return out;
  });
  define(Map, 'groupBy', function groupBy(items, fn) {
    var out = new Map(), i = 0;
    for (var it of items) {
      var k = fn(it, i++);
      if (!out.has(k)) out.set(k, []);
      out.get(k).push(it);
    }
    return out;
  });

  // --- Array (change-by-copy is iOS 16.0, fromAsync 16.4; guarded anyway) ---
  var AP = Array.prototype;
  define(AP, 'toReversed', function () { return AP.slice.call(this).reverse(); });
  define(AP, 'toSorted', function (cmp) { return AP.slice.call(this).sort(cmp); });
  define(AP, 'toSpliced', function () { var a = AP.slice.call(this); AP.splice.apply(a, arguments); return a; });
  define(AP, 'with', function (index, value) {
    var a = AP.slice.call(this), n = a.length, i = Math.trunc(index) || 0;
    if (i < 0) i += n;
    if (i < 0 || i >= n) throw new RangeError('Invalid index : ' + index);
    a[i] = value;
    return a;
  });
  define(Array, 'fromAsync', async function fromAsync(items, mapFn, thisArg) {
    var out = [], i = 0;
    if (items != null && typeof items[Symbol.asyncIterator] === 'function') {
      for await (var v of items) out.push(mapFn ? await mapFn.call(thisArg, v, i++) : v);
    } else {
      for (var w of (items != null && typeof items[Symbol.iterator] === 'function' ? items : AP.slice.call(items))) {
        w = await w;
        out.push(mapFn ? await mapFn.call(thisArg, w, i++) : w);
      }
    }
    return out;
  });

  // --- String (iOS 16.4) ---
  define(String.prototype, 'isWellFormed', function () { return !/\p{Surrogate}/u.test(String(this)); });
  define(String.prototype, 'toWellFormed', function () { return String(this).replace(/\p{Surrogate}/gu, '\uFFFD'); });

  // --- Set methods (ES2025: iOS 17.0) ---
  var SP = Set.prototype;
  function keysOf(other) {
    if (other == null || typeof other.has !== 'function' || typeof other.keys !== 'function') {
      throw new TypeError('Set operation needs a set-like argument');
    }
    return other;
  }
  define(SP, 'union', function (o) { var r = new Set(this); for (var k of keysOf(o).keys()) r.add(k); return r; });
  define(SP, 'intersection', function (o) { keysOf(o); var r = new Set(); for (var k of this) if (o.has(k)) r.add(k); return r; });
  define(SP, 'difference', function (o) { keysOf(o); var r = new Set(); for (var k of this) if (!o.has(k)) r.add(k); return r; });
  define(SP, 'symmetricDifference', function (o) {
    var r = new Set(this);
    for (var k of keysOf(o).keys()) { if (this.has(k)) r.delete(k); else r.add(k); }
    return r;
  });
  define(SP, 'isSubsetOf', function (o) { keysOf(o); for (var k of this) if (!o.has(k)) return false; return true; });
  define(SP, 'isSupersetOf', function (o) { for (var k of keysOf(o).keys()) if (!this.has(k)) return false; return true; });
  define(SP, 'isDisjointFrom', function (o) { keysOf(o); for (var k of this) if (o.has(k)) return false; return true; });

  // --- ArrayBuffer transfer (ES2024: iOS 17.4). Copies; the source is not detached. ---
  function transfer(len) {
    var n = len === undefined ? this.byteLength : Math.max(0, Math.trunc(len) || 0);
    var out = new ArrayBuffer(n);
    new Uint8Array(out).set(new Uint8Array(this, 0, Math.min(n, this.byteLength)));
    return out;
  }
  define(ArrayBuffer.prototype, 'transfer', transfer);
  define(ArrayBuffer.prototype, 'transferToFixedLength', transfer);

  // --- Iterator helpers (ES2025: iOS 18.4) ---
  var IterProto = Object.getPrototypeOf(Object.getPrototypeOf([][Symbol.iterator]()));
  if (typeof G.Iterator === 'undefined') {
    var Iterator = function Iterator() {
      if (new.target === undefined || new.target === Iterator) throw new TypeError('Iterator is abstract');
    };
    Iterator.prototype = IterProto;
    Object.defineProperty(IterProto, 'constructor', { value: Iterator, writable: true, configurable: true });
    Object.defineProperty(G, 'Iterator', { value: Iterator, writable: true, configurable: true });
  }
  var WrapProto = Object.create(IterProto);
  define(G.Iterator, 'from', function from(o) {
    var it = typeof o === 'string' || (o != null && typeof o[Symbol.iterator] === 'function') ? o[Symbol.iterator]() : o;
    if (IterProto.isPrototypeOf(it)) return it;
    var w = Object.create(WrapProto);
    w.next = function () { return it.next.apply(it, arguments); };
    w.return = function (v) { return typeof it.return === 'function' ? it.return(v) : { done: true, value: v }; };
    return w;
  });
  function* gen(src, step) { yield* step(src); }
  function closeIt(it) { if (typeof it.return === 'function') it.return(); }
  define(IterProto, 'map', function (fn) {
    var src = this, i = 0;
    return gen(src, function* (s) { for (var v of { [Symbol.iterator]: function () { return s; } }) yield fn(v, i++); });
  });
  define(IterProto, 'filter', function (fn) {
    var src = this, i = 0;
    return gen(src, function* (s) { for (var v of { [Symbol.iterator]: function () { return s; } }) if (fn(v, i++)) yield v; });
  });
  define(IterProto, 'take', function (limit) {
    var src = this, n = Math.trunc(limit);
    if (!(n >= 0)) throw new RangeError('take: limit must be a non-negative number');
    return gen(src, function* (s) {
      if (n === 0) { closeIt(s); return; }
      for (var v of { [Symbol.iterator]: function () { return s; } }) { yield v; if (--n <= 0) return; }
    });
  });
  define(IterProto, 'drop', function (limit) {
    var src = this, n = Math.trunc(limit);
    if (!(n >= 0)) throw new RangeError('drop: limit must be a non-negative number');
    return gen(src, function* (s) { for (var v of { [Symbol.iterator]: function () { return s; } }) { if (n > 0) { n--; continue; } yield v; } });
  });
  define(IterProto, 'flatMap', function (fn) {
    var src = this, i = 0;
    return gen(src, function* (s) { for (var v of { [Symbol.iterator]: function () { return s; } }) yield* G.Iterator.from(fn(v, i++)); });
  });
  function each(it, cb) { var i = 0; for (var v of { [Symbol.iterator]: function () { return it; } }) { if (cb(v, i++) === false) return; } }
  define(IterProto, 'forEach', function (fn) { each(this, function (v, i) { fn(v, i); }); });
  define(IterProto, 'toArray', function () { var a = []; each(this, function (v) { a.push(v); }); return a; });
  define(IterProto, 'reduce', function (fn, init) {
    var has = arguments.length > 1, acc = init;
    each(this, function (v, i) { if (!has) { acc = v; has = true; } else acc = fn(acc, v, i); });
    if (!has) throw new TypeError('Reduce of empty iterator with no initial value');
    return acc;
  });
  define(IterProto, 'some', function (fn) { var r = false; each(this, function (v, i) { if (fn(v, i)) { r = true; return false; } }); return r; });
  define(IterProto, 'every', function (fn) { var r = true; each(this, function (v, i) { if (!fn(v, i)) { r = false; return false; } }); return r; });
  define(IterProto, 'find', function (fn) { var r; each(this, function (v, i) { if (fn(v, i)) { r = v; return false; } }); return r; });

  // --- Explicit resource management (TC39 stage 3; not in JSC or QuickJS
  // 2026-06-04). Claude Code 2.1.33x does `await using s = new
  // AsyncDisposableStack()` in the Bash tool (12 sites); without these every
  // Bash call fails with "AsyncDisposableStack is not defined". Symbol.dispose
  // and Symbol.asyncDispose come from bootstrap.js. ---
  if (typeof G.SuppressedError === 'undefined') {
    var SuppressedError = function SuppressedError(error, suppressed, message) {
      var e = new Error(message === undefined ? 'An error was suppressed during disposal' : String(message));
      Object.setPrototypeOf(e, SuppressedError.prototype);
      Object.defineProperty(e, 'error', { value: error, writable: true, configurable: true });
      Object.defineProperty(e, 'suppressed', { value: suppressed, writable: true, configurable: true });
      return e;
    };
    SuppressedError.prototype = Object.create(Error.prototype, {
      constructor: { value: SuppressedError, writable: true, configurable: true },
      name: { value: 'SuppressedError', writable: true, configurable: true },
    });
    define(G, 'SuppressedError', SuppressedError);
  }
  function makeStack(isAsync) {
    var DISPOSE = isAsync ? Symbol.asyncDispose : Symbol.dispose;
    function Stack() {
      if (!(this instanceof Stack)) throw new TypeError('Constructor requires new');
      this._s = [];
      this._done = false;
    }
    function live(st) { if (st._done) throw new ReferenceError((isAsync ? 'AsyncDisposableStack' : 'DisposableStack') + ' already disposed'); }
    Object.defineProperty(Stack.prototype, 'disposed', { get: function () { return this._done; }, configurable: true });
    Stack.prototype.use = function (value) {
      live(this);
      if (value == null) return value;
      if (typeof value !== 'object' && typeof value !== 'function') throw new TypeError('Object expected');
      var fn = isAsync ? (value[Symbol.asyncDispose] || value[Symbol.dispose]) : value[Symbol.dispose];
      if (typeof fn !== 'function') throw new TypeError('Object not disposable');
      this._s.push(function () { return fn.call(value); });
      return value;
    };
    Stack.prototype.adopt = function (value, onDispose) {
      live(this);
      if (typeof onDispose !== 'function') throw new TypeError('onDispose is not a function');
      this._s.push(function () { return onDispose(value); });
      return value;
    };
    Stack.prototype.defer = function (onDispose) {
      live(this);
      if (typeof onDispose !== 'function') throw new TypeError('onDispose is not a function');
      this._s.push(function () { return onDispose(); });
    };
    Stack.prototype.move = function () {
      live(this);
      var next = new Stack();
      next._s = this._s;
      this._s = [];
      this._done = true;
      return next;
    };
    // Dispose in reverse order; a second error becomes a SuppressedError.
    function fold(err, has, e) { return has ? new G.SuppressedError(e, err) : e; }
    if (isAsync) {
      Stack.prototype.disposeAsync = async function () {
        if (this._done) return;
        this._done = true;
        var s = this._s, err, has = false;
        this._s = [];
        for (var i = s.length - 1; i >= 0; i--) {
          try { await s[i](); } catch (e) { err = fold(err, has, e); has = true; }
        }
        if (has) throw err;
      };
      Stack.prototype[DISPOSE] = Stack.prototype.disposeAsync;
    } else {
      Stack.prototype.dispose = function () {
        if (this._done) return;
        this._done = true;
        var s = this._s, err, has = false;
        this._s = [];
        for (var i = s.length - 1; i >= 0; i--) {
          try { s[i](); } catch (e) { err = fold(err, has, e); has = true; }
        }
        if (has) throw err;
      };
      Stack.prototype[DISPOSE] = Stack.prototype.dispose;
    }
    if (Symbol.toStringTag) Object.defineProperty(Stack.prototype, Symbol.toStringTag, { value: isAsync ? 'AsyncDisposableStack' : 'DisposableStack', configurable: true });
    return Stack;
  }
  define(G, 'DisposableStack', makeStack(false));
  define(G, 'AsyncDisposableStack', makeStack(true));

  // --- RegExp.escape (ES2025: iOS 18.2) ---
  define(RegExp, 'escape', function (s) {
    return String(s).replace(/[\\^$.*+?()[\]{}|\/]/g, '\\$&').replace(/^[0-9A-Za-z]/, function (c) {
      return '\\x' + c.charCodeAt(0).toString(16).padStart(2, '0');
    });
  });
})();
