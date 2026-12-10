// Web platform globals that system JavaScriptCore (a bare JSContext) lacks:
// TextEncoder/Decoder, atob/btoa, Event/EventTarget, AbortController,
// DOMException, URL/URLSearchParams, structuredClone, performance, navigator,
// Blob/File/FormData, streams (web-streams-polyfill), Headers/Request/
// Response and a streaming fetch over the native NSURLSession binding.
'use strict';
function TRACE() { var p = globalThis.process; return !!(p && p.env && p.env.CLAUDE_HOST_TRACE); }
var G = globalThis;
var H = G.__host;

// ---------------------------------------------------------------- text
function utf8Encode(str) {
  str = String(str);
  var out = new Uint8Array(str.length * 3), n = 0;
  for (var i = 0; i < str.length; i++) {
    var c = str.charCodeAt(i);
    if (c >= 0xD800 && c <= 0xDBFF && i + 1 < str.length) {
      var d = str.charCodeAt(i + 1);
      if (d >= 0xDC00 && d <= 0xDFFF) { c = 0x10000 + ((c - 0xD800) << 10) + (d - 0xDC00); i++; } else c = 0xFFFD;
    } else if (c >= 0xD800 && c <= 0xDFFF) c = 0xFFFD;
    if (c < 0x80) out[n++] = c;
    else if (c < 0x800) { out[n++] = 0xC0 | (c >> 6); out[n++] = 0x80 | (c & 63); }
    else if (c < 0x10000) { out[n++] = 0xE0 | (c >> 12); out[n++] = 0x80 | ((c >> 6) & 63); out[n++] = 0x80 | (c & 63); }
    else { out[n++] = 0xF0 | (c >> 18); out[n++] = 0x80 | ((c >> 12) & 63); out[n++] = 0x80 | ((c >> 6) & 63); out[n++] = 0x80 | (c & 63); }
  }
  return out.subarray(0, n);
}
// Decodes bytes; returns [string, leftoverStartIndex] when stream=true.
function utf8Decode(bytes, start, end, stream) {
  var out = '', i = start, chunk = [];
  while (i < end) {
    var b = bytes[i], cp, need;
    if (b < 0x80) { cp = b; need = 0; }
    else if (b >= 0xC2 && b < 0xE0) { cp = b & 31; need = 1; }
    else if (b >= 0xE0 && b < 0xF0) { cp = b & 15; need = 2; }
    else if (b >= 0xF0 && b < 0xF5) { cp = b & 7; need = 3; }
    else { chunk.push(0xFFFD); i++; continue; }
    if (i + need >= end + (need ? 0 : 1) && need) {
      if (stream) break;
    }
    var ok = true, j;
    for (j = 1; j <= need; j++) {
      if (i + j >= end) { ok = false; break; }
      var cb = bytes[i + j];
      if ((cb & 0xC0) !== 0x80) { ok = false; break; }
      if (j === 1 && ((b === 0xE0 && cb < 0xA0) || (b === 0xED && cb > 0x9F) || (b === 0xF0 && cb < 0x90) || (b === 0xF4 && cb > 0x8F))) { ok = false; break; }
      cp = (cp << 6) | (cb & 63);
    }
    if (!ok) {
      if (i + j >= end && stream) break;
      chunk.push(0xFFFD); i += Math.max(1, j); continue;
    }
    i += need + 1;
    if (cp > 0xFFFF) { cp -= 0x10000; chunk.push(0xD800 + (cp >> 10), 0xDC00 + (cp & 1023)); }
    else chunk.push(cp);
    if (chunk.length >= 8192) { out += String.fromCharCode.apply(null, chunk); chunk = []; }
  }
  if (chunk.length) out += String.fromCharCode.apply(null, chunk);
  return [out, i];
}
function toBytes(input) {
  if (input == null) return new Uint8Array(0);
  if (input instanceof Uint8Array) return input;
  if (input instanceof ArrayBuffer) return new Uint8Array(input);
  if (ArrayBuffer.isView(input)) return new Uint8Array(input.buffer, input.byteOffset, input.byteLength);
  if (typeof SharedArrayBuffer !== 'undefined' && input instanceof SharedArrayBuffer) return new Uint8Array(input);
  throw new TypeError('The "input" argument must be an instance of ArrayBuffer or ArrayBufferView');
}
G.__hostUtf8 = { encode: utf8Encode, decode: function (b, s, e) { return utf8Decode(b, s || 0, e == null ? b.length : e, false)[0]; }, toBytes: toBytes };

class TextEncoder {
  get encoding() { return 'utf-8'; }
  encode(s) { return utf8Encode(s === undefined ? '' : s); }
  encodeInto(s, dest) { var b = utf8Encode(s); var n = Math.min(b.length, dest.length); dest.set(b.subarray(0, n)); return { read: s.length, written: n }; }
}
class TextDecoder {
  constructor(label, opts) {
    label = String(label || 'utf-8').toLowerCase();
    if (label === 'utf8') label = 'utf-8';
    if (label !== 'utf-8' && label !== 'latin1' && label !== 'ascii' && label !== 'utf-16le' && label !== 'iso-8859-1' && label !== 'windows-1252')
      throw new RangeError('The "' + label + '" encoding is not supported');
    this._label = label; this._fatal = !!(opts && opts.fatal); this._ignoreBOM = !!(opts && opts.ignoreBOM); this._pending = null;
  }
  get encoding() { return this._label; }
  get fatal() { return this._fatal; }
  get ignoreBOM() { return this._ignoreBOM; }
  decode(input, opts) {
    var bytes = toBytes(input);
    var stream = !!(opts && opts.stream);
    if (this._label === 'utf-16le') { var s16 = ''; for (var k = 0; k + 1 < bytes.length; k += 2) s16 += String.fromCharCode(bytes[k] | (bytes[k + 1] << 8)); return s16; }
    if (this._label !== 'utf-8') { var s = ''; for (var i = 0; i < bytes.length; i += 8192) s += String.fromCharCode.apply(null, bytes.subarray(i, i + 8192)); return s; }
    if (this._pending && this._pending.length) { var m = new Uint8Array(this._pending.length + bytes.length); m.set(this._pending); m.set(bytes, this._pending.length); bytes = m; }
    this._pending = null;
    var r = utf8Decode(bytes, 0, bytes.length, stream);
    if (r[1] < bytes.length) this._pending = bytes.slice(r[1]);
    var out = r[0];
    if (!this._ignoreBOM && !this._started && out.charCodeAt(0) === 0xFEFF) out = out.slice(1);
    this._started = stream;
    if (this._fatal && out.indexOf('�') >= 0) { var e = new TypeError('The encoded data was not valid for encoding utf-8'); e.code = 'ERR_ENCODING_INVALID_ENCODED_DATA'; throw e; }
    return out;
  }
}
G.TextEncoder = TextEncoder;
G.TextDecoder = TextDecoder;

var B64 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';
G.btoa = function (s) {
  s = String(s); var out = '';
  for (var i = 0; i < s.length; i += 3) {
    var a = s.charCodeAt(i), b = s.charCodeAt(i + 1), c = s.charCodeAt(i + 2);
    if (a > 255 || b > 255 || c > 255) throw new Error('InvalidCharacterError');
    var n = (a << 16) | ((b || 0) << 8) | (c || 0);
    out += B64[n >> 18] + B64[(n >> 12) & 63] + (i + 1 < s.length ? B64[(n >> 6) & 63] : '=') + (i + 2 < s.length ? B64[n & 63] : '=');
  }
  return out;
};
G.atob = function (s) {
  s = String(s).replace(/[\s=]/g, ''); var out = '', buf = 0, bits = 0;
  for (var i = 0; i < s.length; i++) {
    var v = B64.indexOf(s[i]);
    if (v < 0) { v = s[i] === '-' ? 62 : s[i] === '_' ? 63 : -1; if (v < 0) throw new Error('InvalidCharacterError'); }
    buf = (buf << 6) | v; bits += 6;
    if (bits >= 8) { bits -= 8; out += String.fromCharCode((buf >> bits) & 255); }
  }
  return out;
};

// ---------------------------------------------------------------- DOMException / events
class DOMException extends Error {
  constructor(message, name) {
    super(message === undefined ? '' : String(message));
    this.name = name === undefined ? 'Error' : String(name);
    var codes = { IndexSizeError: 1, NotFoundError: 8, NotSupportedError: 9, InvalidStateError: 11, SyntaxError: 12, InvalidAccessError: 15, TimeoutError: 23, AbortError: 20, DataCloneError: 25 };
    this.code = codes[this.name] || 0;
  }
}
G.DOMException = DOMException;

class Event {
  constructor(type, init) {
    this.type = String(type); this.bubbles = !!(init && init.bubbles); this.cancelable = !!(init && init.cancelable);
    this.composed = !!(init && init.composed);
    this.defaultPrevented = false; this.timeStamp = Date.now(); this.target = null; this.currentTarget = null;
    this._stop = false; this.isTrusted = false; this.eventPhase = 0;
  }
  preventDefault() { if (this.cancelable) this.defaultPrevented = true; }
  stopPropagation() {}
  stopImmediatePropagation() { this._stop = true; }
  composedPath() { return this.target ? [this.target] : []; }
}
var kListeners = Symbol('listeners');
class EventTarget {
  constructor() { Object.defineProperty(this, kListeners, { value: new Map(), enumerable: false }); }
  addEventListener(type, listener, options) {
    if (!listener) return;
    if (!this[kListeners]) Object.defineProperty(this, kListeners, { value: new Map(), enumerable: false });
    var once = typeof options === 'object' && options !== null && !!options.once;
    var signal = typeof options === 'object' && options !== null ? options.signal : null;
    var list = this[kListeners].get(type);
    if (!list) { list = []; this[kListeners].set(type, list); }
    for (var i = 0; i < list.length; i++) if (list[i].listener === listener) return;
    var entry = { listener: listener, once: once };
    list.push(entry);
    if (signal) {
      var self = this;
      if (signal.aborted) { this.removeEventListener(type, listener); return; }
      signal.addEventListener('abort', function () { self.removeEventListener(type, listener); }, { once: true });
    }
  }
  removeEventListener(type, listener) {
    var list = this[kListeners] && this[kListeners].get(type);
    if (!list) return;
    for (var i = 0; i < list.length; i++) if (list[i].listener === listener) { list.splice(i, 1); return; }
  }
  dispatchEvent(event) {
    if (!event.target) try { event.target = this; } catch (_) {}
    try { event.currentTarget = this; } catch (_) {}
    var list = this[kListeners] && this[kListeners].get(event.type);
    var handlerProp = this['on' + event.type];
    if (typeof handlerProp === 'function') { try { handlerProp.call(this, event); } catch (e) { G.__hostUncaught(e); } }
    if (!list) return !event.defaultPrevented;
    list = list.slice();
    for (var i = 0; i < list.length; i++) {
      var e = list[i];
      if (e.once) this.removeEventListener(event.type, e.listener);
      try {
        if (typeof e.listener === 'function') e.listener.call(this, event);
        else if (e.listener && typeof e.listener.handleEvent === 'function') e.listener.handleEvent(event);
      } catch (err) { G.__hostUncaught(err); }
      if (event._stop) break;
    }
    return !event.defaultPrevented;
  }
}
class CustomEvent extends Event { constructor(t, i) { super(t, i); this.detail = i && i.detail !== undefined ? i.detail : null; } }
class MessageEvent extends Event { constructor(t, i) { super(t, i); this.data = i ? i.data : undefined; } }
G.Event = Event; G.EventTarget = EventTarget; G.CustomEvent = CustomEvent; G.MessageEvent = MessageEvent;
G.ErrorEvent = class ErrorEvent extends Event { constructor(t, i) { super(t, i); this.error = i && i.error; this.message = i && i.message || ''; } };
G.CloseEvent = class CloseEvent extends Event { constructor(t, i) { super(t, i); this.code = i && i.code || 0; this.reason = i && i.reason || ''; this.wasClean = !!(i && i.wasClean); } };

class AbortSignal extends EventTarget {
  constructor() { super(); this.aborted = false; this.reason = undefined; this.onabort = null; }
  throwIfAborted() { if (this.aborted) throw this.reason; }
  static abort(reason) { var c = new AbortController(); c.abort(reason); return c.signal; }
  static timeout(ms) {
    var c = new AbortController();
    var t = setTimeout(function () { c.abort(new DOMException('The operation was aborted due to timeout', 'TimeoutError')); }, ms);
    if (t && t.unref) t.unref();
    return c.signal;
  }
  static any(signals) {
    var c = new AbortController();
    for (var i = 0; i < signals.length; i++) {
      var s = signals[i];
      if (s.aborted) { c.abort(s.reason); return c.signal; }
    }
    signals.forEach(function (s) { s.addEventListener('abort', function () { c.abort(s.reason); }, { once: true }); });
    return c.signal;
  }
}
class AbortController {
  constructor() { this.signal = new AbortSignal(); }
  abort(reason) {
    var s = this.signal;
    if (s.aborted) return;
    s.aborted = true;
    s.reason = reason === undefined ? new DOMException('This operation was aborted', 'AbortError') : reason;
    s.dispatchEvent(new Event('abort'));
  }
}
G.AbortSignal = AbortSignal; G.AbortController = AbortController;

// ---------------------------------------------------------------- URL
var SPECIAL = { 'http:': 80, 'https:': 443, 'ws:': 80, 'wss:': 443, 'ftp:': 21, 'file:': null };
function pctEncode(s, re) {
  return s.replace(re, function (ch) {
    var b = utf8Encode(ch), o = '';
    for (var i = 0; i < b.length; i++) o += '%' + (b[i] < 16 ? '0' : '') + b[i].toString(16).toUpperCase();
    return o;
  });
}
var PATH_ENC = /[\x00-\x20"#<>?`{}\x7f]|[^\x00-\x7f]/g;
var QUERY_ENC = /[\x00-\x20"#<>\x7f]|[^\x00-\x7f]/g;
var SPECIAL_QUERY_ENC = /[\x00-\x20"#<>'\x7f]|[^\x00-\x7f]/g;
var FRAG_ENC = /[\x00-\x20"<>`\x7f]|[^\x00-\x7f]/g;
var USER_ENC = /[\x00-\x20"#<>?`{}\/:;=@\[\\\]^|\x7f]|[^\x00-\x7f]/g;
function normalizePath(path, special) {
  var segs = path.split('/'), out = [];
  for (var i = 1; i < segs.length; i++) {
    var s = segs[i], low = s.toLowerCase();
    if (s === '.' || low === '%2e') { if (i === segs.length - 1) out.push(''); continue; }
    if (s === '..' || low === '.%2e' || low === '%2e.' || low === '%2e%2e') { out.pop(); if (i === segs.length - 1) out.push(''); continue; }
    out.push(s);
  }
  return '/' + out.join('/');
}
function parseURL(input, base) {
  var s = String(input).replace(/^[\x00-\x20]+|[\x00-\x20]+$/g, '').replace(/[\t\n\r]/g, '');
  var r = { protocol: '', username: '', password: '', hostname: '', port: '', pathname: '', search: '', hash: '', opaque: false };
  var m = /^([a-zA-Z][a-zA-Z0-9+.\-]*):/.exec(s);
  if (m && !(base && m[1].length === 1 && /^[a-zA-Z]:[\\/]/.test(s) && false)) {
    r.protocol = m[1].toLowerCase() + ':';
    s = s.slice(m[0].length);
    var special = r.protocol in SPECIAL;
    if (special) s = s.replace(/\\/g, '/');
    if (special && base && base.protocol === r.protocol && s.slice(0, 2) !== '//') {
      return relative(s, base, r);
    }
    if (s.slice(0, 2) === '//' || (special && r.protocol !== 'file:')) {
      s = s.replace(/^\/*/, '');
      return authority(s, r, special);
    }
    if (r.protocol === 'file:') return authority(s.replace(/^\/*/, ''), r, true, true);
    // opaque path (mailto:, data:, about:)
    r.opaque = true;
    var hi = s.indexOf('#'); if (hi >= 0) { r.hash = '#' + pctEncode(s.slice(hi + 1), FRAG_ENC); s = s.slice(0, hi); }
    var qi = s.indexOf('?'); if (qi >= 0) { r.search = '?' + pctEncode(s.slice(qi + 1), QUERY_ENC); s = s.slice(0, qi); }
    r.pathname = s.replace(/[\x00-\x1f\x7f]|[^\x00-\x7f]/g, function (c) { return pctEncode(c, /[\s\S]/g); });
    return r;
  }
  if (!base) throw new TypeError('Invalid URL: ' + input);
  r.protocol = base.protocol;
  if (base.opaque) {
    if (s.charAt(0) !== '#') throw new TypeError('Invalid URL: ' + input);
    r.opaque = true; r.pathname = base.pathname; r.search = base.search; r.hash = '#' + pctEncode(s.slice(1), FRAG_ENC);
    return r;
  }
  if (r.protocol in SPECIAL) s = s.replace(/\\/g, '/');
  if (s.slice(0, 2) === '//') return authority(s.slice(2), r, r.protocol in SPECIAL, r.protocol === 'file:');
  return relative(s, base, r);
}
function relative(s, base, r) {
  r.username = base.username; r.password = base.password; r.hostname = base.hostname; r.port = base.port;
  var hi = s.indexOf('#'); var hash = ''; if (hi >= 0) { hash = s.slice(hi + 1); s = s.slice(0, hi); r.hash = '#' + pctEncode(hash, FRAG_ENC); }
  var qi = s.indexOf('?');
  var special = r.protocol in SPECIAL;
  if (qi >= 0) { r.search = '?' + pctEncode(s.slice(qi + 1), special ? SPECIAL_QUERY_ENC : QUERY_ENC); s = s.slice(0, qi); }
  if (s === '') { r.pathname = base.pathname; if (qi < 0) r.search = base.search; return fixSearch(r); }
  var path;
  if (s.charAt(0) === '/') path = s;
  else { var bp = base.pathname; path = bp.slice(0, bp.lastIndexOf('/') + 1) + s; }
  r.pathname = normalizePath(pctEncode(path, PATH_ENC), special);
  return fixSearch(r);
}
function fixSearch(r) { if (r.search === '?') r.search = ''; if (r.hash === '#') r.hash = ''; return r; }
function authority(s, r, special, isFile) {
  var end = s.search(/[\/?#]/); if (end < 0) end = s.length;
  var auth = s.slice(0, end), rest = s.slice(end);
  var at = auth.lastIndexOf('@');
  if (at >= 0) {
    var cred = auth.slice(0, at); auth = auth.slice(at + 1);
    var ci = cred.indexOf(':');
    r.username = pctEncode(ci >= 0 ? cred.slice(0, ci) : cred, USER_ENC);
    r.password = ci >= 0 ? pctEncode(cred.slice(ci + 1), USER_ENC) : '';
  }
  var pm = /^(\[[^\]]*\]|[^:]*)(?::(\d*))?$/.exec(auth);
  if (!pm) throw new TypeError('Invalid URL');
  var host = pm[1];
  try { host = decodeURIComponent(host); } catch (_) {}
  if (special) host = host.toLowerCase();
  if (special && !isFile && !host) throw new TypeError('Invalid URL');
  if (/[\x00\s#%\/:<>?@\[\\\]^|]/.test(host.replace(/^\[.*\]$/, ''))) throw new TypeError('Invalid URL');
  if (special && /^(\d+)(\.\d+){0,3}$/.test(host) === false && /^[0-9.]+$/.test(host) && host) throw new TypeError('Invalid URL');
  r.hostname = isFile && host === 'localhost' ? '' : host;
  var port = pm[2] || '';
  if (port !== '') {
    var pn = parseInt(port, 10);
    if (pn > 65535) throw new TypeError('Invalid URL');
    port = String(pn);
    if (SPECIAL[r.protocol] === pn) port = '';
  }
  r.port = port;
  var hi = rest.indexOf('#'); if (hi >= 0) { r.hash = '#' + pctEncode(rest.slice(hi + 1), FRAG_ENC); rest = rest.slice(0, hi); }
  var qi = rest.indexOf('?'); if (qi >= 0) { r.search = '?' + pctEncode(rest.slice(qi + 1), special ? SPECIAL_QUERY_ENC : QUERY_ENC); rest = rest.slice(0, qi); }
  if (special) r.pathname = normalizePath(pctEncode(rest || '/', PATH_ENC), true);
  else r.pathname = rest ? normalizePath(pctEncode(rest, PATH_ENC), false) : '';
  return fixSearch(r);
}

var kURL = Symbol('url');
class URLSearchParams {
  constructor(init) {
    this._list = []; this._url = null;
    if (init == null) return;
    if (typeof init === 'string') this._parse(init);
    else if (init instanceof URLSearchParams) this._list = init._list.map(function (p) { return p.slice(); });
    else if (typeof init[Symbol.iterator] === 'function') { for (var p of init) this._list.push([String(p[0]), String(p[1])]); }
    else for (var k of Object.keys(init)) this._list.push([k, String(init[k])]);
  }
  _parse(s) {
    this._list = [];
    if (s.charAt(0) === '?') s = s.slice(1);
    var self = this;
    s.split('&').forEach(function (part) {
      if (!part) return;
      var i = part.indexOf('=');
      var k = i >= 0 ? part.slice(0, i) : part, v = i >= 0 ? part.slice(i + 1) : '';
      self._list.push([qsDecode(k), qsDecode(v)]);
    });
  }
  _update() { if (this._url) { var s = this.toString(); this._url[kURL].search = s ? '?' + s : ''; } }
  get size() { return this._list.length; }
  append(k, v) { this._list.push([String(k), String(v)]); this._update(); }
  delete(k, v) { k = String(k); this._list = this._list.filter(function (p) { return !(p[0] === k && (v === undefined || p[1] === String(v))); }); this._update(); }
  get(k) { k = String(k); for (var p of this._list) if (p[0] === k) return p[1]; return null; }
  getAll(k) { k = String(k); return this._list.filter(function (p) { return p[0] === k; }).map(function (p) { return p[1]; }); }
  has(k, v) { k = String(k); return this._list.some(function (p) { return p[0] === k && (v === undefined || p[1] === String(v)); }); }
  set(k, v) {
    k = String(k); v = String(v);
    var i = this._list.findIndex(function (p) { return p[0] === k; });
    if (i < 0) this._list.push([k, v]);
    else { this._list[i][1] = v; this._list = this._list.filter(function (p, j) { return j <= i || p[0] !== k; }); }
    this._update();
  }
  sort() { this._list.sort(function (a, b) { return a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0; }); this._update(); }
  forEach(fn, self) { for (var p of this._list) fn.call(self, p[1], p[0], this); }
  keys() { return this._list.map(function (p) { return p[0]; })[Symbol.iterator](); }
  values() { return this._list.map(function (p) { return p[1]; })[Symbol.iterator](); }
  entries() { return this._list.map(function (p) { return [p[0], p[1]]; })[Symbol.iterator](); }
  [Symbol.iterator]() { return this.entries(); }
  toString() { return this._list.map(function (p) { return qsEncode(p[0]) + '=' + qsEncode(p[1]); }).join('&'); }
  get [Symbol.toStringTag]() { return 'URLSearchParams'; }
}
function qsDecode(s) { s = s.replace(/\+/g, ' '); try { return decodeURIComponent(s); } catch (_) { return s.replace(/%([0-9a-fA-F]{2})/g, function (_, h) { return String.fromCharCode(parseInt(h, 16)); }); } }
function qsEncode(s) { return encodeURIComponent(s).replace(/%20/g, '+').replace(/[!'()~]/g, function (c) { return '%' + c.charCodeAt(0).toString(16).toUpperCase(); }); }

class URL {
  constructor(url, base) {
    var b = null;
    if (base !== undefined) b = base instanceof URL ? base[kURL] : parseURL(String(base), null);
    if (url instanceof URL) url = url.href;
    this[kURL] = parseURL(String(url), b);
    this._sp = null;
  }
  static canParse(u, b) { try { new URL(u, b); return true; } catch (_) { return false; } }
  static parse(u, b) { try { return new URL(u, b); } catch (_) { return null; } }
  static createObjectURL() { return 'blob:nodedata:' + Math.random().toString(36).slice(2); }
  static revokeObjectURL() {}
  get protocol() { return this[kURL].protocol; }
  set protocol(v) { v = String(v).replace(/:.*$/, '').toLowerCase(); if (v) this[kURL].protocol = v + ':'; }
  get username() { return this[kURL].username; }
  set username(v) { this[kURL].username = pctEncode(String(v), USER_ENC); }
  get password() { return this[kURL].password; }
  set password(v) { this[kURL].password = pctEncode(String(v), USER_ENC); }
  get hostname() { return this[kURL].hostname; }
  set hostname(v) { this[kURL].hostname = String(v).toLowerCase(); }
  get port() { return this[kURL].port; }
  set port(v) { v = String(v); this[kURL].port = (v === '' || SPECIAL[this.protocol] === +v) ? '' : String(parseInt(v, 10)); }
  get host() { var u = this[kURL]; return u.hostname + (u.port ? ':' + u.port : ''); }
  set host(v) { var m = /^([^:]*)(?::(\d*))?$/.exec(String(v)); if (m) { this.hostname = m[1]; if (m[2] !== undefined) this.port = m[2]; } }
  get origin() { var u = this[kURL]; return (u.protocol in SPECIAL && u.protocol !== 'file:') ? u.protocol + '//' + this.host : 'null'; }
  get pathname() { return this[kURL].pathname; }
  set pathname(v) { if (this[kURL].opaque) return; v = String(v); if (v.charAt(0) !== '/') v = '/' + v; this[kURL].pathname = normalizePath(pctEncode(v, PATH_ENC), this.protocol in SPECIAL); }
  get search() { return this[kURL].search; }
  set search(v) { v = String(v); if (v.charAt(0) === '?') v = v.slice(1); this[kURL].search = v ? '?' + pctEncode(v, QUERY_ENC) : ''; if (this._sp) { this._sp._parse(v); } }
  get searchParams() { if (!this._sp) { this._sp = new URLSearchParams(this.search); this._sp._url = this; } return this._sp; }
  get hash() { return this[kURL].hash; }
  set hash(v) { v = String(v); if (v.charAt(0) === '#') v = v.slice(1); this[kURL].hash = v ? '#' + pctEncode(v, FRAG_ENC) : ''; }
  get href() {
    var u = this[kURL];
    if (u.opaque) return u.protocol + u.pathname + u.search + u.hash;
    var auth = u.username || u.password ? u.username + (u.password ? ':' + u.password : '') + '@' : '';
    var hasAuthority = (u.protocol in SPECIAL) || u.hostname !== '' || u.protocol === 'file:';
    return u.protocol + (hasAuthority ? '//' + auth + this.host : '') + u.pathname + u.search + u.hash;
  }
  set href(v) { this[kURL] = parseURL(String(v), null); if (this._sp) this._sp._parse(this.search); }
  toString() { return this.href; }
  toJSON() { return this.href; }
  get [Symbol.toStringTag]() { return 'URL'; }
}
G.URL = URL; G.URLSearchParams = URLSearchParams;

// ---------------------------------------------------------------- structuredClone
G.structuredClone = function structuredClone(value, opts) {
  var seen = new Map();
  function clone(v) {
    if (v === null || typeof v !== 'object') {
      if (typeof v === 'function' || typeof v === 'symbol') throw new DOMException('could not be cloned', 'DataCloneError');
      return v;
    }
    if (seen.has(v)) return seen.get(v);
    var out;
    if (v instanceof Date) out = new Date(v.getTime());
    else if (v instanceof RegExp) out = new RegExp(v.source, v.flags);
    else if (v instanceof ArrayBuffer) out = v.slice(0);
    else if (ArrayBuffer.isView(v)) out = new v.constructor(v.buffer.slice(v.byteOffset, v.byteOffset + v.byteLength));
    else if (v instanceof Map) { out = new Map(); seen.set(v, out); v.forEach(function (val, k) { out.set(clone(k), clone(val)); }); return out; }
    else if (v instanceof Set) { out = new Set(); seen.set(v, out); v.forEach(function (val) { out.add(clone(val)); }); return out; }
    else if (v instanceof Error) { out = new v.constructor(v.message); out.stack = v.stack; if ('cause' in v) out.cause = clone(v.cause); }
    else if (Array.isArray(v)) { out = []; seen.set(v, out); for (var i = 0; i < v.length; i++) out[i] = clone(v[i]); return out; }
    else { out = {}; seen.set(v, out); for (var k of Object.keys(v)) out[k] = clone(v[k]); return out; }
    seen.set(v, out);
    return out;
  }
  return clone(value);
};

// ---------------------------------------------------------------- performance / navigator
var timeOrigin = H.now();
var marks = [];
G.performance = {
  timeOrigin: timeOrigin,
  now: function () { return H.now() - timeOrigin; },
  mark: function (name, o) { var e = { name: name, entryType: 'mark', startTime: (o && o.startTime) != null ? o.startTime : G.performance.now(), duration: 0, detail: o && o.detail }; marks.push(e); if (marks.length > 1000) marks.shift(); return e; },
  measure: function (name, a, b) { return { name: name, entryType: 'measure', startTime: 0, duration: 0 }; },
  getEntriesByName: function (n) { return marks.filter(function (m) { return m.name === n; }); },
  getEntriesByType: function (t) { return t === 'mark' ? marks.slice() : []; },
  getEntries: function () { return marks.slice(); },
  clearMarks: function (n) { marks = n ? marks.filter(function (m) { return m.name !== n; }) : []; },
  clearMeasures: function () {},
  toJSON: function () { return { timeOrigin: timeOrigin }; },
  eventLoopUtilization: function () { return { idle: 0, active: 0, utilization: 0 }; },
  timerify: function (f) { return f; },
  nodeTiming: {},
};
// The User Timing / Performance Timeline classes (globals in Node and Bun; also perf_hooks').
// Entries made by mark()/measure() above stay plain objects; these exist for instanceof and
// for code that constructs or extends them.
(function () {
  class PerformanceEntry {
    constructor(name, type, start, duration, detail) { this.name = name; this.entryType = type; this.startTime = start || 0; this.duration = duration || 0; if (detail !== undefined) this.detail = detail; }
    toJSON() { return { name: this.name, entryType: this.entryType, startTime: this.startTime, duration: this.duration, detail: this.detail }; }
  }
  class PerformanceMark extends PerformanceEntry { constructor(name, o) { super(name, 'mark', o && o.startTime != null ? o.startTime : G.performance.now(), 0, o && o.detail); } }
  class PerformanceMeasure extends PerformanceEntry { constructor(name, start, duration, detail) { super(name, 'measure', start, duration, detail); } }
  class PerformanceResourceTiming extends PerformanceEntry { constructor(name) { super(name, 'resource', 0, 0); } }
  class PerformanceObserverEntryList {
    constructor(list) { this._l = list || []; }
    getEntries() { return this._l.slice(); }
    getEntriesByType(t) { return this._l.filter(function (e) { return e.entryType === t; }); }
    getEntriesByName(n, t) { return this._l.filter(function (e) { return e.name === n && (!t || e.entryType === t); }); }
  }
  class PerformanceObserver {
    constructor(cb) { this._cb = cb; }
    observe() {} disconnect() {} takeRecords() { return []; }
    static get supportedEntryTypes() { return ['mark', 'measure']; }
  }
  function Performance() { throw new TypeError('Illegal constructor'); }
  Performance.prototype = Object.getPrototypeOf(G.performance) === Object.prototype ? {} : Object.getPrototypeOf(G.performance);
  Object.setPrototypeOf(G.performance, Performance.prototype);
  Performance.prototype.constructor = Performance;
  G.Performance = Performance; G.PerformanceEntry = PerformanceEntry; G.PerformanceMark = PerformanceMark;
  G.PerformanceMeasure = PerformanceMeasure; G.PerformanceObserver = PerformanceObserver;
  G.PerformanceObserverEntryList = PerformanceObserverEntryList; G.PerformanceResourceTiming = PerformanceResourceTiming;
})();
// reportError (HTML): report as an uncaught exception, outside the caller's stack.
if (typeof G.reportError !== 'function') G.reportError = function reportError(e) { G.setTimeout(function () { throw e; }, 0); };
G.navigator = { userAgent: 'Node.js/22', hardwareConcurrency: H.cpus(), language: 'en-US', languages: ['en-US'], platform: 'linux' };

// ---------------------------------------------------------------- crypto (web)
G.crypto = {
  getRandomValues: function (arr) { var b = new Uint8Array(H.randomBytes(arr.byteLength)); new Uint8Array(arr.buffer, arr.byteOffset, arr.byteLength).set(b); return arr; },
  randomUUID: function () {
    var b = new Uint8Array(H.randomBytes(16)); b[6] = (b[6] & 0x0f) | 0x40; b[8] = (b[8] & 0x3f) | 0x80;
    var h = ''; for (var i = 0; i < 16; i++) h += (b[i] < 16 ? '0' : '') + b[i].toString(16);
    return h.slice(0, 8) + '-' + h.slice(8, 12) + '-' + h.slice(12, 16) + '-' + h.slice(16, 20) + '-' + h.slice(20);
  },
  subtle: {
    digest: function (alg, data) {
      var name = String(alg && alg.name || alg).replace('-', '').toLowerCase();
      return Promise.resolve(H.digest(name, toBytes(data)));
    },
  },
};

// ---------------------------------------------------------------- streams
var WS = G.__hostBuiltin ? null : null;
var wsp = (function () {
  var path = H.hostDirectory + '/vendor/node_modules/web-streams-polyfill/dist/ponyfill.js';
  var fn = H.compile(H.readFileUtf8(path), path);
  var m = { exports: {} };
  fn.call(m.exports, m.exports, function () { throw new Error('no require'); }, m, path, '');
  return m.exports;
})();
['ReadableStream', 'ReadableStreamDefaultReader', 'ReadableStreamBYOBReader', 'ReadableStreamDefaultController', 'ReadableByteStreamController',
 'WritableStream', 'WritableStreamDefaultWriter', 'WritableStreamDefaultController', 'TransformStream', 'TransformStreamDefaultController',
 'ByteLengthQueuingStrategy', 'CountQueuingStrategy'].forEach(function (k) { if (!G[k] && wsp[k]) G[k] = wsp[k]; });
// Async iteration of ReadableStream (Node/Bun have it; polyfill 4.x does too, keep a fallback).
if (!G.ReadableStream.prototype[Symbol.asyncIterator]) {
  G.ReadableStream.prototype[Symbol.asyncIterator] = G.ReadableStream.prototype.values = function (opts) {
    var reader = this.getReader(); var preventCancel = !!(opts && opts.preventCancel);
    return {
      next: function () { return reader.read(); },
      return: function (v) { if (!preventCancel) reader.cancel(v); reader.releaseLock(); return Promise.resolve({ done: true, value: v }); },
      [Symbol.asyncIterator]: function () { return this; },
    };
  };
}
if (!G.ReadableStream.from) {
  G.ReadableStream.from = function (it) {
    var iter = it[Symbol.asyncIterator] ? it[Symbol.asyncIterator]() : it[Symbol.iterator]();
    return new G.ReadableStream({
      pull: function (c) { return Promise.resolve(iter.next()).then(function (r) { if (r.done) c.close(); else c.enqueue(r.value); }); },
      cancel: function (r) { if (iter.return) return iter.return(r); },
    });
  };
}
class TextDecoderStream extends G.TransformStream {
  constructor(label, opts) {
    var dec = new TextDecoder(label, opts);
    super({ transform: function (chunk, c) { var s = dec.decode(chunk, { stream: true }); if (s) c.enqueue(s); }, flush: function (c) { var s = dec.decode(); if (s) c.enqueue(s); } });
    this.encoding = dec.encoding;
  }
}
class TextEncoderStream extends G.TransformStream {
  constructor() { var enc = new TextEncoder(); super({ transform: function (chunk, c) { c.enqueue(enc.encode(chunk)); } }); this.encoding = 'utf-8'; }
}
G.TextDecoderStream = TextDecoderStream; G.TextEncoderStream = TextEncoderStream;

// JSC lacks Compression/DecompressionStream (just-bash's tar z uses them).
// Buffered like the zlib shim's streams: one H.zlib call at flush.
function zlibStream(kinds, name) {
  return class extends G.TransformStream {
    constructor(format) {
      var kind = kinds[format];
      if (kind === undefined) throw new TypeError(name + ': unsupported format ' + format);
      var parts = [];
      super({
        transform: function (chunk) { parts.push(chunk instanceof Uint8Array ? chunk : new Uint8Array(chunk.buffer || chunk)); },
        flush: function (c) { var out = new Uint8Array(H.zlib(kind, concatBytes(parts))); if (out.length) c.enqueue(out); },
      });
    }
  };
}
G.CompressionStream = zlibStream({ gzip: 3, deflate: 1, 'deflate-raw': 5 }, 'CompressionStream');
G.DecompressionStream = zlibStream({ gzip: 2, deflate: 0, 'deflate-raw': 4 }, 'DecompressionStream');

// ---------------------------------------------------------------- Blob / File / FormData
function concatBytes(list) {
  var n = 0; list.forEach(function (b) { n += b.length; });
  var out = new Uint8Array(n), o = 0;
  list.forEach(function (b) { out.set(b, o); o += b.length; });
  return out;
}
G.__hostConcatBytes = concatBytes;
class Blob {
  constructor(parts, opts) {
    var list = [];
    (parts || []).forEach(function (p) {
      if (p instanceof Blob) list.push(p._bytes);
      else if (typeof p === 'string') list.push(utf8Encode(p));
      else list.push(new Uint8Array(toBytes(p)));
    });
    this._bytes = concatBytes(list);
    this.type = opts && opts.type ? String(opts.type).toLowerCase() : '';
  }
  get size() { return this._bytes.length; }
  arrayBuffer() { return Promise.resolve(this._bytes.slice().buffer); }
  bytes() { return Promise.resolve(this._bytes.slice()); }
  text() { return Promise.resolve(utf8Decode(this._bytes, 0, this._bytes.length, false)[0]); }
  slice(a, b, type) { var x = new Blob([], { type: type }); x._bytes = this._bytes.slice(a, b); return x; }
  stream() { var bytes = this._bytes; return new G.ReadableStream({ start: function (c) { if (bytes.length) c.enqueue(bytes.slice()); c.close(); } }); }
  get [Symbol.toStringTag]() { return 'Blob'; }
}
class File extends Blob {
  constructor(parts, name, opts) { super(parts, opts); this.name = String(name); this.lastModified = (opts && opts.lastModified) || Date.now(); }
  get [Symbol.toStringTag]() { return 'File'; }
}
class FormData {
  constructor() { this._list = []; }
  append(k, v, filename) { this._list.push([String(k), v instanceof Blob ? (v instanceof File ? v : new File([v], filename || 'blob', { type: v.type })) : String(v)]); }
  set(k, v, f) { this.delete(k); this.append(k, v, f); }
  get(k) { var p = this._list.find(function (x) { return x[0] === k; }); return p ? p[1] : null; }
  getAll(k) { return this._list.filter(function (x) { return x[0] === k; }).map(function (x) { return x[1]; }); }
  has(k) { return this._list.some(function (x) { return x[0] === k; }); }
  delete(k) { this._list = this._list.filter(function (x) { return x[0] !== k; }); }
  entries() { return this._list.slice()[Symbol.iterator](); }
  keys() { return this._list.map(function (x) { return x[0]; })[Symbol.iterator](); }
  values() { return this._list.map(function (x) { return x[1]; })[Symbol.iterator](); }
  forEach(fn, self) { this._list.forEach(function (x) { fn.call(self, x[1], x[0], this); }, this); }
  [Symbol.iterator]() { return this.entries(); }
  get [Symbol.toStringTag]() { return 'FormData'; }
}
G.Blob = Blob; G.File = File; G.FormData = FormData;

// ---------------------------------------------------------------- fetch
function normName(n) { n = String(n).toLowerCase(); if (!/^[!#$%&'*+\-.^_`|~0-9a-z]+$/.test(n)) throw new TypeError('Invalid header name: ' + n); return n; }
class Headers {
  constructor(init) {
    this._map = new Map();
    if (init == null) return;
    if (init instanceof Headers) { this._map = new Map(init._map); return; } // keeps each Set-Cookie
    else if (Array.isArray(init) || typeof init[Symbol.iterator] === 'function') { for (var p of init) this.append(p[0], p[1]); }
    else for (var k of Object.keys(init)) if (init[k] !== undefined) this.append(k, init[k]);
  }
  append(k, v) { k = normName(k); v = String(v).replace(/^[\t\n\r ]+|[\t\n\r ]+$/g, ''); var cur = this._map.get(k); if (k === 'set-cookie') { this._map.set(k, (cur ? cur + '\n' : '') + v); } else this._map.set(k, cur !== undefined ? cur + ', ' + v : v); }
  set(k, v) { this._map.set(normName(k), String(v).replace(/^[\t\n\r ]+|[\t\n\r ]+$/g, '')); }
  get(k) { var v = this._map.get(normName(k)); return v === undefined ? null : (normName(k) === 'set-cookie' ? v.split('\n').join(', ') : v); }
  getSetCookie() { var v = this._map.get('set-cookie'); return v ? v.split('\n') : []; }
  has(k) { return this._map.has(normName(k)); }
  delete(k) { this._map.delete(normName(k)); }
  forEach(fn, self) { var keys = Array.from(this._map.keys()).sort(); for (var k of keys) fn.call(self, this.get(k), k, this); }
  keys() { return Array.from(this._map.keys()).sort()[Symbol.iterator](); }
  values() { var self = this; return Array.from(this._map.keys()).sort().map(function (k) { return self.get(k); })[Symbol.iterator](); }
  entries() { var self = this; return Array.from(this._map.keys()).sort().map(function (k) { return [k, self.get(k)]; })[Symbol.iterator](); }
  [Symbol.iterator]() { return this.entries(); }
  get [Symbol.toStringTag]() { return 'Headers'; }
}
G.Headers = Headers;

// Body mixin: _body is null | Uint8Array | ReadableStream.
function bodyToBytesAndType(body) {
  if (body == null) return [null, null];
  if (typeof body === 'string') return [utf8Encode(body), 'text/plain;charset=UTF-8'];
  if (body instanceof URLSearchParams) return [utf8Encode(body.toString()), 'application/x-www-form-urlencoded;charset=UTF-8'];
  if (body instanceof Blob) return [body._bytes, body.type || null];
  if (body instanceof FormData) {
    var boundary = '----berrry' + Math.random().toString(16).slice(2);
    var parts = [];
    body._list.forEach(function (e) {
      var head = '--' + boundary + '\r\nContent-Disposition: form-data; name="' + e[0] + '"';
      if (e[1] instanceof File) { head += '; filename="' + e[1].name + '"\r\nContent-Type: ' + (e[1].type || 'application/octet-stream'); parts.push(utf8Encode(head + '\r\n\r\n')); parts.push(e[1]._bytes); parts.push(utf8Encode('\r\n')); }
      else parts.push(utf8Encode(head + '\r\n\r\n' + e[1] + '\r\n'));
    });
    parts.push(utf8Encode('--' + boundary + '--\r\n'));
    return [concatBytes(parts), 'multipart/form-data; boundary=' + boundary];
  }
  if (body instanceof ArrayBuffer || ArrayBuffer.isView(body)) return [new Uint8Array(toBytes(body)), null];
  if (body instanceof G.ReadableStream) return [body, null];
  if (typeof body[Symbol.asyncIterator] === 'function') return [G.ReadableStream.from(body), null];
  return [utf8Encode(String(body)), 'text/plain;charset=UTF-8'];
}
async function readAllStream(stream) {
  var reader = stream.getReader(), chunks = [];
  for (;;) {
    var r = await reader.read();
    if (r.done) break;
    chunks.push(typeof r.value === 'string' ? utf8Encode(r.value) : new Uint8Array(toBytes(r.value)));
  }
  return concatBytes(chunks);
}
var BodyMixin = {
  get body() {
    if (this._body == null) return null;
    if (this._body instanceof G.ReadableStream) return this._body;
    var bytes = this._body; this._body = new G.ReadableStream({ start: function (c) { if (bytes.length) c.enqueue(bytes); c.close(); } });
    return this._body;
  },
  get bodyUsed() { return !!this._used; },
  _bytes: async function () {
    if (this._used) throw new TypeError('Body is unusable: Body has already been read');
    this._used = true;
    if (this._body == null) return new Uint8Array(0);
    if (this._body instanceof G.ReadableStream) return readAllStream(this._body);
    return this._body;
  },
  arrayBuffer: function () { return this._bytes().then(function (b) { return b.buffer.byteLength === b.length ? b.buffer : b.slice().buffer; }); },
  bytes: function () { return this._bytes(); },
  text: function () { return this._bytes().then(function (b) { return utf8Decode(b, 0, b.length, false)[0]; }); },
  json: function () { return this.text().then(JSON.parse); },
  blob: function () { var t = this.headers.get('content-type') || ''; return this._bytes().then(function (b) { return new Blob([b], { type: t }); }); },
  formData: function () { return Promise.reject(new TypeError('formData() is not supported')); },
};
function mixBody(cls) { Object.getOwnPropertyNames(BodyMixin).forEach(function (k) { Object.defineProperty(cls.prototype, k, Object.getOwnPropertyDescriptor(BodyMixin, k)); }); }

class Request {
  constructor(input, init) {
    init = init || {};
    if (input instanceof Request) {
      this.url = input.url; this.method = input.method; this.headers = new Headers(input.headers); this._body = input._body;
      this.signal = input.signal; this.redirect = input.redirect;
    } else { this.url = new URL(String(input)).href; this.method = 'GET'; this.headers = new Headers(); this._body = null; this.signal = null; this.redirect = 'follow'; }
    if (init.method) this.method = String(init.method).toUpperCase();
    if (init.headers) this.headers = new Headers(init.headers);
    if (init.body !== undefined && init.body !== null) {
      var bt = bodyToBytesAndType(init.body); this._body = bt[0];
      if (bt[1] && !this.headers.has('content-type')) this.headers.set('content-type', bt[1]);
    }
    if (init.signal !== undefined) this.signal = init.signal;
    if (init.redirect) this.redirect = init.redirect;
    if (!this.signal) this.signal = new AbortController().signal;
    this.credentials = init.credentials || 'same-origin'; this.mode = init.mode || 'cors'; this.cache = init.cache || 'default';
    this.keepalive = !!init.keepalive; this.duplex = init.duplex;
    this._used = false;
  }
  clone() { return new Request(this); }
  get [Symbol.toStringTag]() { return 'Request'; }
}
mixBody(Request);
var STATUS_TEXT = { 200: 'OK', 201: 'Created', 204: 'No Content', 301: 'Moved Permanently', 302: 'Found', 304: 'Not Modified', 400: 'Bad Request', 401: 'Unauthorized', 403: 'Forbidden', 404: 'Not Found', 408: 'Request Timeout', 409: 'Conflict', 413: 'Payload Too Large', 429: 'Too Many Requests', 500: 'Internal Server Error', 502: 'Bad Gateway', 503: 'Service Unavailable', 504: 'Gateway Timeout', 529: 'Overloaded' };
class Response {
  constructor(body, init) {
    init = init || {};
    this.status = init.status === undefined ? 200 : init.status;
    this.statusText = init.statusText !== undefined ? String(init.statusText) : (STATUS_TEXT[this.status] || '');
    this.headers = new Headers(init.headers);
    var bt = bodyToBytesAndType(body); this._body = bt[0];
    if (bt[1] && !this.headers.has('content-type')) this.headers.set('content-type', bt[1]);
    this.type = 'default'; this.url = init.url || ''; this.redirected = false; this._used = false;
  }
  get ok() { return this.status >= 200 && this.status < 300; }
  clone() {
    if (this._body instanceof G.ReadableStream) { var t = this._body.tee(); this._body = t[0]; var r = new Response(null, this); r._body = t[1]; r.url = this.url; return r; }
    var c = new Response(this._body, { status: this.status, statusText: this.statusText, headers: this.headers }); c.url = this.url; return c;
  }
  static json(data, init) { var h = new Headers(init && init.headers); h.set('content-type', 'application/json'); return new Response(JSON.stringify(data), Object.assign({}, init, { headers: h })); }
  static error() { var r = new Response(null, { status: 0 }); r.type = 'error'; return r; }
  static redirect(url, status) { return new Response(null, { status: status || 302, headers: { location: String(url) } }); }
  get [Symbol.toStringTag]() { return 'Response'; }
}
mixBody(Response);
G.Request = Request; G.Response = Response;

var fetchSeq = 0;
G.fetch = function fetch(input, init) {
  var req;
  try { req = new Request(input, init); } catch (e) { return Promise.reject(e); }
  var signal = req.signal;
  if (signal && signal.aborted) return Promise.reject(signal.reason);
  var bodyP = req._body instanceof G.ReadableStream ? readAllStream(req._body) : Promise.resolve(req._body);
  return bodyP.then(function (bodyBytes) {
    return new Promise(function (resolve, reject) {
      var id = ++fetchSeq;
      var controller = null, settled = false, ended = false, pendingChunks = [];
      var handlers = G.__hostHandlers.fetch;
      function cleanup() { delete handlers[id]; if (signal) signal.removeEventListener('abort', onAbort); }
      function onAbort() {
        H.fetchAbort(id);
        var reason = signal.reason;
        if (!settled) { settled = true; reject(reason); }
        else if (controller && !ended) { ended = true; try { controller.error(reason); } catch (_) {} }
        cleanup();
      }
      if (signal) signal.addEventListener('abort', onAbort);
      handlers[id] = function (kind, a, b, c) {
        if (kind !== 'data' && TRACE()) H.write(2, '[trace] fetch ' + kind + ' ' + req.method + ' ' + req.url + (kind === 'response' ? ' -> ' + a : kind === 'error' ? ' ' + a : '') + '\n', -1);
        if (kind === 'response') {
          var headers = new Headers();
          for (var i = 0; i + 1 < b.length; i += 2) {
            // NSHTTPURLResponse joins repeated Set-Cookie headers with ", ".
            // Split them again at a comma that starts a new name=value (an
            // Expires date's comma does not).
            if (/^set-cookie$/i.test(b[i])) String(b[i + 1]).split(/,\s*(?=[^=;,\s]+=)/).forEach(function (v) { headers.append('set-cookie', v); });
            else headers.append(b[i], b[i + 1]);
          }
          // NSURLSession decodes content-encoding itself; drop the stale header.
          headers.delete('content-encoding');
          var stream = new G.ReadableStream({
            start: function (ctl) { controller = ctl; pendingChunks.forEach(function (x) { ctl.enqueue(x); }); pendingChunks = []; },
            cancel: function () { if (!ended) { ended = true; H.fetchAbort(id); cleanup(); } },
          }, { highWaterMark: 0 });
          var res = new Response(null, { status: a, headers: headers });
          res._body = stream; res.url = c || req.url; res.redirected = !!c && c !== req.url;
          settled = true;
          resolve(res);
        } else if (kind === 'data') {
          var bytes = new Uint8Array(a);
          if (ended) return;
          if (controller) controller.enqueue(bytes); else pendingChunks.push(bytes);
        } else if (kind === 'end') {
          if (!ended && controller) { ended = true; try { controller.close(); } catch (_) {} }
          cleanup();
        } else if (kind === 'error') {
          var err = new TypeError('fetch failed');
          var cause = new Error(a); cause.code = b === -1001 ? 'ETIMEDOUT' : b === -1009 ? 'ENOTFOUND' : b === -1004 ? 'ECONNREFUSED' : b === -1003 ? 'ENOTFOUND' : b === -999 ? 'ABORT_ERR' : 'ECONNRESET';
          cause.errno = b; err.cause = cause;
          if (!settled) { settled = true; reject(err); }
          else if (!ended && controller) { ended = true; try { controller.error(err); } catch (_) {} }
          cleanup();
        }
      };
      var flat = [];
      req.headers.forEach(function (v, k) { flat.push(k, v); });
      if (!req.headers.has('accept')) flat.push('accept', '*/*');
      if (!req.headers.has('user-agent')) flat.push('user-agent', 'node');
      if (TRACE()) H.write(2, '[trace] fetch start ' + req.method + ' ' + req.url + '\n', -1);
      H.fetchStart(id, req.url, req.method, flat, bodyBytes, req.redirect, (init && init.timeout) || 0);
    });
  });
};
