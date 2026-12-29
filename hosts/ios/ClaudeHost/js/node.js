// Node builtin modules for the Berrry Claude host. Pure JS over __host
// natives (ClaudeHost.m). Streams, events, buffer and string_decoder are the
// vendored npm ports (vendor/node_modules, see NOTICE.md); the rest is here.
// Goal is the subset Claude Code's cli.js reaches, not full Node parity:
// anything missing should fail loudly (unsupported()) rather than silently.
'use strict';
var G = globalThis;
var H = G.__host;
var define = G.__hostDefineBuiltin;
var need = G.__hostBuiltin;
var unsupported = G.__hostUnsupported;
var VENDOR = H.hostDirectory + '/vendor/node_modules/';
function vendor(rel) { return require(VENDOR + rel); }

// ---------------------------------------------------------------- events
define('events', function () {
  var EE = vendor('events');
  EE.EventEmitter = EE;
  EE.default = EE;
  if (!EE.addAbortListener) EE.addAbortListener = function (signal, fn) {
    signal.addEventListener('abort', fn, { once: true });
    return { [Symbol.dispose]: function () { signal.removeEventListener('abort', fn); } };
  };
  if (!EE.setMaxListeners) EE.setMaxListeners = function () {};
  if (!EE.getMaxListeners) EE.getMaxListeners = function () { return 10; };
  if (!EE.getEventListeners) EE.getEventListeners = function (t, n) { return t.listeners ? t.listeners(n) : []; };
  if (!EE.errorMonitor) EE.errorMonitor = Symbol('events.errorMonitor');
  if (!EE.captureRejectionSymbol) EE.captureRejectionSymbol = Symbol.for('nodejs.rejection');
  if (!EE.on) EE.on = function (emitter, event, opts) {
    var queue = [], waiting = [], error = null, done = false;
    function push(v) { if (waiting.length) waiting.shift().resolve({ value: v, done: false }); else queue.push(v); }
    function onEvent() { push(Array.prototype.slice.call(arguments)); }
    function onError(e) { error = e; while (waiting.length) waiting.shift().reject(e); }
    emitter.on(event, onEvent); if (event !== 'error') emitter.on('error', onError);
    var signal = opts && opts.signal;
    function stop() { done = true; emitter.removeListener(event, onEvent); emitter.removeListener('error', onError); while (waiting.length) waiting.shift().resolve({ value: undefined, done: true }); }
    if (signal) signal.addEventListener('abort', stop, { once: true });
    return {
      next: function () {
        if (queue.length) return Promise.resolve({ value: queue.shift(), done: false });
        if (error) { var e = error; error = null; return Promise.reject(e); }
        if (done) return Promise.resolve({ value: undefined, done: true });
        return new Promise(function (resolve, reject) { waiting.push({ resolve: resolve, reject: reject }); });
      },
      return: function () { stop(); return Promise.resolve({ value: undefined, done: true }); },
      throw: function (e) { stop(); return Promise.reject(e); },
      [Symbol.asyncIterator]: function () { return this; },
    };
  };
  EE.EventEmitterAsyncResource = EE;
  return EE;
});
var EventEmitter = need('events');

// ---------------------------------------------------------------- buffer
define('buffer', function () {
  var b = vendor('buffer');
  var Buffer = b.Buffer;
  // base64url, which buffer@6 lacks.
  var origFrom = Buffer.from, origToString = Buffer.prototype.toString, origWrite = Buffer.prototype.write;
  var origByteLength = Buffer.byteLength, origIsEncoding = Buffer.isEncoding;
  function fromB64url(s) { s = String(s).replace(/-/g, '+').replace(/_/g, '/'); return s; }
  Buffer.from = function (v, enc, len) {
    if (typeof v === 'string' && enc === 'base64url') return origFrom.call(Buffer, fromB64url(v), 'base64');
    return origFrom.call(Buffer, v, enc, len);
  };
  Buffer.prototype.toString = function (enc, start, end) {
    if (enc === 'base64url') return origToString.call(this, 'base64', start, end).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
    if ((enc === undefined || enc === 'utf8' || enc === 'utf-8') && this.length > 256) {
      var s = start === undefined ? 0 : start, e = end === undefined ? this.length : end;
      return G.__hostUtf8.decode(this, s, Math.min(e, this.length));
    }
    return origToString.call(this, enc, start, end);
  };
  // Node 19.8+: copy the bytes of a TypedArray view (offset/length in elements)
  if (!Buffer.copyBytesFrom) Buffer.copyBytesFrom = function (view, offset, length) {
    if (!ArrayBuffer.isView(view)) throw new TypeError('The "view" argument must be an instance of TypedArray');
    var es = view.BYTES_PER_ELEMENT || 1, o = offset || 0, n = length === undefined ? view.length - o : Math.min(length, view.length - o);
    if (n <= 0) return Buffer.alloc(0);
    return Buffer.from(new Uint8Array(view.buffer, view.byteOffset + o * es, n * es));
  };
  Buffer.prototype.write = function (str, off, len, enc) {
    if (enc === 'base64url' || off === 'base64url' || len === 'base64url') {
      var buf = Buffer.from(str, 'base64url'); var o = typeof off === 'number' ? off : 0; return buf.copy(this, o);
    }
    return origWrite.apply(this, arguments);
  };
  Buffer.byteLength = function (s, enc) { if (enc === 'base64url') return Buffer.from(s, 'base64url').length; return origByteLength.call(Buffer, s, enc); };
  Buffer.isEncoding = function (e) { return e === 'base64url' || origIsEncoding.call(Buffer, e); };
  Buffer.prototype.toJSON = Buffer.prototype.toJSON || function () { return { type: 'Buffer', data: Array.from(this) }; };
  // Faster utf8 encode via TextEncoder for large strings.
  b.Blob = G.Blob; b.File = G.File; b.atob = G.atob; b.btoa = G.btoa;
  b.isUtf8 = function (x) { try { new TextDecoder('utf-8', { fatal: true }).decode(x); return true; } catch (_) { return false; } };
  b.isAscii = function (x) { for (var i = 0; i < x.length; i++) if (x[i] > 127) return false; return true; };
  b.transcode = function (s) { return Buffer.from(s); };
  b.constants = b.constants || { MAX_LENGTH: b.kMaxLength, MAX_STRING_LENGTH: (1 << 29) - 24 };
  return b;
});
var Buffer = need('buffer').Buffer;
G.Buffer = Buffer;

// ---------------------------------------------------------------- path (posix)
function assertPath(p) { if (typeof p !== 'string') { var e = new TypeError('The "path" argument must be of type string. Received ' + typeof p); e.code = 'ERR_INVALID_ARG_TYPE'; throw e; } }
// path.resolve/join/normalize run ~1600 times by the prompt, mostly on the
// same few hundred strings: remember results (pure function; bounded table).
var nsCache = [Object.create(null), Object.create(null)], nsCount = 0;
function normalizeString(path, allowAboveRoot) {
  var t = nsCache[allowAboveRoot ? 1 : 0], r = t[path];
  if (r !== undefined) return r;
  if (++nsCount > 4096) { nsCache = [Object.create(null), Object.create(null)]; nsCount = 1; t = nsCache[allowAboveRoot ? 1 : 0]; }
  return (t[path] = normalizeStringRaw(path, allowAboveRoot));
}
function normalizeStringRaw(path, allowAboveRoot) {
  var res = '', lastSegmentLength = 0, lastSlash = -1, dots = 0, code;
  for (var i = 0; i <= path.length; ++i) {
    if (i < path.length) code = path.charCodeAt(i); else if (code === 47) break; else code = 47;
    if (code === 47) {
      if (lastSlash === i - 1 || dots === 1) {} else if (dots === 2) {
        if (res.length < 2 || lastSegmentLength !== 2 || res.charCodeAt(res.length - 1) !== 46 || res.charCodeAt(res.length - 2) !== 46) {
          if (res.length > 2) {
            var idx = res.lastIndexOf('/');
            if (idx === -1) { res = ''; lastSegmentLength = 0; } else { res = res.slice(0, idx); lastSegmentLength = res.length - 1 - res.lastIndexOf('/'); }
            lastSlash = i; dots = 0; continue;
          } else if (res.length !== 0) { res = ''; lastSegmentLength = 0; lastSlash = i; dots = 0; continue; }
        }
        if (allowAboveRoot) { res = res.length > 0 ? res + '/..' : '..'; lastSegmentLength = 2; }
      } else {
        if (res.length > 0) res += '/' + path.slice(lastSlash + 1, i); else res = path.slice(lastSlash + 1, i);
        lastSegmentLength = i - lastSlash - 1;
      }
      lastSlash = i; dots = 0;
    } else if (code === 46 && dots !== -1) ++dots; else dots = -1;
  }
  return res;
}
var posix = {
  sep: '/', delimiter: ':',
  resolve: function () {
    var resolved = '', abs = false;
    for (var i = arguments.length - 1; i >= -1 && !abs; i--) {
      var p = i >= 0 ? arguments[i] : G.process.cwd();
      assertPath(p);
      if (!p) continue;
      resolved = p + '/' + resolved; abs = p.charCodeAt(0) === 47;
    }
    resolved = normalizeString(resolved, !abs);
    return abs ? '/' + resolved : (resolved.length ? resolved : '.');
  },
  normalize: function (p) {
    assertPath(p); if (!p) return '.';
    var abs = p.charCodeAt(0) === 47, trailing = p.charCodeAt(p.length - 1) === 47;
    p = normalizeString(p, !abs);
    if (!p && !abs) p = '.';
    if (p && trailing) p += '/';
    return abs ? '/' + p : p;
  },
  isAbsolute: function (p) { assertPath(p); return p.length > 0 && p.charCodeAt(0) === 47; },
  join: function () {
    var parts = [];
    for (var i = 0; i < arguments.length; i++) { assertPath(arguments[i]); if (arguments[i]) parts.push(arguments[i]); }
    return parts.length ? posix.normalize(parts.join('/')) : '.';
  },
  relative: function (from, to) {
    assertPath(from); assertPath(to);
    if (from === to) return '';
    from = posix.resolve(from); to = posix.resolve(to);
    if (from === to) return '';
    var f = from === '/' ? [] : from.slice(1).split('/'), t = to === '/' ? [] : to.slice(1).split('/');
    var i = 0; while (i < f.length && i < t.length && f[i] === t[i]) i++;
    var out = []; for (var j = i; j < f.length; j++) out.push('..');
    return out.concat(t.slice(i)).join('/');
  },
  toNamespacedPath: function (p) { return p; },
  dirname: function (p) {
    assertPath(p); if (!p) return '.';
    var hasRoot = p.charCodeAt(0) === 47, end = -1, matched = true;
    for (var i = p.length - 1; i >= 1; --i) { if (p.charCodeAt(i) === 47) { if (!matched) { end = i; break; } } else matched = false; }
    if (end === -1) return hasRoot ? '/' : '.';
    if (hasRoot && end === 1) return '//';
    return p.slice(0, end);
  },
  basename: function (p, ext) {
    assertPath(p);
    var end = p.length; while (end > 1 && p.charCodeAt(end - 1) === 47) end--;
    p = p.slice(0, end);
    var b = p.slice(p.lastIndexOf('/') + 1);
    if (ext !== undefined && b.length > ext.length && b.slice(-ext.length) === ext) b = b.slice(0, -ext.length);
    return b;
  },
  extname: function (p) {
    assertPath(p);
    var b = posix.basename(p), i = b.lastIndexOf('.');
    if (i <= 0 || i === b.length - 1 && b === '..') return i > 0 && i === b.length - 1 ? '.' : (i <= 0 ? '' : b.slice(i));
    return b.slice(i);
  },
  parse: function (p) {
    assertPath(p);
    var root = p.charCodeAt(0) === 47 ? '/' : '';
    var base = posix.basename(p), ext = posix.extname(p);
    var dir = posix.dirname(p);
    if (dir === '.' && !p.startsWith('.')) dir = '';
    return { root: root, dir: p.indexOf('/') >= 0 ? dir : '', base: base, ext: ext, name: ext ? base.slice(0, -ext.length) : base };
  },
  format: function (o) {
    var dir = o.dir || o.root, base = o.base || ((o.name || '') + (o.ext ? (o.ext[0] === '.' ? '' : '.') + o.ext : ''));
    if (!dir) return base;
    return dir === o.root ? dir + base : dir + '/' + base;
  },
  matchesGlob: function (p, pattern) {
    var re = '^' + pattern.replace(/[.+^${}()|[\]\\]/g, '\\$&').replace(/\*\*\/?/g, '\u0000').replace(/\*/g, '[^/]*').replace(/\?/g, '[^/]').replace(/\u0000/g, '.*') + '$';
    return new RegExp(re).test(p);
  },
};
posix.posix = posix;
var win32 = Object.assign({}, posix, { sep: '\\', delimiter: ';', isAbsolute: function (p) { return /^([a-zA-Z]:)?[\\/]/.test(p); } });
win32.win32 = win32; posix.win32 = win32; win32.posix = posix;
define('path', function () { return posix; });
define('path/posix', function () { return posix; });
define('path/win32', function () { return win32; });

// ---------------------------------------------------------------- util
function inspect(value, opts) {
  if (typeof opts !== 'object' || opts === null) opts = {};
  var depthMax = opts.depth === undefined ? 2 : opts.depth === null ? Infinity : opts.depth;
  var seen = [];
  function fmtKey(k) { return /^[A-Za-z_$][\w$]*$/.test(k) ? k : JSON.stringify(k); }
  function fmt(v, depth) {
    switch (typeof v) {
      case 'string': return depth === 0 && opts.__top ? v : "'" + v.replace(/\\/g, '\\\\').replace(/'/g, "\\'").replace(/\n/g, '\\n') + "'";
      case 'number': return Object.is(v, -0) ? '-0' : String(v);
      case 'bigint': return v + 'n';
      case 'boolean': case 'undefined': return String(v);
      case 'symbol': return v.toString();
      case 'function': return '[' + (/^class\s/.test(Function.prototype.toString.call(v)) ? 'class' : 'Function') + (v.name ? ': ' + v.name : ' (anonymous)') + ']';
    }
    if (v === null) return 'null';
    if (typeof v[inspect.custom] === 'function') { try { var c = v[inspect.custom](depthMax - depth, opts, inspect); if (typeof c !== 'string') return fmt(c, depth); return c; } catch (_) {} }
    if (seen.indexOf(v) >= 0) return '[Circular *1]';
    if (v instanceof Error) return v.stack || String(v);
    if (v instanceof Date) return isNaN(v) ? 'Invalid Date' : v.toISOString();
    if (v instanceof RegExp) return String(v);
    if (Buffer.isBuffer(v)) { var hex = []; for (var i = 0; i < Math.min(v.length, 50); i++) hex.push((v[i] < 16 ? '0' : '') + v[i].toString(16)); return '<Buffer ' + hex.join(' ') + (v.length > 50 ? ' ... ' + (v.length - 50) + ' more bytes' : '') + '>'; }
    if (typeof Promise !== 'undefined' && v instanceof Promise) return 'Promise { <pending> }';
    if (depth > depthMax) return Array.isArray(v) ? '[Array]' : '[Object]';
    seen.push(v);
    var parts, out;
    if (Array.isArray(v) || ArrayBuffer.isView(v)) {
      parts = []; var n = Math.min(v.length, 100);
      for (var j = 0; j < n; j++) parts.push(fmt(v[j], depth + 1));
      if (v.length > 100) parts.push('... ' + (v.length - 100) + ' more items');
      out = (ArrayBuffer.isView(v) ? v.constructor.name + '(' + v.length + ') ' : '') + '[ ' + parts.join(', ') + ' ]';
      if (!parts.length) out = ArrayBuffer.isView(v) ? v.constructor.name + '(0) []' : '[]';
    } else if (v instanceof Map) {
      parts = []; v.forEach(function (val, k) { parts.push(fmt(k, depth + 1) + ' => ' + fmt(val, depth + 1)); });
      out = 'Map(' + v.size + ') {' + (parts.length ? ' ' + parts.join(', ') + ' ' : '') + '}';
    } else if (v instanceof Set) {
      parts = []; v.forEach(function (val) { parts.push(fmt(val, depth + 1)); });
      out = 'Set(' + v.size + ') {' + (parts.length ? ' ' + parts.join(', ') + ' ' : '') + '}';
    } else {
      var keys = Object.keys(v);
      parts = keys.map(function (k) { var d = Object.getOwnPropertyDescriptor(v, k); return fmtKey(k) + ': ' + (d && d.get ? '[Getter]' : fmt(v[k], depth + 1)); });
      var ctor = v.constructor && v.constructor.name;
      var prefix = ctor && ctor !== 'Object' ? ctor + ' ' : (Object.getPrototypeOf(v) === null ? '[Object: null prototype] ' : '');
      out = parts.length ? prefix + '{ ' + parts.join(', ') + ' }' : prefix + '{}';
    }
    seen.pop();
    if (out.length > 72 && parts && parts.length) {
      var ind = '  '.repeat(depth + 1);
      var open = out.slice(0, out.indexOf(Array.isArray(v) ? '[' : '{') + 1), close = Array.isArray(v) ? ']' : '}';
      out = open + '\n' + ind + parts.join(',\n' + ind) + '\n' + '  '.repeat(depth) + close;
    }
    return out;
  }
  return fmt(value, 0);
}
inspect.custom = Symbol.for('nodejs.util.inspect.custom');
inspect.defaultOptions = { depth: 2 };
inspect.colors = {}; inspect.styles = {};
function format(f) {
  var args = Array.prototype.slice.call(arguments, 1), i = 0;
  if (typeof f !== 'string') return [f].concat(args).map(function (a) { return typeof a === 'string' ? a : inspect(a); }).join(' ');
  var s = f.replace(/%[sdifjoOc%]/g, function (m) {
    if (m === '%%') return '%';
    if (i >= args.length) return m;
    var a = args[i++];
    switch (m) {
      case '%s': return typeof a === 'string' ? a : (typeof a === 'object' && a !== null ? inspect(a, { depth: 0 }) : String(a));
      case '%d': case '%i': return typeof a === 'bigint' ? a + 'n' : String(m === '%i' ? parseInt(a, 10) : Number(a));
      case '%f': return String(parseFloat(a));
      case '%j': try { return JSON.stringify(a); } catch (_) { return '[Circular]'; }
      case '%o': case '%O': return inspect(a);
      case '%c': return '';
    }
  });
  for (; i < args.length; i++) s += ' ' + (typeof args[i] === 'string' ? args[i] : inspect(args[i]));
  return s;
}
var kCustomPromisify = Symbol.for('nodejs.util.promisify.custom');
function promisify(fn) {
  if (fn[kCustomPromisify]) return fn[kCustomPromisify];
  var p = function () {
    var self = this, args = Array.prototype.slice.call(arguments);
    return new Promise(function (resolve, reject) {
      fn.apply(self, args.concat(function (err, v) {
        if (err) reject(err);
        else if (arguments.length > 2) resolve(Array.prototype.slice.call(arguments, 1));
        else resolve(v);
      }));
    });
  };
  Object.setPrototypeOf(p, Object.getPrototypeOf(fn));
  return Object.defineProperties(p, Object.getOwnPropertyDescriptors(fn));
}
promisify.custom = kCustomPromisify;
var types = {
  isPromise: function (v) { return v instanceof Promise; },
  isRegExp: function (v) { return v instanceof RegExp; },
  isDate: function (v) { return v instanceof Date; },
  isNativeError: function (v) { return v instanceof Error; },
  isMap: function (v) { return v instanceof Map; },
  isSet: function (v) { return v instanceof Set; },
  isWeakMap: function (v) { return v instanceof WeakMap; },
  isWeakSet: function (v) { return v instanceof WeakSet; },
  isTypedArray: function (v) { return ArrayBuffer.isView(v) && !(v instanceof DataView); },
  isUint8Array: function (v) { return v instanceof Uint8Array; },
  isArrayBuffer: function (v) { return v instanceof ArrayBuffer; },
  isAnyArrayBuffer: function (v) { return v instanceof ArrayBuffer || (typeof SharedArrayBuffer !== 'undefined' && v instanceof SharedArrayBuffer); },
  isArrayBufferView: function (v) { return ArrayBuffer.isView(v); },
  isDataView: function (v) { return v instanceof DataView; },
  isAsyncFunction: function (v) { return typeof v === 'function' && v.constructor && v.constructor.name === 'AsyncFunction'; },
  isGeneratorFunction: function (v) { return typeof v === 'function' && v.constructor && /GeneratorFunction/.test(v.constructor.name); },
  isGeneratorObject: function (v) { return v && typeof v.next === 'function' && typeof v[Symbol.iterator] === 'function' && String(v) === '[object Generator]'; },
  isBoxedPrimitive: function (v) { return v instanceof Number || v instanceof String || v instanceof Boolean; },
  isProxy: function () { return false; },
  isExternal: function () { return false; },
  isModuleNamespaceObject: function (v) { return v && v[Symbol.toStringTag] === 'Module'; },
  isKeyObject: function () { return false; },
  isCryptoKey: function () { return false; },
};
function isDeepStrictEqual(a, b) {
  if (Object.is(a, b)) return true;
  if (typeof a !== 'object' || typeof b !== 'object' || !a || !b) return false;
  if (Object.getPrototypeOf(a) !== Object.getPrototypeOf(b)) return false;
  if (a instanceof Date) return a.getTime() === b.getTime();
  if (a instanceof RegExp) return String(a) === String(b);
  if (ArrayBuffer.isView(a)) { if (a.length !== b.length) return false; for (var i = 0; i < a.length; i++) if (a[i] !== b[i]) return false; return true; }
  if (a instanceof Map) { if (a.size !== b.size) return false; for (var e of a) if (!b.has(e[0]) || !isDeepStrictEqual(e[1], b.get(e[0]))) return false; return true; }
  if (a instanceof Set) { if (a.size !== b.size) return false; for (var x of a) if (!b.has(x)) return false; return true; }
  var ka = Object.keys(a), kb = Object.keys(b);
  if (ka.length !== kb.length) return false;
  for (var k of ka) if (!Object.prototype.hasOwnProperty.call(b, k) || !isDeepStrictEqual(a[k], b[k])) return false;
  return true;
}
var ANSI = /[\u001B\u009B][[\]()#;?]*(?:(?:(?:(?:;[-a-zA-Z\d\/#&.:=?%@~_]+)*|[a-zA-Z\d]+(?:;[-a-zA-Z\d\/#&.:=?%@~_]*)*)?\u0007)|(?:(?:\d{1,4}(?:;\d{0,4})*)?[\dA-PR-TZcf-ntqry=><~]))/g;
var util = {
  format: format, formatWithOptions: function (o) { return format.apply(null, Array.prototype.slice.call(arguments, 1)); },
  inspect: inspect, promisify: promisify, types: types, isDeepStrictEqual: isDeepStrictEqual,
  callbackify: function (fn) { return function () { var args = Array.prototype.slice.call(arguments), cb = args.pop(); fn.apply(this, args).then(function (v) { cb(null, v); }, function (e) { cb(e); }); }; },
  inherits: function (ctor, superCtor) { Object.defineProperty(ctor, 'super_', { value: superCtor, writable: true, configurable: true }); Object.setPrototypeOf(ctor.prototype, superCtor.prototype); },
  deprecate: function (fn) { return fn; },
  debuglog: function () { var f = function () {}; f.enabled = false; return f; },
  debug: function () { var f = function () {}; f.enabled = false; return f; },
  stripVTControlCharacters: function (s) { return String(s).replace(ANSI, ''); },
  styleText: function (fmt, text) { return text; },
  toUSVString: function (s) { return String(s).toWellFormed ? String(s).toWellFormed() : String(s); },
  getSystemErrorName: function (n) { return 'E' + Math.abs(n); },
  getSystemErrorMap: function () { return new Map(); },
  aborted: function (signal) { return new Promise(function (r) { if (signal.aborted) r(); else signal.addEventListener('abort', function () { r(); }, { once: true }); }); },
  isArray: Array.isArray,
  isBoolean: function (v) { return typeof v === 'boolean'; }, isString: function (v) { return typeof v === 'string'; },
  isNumber: function (v) { return typeof v === 'number'; }, isFunction: function (v) { return typeof v === 'function'; },
  isObject: function (v) { return v !== null && typeof v === 'object'; }, isUndefined: function (v) { return v === undefined; },
  isNullOrUndefined: function (v) { return v == null; }, isPrimitive: function (v) { return v === null || (typeof v !== 'object' && typeof v !== 'function'); },
  isError: function (v) { return v instanceof Error; }, isRegExp: types.isRegExp, isDate: types.isDate,
  isBuffer: function (v) { return Buffer.isBuffer(v); },
  TextEncoder: G.TextEncoder, TextDecoder: G.TextDecoder,
  parseArgs: function () { throw new Error('util.parseArgs is not supported'); },
  parseEnv: function (s) { var o = {}; String(s).split('\n').forEach(function (l) { var m = /^\s*([\w.-]+)\s*=\s*(.*)?\s*$/.exec(l); if (m) o[m[1]] = (m[2] || '').replace(/^(['"])(.*)\1$/, '$2'); }); return o; },
  MIMEType: class MIMEType { constructor(s) { var p = String(s).split(';'); var t = p[0].trim().split('/'); this.type = t[0]; this.subtype = t[1]; this.essence = this.type + '/' + this.subtype; this.params = new Map(); } toString() { return this.essence; } },
};
define('util', function () { return util; });
define('util/types', function () { return types; });
define('sys', function () { return util; });

// ---------------------------------------------------------------- streams
var streamMod = null;
function stream() { return streamMod || (streamMod = vendor('readable-stream/lib/ours/browser.js')); }
define('stream', function () {
  var s = stream();
  s.Stream = s.Stream || s;
  s.getDefaultHighWaterMark = function (objectMode) { return objectMode ? 16 : 65536; };
  s.setDefaultHighWaterMark = function () {};
  s.isReadable = s.isReadable || function (x) { return !!(x && x.readable); };
  s.duplexPair = function () { throw new Error('stream.duplexPair is not supported'); };
  // Node 17+ web stream interop.
  s.Readable.fromWeb = s.Readable.fromWeb || function (rs, opts) {
    var reader = rs.getReader();
    return new s.Readable(Object.assign({}, opts, {
      read: function () {
        var self = this;
        reader.read().then(function (r) { if (r.done) self.push(null); else self.push(typeof r.value === 'string' ? r.value : Buffer.from(r.value.buffer, r.value.byteOffset, r.value.byteLength)); }, function (e) { self.destroy(e); });
      },
      destroy: function (e, cb) { reader.cancel(e).catch(function () {}); cb(e); },
    }));
  };
  s.Readable.toWeb = s.Readable.toWeb || function (r) {
    return new G.ReadableStream({
      start: function (c) {
        r.on('data', function (d) { c.enqueue(typeof d === 'string' ? Buffer.from(d) : d); });
        r.on('end', function () { try { c.close(); } catch (_) {} });
        r.on('error', function (e) { try { c.error(e); } catch (_) {} });
      },
      cancel: function () { r.destroy(); },
    });
  };
  s.Writable.toWeb = s.Writable.toWeb || function (w) {
    return new G.WritableStream({ write: function (chunk) { return new Promise(function (res) { if (w.write(chunk)) res(); else w.once('drain', res); }); }, close: function () { return new Promise(function (res) { w.end(res); }); } });
  };
  s.Writable.fromWeb = s.Writable.fromWeb || function (ws) {
    var writer = ws.getWriter();
    return new s.Writable({ write: function (c, e, cb) { writer.write(c).then(function () { cb(); }, cb); }, final: function (cb) { writer.close().then(function () { cb(); }, cb); } });
  };
  s.Duplex.fromWeb = s.Duplex.fromWeb || function () { throw new Error('Duplex.fromWeb is not supported'); };
  return s;
});
define('stream/promises', function () { return need('stream').promises; });
define('stream/web', function () {
  return { ReadableStream: G.ReadableStream, WritableStream: G.WritableStream, TransformStream: G.TransformStream, TextDecoderStream: G.TextDecoderStream, TextEncoderStream: G.TextEncoderStream,
           ReadableStreamDefaultReader: G.ReadableStreamDefaultReader, ByteLengthQueuingStrategy: G.ByteLengthQueuingStrategy, CountQueuingStrategy: G.CountQueuingStrategy };
});
define('stream/consumers', function () {
  async function chunks(s) {
    var out = [];
    if (s && typeof s.getReader === 'function' && !s[Symbol.asyncIterator]) { var r = s.getReader(); for (;;) { var x = await r.read(); if (x.done) break; out.push(x.value); } }
    else for await (var c of s) out.push(c);
    return out.map(function (c) { return typeof c === 'string' ? Buffer.from(c) : Buffer.from(c.buffer ? new Uint8Array(c.buffer, c.byteOffset, c.byteLength) : c); });
  }
  return {
    buffer: async function (s) { return Buffer.concat(await chunks(s)); },
    text: async function (s) { return Buffer.concat(await chunks(s)).toString('utf8'); },
    json: async function (s) { return JSON.parse(Buffer.concat(await chunks(s)).toString('utf8')); },
    arrayBuffer: async function (s) { var b = Buffer.concat(await chunks(s)); return b.buffer.slice(b.byteOffset, b.byteOffset + b.length); },
    blob: async function (s) { return new G.Blob(await chunks(s)); },
  };
});
define('string_decoder', function () { return vendor('string_decoder'); });

// ---------------------------------------------------------------- process
var proc = new EventEmitter();
proc.setMaxListeners(0);
var env = {};
var hostEnv = H.env || {};
Object.keys(hostEnv).forEach(function (k) { env[k] = String(hostEnv[k]); });
env.DISABLE_AUTOUPDATER = env.DISABLE_AUTOUPDATER || '1';
// Claude Code's uds-messaging inbox binds $XDG_RUNTIME_DIR (else $TMPDIR)
// + /cc-socks/<pid>.sock, which must fit in 103 bytes, else it falls back to
// /tmp/cc-socks-<uid>, which an iOS app cannot write. An app's TMPDIR is
// /private/var/mobile/Containers/Data/Application/<UUID>/tmp/ (108 bytes with
// the socket name); the same directory through the /var symlink fits.
(function () {
  var t = (env.TMPDIR || '').replace(/\/$/, '');
  if (env.XDG_RUNTIME_DIR || env.CLAUDE_CODE_TMPDIR || t.indexOf('/private/var/') !== 0) return;
  var tail = '/cc-socks/99999.sock';
  if ((t + tail).length > 103 && (t.slice(8) + tail).length <= 103) env.XDG_RUNTIME_DIR = t.slice(8);
})();
proc.env = new Proxy(env, {
  set: function (t, k, v) { t[k] = String(v); return true; },
  defineProperty: function (t, k, d) { t[k] = String(d.value); return true; },
});
var hostArgv = H.argv || ['claude'];
if (H.nodeMode) {
  // The `node` command: argv as node builds it, execPath the command itself.
  proc.argv = [H.execPath].concat(hostArgv);
  proc.argv0 = 'node';
  proc.execPath = H.execPath;
  proc.title = 'node';
} else {
  proc.argv = ['/usr/local/bin/node', H.scriptPath].concat(hostArgv.slice(1));
  proc.argv0 = 'claude';
  proc.execPath = H.scriptPath;
  proc.title = 'claude';
}
proc.execArgv = [];
// Warm context (bootstrap.js __hostAdopt): the real command's argv and env
// replace the ones the context was started with. Variables the host started
// with and the command lacks go; the host's own defaults stay.
G.__hostRebind = function (argv, newEnv) {
  proc.argv.length = 2;
  for (var i = 1; i < argv.length; i++) proc.argv.push(String(argv[i]));
  Object.keys(hostEnv).forEach(function (k) { if (!(k in newEnv)) delete env[k]; });
  Object.keys(newEnv).forEach(function (k) { if (hostEnv[k] !== newEnv[k]) env[k] = String(newEnv[k]); });
  hostEnv = newEnv;
  if (G.__hostRealpathWindow) G.__hostRealpathWindow();
};
proc.pid = H.pid(); proc.ppid = 1;
proc.platform = env.BERRRY_CLAUDE_PLATFORM || 'linux';
proc.arch = 'arm64';
proc.version = 'v22.12.0';
proc.versions = { node: '22.12.0', v8: '12.4.254.21-node.21', uv: '1.49.1', modules: '127', bun: '1.3.10', berrry: '0.1', unicode: '15.1' };
proc.release = { name: 'node', lts: 'Jod' };
proc.features = { inspector: false, ipv6: true, tls: true, typescript: false };
proc.config = { variables: {} };
proc.exitCode = undefined;
proc.allowedNodeEnvironmentFlags = new Set();
proc.cwd = function () { return H.cwd(); };
proc.chdir = function (d) { H.chdir(posix.resolve(d)); };
proc.umask = function () { return 18; };
proc.getuid = proc.geteuid = function () { return H.uid(); };
proc.getgid = proc.getegid = function () { return H.gid(); };
proc.getgroups = function () { return [H.gid()]; };
proc.uptime = function () { return (H.now() - G.performance.timeOrigin) / 1000; };
proc.hrtime = function (prev) {
  var ns = H.hrtime(), s = Math.floor(ns / 1e9), n = Math.floor(ns - s * 1e9);
  if (prev) { s -= prev[0]; n -= prev[1]; if (n < 0) { s--; n += 1e9; } }
  return [s, n];
};
proc.hrtime.bigint = function () { return BigInt(Math.floor(H.hrtime())); };
proc.memoryUsage = function () { var r = H.rss(); return { rss: r, heapTotal: r, heapUsed: r, external: 0, arrayBuffers: 0 }; };
proc.memoryUsage.rss = function () { return H.rss(); };
proc.constrainedMemory = function () { return 0; };
proc.availableMemory = function () { return H.totalmem(); };
proc.cpuUsage = function () { return { user: 0, system: 0 }; };
proc.resourceUsage = function () { return { maxRSS: H.rss() / 1024, userCPUTime: 0, systemCPUTime: 0 }; };
// process.kill on our own pid acts like the signal arriving: a handled
// signal reaches its listeners (asynchronously, as in Node); SIGKILL, and an
// unhandled signal whose default action terminates, end the process with
// status 128+n and no 'exit' event. Other pids are not ours to signal.
var IGNORED_SIGNALS = { SIGCHLD: 1, SIGCONT: 1, SIGWINCH: 1, SIGURG: 1 };
proc.kill = function (pid, sig) {
  var nums = need('os').constants.signals, name = sig === undefined ? 'SIGTERM' : sig;
  if (typeof name === 'number') name = Object.keys(nums).find(function (k) { return nums[k] === sig; }) || (sig === 0 ? 0 : name);
  if (pid !== proc.pid && pid !== 0 && pid !== -proc.pid) {
    // Another process: real with H.processes (its children, their groups).
    var r = H.processes && H.kill ? H.kill(pid, name === 0 ? '0' : String(name)) : 3;
    if (!r) return true;
    var codes = { 1: 'EPERM', 3: 'ESRCH', 22: 'EINVAL' }, c = codes[r] || 'E' + r;
    var e = new Error('kill ' + c); e.code = c; e.errno = -r; e.syscall = 'kill'; throw e;
  }
  if (name === 0) return true;
  if (!(name in nums)) { var u = new TypeError('Unknown signal: ' + sig); u.code = 'ERR_UNKNOWN_SIGNAL'; throw u; }
  if (name !== 'SIGKILL' && name !== 'SIGSTOP') {
    if (proc.listenerCount(name) > 0) { G.setImmediate(function () { proc.emit(name, name, nums[name]); }); return true; }
    if (IGNORED_SIGNALS[name]) return true;
  }
  var code = 128 + nums[name];
  if (env.CLAUDE_HOST_TRACE) H.write(2, '[claude-host] process.kill(self, ' + name + ')\n', -1);
  // After process.exit() the first status stands (Node never got here).
  if (!exitRequested) { exitRequested = true; proc._signalExit = name; flushStdio(); H.exit(code); }
  throw new ProcessExit(code);
};
proc.emitWarning = function (w, type) { if (env.CLAUDE_HOST_WARNINGS) H.write(2, '(warning) ' + (type ? type + ': ' : '') + (w && w.message || w) + '\n', -1); };
proc.binding = function (n) { throw new Error('process.binding(' + n + ') is not supported'); };
proc._getActiveHandles = function () { return []; };
proc._getActiveRequests = function () { return []; };
proc.setUncaughtExceptionCaptureCallback = function () {};
proc.hasUncaughtExceptionCaptureCallback = function () { return false; };
proc.setSourceMapsEnabled = function () {};
proc.report = { getReport: function () { return { header: { glibcVersionRuntime: '2.39' }, sharedObjects: [] }; } };
proc.loadEnvFile = function () {};
proc.ref = function () {}; proc.unref = function () {};
var exitRequested = false;
proc.exit = function (code) {
  if (env.CLAUDE_HOST_TRACE) H.write(2, '[claude-host] process.exit(' + code + ')\n' + new Error().stack + '\n', -1);
  if (code !== undefined) proc.exitCode = code | 0;
  var c = proc.exitCode == null ? 0 : proc.exitCode | 0;
  flushStdio();
  exitRequested = true;
  H.exit(c);
  // Stop the current JS stack; the loop runs nothing after exit.
  throw new ProcessExit(c);
};
proc.abort = function () { exitRequested = true; H.exit(134); throw new ProcessExit(134); };
function ProcessExit(code) { this.code = code; this.message = 'process.exit(' + code + ')'; }
ProcessExit.prototype = Object.create(Error.prototype);
ProcessExit.prototype.name = 'ProcessExit';
// The marker unwinds code that Node would never have run, catch blocks
// included: a catch-all that logs it by turning it into a string throws it
// on instead. (Claude Code's forceExit catches process.exit's throw, then
// process.kill(pid, 'SIGKILL') throws this too, and its shutdown catch-all
// would log "Graceful shutdown failed: ..." with it.)
ProcessExit.prototype[Symbol.toPrimitive] = function () { throw this; };
ProcessExit.prototype.toString = function () { throw this; };
G.__hostProcessExit = ProcessExit;
// nextTick: microtask queue (Node runs ticks before promise jobs; close enough).
proc.nextTick = function (fn) {
  var args = Array.prototype.slice.call(arguments, 1);
  G.queueMicrotask(function () { fn.apply(undefined, args); });
};
// Node's tag. axios reads it to enable its http adapter, which Claude Code
// forces for policy limits, remote settings and some telemetry; http.request
// below runs it over fetch.
proc[Symbol.toStringTag] = 'process';
G.process = proc;

// Signals are never delivered; listeners just register. The one exception is
// SIGWINCH: the native terminal reports size changes as a 'tty' event, which
// becomes stdout/stderr 'resize' (what Ink listens to) plus process SIGWINCH.
// stdout / stderr: Writable streams over native write.
function makeWritable(fd) {
  var Writable = stream().Writable;
  var w = new Writable({
    decodeStrings: false,
    write: function (chunk, enc, cb) { try { H.write(fd, typeof chunk === 'string' ? chunk : chunk, -1); cb(); } catch (e) { cb(e); } },
    writev: function (chunks, cb) { try { chunks.forEach(function (c) { H.write(fd, c.chunk, -1); }); cb(); } catch (e) { cb(e); } },
  });
  // Synchronous write path, like a TTY/pipe stdout in Node.
  var origWrite = w.write;
  w.write = function (chunk, enc, cb) {
    if (typeof enc === 'function') { cb = enc; enc = undefined; }
    if (w.destroyed) return false;
    try { H.write(fd, (typeof chunk === 'string' || chunk instanceof Uint8Array) ? chunk : String(chunk), -1); }
    catch (e) { if (cb) proc.nextTick(cb, e); return false; }
    if (cb) proc.nextTick(cb);
    return true;
  };
  w.fd = fd;
  w._isStdio = true;
  w.isTTY = H.isatty(fd);
  Object.defineProperty(w, 'columns', { get: function () { return H.terminalSize()[0]; }, configurable: true });
  Object.defineProperty(w, 'rows', { get: function () { return H.terminalSize()[1]; }, configurable: true });
  w.getWindowSize = function () { return H.terminalSize(); };
  w.hasColors = function (n) { return w.isTTY && (n || 16) <= 256; };
  w.getColorDepth = function () { return w.isTTY ? 8 : 1; };
  w.cursorTo = function (x, y, cb) { H.write(fd, y == null ? '\x1b[' + (x + 1) + 'G' : '\x1b[' + (y + 1) + ';' + (x + 1) + 'H', -1); if (cb) cb(); return true; };
  w.moveCursor = function (dx, dy, cb) { var s = ''; if (dx) s += '\x1b[' + Math.abs(dx) + (dx > 0 ? 'C' : 'D'); if (dy) s += '\x1b[' + Math.abs(dy) + (dy > 0 ? 'B' : 'A'); H.write(fd, s, -1); if (cb) cb(); return true; };
  w.clearLine = function (dir, cb) { H.write(fd, dir < 0 ? '\x1b[1K' : dir > 0 ? '\x1b[0K' : '\x1b[2K', -1); if (cb) cb(); return true; };
  w.clearScreenDown = function (cb) { H.write(fd, '\x1b[0J', -1); if (cb) cb(); return true; };
  w._handle = { setBlocking: function () {} };
  w._type = w.isTTY ? 'tty' : 'pipe';
  w.end = function (chunk, enc, cb) { if (typeof chunk === 'function') { cb = chunk; chunk = null; } if (chunk) w.write(chunk, enc); if (cb) proc.nextTick(cb); return w; };
  w.destroySoon = w.end;
  return w;
}
function flushStdio() {}
G.__hostHandlers.tty[0] = function (kind) {
  if (kind !== 'resize') return;
  if (stdout) stdout.emit('resize');
  if (stderr) stderr.emit('resize');
  proc.emit('SIGWINCH');
};
var stdout = null, stderr = null, stdin = null;
Object.defineProperty(proc, 'stdout', { get: function () { return stdout || (stdout = makeWritable(1)); }, configurable: true });
Object.defineProperty(proc, 'stderr', { get: function () { return stderr || (stderr = makeWritable(2)); }, configurable: true });
Object.defineProperty(proc, 'stdin', { get: function () { return stdin || (stdin = makeStdin()); }, configurable: true });
function makeStdin() {
  var Readable = stream().Readable;
  var started = false, refd = false;
  var r = new Readable({
    read: function () {
      if (!started) {
        started = true;
        G.__hostHandlers.stdin[0] = function (kind, ab) {
          if (ab == null) { if (refd) { G.__hostRef(-1); refd = false; } r.push(null); return; }
          r.push(Buffer.from(ab));
        };
        if (!refd) { refd = true; G.__hostRef(1); }
        H.stdinStart();
      }
    },
  });
  r.fd = 0;
  r.isTTY = H.isatty(0);
  r.isRaw = false;
  r.setRawMode = function (mode) {
    if (r.isRaw !== !!mode) { r.isRaw = !!mode; if (r.isTTY) H.setRawMode(r.isRaw); }
    return r;
  };
  r.ref = function () { if (started && !refd && !r.readableEnded) { refd = true; G.__hostRef(1); } return r; };
  r.unref = function () { if (refd) { refd = false; G.__hostRef(-1); } return r; };
  var origPause = r.pause;
  r.pause = function () { var x = origPause.call(r); r.unref(); return x; };
  var origResume = r.resume;
  r.resume = function () { var x = origResume.call(r); r.ref(); return x; };
  r._handle = { setBlocking: function () {} };
  return r;
}

// ---------------------------------------------------------------- timers
define('timers', function () {
  return { setTimeout: G.setTimeout, clearTimeout: G.clearTimeout, setInterval: G.setInterval, clearInterval: G.clearInterval, setImmediate: G.setImmediate, clearImmediate: G.clearImmediate,
           promises: need('timers/promises') };
});
define('timers/promises', function () {
  function abortErr(signal) { var e = new Error('The operation was aborted'); e.name = 'AbortError'; e.code = 'ABORT_ERR'; e.cause = signal && signal.reason; return e; }
  return {
    setTimeout: function (ms, value, opts) {
      return new Promise(function (resolve, reject) {
        var signal = opts && opts.signal;
        if (signal && signal.aborted) return reject(abortErr(signal));
        var t = G.setTimeout(function () { resolve(value); }, ms);
        if (opts && opts.ref === false) t.unref();
        if (signal) signal.addEventListener('abort', function () { G.clearTimeout(t); reject(abortErr(signal)); }, { once: true });
      });
    },
    setImmediate: function (value) { return new Promise(function (resolve) { G.setImmediate(function () { resolve(value); }); }); },
    setInterval: async function* (ms, value) { for (;;) { await new Promise(function (r) { G.setTimeout(r, ms); }); yield value; } },
    scheduler: { wait: function (ms) { return new Promise(function (r) { G.setTimeout(r, ms); }); }, yield: function () { return new Promise(function (r) { G.setImmediate(r); }); } },
  };
});

// ---------------------------------------------------------------- fs
var C = {
  O_RDONLY: 0, O_WRONLY: 1, O_RDWR: 2, O_CREAT: 0x200, O_EXCL: 0x800, O_NOCTTY: 0x20000, O_TRUNC: 0x400, O_APPEND: 0x8,
  O_DIRECTORY: 0x100000, O_NOFOLLOW: 0x100, O_SYNC: 0x80, O_DSYNC: 0x400000, O_SYMLINK: 0x200000, O_NONBLOCK: 0x4,
  S_IFMT: 0xF000, S_IFREG: 0x8000, S_IFDIR: 0x4000, S_IFCHR: 0x2000, S_IFBLK: 0x6000, S_IFIFO: 0x1000, S_IFLNK: 0xA000, S_IFSOCK: 0xC000,
  S_IRWXU: 448, S_IRUSR: 256, S_IWUSR: 128, S_IXUSR: 64, S_IRWXG: 56, S_IRGRP: 32, S_IWGRP: 16, S_IXGRP: 8, S_IRWXO: 7, S_IROTH: 4, S_IWOTH: 2, S_IXOTH: 1,
  F_OK: 0, R_OK: 4, W_OK: 2, X_OK: 1, UV_FS_SYMLINK_DIR: 1, UV_FS_SYMLINK_JUNCTION: 2, UV_FS_COPYFILE_EXCL: 1, COPYFILE_EXCL: 1, COPYFILE_FICLONE: 2, COPYFILE_FICLONE_FORCE: 4,
  UV_DIRENT_UNKNOWN: 0, UV_DIRENT_FILE: 1, UV_DIRENT_DIR: 2, UV_DIRENT_LINK: 3, UV_DIRENT_FIFO: 4, UV_DIRENT_SOCKET: 5, UV_DIRENT_CHAR: 6, UV_DIRENT_BLOCK: 7,
};
function flagsOf(f, def) {
  if (f == null) return def;
  if (typeof f === 'number') return f;
  switch (String(f)) {
    case 'r': case 'rs': case 'sr': return C.O_RDONLY;
    case 'r+': case 'rs+': case 'sr+': return C.O_RDWR;
    case 'w': return C.O_TRUNC | C.O_CREAT | C.O_WRONLY;
    case 'wx': case 'xw': return C.O_TRUNC | C.O_CREAT | C.O_WRONLY | C.O_EXCL;
    case 'w+': return C.O_TRUNC | C.O_CREAT | C.O_RDWR;
    case 'wx+': case 'xw+': return C.O_TRUNC | C.O_CREAT | C.O_RDWR | C.O_EXCL;
    case 'a': return C.O_APPEND | C.O_CREAT | C.O_WRONLY;
    case 'ax': case 'xa': return C.O_APPEND | C.O_CREAT | C.O_WRONLY | C.O_EXCL;
    case 'a+': return C.O_APPEND | C.O_CREAT | C.O_RDWR;
    case 'ax+': case 'xa+': return C.O_APPEND | C.O_CREAT | C.O_RDWR | C.O_EXCL;
  }
  throw new TypeError('Invalid flags: ' + f);
}
function P(p) {
  if (p instanceof URL) p = p.pathname;
  else if (Buffer.isBuffer(p)) p = p.toString();
  else if (p && typeof p === 'object' && p.href) p = new URL(p.href).pathname;
  assertPath(p);
  return p;
}
function Stats(a) {
  this.dev = a[0]; this.ino = a[1]; this.mode = a[2]; this.nlink = a[3]; this.uid = a[4]; this.gid = a[5]; this.rdev = a[6];
  this.size = a[7]; this.blksize = a[8]; this.blocks = a[9];
  this.atimeMs = a[10]; this.mtimeMs = a[11]; this.ctimeMs = a[12]; this.birthtimeMs = a[13];
  this.atime = new Date(a[10]); this.mtime = new Date(a[11]); this.ctime = new Date(a[12]); this.birthtime = new Date(a[13]);
}
Stats.prototype.isFile = function () { return (Number(this.mode) & C.S_IFMT) === C.S_IFREG; };
Stats.prototype.isDirectory = function () { return (Number(this.mode) & C.S_IFMT) === C.S_IFDIR; };
Stats.prototype.isSymbolicLink = function () { return (Number(this.mode) & C.S_IFMT) === C.S_IFLNK; };
Stats.prototype.isFIFO = function () { return (Number(this.mode) & C.S_IFMT) === C.S_IFIFO; };
Stats.prototype.isSocket = function () { return (Number(this.mode) & C.S_IFMT) === C.S_IFSOCK; };
Stats.prototype.isCharacterDevice = function () { return (Number(this.mode) & C.S_IFMT) === C.S_IFCHR; };
Stats.prototype.isBlockDevice = function () { return (Number(this.mode) & C.S_IFMT) === C.S_IFBLK; };
function bigStats(s) { var o = new Stats([0,0,0,0,0,0,0,0,0,0,0,0,0,0]); Object.assign(o, s); ['dev','ino','mode','nlink','uid','gid','rdev','size','blksize','blocks'].forEach(function (k) { o[k] = BigInt(Math.floor(s[k])); }); ['atime','mtime','ctime','birthtime'].forEach(function (k) { o[k + 'Ns'] = BigInt(Math.floor(s[k + 'Ms'])) * 1000000n; o[k + 'Ms'] = BigInt(Math.floor(s[k + 'Ms'])); }); return o; }
var DT = { 1: C.UV_DIRENT_FIFO, 2: C.UV_DIRENT_CHAR, 4: C.UV_DIRENT_DIR, 6: C.UV_DIRENT_BLOCK, 8: C.UV_DIRENT_FILE, 10: C.UV_DIRENT_LINK, 12: C.UV_DIRENT_SOCKET };
function Dirent(name, type, dir) { this.name = name; this._type = type; this.parentPath = dir; this.path = dir; }
Dirent.prototype.isFile = function () { return this._type === C.UV_DIRENT_FILE; };
Dirent.prototype.isDirectory = function () { return this._type === C.UV_DIRENT_DIR; };
Dirent.prototype.isSymbolicLink = function () { return this._type === C.UV_DIRENT_LINK; };
Dirent.prototype.isFIFO = function () { return this._type === C.UV_DIRENT_FIFO; };
Dirent.prototype.isSocket = function () { return this._type === C.UV_DIRENT_SOCKET; };
Dirent.prototype.isCharacterDevice = function () { return this._type === C.UV_DIRENT_CHAR; };
Dirent.prototype.isBlockDevice = function () { return this._type === C.UV_DIRENT_BLOCK; };
function direntOf(dir, e) {
  var t = DT[e[1]] || C.UV_DIRENT_UNKNOWN;
  if (t === C.UV_DIRENT_UNKNOWN) { var s = H.stat(dir + '/' + e[0], false, false); if (s) t = DT[(s[2] & C.S_IFMT) >> 12] || 0; }
  return new Dirent(e[0], t, dir);
}
function encOf(o) { return typeof o === 'string' ? o : o && o.encoding; }
function decodeOut(buf, enc) { return enc && enc !== 'buffer' ? buf.toString(enc) : buf; }

var fs = {};
fs.constants = C;
fs.Stats = Stats; fs.Dirent = Dirent;
fs.F_OK = 0; fs.R_OK = 4; fs.W_OK = 2; fs.X_OK = 1;
fs.existsSync = function (p) { try { return !!H.stat(P(p), true, false); } catch (_) { return false; } };
fs.statSync = function (p, o) {
  var a = H.stat(P(p), true, !(o && o.throwIfNoEntry === false));
  if (!a) return undefined;
  var s = new Stats(a); return o && o.bigint ? bigStats(s) : s;
};
fs.lstatSync = function (p, o) {
  var a = H.stat(P(p), false, !(o && o.throwIfNoEntry === false));
  if (!a) return undefined;
  var s = new Stats(a); return o && o.bigint ? bigStats(s) : s;
};
fs.fstatSync = function (fd, o) { var s = new Stats(H.fstat(fd)); return o && o.bigint ? bigStats(s) : s; };
fs.readFileSync = function (p, o) {
  var enc = encOf(o);
  if (typeof p === 'number') {
    var chunks = [], b = Buffer.alloc(65536), n;
    while ((n = H.read(p, b, 0, b.length, -1)) > 0) chunks.push(Buffer.from(b.subarray(0, n)));
    return decodeOut(Buffer.concat(chunks), enc);
  }
  p = P(p);
  if (enc === 'utf8' || enc === 'utf-8') return H.readFileUtf8(p);
  return decodeOut(Buffer.from(H.readFile(p)), enc);
};
function dataOf(d, o) {
  if (typeof d === 'string') { var enc = encOf(o); return enc && enc !== 'utf8' && enc !== 'utf-8' ? Buffer.from(d, enc) : d; }
  if (ArrayBuffer.isView(d)) return d;
  return String(d);
}
fs.writeFileSync = function (p, d, o) {
  var flags = flagsOf(o && o.flag, C.O_TRUNC | C.O_CREAT | C.O_WRONLY);
  if (typeof p === 'number') { H.write(p, dataOf(d, o), -1); return; }
  H.writeFile(P(p), dataOf(d, o), flags, (o && o.mode) || 0o666);
};
fs.appendFileSync = function (p, d, o) {
  if (typeof p === 'number') { H.write(p, dataOf(d, o), -1); return; }
  H.writeFile(P(p), dataOf(d, o), flagsOf(o && o.flag, C.O_APPEND | C.O_CREAT | C.O_WRONLY), (o && o.mode) || 0o666);
};
fs.readdirSync = function (p, o) {
  p = P(p);
  var withTypes = o && o.withFileTypes, recursive = o && o.recursive, enc = encOf(o);
  var out = [];
  (function walk(dir, rel) {
    var list = H.readdir(dir);
    list.sort(function (a, b) { return a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0; });
    list.forEach(function (e) {
      var d = direntOf(dir, e);
      out.push(withTypes ? d : (enc === 'buffer' ? Buffer.from(rel + e[0]) : rel + e[0]));
      if (recursive && d.isDirectory()) walk(dir + '/' + e[0], rel + e[0] + '/');
    });
  })(p, '');
  return out;
};
fs.mkdirSync = function (p, o) {
  p = posix.resolve(P(p));
  var mode = typeof o === 'number' ? o : (o && o.mode) || 0o777;
  if (o && o.recursive) {
    // Up from p to the nearest existing directory, as Node does: only the
    // missing tail is created. Going down from / would mkdir /home, the
    // parent of the virtual /home/berrry, which iOS refuses (EPERM).
    var missing = [], cur = p;
    while (cur !== '/') {
      var st = H.stat(cur, true, false);
      if (st) { if ((st[2] & C.S_IFMT) !== C.S_IFDIR) { throw G.__hostErrno(20, 'ENOTDIR', 'Not a directory', 'mkdir', p); } break; }
      missing.unshift(cur);
      cur = posix.dirname(cur);
    }
    for (var i = 0; i < missing.length; i++) {
      try { H.mkdir(missing[i], mode); } catch (e) { if (e.code !== 'EEXIST') throw e; }
    }
    return missing[0];
  }
  H.mkdir(p, mode);
};
fs.rmdirSync = function (p, o) { if (o && o.recursive) return fs.rmSync(p, { recursive: true, force: true }); H.rmdir(P(p)); };
fs.rmSync = function (p, o) {
  p = P(p);
  var st;
  try { st = H.stat(p, false, true); } catch (e) { if (o && o.force && e.code === 'ENOENT') return; throw e; }
  if ((st[2] & C.S_IFMT) === C.S_IFDIR) {
    if (!(o && o.recursive)) throw G.__hostErrno(21, 'ERR_FS_EISDIR', 'Path is a directory', 'rm', p);
    H.readdir(p).forEach(function (e) { fs.rmSync(p + '/' + e[0], o); });
    H.rmdir(p);
  } else H.unlink(p);
};
fs.unlinkSync = function (p) { H.unlink(P(p)); };
fs.renameSync = function (a, b) { H.rename(P(a), P(b)); };
// Startup fs cache. A cold start stats the same absolute paths again and
// again (Claude Code lstats every ancestor of each path it checks: 780 stats,
// 250 distinct; 37 readdirs of one missing dir; .claude.json read 8 times) and
// realpath is the slowest path call (30 calls, 10-18 ms on an iPad,
// /home/berrry alone 6.7). Results for absolute paths (stat/lstat, realpath,
// readdir, readFileUtf8; ENOENT/ENOTDIR included) are kept while all of this
// holds, else the call goes to the native side:
//   - within CLAUDE_HOST_FS_CACHE_MS (default 4000; 0 = off) of the start (or
//     of a warm context's adopt) and before the first stdin byte;
//   - no child process is running (a child could change anything);
// and every call that can change the file system from this process (writes,
// opens for writing, writes to fds > 2, mkdir, rename, unlink, links, chmod,
// utimes, truncate, spawning) empties it first. What it can miss: another
// process changing a file while the window is open; such a change shows up
// when the window closes, as a watcher would see it a poll late.
var fsc = { on: false, until: 0, stat: null, rp: null, dir: null, text: null };
var FSC_MS = env.CLAUDE_HOST_FS_CACHE_MS != null && env.CLAUDE_HOST_FS_CACHE_MS !== '' ? +env.CLAUDE_HOST_FS_CACHE_MS : 4000;
function fscClear() { fsc.stat = Object.create(null); fsc.rp = Object.create(null); fsc.dir = Object.create(null); fsc.text = Object.create(null); }
function fscWindow() { fscClear(); fsc.on = FSC_MS > 0; fsc.until = H.now() + FSC_MS; }
G.__hostRealpathWindow = fscWindow;
fscWindow();
function fscLive(p) {
  if (!fsc.on || typeof p !== 'string' || p.charCodeAt(0) !== 47) return false;
  if (H.now() > fsc.until) { fsc.on = false; fscClear(); return false; }
  for (var k in G.__hostHandlers.child) { fscClear(); return false; } // a child is running
  return true;
}
function fscErr(e) { return e && (e.code === 'ENOENT' || e.code === 'ENOTDIR') ? e : null; }
function fscThrow(e) { var c = new Error(e.message); c.errno = e.errno; c.code = e.code; c.syscall = e.syscall; if ('path' in e) c.path = e.path; throw c; }
(function () {
  var stat = H.stat, realpath = H.realpath, readdir = H.readdir, readText = H.readFileUtf8;
  H.stat = function (p, follow, throwIfMissing) {
    if (!fscLive(p)) return stat.apply(H, arguments);
    var k = (follow ? '1' : '0') + p, r = fsc.stat[k];
    if (r === undefined) r = fsc.stat[k] = stat(p, follow, false) || null;
    if (r) return r.slice();
    return throwIfMissing ? stat(p, follow, true) : r;
  };
  H.realpath = function (p) {
    if (!fscLive(p)) return realpath.apply(H, arguments);
    var r = fsc.rp[p];
    return r !== undefined ? r : (fsc.rp[p] = realpath(p));
  };
  function cached(table, f) {
    return function (p) {
      if (!fscLive(p) || arguments.length > 1) return f.apply(H, arguments);
      var r = fsc[table][p];
      if (r === undefined) {
        try { r = fsc[table][p] = { v: f(p) }; } catch (e) { if (fscErr(e)) fsc[table][p] = { e: e }; throw e; }
      }
      if (r.e) fscThrow(r.e);
      return table === 'dir' ? r.v.slice() : r.v;
    };
  }
  H.readdir = cached('dir', readdir);
  H.readFileUtf8 = cached('text', readText);
  function clearing(k, test) {
    var f = H[k];
    if (typeof f === 'function') H[k] = function () { if (fsc.on && (!test || test.apply(null, arguments))) fscClear(); return f.apply(this, arguments); };
  }
  ['writeFile', 'mkdir', 'mkdtemp', 'rmdir', 'unlink', 'rename', 'symlink', 'copyFile', 'chmod', 'utimes', 'truncate',
   'ftruncate', 'spawn', 'spawnSync', 'unixListen'].forEach(function (k) { clearing(k); });
  clearing('open', function (p, flags) { return (flags & (C.O_WRONLY | C.O_RDWR | C.O_CREAT | C.O_TRUNC | C.O_APPEND)) !== 0; });
  clearing('write', function (fd) { return fd > 2; });
  G.__hostOnStdin = function () { if (fsc.on) { fsc.on = false; fscClear(); } }; // bootstrap.js __hostEvent
})();
fs.realpathSync = function (p, o) { var r = H.realpath(P(p)); return encOf(o) === 'buffer' ? Buffer.from(r) : r; };
fs.realpathSync.native = fs.realpathSync;
fs.readlinkSync = function (p) { return H.readlink(P(p)); };
fs.symlinkSync = function (t, p) { H.symlink(P(t), P(p)); };
fs.linkSync = function (a, b) { fs.copyFileSync(a, b); };
// Claude Code looks for an executable bash/zsh (`No suitable shell found`).
// A host with no real /bin/sh (bare metal) still runs bash in-process on
// just-bash (spawnShell below), so the usual shell paths count as present
// when just-bash is installed.
function jbShellPath(p) {
  if (!/^\/(usr\/)?bin\/(ba)?sh$/.test(p) || env.BERRRY_JB_SHELL === '0') return false;
  try { return !!H.stat(H.hostDirectory + '/just-bash/jb.cjs', true, false); } catch (e) { return false; }
}
fs.accessSync = function (p, m) {
  p = P(p);
  try { H.access(p, m || 0); } catch (e) { if (!jbShellPath(p)) throw e; }
};
fs.chmodSync = function (p, m) { H.chmod(P(p), typeof m === 'string' ? parseInt(m, 8) : m); };
fs.fchmodSync = function () {};
fs.chownSync = fs.lchownSync = fs.fchownSync = function () {};
fs.utimesSync = fs.lutimesSync = function (p, a, m) { H.utimes(P(p), +a / (a instanceof Date ? 1000 : 1), +m / (m instanceof Date ? 1000 : 1)); };
fs.futimesSync = function () {};
fs.truncateSync = function (p, len) { H.truncate(P(p), len || 0); };
fs.ftruncateSync = function (fd, len) { H.ftruncate(fd, len || 0); };
fs.fsyncSync = fs.fdatasyncSync = function (fd) { H.fsync(fd); };
fs.copyFileSync = function (a, b, mode) { H.copyFile(P(a), P(b), mode || 0); };
fs.cpSync = function (a, b, o) {
  a = P(a); b = P(b);
  var st = H.stat(a, true, true);
  if ((st[2] & C.S_IFMT) === C.S_IFDIR) { fs.mkdirSync(b, { recursive: true }); H.readdir(a).forEach(function (e) { fs.cpSync(a + '/' + e[0], b + '/' + e[0], o); }); }
  else H.copyFile(a, b, 0);
};
fs.mkdtempSync = function (prefix) { return H.mkdtemp(P(prefix)); };
fs.openSync = function (p, f, m) { return H.open(P(p), flagsOf(f, C.O_RDONLY), m || 0o666); };
fs.closeSync = function (fd) { H.close(fd); };
fs.readSync = function (fd, buf, off, len, pos) {
  if (off && typeof off === 'object') { var o = off; off = o.offset || 0; len = o.length; pos = o.position; }
  off = off || 0; if (len == null) len = buf.byteLength - off;
  return H.read(fd, buf, off, len, pos == null ? -1 : Number(pos));
};
fs.writeSync = function (fd, d, off, len, pos) {
  if (typeof d === 'string') return H.write(fd, d, typeof off === 'number' ? off : -1);
  off = off || 0; if (len == null) len = d.byteLength - off;
  return H.write(fd, d.subarray(off, off + len), pos == null ? -1 : pos);
};
fs.writevSync = function (fd, bufs, pos) { var n = 0; bufs.forEach(function (b) { n += H.write(fd, b, pos == null ? -1 : pos + n); }); return n; };
fs.opendirSync = function (p) {
  var list = fs.readdirSync(p, { withFileTypes: true }), i = 0;
  var dir = {
    path: P(p),
    readSync: function () { return i < list.length ? list[i++] : null; },
    read: function (cb) { var v = dir.readSync(); if (cb) G.setImmediate(cb, null, v); else return Promise.resolve(v); },
    closeSync: function () {}, close: function (cb) { if (cb) G.setImmediate(cb, null); else return Promise.resolve(); },
    [Symbol.asyncIterator]: async function* () { while (i < list.length) yield list[i++]; },
    [Symbol.iterator]: function* () { while (i < list.length) yield list[i++]; },
    [Symbol.asyncDispose]: function () { return Promise.resolve(); }, [Symbol.dispose]: function () {},
  };
  return dir;
};
// ---- fs.watch / fs.watchFile / fs.promises.watch
// fs.watch: native change-journal subscriptions (ClaudeHost.m installWatch;
// kqueue-style flags). A file watch maps the flags to 'change'/'rename'. A directory
// watch learns the entry name by diffing the listing, and also watches the
// regular files in it (inotify reports their writes; kqueue on a directory
// does not), within a budget: past it, only entry changes are seen and Claude
// Code's own watchFile safety poll catches in-place edits. recursive: true
// adds every subdirectory (Linux-style, capped). fs.watchFile polls stat like
// Node does (libuv's fs_poll).
var watchHandlers = G.__hostHandlers.watch || (G.__hostHandlers.watch = Object.create(null));
var VN_DELETE = 1, VN_WRITE = 2, VN_EXTEND = 4, VN_ATTRIB = 8, VN_LINK = 0x10, VN_RENAME = 0x20, VN_REVOKE = 0x40;
// Per run (child-file and directory watches across all its watchers). The
// watches are change-journal subscriptions (ClaudeHost.m, ChangeJournal.h):
// no fd each, one stat per watched path every 2 s, shared across runs. The
// budget now only bounds that poll (~4000 stats per run at most).
var watchBudget = { files: 2048, dirs: 2048 };
var WATCH_SKIP_DIRS = { '.git': 1, 'node_modules': 1 };
var WATCH_FILES_PER_DIR = 64;
fs.__watchBudget = watchBudget; // test hook
function joinPath(a, b) { return a ? a + '/' + b : b; }
function baseName(p) { p = p.replace(/\/+$/, ''); return p.slice(p.lastIndexOf('/') + 1); }
function nativeWatch(path, cb) {
  var r = H.watchStart(path);
  if (r[0]) return { error: G.__hostErrno(r[0], r[2], r[3], 'watch', path) };
  watchHandlers[r[1]] = cb;
  return { id: r[1] };
}
function nativeUnwatch(id) { if (id == null) return; delete watchHandlers[id]; H.watchClose(id); }
function listDir(dir) {
  var out = new Map();
  var names;
  try { names = H.readdir(dir); } catch (_) { return null; }
  for (var i = 0; i < names.length; i++) {
    var name = names[i][0], st = H.stat(dir + '/' + name, false, false);
    if (st) out.set(name, { ino: st[1], dir: (st[2] & C.S_IFMT) === C.S_IFDIR, file: (st[2] & C.S_IFMT) === C.S_IFREG, mtime: st[11], size: st[7] });
  }
  return out;
}
// Unlike Node, a watcher (fs.watch or watchFile, persistent or not) does not
// keep the process alive. Claude Code ends some paths by letting the loop run
// dry: Ctrl-C twice during onboarding unmounts Ink and leaves the setup promise
// pending forever, while its keybindings watcher (chokidar, persistent polling)
// is still open, so a ref'd watcher kept `claude` running after the user quit.
// A program that only waits on a watcher is not something the terminal runs.
var WATCH_KEEPALIVE = false;
class FSWatcher extends EventEmitter {
  constructor(path, opts) {
    super();
    this._root = path; this._enc = opts.encoding; this._recursive = !!opts.recursive;
    this._closed = false; this._refd = false; this._dirs = new Map(); this._fileId = null; this._pending = new Set(); this._flush = null;
    var st = H.stat(path, true, false);
    if (!st) throw G.__hostErrno(2, 'ENOENT', 'No such file or directory', 'watch', path);
    this._isDir = (st[2] & C.S_IFMT) === C.S_IFDIR;
    var self = this;
    if (this._isDir) {
      var err = this._addDir('', false);
      if (err) throw err;
    } else {
      var w = nativeWatch(path, function (flags) { self._onFile(flags); });
      if (w.error) throw w.error;
      this._fileId = w.id;
    }
    this.ref();
  }
  _name(rel) { return this._enc === 'buffer' ? Buffer.from(rel) : rel; }
  _emit(type, rel) { if (!this._closed) this.emit('change', type, this._name(rel)); }
  _onFile(flags) {
    if (this._closed) return;
    if (flags & (VN_DELETE | VN_RENAME | VN_REVOKE)) this._emit('rename', baseName(this._root));
    else this._emit('change', baseName(this._root));
  }
  _addDir(rel, announce) {
    if (this._dirs.has(rel)) return null;
    if (this._dirs.size && watchBudget.dirs <= 0) return null;
    var self = this, abs = rel ? this._root.replace(/\/+$/, '') + '/' + rel : this._root;
    var w = nativeWatch(abs, function (flags) { self._onDir(rel, flags); });
    if (w.error) return w.error;
    watchBudget.dirs--;
    var d = { id: w.id, abs: abs, entries: listDir(abs) || new Map(), files: new Map() };
    this._dirs.set(rel, d);
    var self2 = this;
    d.entries.forEach(function (e, name) {
      var child = joinPath(rel, name);
      if (announce) self2._emit('rename', child);
      if (e.file) self2._watchFile(d, rel, name);
      else if (e.dir && self2._recursive && !WATCH_SKIP_DIRS[name]) self2._addDir(child, announce);
    });
    return null;
  }
  _watchFile(d, rel, name) {
    if (d.files.has(name) || d.files.size >= WATCH_FILES_PER_DIR || watchBudget.files <= 0) return;
    var self = this;
    var w = nativeWatch(d.abs + '/' + name, function (flags) {
      if (self._closed) return;
      if (flags & (VN_DELETE | VN_RENAME | VN_REVOKE)) { self._dropFile(d, name); self._rescanSoon(rel); return; }
      var e = d.entries.get(name), st = H.stat(d.abs + '/' + name, false, false);
      if (e && st) { e.mtime = st[11]; e.size = st[7]; }
      self._emit('change', joinPath(rel, name));
    });
    if (w.error) return;
    watchBudget.files--;
    d.files.set(name, w.id);
  }
  _dropFile(d, name) {
    var id = d.files.get(name);
    if (id == null) return;
    d.files.delete(name); nativeUnwatch(id); watchBudget.files++;
  }
  _dropDir(rel) {
    var self = this;
    Array.from(this._dirs.keys()).forEach(function (k) {
      if (k !== rel && k.slice(0, rel.length + 1) !== rel + '/') return;
      var d = self._dirs.get(k);
      d.files.forEach(function (_, name) { self._dropFile(d, name); });
      nativeUnwatch(d.id); watchBudget.dirs++;
      self._dirs.delete(k);
    });
  }
  _onDir(rel, flags) {
    if (this._closed) return;
    if (flags & (VN_DELETE | VN_RENAME | VN_REVOKE)) {
      if (rel === '') { this._emit('rename', baseName(this._root)); this._dropDir(''); return; }
      this._rescanSoon(rel.indexOf('/') < 0 ? '' : rel.slice(0, rel.lastIndexOf('/')));
      return;
    }
    this._rescanSoon(rel);
  }
  // Coalesce a burst of vnode events into one listing diff per directory.
  _rescanSoon(rel) {
    var self = this;
    this._pending.add(rel);
    if (this._flush) return;
    this._flush = G.setImmediate(function () {
      self._flush = null;
      var dirs = Array.from(self._pending); self._pending.clear();
      dirs.forEach(function (r) { self._rescan(r); });
    });
    this._flush.unref();
  }
  _rescan(rel) {
    var d = this._dirs.get(rel);
    if (!d || this._closed) return;
    var now = listDir(d.abs);
    if (!now) { if (rel === '') { this._emit('rename', baseName(this._root)); this._dropDir(''); } return; }
    var self = this, old = d.entries;
    d.entries = now;
    old.forEach(function (e, name) {
      var n = now.get(name), child = joinPath(rel, name);
      if (!n || n.ino !== e.ino) {
        self._dropFile(d, name);
        if (e.dir) self._dropDir(child);
        self._emit('rename', child);
        if (n) self._added(d, rel, name, n);
      } else if (n.file && (n.mtime !== e.mtime || n.size !== e.size)) {
        self._emit('change', child);
      }
    });
    now.forEach(function (n, name) {
      if (old.has(name)) return;
      self._emit('rename', joinPath(rel, name));
      self._added(d, rel, name, n);
    });
  }
  _added(d, rel, name, n) {
    if (n.file) this._watchFile(d, rel, name);
    else if (n.dir && this._recursive && !WATCH_SKIP_DIRS[name]) this._addDir(joinPath(rel, name), true);
  }
  close() {
    if (this._closed) return;
    this._closed = true;
    nativeUnwatch(this._fileId); this._fileId = null;
    this._dropDir('');
    if (this._flush) { G.clearImmediate(this._flush); this._flush = null; }
    this.unref();
    var self = this;
    G.setImmediate(function () { self.emit('close'); });
  }
  // Watchers never hold the job open, even when persistent (see WATCH_KEEPALIVE).
  ref() { if (!this._closed && !this._refd) { this._refd = true; if (WATCH_KEEPALIVE) G.__hostRef(1); } return this; }
  unref() { if (this._refd) { this._refd = false; if (WATCH_KEEPALIVE) G.__hostRef(-1); } return this; }
  [Symbol.dispose]() { this.close(); }
}
function inertWatcher() { var w = new EventEmitter(); w.close = function () {}; w.ref = function () { return w; }; w.unref = function () { return w; }; return w; }
fs.FSWatcher = FSWatcher;
fs.watch = function (p, o, listener) {
  if (typeof o === 'function') { listener = o; o = {}; }
  if (typeof o === 'string') o = { encoding: o };
  o = o || {};
  p = P(p);
  if (p.slice(0, 8) === '/$bunfs/') return inertWatcher(); // embedded, read-only
  var w;
  try { w = new FSWatcher(p, o); }
  catch (e) {
    // Out of watch fds (the shared cap, or the process's): a watcher that
    // never fires, as on a full inotify table; Claude Code's watchFile
    // safety poll still sees edits. Anything else is a real error.
    if (!e || (e.code !== 'EMFILE' && e.code !== 'ENFILE')) throw e;
    w = inertWatcher();
  }
  if (o.persistent === false) w.unref();
  if (listener) w.on('change', listener);
  var signal = o.signal;
  if (signal) { if (signal.aborted) G.setImmediate(function () { w.close(); }); else signal.addEventListener('abort', function () { w.close(); }, { once: true }); }
  return w;
};

var ZERO_STAT = [0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0];
function statKey(a) { return a ? [a[0], a[1], a[2], a[3], a[7], a[11], a[12], a[13]].join(':') : 'none'; }
class StatWatcher extends EventEmitter {
  constructor(path, interval, bigint) {
    super();
    this._path = path; this._bigint = bigint; this._refd = true;
    this._last = H.stat(path, true, false); this._key = statKey(this._last);
    var self = this;
    this._timer = G.setInterval(function () { self._poll(); }, interval);
    if (!WATCH_KEEPALIVE) this._timer.unref();
  }
  _stats(a) { var s = new Stats(a || ZERO_STAT); return this._bigint ? bigStats(s) : s; }
  _poll() {
    var a = null;
    try { a = H.stat(this._path, true, false); } catch (_) { a = null; }
    var key = statKey(a);
    if (key === this._key) return;
    var prev = this._last;
    this._last = a; this._key = key;
    this.emit('change', this._stats(a), this._stats(prev));
  }
  stop() { if (this._timer) { G.clearInterval(this._timer); this._timer = null; G.setImmediate(this.emit.bind(this, 'stop')); } }
  ref() { this._refd = true; if (this._timer && WATCH_KEEPALIVE) this._timer.ref(); return this; }
  unref() { this._refd = false; if (this._timer) this._timer.unref(); return this; }
}
var statWatchers = new Map();
fs.StatWatcher = StatWatcher;
fs.watchFile = function (p, o, listener) {
  if (typeof o === 'function') { listener = o; o = {}; }
  o = o || {};
  if (typeof listener !== 'function') { var e = new TypeError('The "listener" argument must be of type function'); e.code = 'ERR_INVALID_ARG_TYPE'; throw e; }
  p = P(p);
  var w = statWatchers.get(p);
  if (!w) {
    w = new StatWatcher(p, o.interval > 0 ? +o.interval : 5007, !!o.bigint);
    if (o.persistent === false) w.unref();
    statWatchers.set(p, w);
  }
  w.on('change', listener);
  return w;
};
fs.unwatchFile = function (p, listener) {
  p = P(p);
  var w = statWatchers.get(p);
  if (!w) return;
  if (typeof listener === 'function') w.removeListener('change', listener); else w.removeAllListeners('change');
  if (w.listenerCount('change') === 0) { w.stop(); statWatchers.delete(p); }
};
fs.statfsSync = function () { return { type: 0, bsize: 4096, blocks: 1e6, bfree: 5e5, bavail: 5e5, files: 1e6, ffree: 5e5 }; };

// Async variants: run the sync op on a later macrotask.
var asyncNames = ['stat', 'lstat', 'fstat', 'readFile', 'writeFile', 'appendFile', 'readdir', 'mkdir', 'rmdir', 'rm', 'unlink', 'rename', 'realpath', 'readlink',
  'symlink', 'link', 'access', 'chmod', 'fchmod', 'chown', 'lchown', 'fchown', 'utimes', 'lutimes', 'futimes', 'truncate', 'ftruncate', 'fsync', 'fdatasync',
  'copyFile', 'cp', 'mkdtemp', 'open', 'close', 'opendir', 'statfs', 'writev'];
asyncNames.forEach(function (name) {
  var sync = fs[name + 'Sync'];
  fs[name] = function () {
    var args = Array.prototype.slice.call(arguments);
    var cb = typeof args[args.length - 1] === 'function' ? args.pop() : null;
    G.setImmediate(function () {
      var r, err = null;
      try { r = sync.apply(fs, args); } catch (e) { err = e; }
      if (cb) { if (name === 'exists') cb(!err && r); else cb(err, r); }
    });
  };
});
fs.realpath.native = fs.realpath;
fs.exists = function (p, cb) { G.setImmediate(function () { cb(fs.existsSync(p)); }); };
fs.read = function (fd, buf, off, len, pos, cb) {
  if (typeof buf === 'function') { cb = buf; buf = Buffer.alloc(16384); off = 0; len = buf.length; pos = null; }
  else if (typeof off === 'function') { cb = off; off = 0; len = buf.length; pos = null; }
  else if (off && typeof off === 'object') { var o = off; cb = len; off = o.offset || 0; len = o.length == null ? buf.length - off : o.length; pos = o.position; }
  G.setImmediate(function () { var n, e = null; try { n = fs.readSync(fd, buf, off, len, pos); } catch (x) { e = x; } cb(e, n, buf); });
};
fs.write = function (fd, d) {
  var args = Array.prototype.slice.call(arguments), cb = typeof args[args.length - 1] === 'function' ? args.pop() : null;
  G.setImmediate(function () { var n, e = null; try { n = fs.writeSync.apply(fs, args); } catch (x) { e = x; } if (cb) cb(e, n, d); });
};
// FileHandle for fs.promises.open
function FileHandle(fd) { this.fd = fd; }
FileHandle.prototype.read = function (buf, off, len, pos) {
  if (buf && !ArrayBuffer.isView(buf)) { var o = buf; buf = o.buffer || Buffer.alloc(16384); off = o.offset; len = o.length; pos = o.position; }
  buf = buf || Buffer.alloc(16384);
  var n = fs.readSync(this.fd, buf, off || 0, len == null ? buf.byteLength - (off || 0) : len, pos);
  return Promise.resolve({ bytesRead: n, buffer: buf });
};
FileHandle.prototype.write = function (d, off, len, pos) { var n = fs.writeSync(this.fd, d, off, len, pos); return Promise.resolve({ bytesWritten: n, buffer: d }); };
// As in node: from the current position, no truncation (an O_APPEND handle
// appends; just-bash's `>>` goes through here).
FileHandle.prototype.writeFile = function (d, o) { fs.writeSync(this.fd, dataOf(d, o)); return Promise.resolve(); };
FileHandle.prototype.appendFile = function (d, o) { fs.writeSync(this.fd, dataOf(d, o)); return Promise.resolve(); };
FileHandle.prototype.readFile = function (o) { return Promise.resolve(fs.readFileSync(this.fd, o)); };
FileHandle.prototype.stat = function (o) { return Promise.resolve(fs.fstatSync(this.fd, o)); };
FileHandle.prototype.truncate = function (len) { H.ftruncate(this.fd, len || 0); return Promise.resolve(); };
FileHandle.prototype.sync = FileHandle.prototype.datasync = function () { H.fsync(this.fd); return Promise.resolve(); };
FileHandle.prototype.chmod = function () { return Promise.resolve(); };
FileHandle.prototype.utimes = function () { return Promise.resolve(); };
FileHandle.prototype.close = function () { if (this.fd >= 0) { H.close(this.fd); this.fd = -1; } return Promise.resolve(); };
FileHandle.prototype[Symbol.asyncDispose] = function () { return this.close(); };
FileHandle.prototype.createReadStream = function (o) { return fs.createReadStream(null, Object.assign({}, o, { fd: this.fd })); };
FileHandle.prototype.createWriteStream = function (o) { return fs.createWriteStream(null, Object.assign({}, o, { fd: this.fd })); };
FileHandle.prototype.readLines = function () { return need('readline').createInterface({ input: this.createReadStream(), crlfDelay: Infinity }); };
FileHandle.prototype.readableWebStream = function () { return stream().Readable.toWeb(this.createReadStream()); };
var promises = {};
asyncNames.forEach(function (name) {
  var sync = fs[name + 'Sync'];
  promises[name] = function () {
    var args = arguments;
    return new Promise(function (resolve, reject) {
      G.setImmediate(function () { try { resolve(sync.apply(fs, args)); } catch (e) { reject(e); } });
    });
  };
});
promises.open = function (p, f, m) { return new Promise(function (resolve, reject) { G.setImmediate(function () { try { resolve(new FileHandle(fs.openSync(p, f, m))); } catch (e) { reject(e); } }); }); };
promises.readFile = function (p, o) {
  if (p instanceof FileHandle) return p.readFile(o);
  return new Promise(function (resolve, reject) { G.setImmediate(function () { try { resolve(fs.readFileSync(p, o)); } catch (e) { reject(e); } }); });
};
promises.writeFile = function (p, d, o) {
  if (p instanceof FileHandle) return p.writeFile(d, o);
  var go = function (data) { return new Promise(function (resolve, reject) { G.setImmediate(function () { try { resolve(fs.writeFileSync(p, data, o)); } catch (e) { reject(e); } }); }); };
  if (d && typeof d === 'object' && !ArrayBuffer.isView(d) && (d[Symbol.asyncIterator] || d[Symbol.iterator]) && typeof d !== 'string') {
    return (async function () { var parts = []; for await (var c of d) parts.push(typeof c === 'string' ? Buffer.from(c) : Buffer.from(c)); return go(Buffer.concat(parts)); })();
  }
  return go(d);
};
promises.opendir = function (p) { return Promise.resolve(fs.opendirSync(p)); };
promises.watch = function (p, o) {
  o = typeof o === 'string' ? { encoding: o } : (o || {});
  var signal = o.signal, queue = [], waiting = [], failed = null, done = false;
  function abortErr() { var e = new Error('The operation was aborted'); e.name = 'AbortError'; e.code = 'ABORT_ERR'; e.cause = signal && signal.reason; return e; }
  if (signal && signal.aborted) failed = abortErr();
  var w = failed ? null : fs.watch(p, { persistent: o.persistent, recursive: o.recursive, encoding: o.encoding });
  function settle() {
    while (waiting.length && (queue.length || failed || done)) {
      var x = waiting.shift();
      if (queue.length) x.resolve({ value: queue.shift(), done: false });
      else if (failed) { x.reject(failed); failed = null; done = true; }
      else x.resolve({ value: undefined, done: true });
    }
  }
  function stop() { if (w) { w.close(); w = null; } }
  if (w) {
    w.on('change', function (eventType, filename) { queue.push({ eventType: eventType, filename: filename }); settle(); });
    w.on('error', function (e) { failed = e; stop(); settle(); });
  }
  if (signal && w) signal.addEventListener('abort', function () { failed = abortErr(); stop(); settle(); }, { once: true });
  return {
    next: function () { return new Promise(function (resolve, reject) { waiting.push({ resolve: resolve, reject: reject }); settle(); }); },
    return: function () { done = true; stop(); settle(); return Promise.resolve({ value: undefined, done: true }); },
    throw: function (e) { done = true; stop(); return Promise.reject(e); },
    [Symbol.asyncIterator]: function () { return this; },
  };
};
promises.constants = C;
promises.FileHandle = FileHandle;
fs.promises = promises;
fs.FileHandle = FileHandle;

fs.createReadStream = function (p, o) {
  if (typeof o === 'string') o = { encoding: o };
  o = o || {};
  var Readable = stream().Readable;
  var fd = o.fd != null ? (typeof o.fd === 'object' ? o.fd.fd : o.fd) : null, pos = o.start != null ? o.start : -1, end = o.end != null ? o.end : Infinity;
  var path = p != null ? P(p) : null;
  var r = new Readable({
    highWaterMark: o.highWaterMark || 65536, encoding: o.encoding,
    construct: function (cb) { if (fd == null) { try { fd = fs.openSync(path, o.flags || 'r', o.mode); r.emit('open', fd); r.emit('ready'); } catch (e) { return cb(e); } } cb(); },
    read: function (n) {
      var size = Math.min(n || 65536, end === Infinity ? Infinity : end - (pos < 0 ? 0 : pos) + 1);
      if (size <= 0) { this.push(null); return; }
      var buf = Buffer.alloc(Math.min(size, 65536)), got;
      try { got = H.read(fd, buf, 0, buf.length, pos); } catch (e) { this.destroy(e); return; }
      if (got === 0) { this.push(null); return; }
      if (pos >= 0) pos += got;
      this.bytesRead = (this.bytesRead || 0) + got;
      this.push(buf.subarray(0, got));
    },
    destroy: function (e, cb) { if (fd != null && o.autoClose !== false && o.fd == null) { try { H.close(fd); } catch (_) {} } cb(e); },
  });
  r.path = path; r.bytesRead = 0;
  r.close = function (cb) { r.destroy(); if (cb) r.once('close', cb); };
  return r;
};
fs.createWriteStream = function (p, o) {
  if (typeof o === 'string') o = { encoding: o };
  o = o || {};
  var Writable = stream().Writable;
  var fd = o.fd != null ? (typeof o.fd === 'object' ? o.fd.fd : o.fd) : null, path = p != null ? P(p) : null;
  var w = new Writable({
    highWaterMark: o.highWaterMark || 16384, decodeStrings: true,
    construct: function (cb) { if (fd == null) { try { fd = fs.openSync(path, o.flags || 'w', o.mode); w.emit('open', fd); w.emit('ready'); } catch (e) { return cb(e); } } cb(); },
    write: function (chunk, enc, cb) { try { H.write(fd, chunk, -1); w.bytesWritten += chunk.length; cb(); } catch (e) { cb(e); } },
    final: function (cb) { cb(); },
    destroy: function (e, cb) { if (fd != null && o.autoClose !== false && o.fd == null) { try { H.close(fd); } catch (_) {} } cb(e); },
  });
  w.path = path; w.bytesWritten = 0;
  w.close = function (cb) { w.end(); if (cb) w.once('close', cb); };
  return w;
};
define('fs', function () { return fs; });
define('fs/promises', function () { return promises; });
define('constants', function () { return Object.assign({}, C, need('os').constants.signals, need('os').constants.errno); });

// ---------------------------------------------------------------- os
define('os', function () {
  var u = H.uname();
  var signals = { SIGHUP: 1, SIGINT: 2, SIGQUIT: 3, SIGILL: 4, SIGTRAP: 5, SIGABRT: 6, SIGBUS: 10, SIGFPE: 8, SIGKILL: 9, SIGUSR1: 30, SIGSEGV: 11, SIGUSR2: 31, SIGPIPE: 13, SIGALRM: 14, SIGTERM: 15, SIGCHLD: 20, SIGCONT: 19, SIGSTOP: 17, SIGTSTP: 18, SIGTTIN: 21, SIGTTOU: 22, SIGWINCH: 28 };
  var errno = { ENOENT: 2, EACCES: 13, EEXIST: 17, ENOTDIR: 20, EISDIR: 21, EINVAL: 22, EPERM: 1, EAGAIN: 35, EPIPE: 32, ENOTEMPTY: 66, ETIMEDOUT: 60, ECONNREFUSED: 61, ECONNRESET: 54 };
  return {
    EOL: '\n', devNull: '/dev/null',
    platform: function () { return proc.platform; },
    type: function () { return proc.platform === 'linux' ? 'Linux' : 'Darwin'; },
    release: function () { return u[2]; }, version: function () { return u[3]; }, machine: function () { return 'arm64'; },
    arch: function () { return 'arm64'; }, endianness: function () { return 'LE'; },
    homedir: function () { return env.HOME || '/'; },
    tmpdir: function () { var t = env.TMPDIR || '/tmp'; return t.length > 1 ? t.replace(/\/$/, '') : t; },
    hostname: function () { return u[1] || 'localhost'; },
    cpus: function () { var n = H.cpus(), out = []; for (var i = 0; i < n; i++) out.push({ model: 'Apple', speed: 0, times: { user: 0, nice: 0, sys: 0, idle: 0, irq: 0 } }); return out; },
    availableParallelism: function () { return H.cpus(); },
    totalmem: function () { return H.totalmem(); }, freemem: function () { return H.totalmem() / 2; },
    loadavg: function () { return [0, 0, 0]; }, uptime: function () { return H.uptime(); },
    userInfo: function () { return { uid: H.uid(), gid: H.gid(), username: env.USER || 'mobile', homedir: env.HOME || '/', shell: env.SHELL || '/bin/sh' }; },
    networkInterfaces: function () { return {}; },
    getPriority: function () { return 0; }, setPriority: function () {},
    constants: { signals: signals, errno: errno, priority: { PRIORITY_LOW: 19, PRIORITY_NORMAL: 0, PRIORITY_HIGH: -14 }, UV_UDP_REUSEADDR: 4, dlopen: {} },
  };
});

// ---------------------------------------------------------------- crypto
define('crypto', function () {
  function toBuf(d, enc) { return typeof d === 'string' ? Buffer.from(d, enc || 'utf8') : (ArrayBuffer.isView(d) ? d : Buffer.from(d)); }
  function Hash(alg, key) { this._alg = String(alg).toLowerCase().replace('-', ''); this._key = key; this._parts = []; }
  Hash.prototype.update = function (d, enc) { this._parts.push(Buffer.from(toBuf(d, enc))); return this; };
  Hash.prototype.digest = function (enc) {
    var data = Buffer.concat(this._parts);
    var out = Buffer.from(this._key != null ? H.hmac(this._alg, this._key, data) : H.digest(this._alg, data));
    return enc ? out.toString(enc) : out;
  };
  Hash.prototype.copy = function () { var h = new Hash(this._alg, this._key); h._parts = this._parts.slice(); return h; };
  // Allow use as a writable-ish stream (hash.write/end/read).
  Hash.prototype.write = function (d, enc) { this.update(d, enc); return true; };
  Hash.prototype.end = function (d, enc) { if (d) this.update(d, enc); this._result = this.digest(); };
  Hash.prototype.read = function () { return this._result; };
  Hash.prototype.on = function () { return this; };
  function randomBytes(n, cb) { var b = Buffer.from(H.randomBytes(n)); if (cb) { G.setImmediate(cb, null, b); return; } return b; }
  function randomFillSync(buf, off, size) { off = off || 0; size = size == null ? buf.byteLength - off : size; var r = new Uint8Array(H.randomBytes(size)); new Uint8Array(buf.buffer || buf, (buf.byteOffset || 0) + off, size).set(r); return buf; }
  var c = {
    createHash: function (a) { return new Hash(a); },
    createHmac: function (a, key, o) { return new Hash(a, key && key._k && key._k.secret ? key._k.secret : toBuf(key, o && o.encoding)); },
    hash: function (a, d, enc) { return new Hash(a).update(d).digest(enc || 'hex'); },
    randomBytes: randomBytes, pseudoRandomBytes: randomBytes,
    randomFillSync: randomFillSync,
    randomFill: function (buf, off, size, cb) { if (typeof off === 'function') { cb = off; off = 0; size = undefined; } else if (typeof size === 'function') { cb = size; size = undefined; } randomFillSync(buf, off, size); G.setImmediate(cb, null, buf); },
    randomUUID: function () { return G.crypto.randomUUID(); },
    randomInt: function (min, max, cb) { if (max === undefined || typeof max === 'function') { cb = max; max = min; min = 0; } var r = new Uint32Array(H.randomBytes(4))[0]; var v = min + (r % (max - min)); if (cb) { G.setImmediate(cb, null, v); return; } return v; },
    getRandomValues: function (a) { return G.crypto.getRandomValues(a); },
    timingSafeEqual: function (a, b) { if (a.byteLength !== b.byteLength) { var e = new RangeError('Input buffers must have the same byte length'); e.code = 'ERR_CRYPTO_TIMING_SAFE_EQUAL_LENGTH'; throw e; } var x = 0; for (var i = 0; i < a.length; i++) x |= a[i] ^ b[i]; return x === 0; },
    getHashes: function () { return ['md5', 'sha1', 'sha256', 'sha384', 'sha512']; },
    getCurves: function () { return ['prime256v1', 'secp384r1', 'secp521r1']; },
    webcrypto: G.crypto, subtle: G.crypto.subtle,
    constants: {},
  };
  ['scrypt', 'scryptSync', 'createECDH', 'createDiffieHellman', 'createDiffieHellmanGroup', 'getDiffieHellman', 'diffieHellman', 'privateEncrypt', 'publicDecrypt'].forEach(function (k) {
    c[k] = function () { var e = new Error('crypto.' + k + ' is not supported by the Berrry iOS host'); e.code = 'ERR_FEATURE_UNAVAILABLE_ON_PLATFORM'; throw e; };
  });
  // Ciphers, keys, sign/verify, KDFs, X509Certificate and WebCrypto subtle.
  return G.__hostLoadFile('js/crypto.js')(c);
});
// WebCrypto beyond digest lives in js/crypto.js; load it on first use.
(function () {
  var subtle = G.crypto.subtle;
  ['importKey', 'exportKey', 'generateKey', 'sign', 'verify', 'encrypt', 'decrypt', 'deriveBits', 'deriveKey', 'wrapKey', 'unwrapKey'].forEach(function (k) {
    subtle[k] = function () { need('crypto'); return subtle[k].apply(subtle, arguments); };
  });
  Object.defineProperty(G, 'CryptoKey', { configurable: true, enumerable: false,
    get: function () { need('crypto'); var v = Object.getOwnPropertyDescriptor(G, 'CryptoKey'); return v && 'value' in v ? v.value : undefined; },
    set: function (v) { Object.defineProperty(G, 'CryptoKey', { configurable: true, writable: true, enumerable: false, value: v }); } });
})();

// ---------------------------------------------------------------- child_process
define('child_process', function () {
  var seq = 0;
  function sysErr(errno, syscall, path, spawnargs) {
    var names = { 2: 'ENOENT', 13: 'EACCES', 78: 'ENOSYS', 45: 'ENOTSUP', 7: 'E2BIG', 22: 'EINVAL', 60: 'ETIMEDOUT' };
    var code = names[errno] || ('E' + errno);
    var e = new Error(syscall + ' ' + path + ' ' + code);
    e.errno = -errno; e.code = code; e.syscall = syscall; e.path = path; e.spawnargs = spawnargs;
    return e;
  }
  function normalize(file, args, opts) {
    if (!Array.isArray(args)) { opts = args; args = []; }
    opts = Object.assign({}, opts);
    var argv;
    if (opts.shell) {
      // There is no /bin on iOS: run the registered `sh` command by name.
      // A host with real processes runs node's /bin/sh.
      var sh = H.processes ? (typeof opts.shell === 'string' ? opts.shell : '/bin/sh')
        : (typeof opts.shell === 'string' ? opts.shell : 'sh').replace(/^\/(usr\/)?bin\//, '');
      argv = [sh, '-c', [file].concat(args).join(' ')];
    } else argv = [file].concat(args.map(String));
    // A Bun standalone binary re-runs itself as a bundled tool by spawning
    // process.execPath with argv0 set (Claude Code's embedded ripgrep:
    // execPath + argv0 'rg'). Here execPath is cli.js, so run the tool itself.
    if (opts.argv0 && !opts.shell && file === proc.execPath) argv[0] = String(opts.argv0);
    var e = opts.env || env;
    var envList = Object.keys(e).filter(function (k) { return e[k] !== undefined; }).map(function (k) { return k + '=' + e[k]; });
    var cwd = opts.cwd ? P(opts.cwd) : H.cwd();
    if (env.CLAUDE_HOST_TRACE) H.write(2, '[trace] spawn ' + JSON.stringify(argv).slice(0, 160) + ' stdio=' + JSON.stringify([].concat(opts && opts.stdio).map(function (o) { return o && typeof o === 'object' ? (typeof o.fd === 'number' ? 'fd' + o.fd : 'stream') : o; })) + '\n', -1);
    return { argv: argv, env: envList, cwd: cwd, opts: opts };
  }
  class ChildProcess extends EventEmitter {
    constructor() { super(); this.pid = undefined; this.exitCode = null; this.signalCode = null; this.killed = false; this.connected = false; this.stdio = [null, null, null]; this.spawnfile = ''; this.spawnargs = []; }
    kill(sig) { if (this._id && this.exitCode === null) { H.childKill(this._id); this.killed = true; this._killSig = sig || 'SIGTERM'; return true; } return false; }
    ref() { return this; } unref() { return this; }
    disconnect() {} send() { return false; }
    [Symbol.dispose]() { this.kill(); }
  }
  // bash/sh run in-process on just-bash (tools/just-bash/jb-shell.js) when
  // the host bundles it: there is no real shell on iOS. Its host commands
  // come back through spawn() and so reach H.spawn.
  // stdout/stderr given as a file descriptor (or a stream that has one), as
  // Claude Code does for a Bash command's output file: the child's output goes
  // there. Like a real child, it keeps its own copy: the caller closes its fd
  // right after spawn().
  function toStdioFd(readable, option) {
    var fd = typeof option === 'number' ? option : option && typeof option.fd === 'number' ? option.fd : null;
    if (fd === null) return;
    var own = H.dup ? H.dup(fd) : fd;
    readable.on('data', function (d) {
      try { fs.writeSync(own, d); }
      catch (e) { if (env.CLAUDE_HOST_TRACE) H.write(2, '[trace] stdio fd ' + fd + ': ' + e.message + '\n', -1); }
    });
    if (own !== fd) readable.on('end', function () { try { H.close(own); } catch (e) {} });
  }
  var jbShell;
  function inProcessShell(argv0) {
    if (!/^(ba)?sh$/.test(String(argv0).replace(/.*\//, '')) || env.BERRRY_JB_SHELL === '0') return null;
    // Real processes (engine/claude_host proc_posix.c): the real shell,
    // unless BERRRY_JB_SHELL=1 asks for just-bash anyway.
    if (H.processes && env.BERRRY_JB_SHELL !== '1') return null;
    if (jbShell === undefined) {
      var dir = H.hostDirectory + '/just-bash';
      // Host extras (jb-shell.js): <hostDirectory>/bin/<name>.js command
      // modules (plus $BERRRY_JB_COMMANDS dirs), and just-bash's curl on this
      // fetch with BERRRY_JB_CURL=1. Neither is there on iOS today.
      var extra = {}, dirs = [H.hostDirectory + '/bin'].concat((env.BERRRY_JB_COMMANDS || '').split(':'));
      dirs = dirs.filter(function (d) { try { return d && !!H.stat(d, true, false); } catch (e) { return false; } });
      if (dirs.length) extra.commandDirs = dirs;
      if (env.BERRRY_JB_CURL === '1' && typeof G.fetch === 'function') extra.fetch = G.fetch;
      try { jbShell = H.stat(dir + '/jb.cjs', true, false) ? require(dir + '/jb-shell.js')(require(dir + '/jb.cjs'), extra) : null; }
      catch (e) { H.write(2, 'claude-host: just-bash failed to load: ' + (e && e.stack || e) + '\n', -1); jbShell = null; }
    }
    return jbShell;
  }
  function spawnShell(shell, n) {
    var cp = new ChildProcess();
    cp.spawnfile = n.argv[0]; cp.spawnargs = n.argv;
    cp._id = ++seq; cp.pid = 10000 + cp._id;
    var Readable = stream().Readable, Writable = stream().Writable;
    var stdioOpt = n.opts.stdio;
    if (typeof stdioOpt === 'string') stdioOpt = [stdioOpt, stdioOpt, stdioOpt];
    stdioOpt = stdioOpt || ['pipe', 'pipe', 'pipe'];
    var stdout = new Readable({ read: function () {} });
    var stderr = new Readable({ read: function () {} });
    var input = [], inputEnded = null;
    var inputDone = new Promise(function (resolve) { inputEnded = resolve; });
    var stdin = new Writable({
      write: function (chunk, enc, cb) { input.push(Buffer.from(chunk)); cb(); },
      final: function (cb) { inputEnded(); cb(); },
    });
    stdin.on('error', function () {});
    var controller = new AbortController();
    cp.kill = function (sig) {
      if (cp.exitCode !== null || cp.signalCode !== null || controller.signal.aborted) return false;
      cp.killed = true; cp._killSig = sig || 'SIGTERM';
      shell.killChildren(cp._killSig); controller.abort();
      return true;
    };
    cp.stdin = stdioOpt[0] === 'pipe' || stdioOpt[0] === undefined ? stdin : null;
    cp.stdout = stdioOpt[1] === 'pipe' || stdioOpt[1] === undefined ? stdout : null;
    cp.stderr = stdioOpt[2] === 'pipe' || stdioOpt[2] === undefined ? stderr : null;
    cp.stdio = [cp.stdin, cp.stdout, cp.stderr];
    if (stdioOpt[1] === 'inherit') stdout.on('data', function (d) { proc.stdout.write(d); });
    if (stdioOpt[2] === 'inherit') stderr.on('data', function (d) { proc.stderr.write(d); });
    toStdioFd(stdout, stdioOpt[1]); toStdioFd(stderr, stdioOpt[2]);
    if (!cp.stdout) stdout.resume();
    if (!cp.stderr) stderr.resume();
    if (n.opts.signal) n.opts.signal.addEventListener('abort', function () { cp.kill(); }, { once: true });
    var timer = n.opts.timeout > 0 ? G.setTimeout(function () { cp.kill(n.opts.killSignal); }, n.opts.timeout) : null;
    var e = n.opts.env || env, shellEnv = {};
    Object.keys(e).forEach(function (k) { if (e[k] !== undefined) shellEnv[k] = String(e[k]); });
    var args = n.argv.slice(1);
    // Only a shell that reads its script from stdin waits for stdin's end;
    // with -c (Claude Code's case) commands see an empty stdin.
    var parsed = shell.parseArgs(args), needsInput = parsed.script === null && parsed.file === null && !parsed.version;
    if (!cp.stdin) inputEnded();
    var log = env.CLAUDE_HOST_TRACE ? function (line) { H.write(2, '[jb] ' + line.slice(0, 600) + '\n', -1); } : undefined;
    G.setImmediate(function () { cp.emit('spawn'); });
    (needsInput ? inputDone : Promise.resolve()).then(function () {
      return shell.run(args, {
        cwd: n.cwd, env: shellEnv, signal: controller.signal, log: log,
        stdin: needsInput ? Buffer.concat(input).toString('utf8') : undefined,
        onOutput: { write: function (s, data, kind) { (s === 'stdout' ? stdout : stderr).push(Buffer.from(data, kind === 'bytes' ? 'latin1' : 'utf8')); } },
      });
    }).then(function (r) {
      if (r.stdout.length) stdout.push(r.stdout);
      if (r.stderr) stderr.push(Buffer.from(r.stderr));
      return r.exitCode;
    }, function (err) {
      stderr.push(Buffer.from('bash: ' + (err && err.message || err) + '\n'));
      return 2;
    }).then(function (code) {
      if (timer) G.clearTimeout(timer);
      var sig = cp.killed ? cp._killSig : null;
      cp.exitCode = sig ? null : code; cp.signalCode = sig;
      stdout.push(null); stderr.push(null);
      cp.emit('exit', cp.exitCode, sig);
      G.setImmediate(function () { cp.emit('close', cp.exitCode, sig); });
    });
    return cp;
  }
  // Signal option -> name ("SIGTERM"); numbers are os.constants.signals'.
  function sigName(sig) {
    if (sig === undefined || sig === null) return 'SIGTERM';
    if (typeof sig === 'number') {
      var nums = need('os').constants.signals;
      return Object.keys(nums).find(function (k) { return nums[k] === sig; }) || String(sig);
    }
    return String(sig);
  }
  // stdio option -> per-fd 'pipe' | 'ignore' | 'inherit' | an fd of ours.
  function stdioSpec(o) {
    if (typeof o === 'string') o = [o, o, o];
    o = Array.isArray(o) ? o.slice() : [];
    while (o.length < 3) o.push(undefined);
    return o.map(function (x, i) {
      if (x === undefined || x === null) return i < 3 ? 'pipe' : 'ignore';
      if (x === 'ignore' || x === 'inherit') return x;
      if (typeof x === 'number') return x;
      if (x && typeof x === 'object' && typeof x.fd === 'number') return x.fd;
      if (x === 'ipc') return 'ignore'; // no IPC channel
      return 'pipe';                     // 'pipe', 'overlapped', a stream without an fd
    });
  }
  // A real child (H.processes: engine/claude_host proc_posix.c). The host
  // sets up its stdio, so an fd or 'inherit' reaches the child itself and
  // only pipes become streams; 'exit' comes when it ends, 'close' once its
  // output pipes are drained as well (node's order).
  function spawnNative(n) {
    var cp = new ChildProcess();
    cp.spawnfile = n.argv[0]; cp.spawnargs = n.argv;
    var spec = stdioSpec(n.opts.stdio), raw = n.opts.stdio;
    if (typeof raw === 'string') raw = [raw, raw, raw];
    raw = Array.isArray(raw) ? raw : [];
    var id = ++seq;
    cp._id = id;
    var S = stream(), open = 0, exited = false, closed = false, code = null, sig = null;
    function pipeStream(i) {
      if (i === 0) return new S.Writable({
        write: function (chunk, enc, cb) { var r = H.childWrite(id, chunk, 0); cb(r ? sysErr(r, 'write', '') : null); },
        final: function (cb) { H.childCloseStdin(id, 0); cb(); },
      });
      if (i < 3) return new S.Readable({ read: function () {} });
      return new S.Duplex({
        read: function () {},
        write: function (chunk, enc, cb) { var r = H.childWrite(id, chunk, i); cb(r ? sysErr(r, 'write', '') : null); },
        final: function (cb) { H.childCloseStdin(id, i); cb(); },
      });
    }
    var stdio = spec.map(function (m, i) {
      if (m !== 'pipe') return null;
      if (i > 0) open++;
      var s = pipeStream(i);
      s.on('error', function () {});
      return s;
    });
    function maybeClose() {
      if (closed || !exited || open > 0) return;
      closed = true;
      delete G.__hostHandlers.child[id];
      G.setImmediate(function () { cp.emit('close', code, sig); });
    }
    G.__hostHandlers.child[id] = function (kind, a, b) {
      var i = kind === 'stdout' ? 1 : kind === 'stderr' ? 2 : kind === 'fd' ? a : -1;
      if (i >= 0) {
        var data = kind === 'fd' ? b : a, s = stdio[i];
        if (data == null) { if (s) s.push(null); open--; maybeClose(); }
        else if (s) s.push(Buffer.from(data));
      } else if (kind === 'exit') {
        exited = true; code = a; sig = b || null;
        cp.exitCode = code; cp.signalCode = sig;
        cp.emit('exit', code, sig);
        maybeClose();
      }
    };
    var r = H.spawn(id, n.argv, n.cwd, n.env, spec, !!n.opts.detached);
    if (r[0]) {
      delete G.__hostHandlers.child[id];
      var err = sysErr(r[0], 'spawn ' + n.argv[0], n.argv[0], n.argv.slice(1));
      cp._id = 0;
      G.setImmediate(function () {
        cp.emit('error', err); cp.emit('close', -2, null);
        stdio.forEach(function (s, i) { if (s && i > 0) s.push(null); });
      });
    } else {
      cp.pid = r[1];
      cp.kill = function (s) {
        if (cp.exitCode !== null || cp.signalCode !== null) return false;
        if (H.childKill(id, sigName(s))) return false;
        cp.killed = true;
        return true;
      };
      cp.ref = function () { H.childRef(id, 1); return cp; };
      cp.unref = function () { H.childRef(id, 0); return cp; };
      // a stream without an fd as stdio: connect it to the pipe
      raw.forEach(function (x, i) {
        if (!x || typeof x !== 'object' || typeof x.fd === 'number' || !stdio[i]) return;
        if (i === 0 && typeof x.pipe === 'function') x.pipe(stdio[0]);
        else if (i > 0 && typeof x.write === 'function') stdio[i].pipe(x);
      });
      if (n.opts.signal) n.opts.signal.addEventListener('abort', function () { cp.kill(n.opts.killSignal); }, { once: true });
      if (n.opts.timeout > 0) { var t = G.setTimeout(function () { cp.kill(n.opts.killSignal); }, n.opts.timeout); cp.once('exit', function () { G.clearTimeout(t); }); }
      G.setImmediate(function () { cp.emit('spawn'); });
    }
    cp.stdio = stdio;
    cp.stdin = stdio[0]; cp.stdout = stdio[1]; cp.stderr = stdio[2];
    return cp;
  }
  function spawn(file, args, opts) {
    var n = normalize(file, args, opts);
    var shell = inProcessShell(n.argv[0]);
    if (shell) return spawnShell(shell, n);
    if (H.processes) return spawnNative(n);
    var cp = new ChildProcess();
    cp.spawnfile = n.argv[0]; cp.spawnargs = n.argv;
    var Readable = stream().Readable, Writable = stream().Writable;
    var stdioOpt = n.opts.stdio;
    if (typeof stdioOpt === 'string') stdioOpt = [stdioOpt, stdioOpt, stdioOpt];
    stdioOpt = stdioOpt || ['pipe', 'pipe', 'pipe'];
    var id = ++seq;
    cp._id = id;
    var outClosed = false, errClosed = false, exited = false, exitStatus = 0;
    var stdout = new Readable({ read: function () {} });
    var stderr = new Readable({ read: function () {} });
    var stdin = new Writable({
      write: function (chunk, enc, cb) { var r = H.childWrite(id, chunk); cb(r ? sysErr(r, 'write', '') : null); },
      final: function (cb) { H.childCloseStdin(id); cb(); },
    });
    stdin.on('error', function () {});
    function maybeClose() {
      if (outClosed && errClosed && exited) {
        var sig = cp.killed ? cp._killSig : null;
        cp.exitCode = sig ? null : exitStatus; cp.signalCode = sig;
        cp.emit('exit', cp.exitCode, sig);
        G.setImmediate(function () { cp.emit('close', cp.exitCode, sig); });
      }
    }
    G.__hostHandlers.child[id] = function (kind, a) {
      if (kind === 'stdout' || kind === 'stderr') {
        var s = kind === 'stdout' ? stdout : stderr;
        if (a == null) { s.push(null); if (kind === 'stdout') outClosed = true; else errClosed = true; maybeClose(); }
        else s.push(Buffer.from(a));
      } else if (kind === 'exit') {
        exited = true; exitStatus = a; delete G.__hostHandlers.child[id];
        if (exitStatus > 128 && cp.killed) exitStatus = null;
        maybeClose();
      }
    };
    var r = H.spawn(id, n.argv, n.cwd, n.env);
    if (r) {
      delete G.__hostHandlers.child[id];
      var err = sysErr(r, 'spawn ' + n.argv[0], n.argv[0], n.argv.slice(1));
      cp._id = 0;
      G.setImmediate(function () { cp.emit('error', err); cp.emit('close', -2, null); stdout.push(null); stderr.push(null); });
      cp.stdin = stdin; cp.stdout = stdout; cp.stderr = stderr; cp.stdio = [stdin, stdout, stderr];
      return cp;
    }
    cp.pid = 10000 + id;
    // 'inherit' → forward to our stdout/stderr.
    if (stdioOpt[1] === 'inherit') stdout.on('data', function (d) { proc.stdout.write(d); });
    if (stdioOpt[2] === 'inherit') stderr.on('data', function (d) { proc.stderr.write(d); });
    toStdioFd(stdout, stdioOpt[1]); toStdioFd(stderr, stdioOpt[2]);
    if (stdioOpt[0] === 'ignore' || stdioOpt[0] === 'inherit') H.childCloseStdin(id);
    cp.stdin = stdioOpt[0] === 'pipe' || stdioOpt[0] === undefined ? stdin : null;
    cp.stdout = stdioOpt[1] === 'pipe' || stdioOpt[1] === undefined ? stdout : null;
    cp.stderr = stdioOpt[2] === 'pipe' || stdioOpt[2] === undefined ? stderr : null;
    if (!cp.stdout) stdout.resume();
    if (!cp.stderr) stderr.resume();
    cp.stdio = [cp.stdin, cp.stdout, cp.stderr];
    if (n.opts.signal) n.opts.signal.addEventListener('abort', function () { cp.kill(); }, { once: true });
    if (n.opts.timeout > 0) { var t = G.setTimeout(function () { cp.kill(n.opts.killSignal); }, n.opts.timeout); cp.once('exit', function () { G.clearTimeout(t); }); }
    G.setImmediate(function () { cp.emit('spawn'); });
    return cp;
  }
  function execFile(file, args, opts, cb) {
    if (typeof args === 'function') { cb = args; args = []; opts = {}; }
    else if (!Array.isArray(args)) { cb = opts; opts = args; args = []; }
    if (typeof opts === 'function') { cb = opts; opts = {}; }
    opts = opts || {};
    var cp = spawn(file, args, opts);
    var out = [], err = [], enc = opts.encoding === undefined ? 'utf8' : opts.encoding;
    if (cp.stdout) cp.stdout.on('data', function (d) { out.push(d); });
    if (cp.stderr) cp.stderr.on('data', function (d) { err.push(d); });
    if (opts.input != null && cp.stdin) cp.stdin.end(opts.input);
    var done = false;
    function finish(e, code, sig) {
      if (done) return; done = true;
      var so = Buffer.concat(out), se = Buffer.concat(err);
      if (enc && enc !== 'buffer') { so = so.toString(enc); se = se.toString(enc); }
      if (!e && (code !== 0 || sig)) { e = new Error('Command failed: ' + [file].concat(args).join(' ') + '\n' + se); e.code = code; e.killed = cp.killed; e.signal = sig; e.cmd = [file].concat(args).join(' '); }
      if (e) { e.stdout = so; e.stderr = se; }
      if (cb) cb(e || null, so, se);
    }
    cp.on('error', function (e) { finish(e, null, null); });
    cp.on('close', function (code, sig) { finish(null, code, sig); });
    return cp;
  }
  execFile[util.promisify.custom] = function (file, args, opts) {
    var cp;
    var p = new Promise(function (resolve, reject) { cp = execFile(file, args, opts, function (e, so, se) { if (e) reject(e); else resolve({ stdout: so, stderr: se }); }); });
    p.child = cp; return p;
  };
  function exec(cmd, opts, cb) { if (typeof opts === 'function') { cb = opts; opts = {}; } return execFile(cmd, [], Object.assign({ shell: true }, opts), cb); }
  exec[util.promisify.custom] = function (cmd, opts) { return execFile[util.promisify.custom](cmd, [], Object.assign({ shell: true }, opts)); };
  // node's result: status null and signal set when it was killed; ETIMEDOUT
  // past the timeout, ENOBUFS past maxBuffer (default 1 MiB, as node).
  function spawnSyncNative(n, input) {
    var mb = n.opts.maxBuffer == null ? 1024 * 1024 : n.opts.maxBuffer;
    var r = H.spawnSync(n.argv, n.cwd, n.env, input, n.opts.timeout || 0,
                        { stdio: stdioSpec(n.opts.stdio), killSignal: sigName(n.opts.killSignal), maxBuffer: isFinite(mb) ? mb : 0, detached: !!n.opts.detached });
    var enc = n.opts.encoding, text = enc && enc !== 'buffer';
    if (typeof r === 'number') {
      var e = sysErr(r, 'spawnSync ' + n.argv[0], n.argv[0], n.argv.slice(1));
      return { pid: 0, output: null, stdout: null, stderr: null, status: null, signal: null, error: e };
    }
    var so = Buffer.from(r[1]), se = Buffer.from(r[2]);
    if (text) { so = so.toString(enc); se = se.toString(enc); }
    var res = { pid: r[5], output: [null, so, se], stdout: so, stderr: se, status: r[0], signal: r[4] };
    if (r[3] === 'timeout') res.error = sysErr(60, 'spawnSync ' + n.argv[0], n.argv[0], n.argv.slice(1));
    else if (r[3] === 'maxbuffer') { res.error = new Error('spawnSync ' + n.argv[0] + ' ENOBUFS'); res.error.code = 'ENOBUFS'; res.error.errno = -55; res.error.syscall = 'spawnSync ' + n.argv[0]; res.error.path = n.argv[0]; res.error.spawnargs = n.argv.slice(1); }
    if (env.CLAUDE_HOST_TRACE) H.write(2, '[trace] spawnSync ' + JSON.stringify(n.argv).slice(0, 120) + ' -> ' + r[0] + (r[4] ? ' ' + r[4] : '') + (r[3] ? ' ' + r[3] : '') + '\n', -1);
    return res;
  }
  function spawnSync(file, args, opts) {
    var n = normalize(file, args, opts);
    var input = n.opts.input != null ? (typeof n.opts.input === 'string' ? n.opts.input : n.opts.input) : null;
    if (H.processes && !inProcessShell(n.argv[0])) return spawnSyncNative(n, input);
    var r = H.spawnSync(n.argv, n.cwd, n.env, input, n.opts.timeout || 0);
    var enc = n.opts.encoding;
    if (typeof r === 'number') {
      var e = sysErr(r, 'spawnSync ' + n.argv[0], n.argv[0], n.argv.slice(1));
      return { pid: 0, output: [null, null, null], stdout: enc && enc !== 'buffer' ? '' : Buffer.alloc(0), stderr: enc && enc !== 'buffer' ? '' : Buffer.alloc(0), status: null, signal: null, error: e };
    }
    var so = Buffer.from(r[1]), se = Buffer.from(r[2]);
    if (enc && enc !== 'buffer') { so = so.toString(enc); se = se.toString(enc); }
    // Past its timeout: node's shape (killed, ETIMEDOUT). "abandoned" = the
    // command did not even stop when cancelled; it is reaped later.
    if (r[3] === 'timeout' || r[3] === 'abandoned') {
      if (env.CLAUDE_HOST_TRACE) H.write(2, '[trace] spawnSync ' + r[3] + ' ' + JSON.stringify(n.argv).slice(0, 120) + '\n', -1);
      var te = sysErr(60, 'spawnSync ' + n.argv[0], n.argv[0], n.argv.slice(1));
      return { pid: 0, output: [null, so, se], stdout: so, stderr: se, status: null, signal: 'SIGTERM', error: te };
    }
    return { pid: 0, output: [null, so, se], stdout: so, stderr: se, status: r[0], signal: null };
  }
  function execFileSync(file, args, opts) {
    if (!Array.isArray(args)) { opts = args; args = []; }
    var r = spawnSync(file, args, opts);
    if (r.error) throw r.error;
    if (r.status !== 0) { var e = new Error('Command failed: ' + [file].concat(args).join(' ') + '\n' + r.stderr); e.status = r.status; e.stdout = r.stdout; e.stderr = r.stderr; throw e; }
    return r.stdout;
  }
  function execSync(cmd, opts) { return execFileSync(cmd, [], Object.assign({ shell: true }, opts)); }
  return { spawn: spawn, exec: exec, execFile: execFile, spawnSync: spawnSync, execSync: execSync, execFileSync: execFileSync, ChildProcess: ChildProcess,
           fork: function () { throw new Error('child_process.fork is not supported by the Berrry iOS host'); } };
});

// ---------------------------------------------------------------- tty
define('tty', function () {
  return {
    isatty: function (fd) { return H.isatty(fd); },
    ReadStream: class ReadStream extends stream().Readable { constructor(fd) { super(); if (fd === 0 || fd == null) return proc.stdin; this.isTTY = true; } setRawMode() { return this; } },
    WriteStream: class WriteStream extends stream().Writable { constructor(fd) { super(); return makeWritable(fd); } },
  };
});

// ---------------------------------------------------------------- url / querystring
define('querystring', function () {
  function esc(s) { return encodeURIComponent(s); }
  function unesc(s) { try { return decodeURIComponent(String(s).replace(/\+/g, ' ')); } catch (_) { return s; } }
  return {
    escape: esc, unescape: unesc,
    stringify: function (o, sep, eq) { sep = sep || '&'; eq = eq || '='; return Object.keys(o || {}).map(function (k) { var v = o[k]; return Array.isArray(v) ? v.map(function (x) { return esc(k) + eq + esc(x); }).join(sep) : esc(k) + eq + esc(v == null ? '' : v); }).join(sep); },
    parse: function (s, sep, eq) { sep = sep || '&'; eq = eq || '='; var o = {}; String(s || '').split(sep).forEach(function (p) { if (!p) return; var i = p.indexOf(eq); var k = unesc(i >= 0 ? p.slice(0, i) : p), v = i >= 0 ? unesc(p.slice(i + 1)) : ''; if (k in o) o[k] = [].concat(o[k], v); else o[k] = v; }); return o; },
    encode: null, decode: null,
  };
});
define('url', function () {
  function fileURLToPath(u) {
    if (typeof u === 'string') u = new URL(u);
    if (u.protocol !== 'file:') { var e = new TypeError('The URL must be of scheme file'); e.code = 'ERR_INVALID_URL_SCHEME'; throw e; }
    return decodeURIComponent(u.pathname);
  }
  function pathToFileURL(p) { var abs = posix.resolve(p); if (p.slice(-1) === '/' && abs !== '/') abs += '/'; return new URL('file://' + encodeURI(abs).replace(/\?/g, '%3F').replace(/#/g, '%23')); }
  function parse(s, parseQuery) {
    var o = { protocol: null, slashes: null, auth: null, host: null, port: null, hostname: null, hash: null, search: null, query: null, pathname: null, path: null, href: s };
    try {
      var u = new URL(s);
      o.protocol = u.protocol; o.slashes = /^[a-z][a-z0-9+.-]*:\/\//i.test(s); o.auth = u.username ? u.username + (u.password ? ':' + u.password : '') : null;
      o.host = u.host || null; o.port = u.port || null; o.hostname = u.hostname || null; o.hash = u.hash || null; o.search = u.search || null;
      o.query = parseQuery ? need('querystring').parse(u.search.slice(1)) : (u.search ? u.search.slice(1) : null);
      o.pathname = u.pathname || null; o.path = (u.pathname || '') + (u.search || ''); o.href = u.href;
    } catch (_) {
      var m = /^([^?#]*)(\?[^#]*)?(#.*)?$/.exec(s);
      o.pathname = m[1] || null; o.search = m[2] || null; o.hash = m[3] || null; o.path = (m[1] || '') + (m[2] || '');
      o.query = parseQuery ? need('querystring').parse((m[2] || '').slice(1)) : (m[2] ? m[2].slice(1) : null);
    }
    return o;
  }
  function format(o) {
    if (o instanceof URL) return o.href;
    if (typeof o === 'string') return o;
    var s = (o.protocol ? o.protocol + (o.slashes || /^(https?|ftp|file|wss?):?$/.test(o.protocol) ? '//' : '') : '') + (o.auth ? o.auth + '@' : '') + (o.host || ((o.hostname || '') + (o.port ? ':' + o.port : '')));
    s += o.pathname || '';
    if (o.search) s += o.search; else if (o.query && typeof o.query === 'object') { var q = need('querystring').stringify(o.query); if (q) s += '?' + q; }
    return s + (o.hash || '');
  }
  return { URL: URL, URLSearchParams: URLSearchParams, fileURLToPath: fileURLToPath, pathToFileURL: pathToFileURL, parse: parse, format: format,
           resolve: function (from, to) { return new URL(to, new URL(from, 'resolve://')).href.replace(/^resolve:\/\/\/?/, ''); },
           domainToASCII: function (d) { return String(d).toLowerCase(); }, domainToUnicode: function (d) { return String(d); },
           urlToHttpOptions: function (u) { return { protocol: u.protocol, hostname: u.hostname, hash: u.hash, search: u.search, pathname: u.pathname, path: u.pathname + u.search, href: u.href, port: u.port ? Number(u.port) : undefined }; } };
});

// ---------------------------------------------------------------- async_hooks
define('async_hooks', function () {
  // No engine async-context propagation: a store is visible to the
  // synchronous part of run() and to anything that runs while it is the
  // most recently entered store. Good enough for single-agent CLI flows.
  class AsyncLocalStorage {
    constructor() { this._store = undefined; this._enabled = true; }
    getStore() { return this._enabled ? this._store : undefined; }
    run(store, fn) {
      var prev = this._store; this._store = store;
      var args = Array.prototype.slice.call(arguments, 2);
      var r;
      try { r = fn.apply(undefined, args); } finally { if (!(r && typeof r.then === 'function')) this._store = prev; }
      if (r && typeof r.then === 'function') { var self = this; r.then(function () { if (self._store === store) self._store = prev; }, function () { if (self._store === store) self._store = prev; }); }
      return r;
    }
    exit(fn) { var prev = this._store; this._store = undefined; try { return fn.apply(undefined, Array.prototype.slice.call(arguments, 1)); } finally { this._store = prev; } }
    enterWith(store) { this._store = store; }
    disable() { this._enabled = false; this._store = undefined; }
    static bind(fn) { return fn; }
    static snapshot() { return function (fn) { return fn.apply(undefined, Array.prototype.slice.call(arguments, 1)); }; }
  }
  class AsyncResource {
    constructor(type) { this.type = type; }
    runInAsyncScope(fn, self) { return fn.apply(self, Array.prototype.slice.call(arguments, 2)); }
    bind(fn) { return fn; } static bind(fn) { return fn; }
    emitDestroy() { return this; } asyncId() { return 1; } triggerAsyncId() { return 0; }
  }
  return { AsyncLocalStorage: AsyncLocalStorage, AsyncResource: AsyncResource, createHook: function () { return { enable: function () { return this; }, disable: function () { return this; } }; },
           executionAsyncId: function () { return 1; }, triggerAsyncId: function () { return 0; }, executionAsyncResource: function () { return {}; } };
});

// ---------------------------------------------------------------- assert
define('assert', function () {
  class AssertionError extends Error { constructor(o) { super(o && o.message || 'Assertion failed'); this.name = 'AssertionError'; this.code = 'ERR_ASSERTION'; if (o) { this.actual = o.actual; this.expected = o.expected; this.operator = o.operator; } } }
  function fail(msg, actual, expected, op) { if (msg instanceof Error) throw msg; throw new AssertionError({ message: msg, actual: actual, expected: expected, operator: op }); }
  function ok(v, msg) { if (!v) fail(msg || 'The expression evaluated to a falsy value', v, true, '=='); }
  var a = ok;
  a.ok = ok; a.AssertionError = AssertionError; a.fail = function (m) { fail(m || 'Failed'); };
  a.equal = function (x, y, m) { if (x != y) fail(m || inspect(x) + ' == ' + inspect(y), x, y, '=='); };
  a.notEqual = function (x, y, m) { if (x == y) fail(m || inspect(x) + ' != ' + inspect(y), x, y, '!='); };
  a.strictEqual = function (x, y, m) { if (!Object.is(x, y)) fail(m || 'Expected values to be strictly equal:\n' + inspect(x) + ' !== ' + inspect(y), x, y, 'strictEqual'); };
  a.notStrictEqual = function (x, y, m) { if (Object.is(x, y)) fail(m || 'Expected values to be not strictly equal', x, y, 'notStrictEqual'); };
  a.deepEqual = a.deepStrictEqual = function (x, y, m) { if (!isDeepStrictEqual(x, y)) fail(m || 'Expected values to be deeply equal', x, y, 'deepStrictEqual'); };
  a.notDeepEqual = a.notDeepStrictEqual = function (x, y, m) { if (isDeepStrictEqual(x, y)) fail(m || 'Expected values not to be deeply equal', x, y, 'notDeepStrictEqual'); };
  a.throws = function (fn, exp, m) { try { fn(); } catch (e) { return; } fail(typeof exp === 'string' ? exp : m || 'Missing expected exception.'); };
  a.doesNotThrow = function (fn) { fn(); };
  a.rejects = async function (p) { try { await (typeof p === 'function' ? p() : p); } catch (e) { return; } fail('Missing expected rejection.'); };
  a.doesNotReject = async function (p) { await (typeof p === 'function' ? p() : p); };
  a.ifError = function (e) { if (e != null) throw e; };
  a.match = function (s, re, m) { if (!re.test(s)) fail(m || 'The input did not match ' + re); };
  a.doesNotMatch = function (s, re, m) { if (re.test(s)) fail(m || 'The input was expected to not match ' + re); };
  a.strict = a;
  return a;
});
define('assert/strict', function () { return need('assert'); });

// ---------------------------------------------------------------- vm / v8 / perf_hooks / misc
define('vm', function () {
  class Script { constructor(code, opts) { this._code = code; this._file = opts && opts.filename; } runInThisContext() { return (0, eval)(this._code); } runInContext() { return (0, eval)(this._code); } runInNewContext() { return (0, eval)(this._code); } createCachedData() { return Buffer.alloc(0); } }
  return { Script: Script, runInThisContext: function (c) { return (0, eval)(c); }, runInNewContext: function (c) { return (0, eval)(c); }, runInContext: function (c) { return (0, eval)(c); },
           createContext: function (o) { return o || {}; }, isContext: function () { return false; }, compileFunction: function (code, params) { return Function.apply(null, (params || []).concat(code)); },
           constants: { USE_MAIN_CONTEXT_DEFAULT_LOADER: Symbol('vm_dynamic_import_main_context_default'), DONT_CONTEXTIFY: Symbol('vm_context_no_contextify') } };
});
define('v8', function () {
  return { getHeapStatistics: function () { var r = H.rss(); return { total_heap_size: r, used_heap_size: r, heap_size_limit: 2147483648, total_available_size: 2147483648 - r, malloced_memory: 0, external_memory: 0, total_physical_size: r, number_of_native_contexts: 1, number_of_detached_contexts: 0 }; },
           getHeapSpaceStatistics: function () { return []; }, getHeapCodeStatistics: function () { return {}; }, setFlagsFromString: function () {},
           serialize: function (v) { return Buffer.from(JSON.stringify(v)); }, deserialize: function (b) { return JSON.parse(Buffer.from(b).toString()); },
           writeHeapSnapshot: function () { return ''; }, getHeapSnapshot: function () { return stream().Readable.from([]); }, cachedDataVersionTag: function () { return 0; },
           startupSnapshot: { isBuildingSnapshot: function () { return false; } } };
});
define('perf_hooks', function () {
  class PerformanceObserver { constructor(cb) { this.cb = cb; } observe() {} disconnect() {} static get supportedEntryTypes() { return ['mark', 'measure']; } }
  function histogram() { return { enable: function () { return true; }, disable: function () { return true; }, reset: function () {}, percentile: function () { return 0; }, min: 0, max: 0, mean: 0, stddev: 0, count: 0, exceeds: 0, percentiles: new Map(), record: function () {}, recordDelta: function () {} }; }
  return { performance: G.performance, PerformanceObserver: G.PerformanceObserver || PerformanceObserver, monitorEventLoopDelay: histogram, createHistogram: histogram, constants: {}, PerformanceEntry: G.PerformanceEntry || class {}, PerformanceMark: G.PerformanceMark || class {}, PerformanceMeasure: G.PerformanceMeasure, PerformanceObserverEntryList: G.PerformanceObserverEntryList, PerformanceResourceTiming: G.PerformanceResourceTiming };
});
define('worker_threads', function () {
  return { isMainThread: true, parentPort: null, workerData: null, threadId: 0, resourceLimits: {}, SHARE_ENV: Symbol('SHARE_ENV'),
           Worker: class Worker extends EventEmitter { constructor() { super(); var self = this; G.setImmediate(function () { self.emit('error', new Error('worker_threads.Worker is not supported by the Berrry iOS host')); }); } terminate() { return Promise.resolve(0); } postMessage() {} ref() {} unref() {} },
           MessageChannel: class MessageChannel { constructor() { this.port1 = new EventEmitter(); this.port2 = new EventEmitter(); } },
           MessagePort: EventEmitter, BroadcastChannel: class BroadcastChannel { postMessage() {} close() {} },
           markAsUntransferable: function () {}, receiveMessageOnPort: function () {}, getEnvironmentData: function () {}, setEnvironmentData: function () {} };
});
define('diagnostics_channel', function () {
  var channels = new Map();
  function channel(name) {
    if (channels.has(name)) return channels.get(name);
    var subs = [];
    var ch = { name: name, get hasSubscribers() { return subs.length > 0; }, subscribe: function (f) { subs.push(f); }, unsubscribe: function (f) { var i = subs.indexOf(f); if (i >= 0) subs.splice(i, 1); return i >= 0; },
               publish: function (m) { subs.forEach(function (f) { try { f(m, name); } catch (_) {} }); }, bindStore: function () {}, unbindStore: function () {}, runStores: function (d, fn, self) { return fn.apply(self, Array.prototype.slice.call(arguments, 3)); } };
    channels.set(name, ch); return ch;
  }
  function tracingChannel(n) { var t = { start: channel('tracing:' + n + ':start'), end: channel('tracing:' + n + ':end'), asyncStart: channel('tracing:' + n + ':asyncStart'), asyncEnd: channel('tracing:' + n + ':asyncEnd'), error: channel('tracing:' + n + ':error') };
    t.hasSubscribers = false; t.subscribe = function () {}; t.unsubscribe = function () {}; t.traceSync = function (fn, ctx, self) { return fn.apply(self, Array.prototype.slice.call(arguments, 3)); };
    t.tracePromise = function (fn, ctx, self) { return fn.apply(self, Array.prototype.slice.call(arguments, 3)); }; t.traceCallback = function (fn, pos, ctx, self) { return fn.apply(self, Array.prototype.slice.call(arguments, 4)); }; return t; }
  return { channel: channel, hasSubscribers: function (n) { return channels.has(n) && channels.get(n).hasSubscribers; }, subscribe: function (n, f) { channel(n).subscribe(f); }, unsubscribe: function (n, f) { return channel(n).unsubscribe(f); }, tracingChannel: tracingChannel, Channel: Object };
});

// ---------------------------------------------------------------- readline
define('readline', function () {
  function createInterface(input, output) {
    var o = input && input.input ? input : { input: input, output: output };
    var rl = new EventEmitter();
    rl.terminal = !!o.terminal; rl.line = ''; rl.closed = false; rl.input = o.input; rl.output = o.output;
    var buf = '';
    var dec = new TextDecoder();
    function onData(d) { buf += typeof d === 'string' ? d : dec.decode(d, { stream: true }); var i; while ((i = buf.search(/\r?\n|\r/)) >= 0) { var line = buf.slice(0, i); var m = buf.slice(i).match(/^\r?\n|^\r/)[0]; buf = buf.slice(i + m.length); rl.emit('line', line); if (queue.length) queue.shift().resolve({ value: line, done: false }); else lines.push(line); } }
    function onEnd() { if (buf) { rl.emit('line', buf); lines.push(buf); buf = ''; } rl.close(); }
    var lines = [], queue = [];
    if (o.input) { o.input.on('data', onData); o.input.on('end', onEnd); }
    rl.close = function () { if (rl.closed) return; rl.closed = true; if (o.input) { o.input.removeListener('data', onData); o.input.removeListener('end', onEnd); } rl.emit('close'); while (queue.length) queue.shift().resolve({ value: undefined, done: true }); };
    rl.pause = function () { if (o.input && o.input.pause) o.input.pause(); return rl; };
    rl.resume = function () { if (o.input && o.input.resume) o.input.resume(); return rl; };
    rl.write = function (d) { if (o.output) o.output.write(d); };
    rl.setPrompt = function (p) { rl._prompt = p; }; rl.getPrompt = function () { return rl._prompt || '> '; };
    rl.prompt = function () { if (o.output) o.output.write(rl.getPrompt()); };
    rl.question = function (q, opts, cb) { if (typeof opts === 'function') cb = opts; if (o.output) o.output.write(q); rl.once('line', function (l) { cb(l); }); };
    rl.getCursorPos = function () { return { rows: 0, cols: 0 }; };
    rl[Symbol.asyncIterator] = function () { return { next: function () { if (lines.length) return Promise.resolve({ value: lines.shift(), done: false }); if (rl.closed) return Promise.resolve({ value: undefined, done: true }); return new Promise(function (resolve) { queue.push({ resolve: resolve }); }); }, return: function () { rl.close(); return Promise.resolve({ done: true }); }, [Symbol.asyncIterator]: function () { return this; } }; };
    rl[Symbol.dispose] = rl.close;
    return rl;
  }
  var rlm = {
    createInterface: createInterface, Interface: EventEmitter,
    clearLine: function (s, dir, cb) { s.write(dir < 0 ? '\x1b[1K' : dir > 0 ? '\x1b[0K' : '\x1b[2K'); if (cb) cb(); return true; },
    clearScreenDown: function (s, cb) { s.write('\x1b[0J'); if (cb) cb(); return true; },
    cursorTo: function (s, x, y, cb) { if (typeof y === 'function') { cb = y; y = undefined; } s.write(y == null ? '\x1b[' + (x + 1) + 'G' : '\x1b[' + (y + 1) + ';' + (x + 1) + 'H'); if (cb) cb(); return true; },
    moveCursor: function (s, dx, dy, cb) { var o = ''; if (dx) o += '\x1b[' + Math.abs(dx) + (dx > 0 ? 'C' : 'D'); if (dy) o += '\x1b[' + Math.abs(dy) + (dy > 0 ? 'B' : 'A'); s.write(o); if (cb) cb(); return true; },
    emitKeypressEvents: function () {},
  };
  rlm.promises = { createInterface: function (o) { var rl = createInterface(o); var q = rl.question; rl.question = function (s) { return new Promise(function (r) { q.call(rl, s, r); }); }; return rl; } };
  return rlm;
});
define('readline/promises', function () { return need('readline').promises; });

// ---------------------------------------------------------------- zlib
define('zlib', function () {
  var KIND = { inflate: 0, deflate: 1, gunzip: 2, gzip: 3, inflateRaw: 4, deflateRaw: 5, unzip: 6, brotliDecompress: 7, brotliCompress: 8 };
  var z = { constants: { Z_NO_FLUSH: 0, Z_PARTIAL_FLUSH: 1, Z_SYNC_FLUSH: 2, Z_FULL_FLUSH: 3, Z_FINISH: 4, Z_OK: 0, Z_STREAM_END: 1, Z_BUF_ERROR: -5, Z_DATA_ERROR: -3, Z_DEFAULT_COMPRESSION: -1, Z_BEST_COMPRESSION: 9, Z_BEST_SPEED: 1,
    BROTLI_OPERATION_PROCESS: 0, BROTLI_OPERATION_FLUSH: 1, BROTLI_OPERATION_FINISH: 2, BROTLI_PARAM_QUALITY: 1, BROTLI_PARAM_SIZE_HINT: 5, BROTLI_DECODE: 2, BROTLI_ENCODE: 3, ZSTD_e_continue: 0, ZSTD_e_flush: 1, ZSTD_e_end: 2 } };
  Object.assign(z, z.constants);
  Object.keys(KIND).forEach(function (name) {
    var k = KIND[name];
    var sync = function (d) { return Buffer.from(H.zlib(k, typeof d === 'string' ? Buffer.from(d) : d)); };
    z[name + 'Sync'] = sync;
    z[name] = function (d, o, cb) { if (typeof o === 'function') cb = o; G.setImmediate(function () { var r, e = null; try { r = sync(d); } catch (x) { e = x; } cb(e, r); }); };
    var Cls = name.charAt(0).toUpperCase() + name.slice(1);
    // Buffered transform: collects input, processes on end.
    z['create' + Cls] = function () {
      var parts = [];
      return new (stream().Transform)({
        transform: function (c, e, cb) { parts.push(Buffer.from(c)); cb(); },
        flush: function (cb) { try { var out = sync(Buffer.concat(parts)); if (out.length) this.push(out); cb(); } catch (e) { cb(e); } },
      });
    };
    z[Cls] = z['create' + Cls];
  });
  // zstd: no codec in the host; a `zstd` program on PATH does it where there is one (Mac, a bootstrap with zstd),
  // else it throws as before (a Bun standalone build's embedded assets are zstd frames: Bun.zstdDecompressSync)
  function zstdCli(args, what) {
    return function (data) {
      var r; try { r = need('child_process').spawnSync('zstd', args, { input: Buffer.from(data), maxBuffer: 1 << 30 }); } catch (e) { r = null; }
      if (!r || r.error || r.status !== 0) throw new Error('zstd ' + what + ' is not supported by this host' + (r && r.stderr && r.stderr.length ? ': ' + String(r.stderr).trim() : ''));
      return r.stdout;
    };
  }
  z.zstdDecompressSync = zstdCli(['-dcq'], 'decompression'); z.zstdCompressSync = zstdCli(['-cq'], 'compression');
  z.crc32 = function (d, init) { var c = (init ^ -1) >>> 0; d = typeof d === 'string' ? Buffer.from(d) : d; for (var i = 0; i < d.length; i++) { c ^= d[i]; for (var j = 0; j < 8; j++) c = (c >>> 1) ^ (0xEDB88320 & -(c & 1)); } return (c ^ -1) >>> 0; };
  return z;
});

// ---------------------------------------------------------------- net / tls / dns
define('net', function () {
  function isIPv4(s) { return /^(25[0-5]|2[0-4]\d|1?\d?\d)(\.(25[0-5]|2[0-4]\d|1?\d?\d)){3}$/.test(s); }
  function isIPv6(s) { return /^[0-9a-fA-F:]+(%\w+)?$/.test(s) && s.indexOf(':') >= 0 && s.split('::').length <= 2; }
  // Native loopback TCP (ClaudeHost.m installNet): servers bind 127.0.0.1 /
  // ::1 only; accepted connections are real sockets. Outbound client sockets
  // are still unsupported (HTTP goes through fetch).
  var handlers = G.__hostHandlers.net || (G.__hostHandlers.net = Object.create(null));
  var ERRNO = { 2: 'ENOENT', 9: 'EBADF', 13: 'EACCES', 20: 'ENOTDIR', 38: 'ENOTSOCK', 61: 'ECONNREFUSED', 63: 'ENAMETOOLONG', 22: 'EINVAL', 32: 'EPIPE', 48: 'EADDRINUSE', 49: 'EADDRNOTAVAIL', 54: 'ECONNRESET', 98: 'EADDRINUSE', 99: 'EADDRNOTAVAIL' };
  function sysError(errno, syscall, address, port) {
    var code = ERRNO[errno] || 'EUNKNOWN';
    var e = G.__hostErrno(errno, code, code === 'EADDRNOTAVAIL' ? 'address not available (loopback only)' : code.toLowerCase(), syscall, null);
    if (address !== undefined) { e.address = address; e.port = port; e.message = syscall + ' ' + code + ' ' + address + (port !== undefined ? ':' + port : ''); }
    return e;
  }
  function notSupported(what) { var e = new Error(what + ' ENOTSUP: ' + (what === 'connect' ? 'raw sockets are' : 'this kind of server is') + ' not supported by the Berrry iOS host'); e.code = 'ENOTSUP'; return e; }
  class Socket extends stream().Duplex {
    constructor(opts) {
      super({ allowHalfOpen: !!(opts && opts.allowHalfOpen) });
      this.connecting = false; this.remoteAddress = undefined; this.remotePort = undefined; this.remoteFamily = undefined;
      this.localAddress = undefined; this.localPort = undefined; this._id = null; this._refd = false;
      this.bytesRead = 0; this.bytesWritten = 0;
    }
    _attach(id, address, port, localPort, pipe) {
      var self = this;
      this._id = id;
      if (pipe) this._pipe = true;  // Unix socket: no addresses or ports, as in Node
      else {
        this.remoteAddress = address; this.remotePort = port; this.remoteFamily = isIPv6(address) ? 'IPv6' : 'IPv4';
        this.localAddress = isIPv6(address) ? '::1' : '127.0.0.1'; this.localPort = localPort;
      }
      this._refd = true; G.__hostRef(1);
      handlers[id] = function (sub, ab) {
        if (sub !== 'data') return;
        if (ab == null) { self.push(null); return; }
        var b = Buffer.from(ab); self.bytesRead += b.length; self.push(b);
      };
    }
    // Only Unix-domain sockets connect (connect(path[, cb]) or
    // connect({path}[, cb])); TCP stays ENOTSUP.
    connect() {
      var self = this, args = Array.prototype.slice.call(arguments);
      var cb = typeof args[args.length - 1] === 'function' ? args.pop() : null, o = args[0];
      var path = typeof o === 'string' && !/^\d+$/.test(o) ? o : (o && typeof o === 'object' ? o.path : undefined);
      if (cb) this.once('connect', cb);
      if (path == null) { G.setImmediate(function () { self.destroy(notSupported('connect')); }); return this; }
      var r = H.unixConnect(String(path));
      if (r[0]) { var err = sysError(r[0], 'connect', String(path)); G.setImmediate(function () { self.destroy(err); }); return this; }
      this._attach(r[1], undefined, undefined, undefined, true);
      this.connecting = true;
      G.setImmediate(function () { if (self.destroyed) return; self.connecting = false; self.emit('connect'); self.emit('ready'); });
      return this;
    }
    _read() {}
    _write(c, e, cb) {
      if (this._id == null) return cb(new Error('socket not connected'));
      var b = Buffer.isBuffer(c) ? c : Buffer.from(c, e);
      var r = H.tcpWrite(this._id, b);
      if (r) return cb(sysError(r, 'write'));
      this.bytesWritten += b.length; cb();
    }
    _final(cb) { if (this._id != null) H.tcpShutdown(this._id); cb(); }
    _destroy(err, cb) {
      if (this._id != null) { H.tcpClose(this._id); delete handlers[this._id]; this._id = null; }
      if (this._refd) { this._refd = false; G.__hostRef(-1); }
      cb(err);
    }
    setNoDelay() { return this; } setKeepAlive() { return this; } setTimeout(ms, cb) { if (cb) this.once('timeout', cb); return this; }
    ref() { if (this._id != null && !this._refd) { this._refd = true; G.__hostRef(1); } return this; }
    unref() { if (this._refd) { this._refd = false; G.__hostRef(-1); } return this; }
    address() { return this._id != null && !this._pipe ? { address: this.localAddress, family: this.remoteFamily, port: this.localPort } : {}; }
  }
  class Server extends EventEmitter {
    constructor(opts, listener) {
      super();
      if (typeof opts === 'function') { listener = opts; opts = {}; }
      if (listener) this.on('connection', listener);
      this._allowHalfOpen = !!(opts && opts.allowHalfOpen);
      this._id = null; this._address = null; this._wantRef = true; this._refd = false; this.listening = false;
    }
    _setRef(on) { if (on && !this._refd) { this._refd = true; G.__hostRef(1); } else if (!on && this._refd) { this._refd = false; G.__hostRef(-1); } }
    listen() {
      var self = this, args = Array.prototype.slice.call(arguments);
      var cb = typeof args[args.length - 1] === 'function' ? args.pop() : null;
      var port = 0, host = '', backlog = 0, path = null, o = args[0];
      if (o && typeof o === 'object') {
        if (o.path) path = String(o.path);
        port = o.port; host = o.host || ''; backlog = o.backlog;
      } else {
        port = o; if (typeof args[1] === 'string') { host = args[1]; backlog = args[2]; } else backlog = args[1];
        if (typeof port === 'string' && !/^\d+$/.test(port)) path = port;
      }
      if (cb) this.once('listening', cb);
      var r, err;
      if (path != null) {
        // A Unix-domain socket (Node's pipe server); close() unlinks it.
        r = H.unixListen(path, +backlog || 0);
        if (r[0]) err = sysError(r[0], 'listen', path);
      } else {
        port = +port || 0;
        r = H.tcpListen(String(host || ''), port, +backlog || 0);
        if (r[0]) err = sysError(r[0], 'listen', host || '127.0.0.1', port);
      }
      if (err) { G.setImmediate(function () { self.emit('error', err); }); return this; }
      this._id = r[1];
      this._path = path;
      this._address = path != null ? path : { address: host === '::1' ? '::1' : '127.0.0.1', family: host === '::1' ? 'IPv6' : 'IPv4', port: r[2] };
      this.listening = true;
      this._setRef(this._wantRef);
      handlers[this._id] = function (sub, connId, address, rport) {
        if (sub !== 'connection') return;
        var sock = new self._SocketClass({ allowHalfOpen: self._allowHalfOpen });
        sock._attach(connId, address, rport, self._address && self._address.port, self._path != null);
        sock.server = self;
        self.emit('connection', sock);
      };
      G.setImmediate(function () { if (self.listening) self.emit('listening'); });
      return this;
    }
    address() { return this.listening ? (typeof this._address === 'string' ? this._address : Object.assign({}, this._address)) : null; }
    close(cb) {
      var self = this, was = this.listening;
      if (this._id != null) {
        H.tcpClose(this._id); delete handlers[this._id]; this._id = null;
        if (this._path != null) { try { need('fs').unlinkSync(this._path); } catch (e) {} this._path = null; }
      }
      this.listening = false; this._setRef(false);
      G.setImmediate(function () {
        if (cb) { if (was) cb(); else { var e = new Error('Server is not running.'); e.code = 'ERR_SERVER_NOT_RUNNING'; cb(e); } }
        if (was) self.emit('close');
      });
      return this;
    }
    ref() { this._wantRef = true; if (this.listening) this._setRef(true); return this; }
    unref() { this._wantRef = false; this._setRef(false); return this; }
    getConnections(cb) { G.setImmediate(function () { cb(null, 0); }); return this; }
  }
  Server.prototype._SocketClass = Socket;
  function connect(o) { var sock = new Socket(o && typeof o === 'object' ? o : undefined); return sock.connect.apply(sock, arguments); }
  if (Symbol.asyncDispose) Server.prototype[Symbol.asyncDispose] = function () { var self = this; return new Promise(function (r) { self.close(function () { r(); }); }); };
  class BlockList { constructor() { this.rules = []; } addAddress() {} addRange() {} addSubnet() {} check() { return false; } }
  class SocketAddress { constructor(o) { Object.assign(this, o); } }
  return { isIP: function (s) { return isIPv4(s) ? 4 : isIPv6(s) ? 6 : 0; }, isIPv4: isIPv4, isIPv6: isIPv6, Socket: Socket, Stream: Socket, Server: Server, BlockList: BlockList, SocketAddress: SocketAddress,
           createServer: function (o, l) { return new Server(o, l); }, connect: connect, createConnection: connect,
           getDefaultAutoSelectFamily: function () { return true; }, setDefaultAutoSelectFamily: function () {}, getDefaultAutoSelectFamilyAttemptTimeout: function () { return 250; }, setDefaultAutoSelectFamilyAttemptTimeout: function () {} };
});
define('tls', function () {
  var net = need('net');
  // Server trust is decided by NSURLSession against the system trust store;
  // CA lists handed to Node APIs (https.Agent({ca}), ...) are never used. But
  // Claude Code 2.1.3xx refuses to start when the runtime has no CA at all
  // ("No certificate authority to trust"), so advertise one placeholder root.
  // It is not a parseable certificate: the CLI's deny-list filter keeps it
  // as an opaque entry and nothing ever verifies against it.
  // Only plain loopback HTTP servers are supported; a TLS server never listens.
  class TLSServer extends net.Server { listen() { var self = this; G.setImmediate(function () { var e = new Error('listen ENOTSUP: TLS servers are not supported by the Berrry iOS host'); e.code = 'ENOTSUP'; self.emit('error', e); }); return this; } }
  var ROOTS = Object.freeze(['-----BEGIN CERTIFICATE-----\nQmVycnJ5IGlPUzogVExTIHRydXN0IGlzIHRoZSBzeXN0ZW0gdHJ1c3Qgc3RvcmUgKE5TVVJMU2Vzc2lvbik=\n-----END CERTIFICATE-----\n']);
  return { rootCertificates: ROOTS, getCACertificates: function (type) { return type === 'bundled' || type === 'default' || type == null ? ROOTS.slice() : []; }, setDefaultCACertificates: function () {}, DEFAULT_ECDH_CURVE: 'auto', DEFAULT_MIN_VERSION: 'TLSv1.2', DEFAULT_MAX_VERSION: 'TLSv1.3', DEFAULT_CIPHERS: '',
           TLSSocket: class TLSSocket extends net.Socket {}, connect: function () { return new net.Socket().connect(); }, createSecureContext: function () { return {}; }, checkServerIdentity: function () { return undefined; },
           createServer: function () { return new TLSServer(); }, Server: TLSServer, getCiphers: function () { return []; } };
});
define('dns', function () {
  function lookup(host, opts, cb) { if (typeof opts === 'function') cb = opts; var all = opts && opts.all; G.setImmediate(function () { if (all) cb(null, [{ address: host, family: 4 }]); else cb(null, host, 4); }); }
  var promises = { lookup: function (h, o) { return Promise.resolve(o && o.all ? [{ address: h, family: 4 }] : { address: h, family: 4 }); }, resolve: function () { return Promise.resolve([]); }, resolve4: function () { return Promise.resolve([]); }, resolveSrv: function () { return Promise.resolve([]); }, resolveTxt: function () { return Promise.resolve([]); }, setServers: function () {}, getServers: function () { return []; }, Resolver: class Resolver { resolve() { return Promise.resolve([]); } setServers() {} } };
  return { lookup: lookup, promises: promises, resolve: function (h, t, cb) { (cb || t)(null, []); }, setServers: function () {}, getServers: function () { return []; }, ADDRCONFIG: 1024, V4MAPPED: 2048, ALL: 256, NOTFOUND: 'ENOTFOUND', Resolver: class Resolver {}, setDefaultResultOrder: function () {}, getDefaultResultOrder: function () { return 'verbatim'; } };
});
define('dns/promises', function () { return need('dns').promises; });

// ---------------------------------------------------------------- http / https over fetch
function makeHttp(defaultProtocol) {
  var Writable = stream().Writable, Readable = stream().Readable;
  var STATUS_CODES = { 100: 'Continue', 200: 'OK', 201: 'Created', 202: 'Accepted', 204: 'No Content', 206: 'Partial Content', 301: 'Moved Permanently', 302: 'Found', 303: 'See Other', 304: 'Not Modified', 307: 'Temporary Redirect', 308: 'Permanent Redirect', 400: 'Bad Request', 401: 'Unauthorized', 403: 'Forbidden', 404: 'Not Found', 405: 'Method Not Allowed', 408: 'Request Timeout', 409: 'Conflict', 413: 'Payload Too Large', 415: 'Unsupported Media Type', 429: 'Too Many Requests', 500: 'Internal Server Error', 501: 'Not Implemented', 502: 'Bad Gateway', 503: 'Service Unavailable', 504: 'Gateway Timeout', 529: 'Site is overloaded' };
  class Agent extends EventEmitter { constructor(o) { super(); this.options = o || {}; this.maxSockets = Infinity; this.sockets = {}; this.requests = {}; this.freeSockets = {}; this.keepAlive = !!(o && o.keepAlive); } destroy() {} };
  class IncomingMessage extends Readable {
    constructor(socket) {
      super({ read: function () {} });
      this.headers = {}; this.rawHeaders = []; this.statusCode = 0; this.statusMessage = ''; this.httpVersion = '1.1'; this.httpVersionMajor = 1; this.httpVersionMinor = 1;
      this.trailers = {}; this.rawTrailers = []; this.complete = false; this.aborted = false; this.url = ''; this.method = null;
      this.socket = this.connection = socket || { remoteAddress: '', setTimeout: function () {}, destroy: function () {} };
    }
    setTimeout(ms, cb) { if (this.req) this.req.setTimeout(ms, cb); else if (cb) this.once('timeout', cb); return this; }
  }
  // What a client request has instead of a TCP socket (the bytes go through
  // fetch/NSURLSession): an EventEmitter with the net.Socket calls HTTP
  // clients make. axios calls setKeepAlive and listens for 'error';
  // follow-redirects arms setTimeout and adds socket.destroy as its
  // 'timeout' listener. The idle timeout and destroy act on the request.
  class FetchSocket extends EventEmitter {
    constructor(req) {
      super();
      this._req = req; this.destroyed = false; this.connecting = false; this.readable = true; this.writable = true;
      this.remoteAddress = undefined; this.remotePort = undefined; this.encrypted = req.protocol === 'https:' || undefined;
      this.bytesRead = 0; this.bytesWritten = 0;
    }
    setTimeout(ms, cb) { this._req._setIdle(ms); if (cb) this.once('timeout', cb); return this; }
    setNoDelay() { return this; } setKeepAlive() { return this; } ref() { return this; } unref() { return this; }
    address() { return {}; } end() { return this; } write() { return true; }
    destroy(err) { if (!this.destroyed) { this.destroyed = true; this._req.destroy(err); } return this; }
  }
  function hangUp(msg) { var e = new Error(msg || 'socket hang up'); e.code = 'ECONNRESET'; return e; }
  // HTTP client over fetch (NSURLSession). Node semantics where callers can
  // see them: 'socket' then 'response' (or 'error'), a streaming
  // IncomingMessage with lowercase headers, no redirect following (a 3xx
  // comes back as is), setTimeout as an idle timeout that only emits
  // 'timeout', abort()/destroy() cancelling the transfer, and 'close' last.
  // The body is sent when the request ends; NSURLSession does the content
  // decoding (Accept-Encoding is its own), so the response carries no
  // Content-Encoding.
  var HOP = { 'accept-encoding': 1, connection: 1, 'keep-alive': 1, 'transfer-encoding': 1, 'content-length': 1, host: 1, upgrade: 1, 'proxy-connection': 1, te: 1 };
  class ClientRequest extends Writable {
    constructor(url, opts, cb) {
      super({ autoDestroy: false }); // ending the body is not the end of the request
      this._chunks = []; this._headers = {}; this.aborted = false; this.reusedSocket = false; this.finished = false; this.headersSent = false;
      this.res = null; this.maxHeadersCount = null; this._idleMs = 0; this._idleTimer = null; this._done = false;
      var u;
      if (typeof url === 'string' || url instanceof URL) {
        u = new URL(String(url)); if (typeof opts === 'function') { cb = opts; opts = {}; } opts = opts || {};
        if (opts.path) u = new URL(u.protocol + '//' + u.host + opts.path);
      } else { cb = opts; opts = url || {}; var proto = opts.protocol || defaultProtocol; var host = opts.hostname || opts.host || 'localhost'; if (host.indexOf(':') >= 0 && host[0] !== '[') host = '[' + host + ']'; u = new URL(proto + '//' + host + (opts.port ? ':' + opts.port : '') + (opts.path || '/')); }
      this._url = u.href; this.method = (opts.method || 'GET').toUpperCase(); this.path = u.pathname + u.search; this.host = u.hostname; this.protocol = u.protocol;
      var self = this; var h = opts.headers || {};
      if (Array.isArray(h)) { for (var i = 0; i + 1 < h.length; i += 2) this.setHeader(h[i], h[i + 1]); } else Object.keys(h).forEach(function (k) { if (h[k] !== undefined) self.setHeader(k, h[k]); });
      if (opts.auth && !this.getHeader('authorization')) this.setHeader('authorization', 'Basic ' + Buffer.from(opts.auth).toString('base64'));
      if (opts.socketPath) { this._preError = new Error('connect ENOTSUP ' + opts.socketPath + ': HTTP over a Unix socket is not supported by the Berrry iOS host'); this._preError.code = 'ENOTSUP'; }
      this._signal = opts.signal;
      if (cb) this.once('response', cb);
      this.socket = this.connection = new FetchSocket(this);
      if (opts.timeout) this.setTimeout(opts.timeout);
      G.setImmediate(function () { if (!self.destroyed) self.emit('socket', self.socket); });
    }
    setHeader(k, v) { this._headers[String(k).toLowerCase()] = [k, v]; return this; }
    getHeader(k) { var e = this._headers[String(k).toLowerCase()]; return e ? e[1] : undefined; }
    getHeaders() { var o = {}; var self = this; Object.keys(this._headers).forEach(function (k) { o[k] = self._headers[k][1]; }); return o; }
    getHeaderNames() { return Object.keys(this._headers); }
    getRawHeaderNames() { var self = this; return Object.keys(this._headers).map(function (k) { return self._headers[k][0]; }); }
    hasHeader(k) { return String(k).toLowerCase() in this._headers; }
    removeHeader(k) { delete this._headers[String(k).toLowerCase()]; }
    flushHeaders() {} setNoDelay() {} setSocketKeepAlive() {}
    setTimeout(ms, cb) { if (cb) this.once('timeout', cb); this._setIdle(ms); return this; }
    _setIdle(ms) { this._idleMs = +ms > 0 ? +ms : 0; this._touch(); }
    _touch() {
      if (this._idleTimer) { G.clearTimeout(this._idleTimer); this._idleTimer = null; }
      if (!this._idleMs || this._done || this.destroyed) return;
      var self = this;
      this._idleTimer = G.setTimeout(function () { self._idleTimer = null; self.socket.emit('timeout'); self.emit('timeout'); }, this._idleMs);
    }
    _write(chunk, enc, cb) { this._chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk, enc)); cb(); }
    _final(cb) { this.finished = true; this._send(); cb(); }
    abort() {
      if (this.aborted) return;
      this.aborted = true;
      var self = this; G.queueMicrotask(function () { self.emit('abort'); });
      this.destroy();
    }
    _finish() { this._done = true; if (this._idleTimer) { G.clearTimeout(this._idleTimer); this._idleTimer = null; } }
    _destroy(err, cb) {
      var res = this.res;
      this._finish();
      if (this._ac) this._ac.abort();
      this.socket.destroyed = true;
      if (res && !res.complete) {
        res.aborted = true; res.emit('aborted');
        // Like Node: the response errors only when someone listens for it.
        res.destroy(res.listenerCount('error') ? err || hangUp('aborted') : undefined);
      } else if (!res && !err) err = hangUp();
      cb(err);
    }
    _send() {
      var self = this, ac = new AbortController(); this._ac = ac;
      this.headersSent = true;
      if (this._preError) { this.destroy(this._preError); return; }
      if (this._signal) {
        var abortErr = function () { return Object.assign(new Error('The operation was aborted'), { name: 'AbortError', code: 'ABORT_ERR' }); };
        if (this._signal.aborted) { this.destroy(abortErr()); return; }
        this._signal.addEventListener('abort', function () { self.destroy(abortErr()); }, { once: true });
      }
      var headers = [];
      Object.keys(this._headers).forEach(function (k) {
        if (HOP[k]) return;
        var v = self._headers[k][1];
        if (Array.isArray(v)) v.forEach(function (x) { headers.push([k, String(x)]); }); else headers.push([k, String(v)]);
      });
      var body = this._chunks.length ? Buffer.concat(this._chunks) : undefined;
      var hasBody = body && this.method !== 'GET' && this.method !== 'HEAD';
      this._chunks = [];
      this._touch();
      G.fetch(this._url, { method: this.method, headers: headers, body: hasBody ? body : undefined, signal: ac.signal, redirect: 'manual' }).then(function (res) {
        if (self.destroyed) { if (res.body) res.body.cancel().catch(function () {}); return; }
        var reader = res.body ? res.body.getReader() : null, waiting = false;
        var msg = new IncomingMessage(self.socket);
        msg._read = function () { if (waiting) { waiting = false; pump(); } };
        msg._destroy = function (e, cb2) { if (!msg.complete && reader) reader.cancel().catch(function () {}); if (!msg.complete && !self.destroyed) { self._finish(); ac.abort(); } cb2(e); };
        msg.statusCode = res.status; msg.statusMessage = res.statusText || STATUS_CODES[res.status] || ''; msg.req = self;
        res.headers.forEach(function (v, k) { msg.headers[k] = k === 'set-cookie' ? res.headers.getSetCookie() : v; });
        if (res.headers.getSetCookie) res.headers.getSetCookie().forEach(function (v) { msg.rawHeaders.push('set-cookie', v); });
        res.headers.forEach(function (v, k) { if (k !== 'set-cookie') msg.rawHeaders.push(k, v); });
        self.res = msg;
        self._touch();
        msg.once('end', function () { G.setImmediate(function () { self._finish(); if (!self.destroyed) self.destroy(); }); });
        // Node dumps a response nobody listens for, so the request can finish.
        if (!self.emit('response', msg)) msg.resume();
        function done() { msg.complete = true; self._finish(); msg.push(null); }
        function pump() {
          if (!reader) return done();
          reader.read().then(function (r) {
            if (msg.destroyed) return;
            if (r.done) return done();
            self._touch();
            self.socket.bytesRead += r.value.byteLength;
            if (msg.push(Buffer.from(r.value.buffer, r.value.byteOffset, r.value.byteLength))) pump(); else waiting = true;
          }, function (e) {
            if (msg.destroyed || self.destroyed) return;
            msg.aborted = true; msg.emit('aborted');
            var err = hangUp('aborted'); err.cause = e;
            self._finish(); msg.destroy(msg.listenerCount('error') ? err : undefined);
          });
        }
        pump();
      }, function (e) {
        if (self.destroyed) return;
        var err = e && e.cause ? Object.assign(new Error(e.cause.message), { code: e.cause.code, errno: e.cause.errno, cause: e }) : e;
        self.destroy(err);
      });
    }
  }
  function request(url, opts, cb) { return new ClientRequest(url, opts, cb); }
  function get(url, opts, cb) { var r = request(url, opts, cb); r.end(); return r; }
  var globalAgent = new Agent();
  // ---- loopback HTTP/1.1 server (one request per connection, Connection: close)
  // Enough for local redirect receivers like Claude Code's OAuth callback.
  class ServerResponse extends Writable {
    constructor(req, socket) {
      super();
      this.req = req; this.socket = this.connection = socket; this.statusCode = 200; this.statusMessage = '';
      this._headers = {}; this._chunks = []; this.headersSent = false; this.sendDate = true;
    }
    setHeader(k, v) { this._headers[String(k).toLowerCase()] = [k, v]; return this; }
    getHeader(k) { var e = this._headers[String(k).toLowerCase()]; return e ? e[1] : undefined; }
    getHeaders() { var o = {}, self = this; Object.keys(this._headers).forEach(function (k) { o[k] = self._headers[k][1]; }); return o; }
    getHeaderNames() { return Object.keys(this._headers); }
    hasHeader(k) { return String(k).toLowerCase() in this._headers; }
    removeHeader(k) { delete this._headers[String(k).toLowerCase()]; }
    writeHead(code, msg, headers) {
      var self = this;
      if (typeof msg !== 'string') { headers = msg; msg = undefined; }
      this.statusCode = code; if (msg) this.statusMessage = msg;
      if (Array.isArray(headers)) { for (var i = 0; i + 1 < headers.length; i += 2) this.setHeader(headers[i], headers[i + 1]); }
      else if (headers) Object.keys(headers).forEach(function (k) { self.setHeader(k, headers[k]); });
      return this;
    }
    flushHeaders() {} writeContinue() {} setTimeout() { return this; } addTrailers() {}
    _write(chunk, enc, cb) { this._chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk, enc)); cb(); }
    _final(cb) {
      var self = this, body = Buffer.concat(this._chunks);
      if (this.req && this.req.method === 'HEAD') body = Buffer.alloc(0);
      this.removeHeader('transfer-encoding');
      this.setHeader('Content-Length', String(body.length));
      this.setHeader('Connection', 'close');
      if (this.sendDate && !this.hasHeader('date')) this.setHeader('Date', new Date().toUTCString());
      var head = 'HTTP/1.1 ' + this.statusCode + ' ' + (this.statusMessage || STATUS_CODES[this.statusCode] || '') + '\r\n';
      Object.keys(this._headers).forEach(function (k) {
        var e = self._headers[k], v = Array.isArray(e[1]) ? e[1] : [e[1]];
        v.forEach(function (x) { head += e[0] + ': ' + String(x).replace(/[\r\n]/g, '') + '\r\n'; });
      });
      this.headersSent = true;
      this.socket.end(Buffer.concat([Buffer.from(head + '\r\n', 'latin1'), body]));
      cb();
    }
  }
  function serveHttp(server, sock) {
    var buf = Buffer.alloc(0), done = false;
    sock.on('error', function (e) { server.emit('clientError', e, sock); });
    sock.on('data', function (chunk) {
      if (done) return;
      buf = Buffer.concat([buf, chunk]);
      var end = buf.indexOf('\r\n\r\n');
      if (end < 0) { if (buf.length > 65536) { done = true; sock.end('HTTP/1.1 431 Request Header Fields Too Large\r\nConnection: close\r\n\r\n'); } return; }
      var lines = buf.slice(0, end).toString('latin1').split('\r\n');
      var m = /^([A-Z]+) (\S+) HTTP\/(\d)\.(\d)$/.exec(lines[0]);
      if (!m) { done = true; sock.end('HTTP/1.1 400 Bad Request\r\nConnection: close\r\n\r\n'); return; }
      var req = new IncomingMessage();
      req.method = m[1]; req.url = m[2]; req.httpVersion = m[3] + '.' + m[4]; req.httpVersionMajor = +m[3]; req.httpVersionMinor = +m[4];
      req.socket = req.connection = sock;
      for (var i = 1; i < lines.length; i++) {
        var c = lines[i].indexOf(':'); if (c <= 0) continue;
        var k = lines[i].slice(0, c).trim(), v = lines[i].slice(c + 1).trim(), lk = k.toLowerCase();
        req.rawHeaders.push(k, v);
        req.headers[lk] = lk in req.headers ? req.headers[lk] + ', ' + v : v;
      }
      var len = parseInt(req.headers['content-length'], 10) || 0;
      if (buf.length < end + 4 + len) return;
      done = true;
      var res = new ServerResponse(req, sock);
      server.emit('request', req, res);
      if (len) req.push(buf.slice(end + 4, end + 4 + len));
      req.complete = true; req.push(null);
    });
  }
  class HttpServer extends need('net').Server {
    constructor(opts, handler) {
      super();
      if (typeof opts === 'function') { handler = opts; opts = {}; }
      if (handler) this.on('request', handler);
      var self = this;
      this.on('connection', function (sock) { serveHttp(self, sock); });
      this.timeout = 0; this.keepAliveTimeout = 5000; this.headersTimeout = 60000; this.requestTimeout = 300000;
    }
    setTimeout() { return this; }
    closeAllConnections() {} closeIdleConnections() {}
  }
  class HttpsServer extends need('net').Server {
    listen() { var self = this; G.setImmediate(function () { var e = new Error('listen ENOTSUP: HTTPS servers are not supported by the Berrry iOS host'); e.code = 'ENOTSUP'; self.emit('error', e); }); return this; }
  }
  var ServerClass = defaultProtocol === 'https:' ? HttpsServer : HttpServer;
  return { Agent: Agent, ClientRequest: ClientRequest, IncomingMessage: IncomingMessage, OutgoingMessage: Writable, ServerResponse: ServerResponse, request: request, get: get, globalAgent: globalAgent,
           STATUS_CODES: STATUS_CODES, METHODS: ['DELETE', 'GET', 'HEAD', 'OPTIONS', 'PATCH', 'POST', 'PUT', 'CONNECT', 'TRACE'], maxHeaderSize: 16384,
           createServer: function (o, h) { return new ServerClass(o, h); }, Server: ServerClass, validateHeaderName: function () {}, validateHeaderValue: function () {}, setMaxIdleHTTPParsers: function () {} };
}
define('http', function () { return makeHttp('http:'); });
define('https', function () { return makeHttp('https:'); });
define('http2', function () { var u = unsupported('http2'); return u; });

// ---------------------------------------------------------------- bun:* and the rest
define('bun', function () { return G.Bun; });
define('abort-controller', function () { return { AbortController: G.AbortController, AbortSignal: G.AbortSignal, default: G.AbortController }; });
['inspector', 'inspector/promises', 'cluster', 'dgram', 'domain', 'repl', 'trace_events', 'wasi', 'punycode', 'test', 'sqlite', 'bun:ffi', 'bun:sqlite', 'bun:jsc', 'bun:test', 'node:sea', 'sea']
  .forEach(function (n) { define(n, function () { return unsupported(n); }); });
define('process', function () { return proc; });
define('console', function () { return G.console; });
Module_builtins();
function Module_builtins() { var M = need('module'); M.builtinModules = ['assert', 'async_hooks', 'buffer', 'child_process', 'constants', 'crypto', 'diagnostics_channel', 'dns', 'events', 'fs', 'http', 'http2', 'https', 'module', 'net', 'os', 'path', 'perf_hooks', 'process', 'querystring', 'readline', 'stream', 'string_decoder', 'timers', 'tls', 'tty', 'url', 'util', 'v8', 'vm', 'worker_threads', 'zlib']; }

// ---------------------------------------------------------------- console
(function () {
  var write = function (fd, args) { H.write(fd, format.apply(null, args) + '\n', -1); };
  var counts = {}, timersC = {}, groupIndent = '';
  var c = {
    log: function () { write(1, arguments); }, info: function () { write(1, arguments); }, debug: function () { write(1, arguments); },
    warn: function () { write(2, arguments); }, error: function () { write(2, arguments); }, trace: function () { write(2, arguments); },
    dir: function (o) { H.write(1, inspect(o) + '\n', -1); }, table: function (o) { H.write(1, inspect(o) + '\n', -1); },
    assert: function (v) { if (!v) write(2, ['Assertion failed'].concat(Array.prototype.slice.call(arguments, 1))); },
    count: function (l) { l = l || 'default'; counts[l] = (counts[l] || 0) + 1; write(1, [l + ': ' + counts[l]]); }, countReset: function (l) { counts[l || 'default'] = 0; },
    time: function (l) { timersC[l || 'default'] = H.now(); }, timeEnd: function (l) { l = l || 'default'; write(1, [l + ': ' + (H.now() - timersC[l]).toFixed(3) + 'ms']); delete timersC[l]; },
    timeLog: function (l) { l = l || 'default'; write(1, [l + ': ' + (H.now() - timersC[l]).toFixed(3) + 'ms']); },
    group: function () { if (arguments.length) write(1, arguments); groupIndent += '  '; }, groupCollapsed: function () { c.group.apply(c, arguments); }, groupEnd: function () { groupIndent = groupIndent.slice(2); },
    clear: function () {}, profile: function () {}, profileEnd: function () {}, timeStamp: function () {},
  };
  c.Console = function Console(o) { var out = o && o.stdout ? o.stdout : (o && o.write ? o : proc.stdout), err = o && o.stderr ? o.stderr : out; var x = Object.create(c); x.log = x.info = x.debug = function () { out.write(format.apply(null, arguments) + '\n'); }; x.warn = x.error = x.trace = function () { err.write(format.apply(null, arguments) + '\n'); }; return x; };
  G.console = c;
})();
