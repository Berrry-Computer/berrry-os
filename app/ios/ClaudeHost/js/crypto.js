// Node crypto beyond hashes for the Berrry Claude host: AES ciphers, key
// objects (secret, RSA, EC P-256/384/521) with PEM/DER/JWK import and export,
// sign/verify, key generation, RSA encryption, pbkdf2/hkdf, X509Certificate,
// and the WebCrypto subtle methods on top of the same pieces. Loaded lazily by
// node.js the first time 'crypto' (or a subtle method beyond digest) is used.
//
// Natives (ClaudeHost.m): cipher/gcm (CommonCrypto AES + our GHASH),
// pkSign/pkVerify/pkCrypt/pkGenerate/ecdh (Security.framework SecKey),
// pbkdf2 (CommonCrypto), hmac/digest. Keys cross the bridge in SecKey's
// external form: RSA as PKCS#1 DER, EC as X9.63 (04|X|Y[|D]); everything
// ASN.1 (PKCS#8, SPKI, SEC1, X.509) is parsed and built here.
// Not supported: Ed25519/X25519, DSA, DH/ECDH objects, encrypted PEM keys,
// scrypt, AES-KW, RSA-PSS with a salt length other than the digest length.
'use strict';
module.exports = function install(c) {
var G = globalThis, H = G.__host, Buffer = G.Buffer;
var need = G.__hostBuiltin;

function err(message, code, Ctor) { var e = new (Ctor || Error)(message); if (code) e.code = code; return e; }
function domErr(message, name) { return new G.DOMException(message, name); }
function toBuf(d, enc) {
  if (d == null) return Buffer.alloc(0);
  if (typeof d === 'string') return Buffer.from(d, enc || 'utf8');
  if (Buffer.isBuffer(d)) return d;
  if (d instanceof ArrayBuffer) return Buffer.from(d);
  if (ArrayBuffer.isView(d)) return Buffer.from(d.buffer, d.byteOffset, d.byteLength);
  throw err('The "data" argument must be of type string or an instance of Buffer, TypedArray, or DataView.', 'ERR_INVALID_ARG_TYPE', TypeError);
}
function out(buf, enc) { return enc && enc !== 'buffer' ? buf.toString(enc) : buf; }
function b64u(b) { return toBuf(b).toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, ''); }
function unb64u(s) { return Buffer.from(String(s).replace(/-/g, '+').replace(/_/g, '/'), 'base64'); }
function digestName(a) {
  var s = String(a == null ? 'sha256' : a).toLowerCase().replace(/^rsa-|^ecdsa-with-|^ecdsa-/, '').replace(/-/g, '');
  if (s === 'rsasha256' || s === 'sha256withrsaencryption') s = 'sha256';
  if (!/^sha(1|224|256|384|512)$/.test(s)) throw err('Invalid digest: ' + a, 'ERR_CRYPTO_INVALID_DIGEST', TypeError);
  return s;
}
function stripLeadingZeros(b) { var i = 0; while (i < b.length - 1 && b[i] === 0) i++; return b.subarray(i); }
function leftPad(b, n) { b = stripLeadingZeros(b); if (b.length >= n) return b.subarray(b.length - n); var o = Buffer.alloc(n); b.copy(o, n - b.length); return o; }

// ---------------------------------------------------------------- AES ciphers
var CIPHERS = Object.create(null);
[128, 192, 256].forEach(function (bits) { ['ecb', 'cbc', 'ctr', 'gcm'].forEach(function (m) { CIPHERS['aes-' + bits + '-' + m] = { bits: bits, mode: m }; }); });
['aes128', 'aes192', 'aes256'].forEach(function (a) { CIPHERS[a] = CIPHERS['aes-' + a.slice(3) + '-cbc']; });
[128, 192, 256].forEach(function (bits) { CIPHERS['id-aes' + bits + '-gcm'] = CIPHERS['aes-' + bits + '-gcm']; });
function secretBytes(key, enc) {
  if (key instanceof KeyObject) { if (key.type !== 'secret') throw err('Invalid key object type ' + key.type + ', expected secret.', 'ERR_CRYPTO_INVALID_KEY_OBJECT_TYPE', TypeError); return key._k.secret; }
  if (G.CryptoKey && key instanceof G.CryptoKey) return secretBytes(key._key);
  return toBuf(key, enc);
}
var Transform = function () { return need('stream').Transform; };
function makeCipherClass() {
  class Cipheriv extends (Transform()) {
    constructor(encrypt, algorithm, key, iv, opts) {
      super(opts);
      var info = CIPHERS[String(algorithm).toLowerCase()];
      if (!info) throw err('Invalid cipher type: ' + algorithm, 'ERR_CRYPTO_UNKNOWN_CIPHER', TypeError);
      key = secretBytes(key);
      if (key.length !== info.bits / 8) throw err('Invalid key length', 'ERR_CRYPTO_INVALID_KEYLEN', RangeError);
      iv = iv == null ? Buffer.alloc(0) : secretBytes(iv);
      if (info.mode === 'gcm' ? iv.length === 0 : info.mode !== 'ecb' && iv.length !== 16) throw err('Invalid initialization vector', 'ERR_CRYPTO_INVALID_IV', TypeError);
      this._encrypt = encrypt; this._info = info; this._key = key; this._iv = iv;
      this._tagLen = opts && opts.authTagLength || 16; this._aad = Buffer.alloc(0); this._tag = null; this._tagIn = null;
      this._parts = []; this._pad = true; this._done = false;
    }
    update(data, inEnc, outEnc) {
      if (this._done) throw err('Unsupported state', 'ERR_CRYPTO_INVALID_STATE');
      this._parts.push(Buffer.from(toBuf(data, inEnc)));
      // Output is produced by final(): correct for any concatenation of
      // update()+final() results, and GCM output is released only once the
      // tag checks out.
      return out(Buffer.alloc(0), outEnc);
    }
    final(outEnc) {
      if (this._done) throw err('Unsupported state', 'ERR_CRYPTO_INVALID_STATE');
      this._done = true;
      var data = Buffer.concat(this._parts), m = this._info.mode, r;
      this._parts = [];
      if (m === 'gcm') {
        if (!this._encrypt && !this._tagIn) throw err('Unsupported state or unable to authenticate data');
        var res = H.gcm(this._encrypt, this._key, this._iv, this._aad, data, this._tagIn, this._encrypt ? this._tagLen : this._tagIn.length);
        if (this._encrypt) this._tag = Buffer.from(res[1]);
        r = Buffer.from(res[0]);
      } else {
        r = Buffer.from(H.cipher(m, this._encrypt, this._key, this._iv, data, m === 'ctr' ? false : this._pad));
      }
      return out(r, outEnc);
    }
    setAAD(buf) { this._aad = Buffer.concat([this._aad, toBuf(buf)]); return this; }
    getAuthTag() {
      if (!this._encrypt || !this._tag) throw err('Invalid state for operation getAuthTag', 'ERR_CRYPTO_INVALID_STATE');
      return Buffer.from(this._tag);
    }
    setAuthTag(tag) {
      if (this._encrypt || this._info.mode !== 'gcm') throw err('Invalid state for operation setAuthTag', 'ERR_CRYPTO_INVALID_STATE');
      this._tagIn = Buffer.from(toBuf(tag)); return this;
    }
    setAutoPadding(p) { this._pad = p !== false; return this; }
    _transform(chunk, enc, cb) { this.update(chunk, enc); cb(); }
    _flush(cb) { try { this.push(this.final()); cb(); } catch (e) { cb(e); } }
  }
  return Cipheriv;
}
var CipherClass = null;
function cipherClass() { return CipherClass || (CipherClass = makeCipherClass()); }
c.createCipheriv = function (alg, key, iv, opts) { var C = cipherClass(); return new C(true, alg, key, iv, opts); };
c.createDecipheriv = function (alg, key, iv, opts) { var C = cipherClass(); return new C(false, alg, key, iv, opts); };
c.getCiphers = function () { return Object.keys(CIPHERS).sort(); };

// ---------------------------------------------------------------- DER
function derParse(buf, off) {
  off = off || 0;
  var tag = buf[off], p = off + 1, len = buf[p++];
  if (len === undefined) throw err('Invalid ASN.1: truncated', 'ERR_OSSL_ASN1_TOO_LONG');
  if (len & 0x80) { var n = len & 0x7f; len = 0; while (n--) len = len * 256 + buf[p++]; }
  var node = { tag: tag, start: p, end: p + len, off: off, buf: buf };
  if (node.end > buf.length) throw err('Invalid ASN.1: length exceeds data', 'ERR_OSSL_ASN1_TOO_LONG');
  node.value = buf.subarray(p, p + len); node.raw = buf.subarray(off, p + len);
  if (tag & 0x20) { node.children = []; for (var q = p; q < node.end;) { var ch = derParse(buf, q); node.children.push(ch); q = ch.end; } }
  return node;
}
function derLen(n) { if (n < 128) return Buffer.from([n]); var b = []; while (n) { b.unshift(n & 255); n = Math.floor(n / 256); } return Buffer.from([0x80 | b.length].concat(b)); }
function der(tag, parts) { var body = Buffer.concat([].concat(parts).map(function (x) { return toBuf(x); })); return Buffer.concat([Buffer.from([tag]), derLen(body.length), body]); }
function dSeq() { return der(0x30, Array.prototype.slice.call(arguments)); }
function dInt(b) { b = stripLeadingZeros(toBuf(typeof b === 'number' ? Buffer.from([b]) : b)); if (b[0] & 0x80) b = Buffer.concat([Buffer.from([0]), b]); return der(0x02, b); }
function dOct(b) { return der(0x04, b); }
function dBits(b) { return der(0x03, [Buffer.from([0]), b]); }
var dNull = Buffer.from([5, 0]);
function dOid(s) {
  var p = s.split('.').map(Number), bytes = [40 * p[0] + p[1]];
  for (var i = 2; i < p.length; i++) { var v = p[i], t = [v & 127]; while ((v = Math.floor(v / 128))) t.unshift(128 | (v & 127)); bytes = bytes.concat(t); }
  return der(0x06, Buffer.from(bytes));
}
function oidStr(node) {
  var b = node.value, parts = [Math.floor(b[0] / 40), b[0] % 40], v = 0;
  for (var i = 1; i < b.length; i++) { v = v * 128 + (b[i] & 127); if (!(b[i] & 128)) { parts.push(v); v = 0; } }
  return parts.join('.');
}
function intBuf(node) { return stripLeadingZeros(node.value); }
function bitsBuf(node) { return node.value.subarray(1); }

var OID = { rsa: '1.2.840.113549.1.1.1', rsaPss: '1.2.840.113549.1.1.10', ec: '1.2.840.10045.2.1', ed25519: '1.3.101.112', x25519: '1.3.101.110' };
var CURVES = {
  'P-256': { oid: '1.2.840.10045.3.1.7', size: 32, node: 'prime256v1', bits: 256 },
  'P-384': { oid: '1.3.132.0.34', size: 48, node: 'secp384r1', bits: 384 },
  'P-521': { oid: '1.3.132.0.35', size: 66, node: 'secp521r1', bits: 521 },
};
var CURVE_ALIAS = { 'p-256': 'P-256', prime256v1: 'P-256', secp256r1: 'P-256', 'p-384': 'P-384', secp384r1: 'P-384', 'p-521': 'P-521', secp521r1: 'P-521' };
function curveByName(n) { var k = CURVE_ALIAS[String(n).toLowerCase()]; if (!k) throw err('Invalid EC curve name ' + n, 'ERR_CRYPTO_INVALID_CURVE', TypeError); return k; }
function curveByOid(o) { for (var k in CURVES) if (CURVES[k].oid === o) return k; throw err('Unsupported EC curve ' + o, 'ERR_OSSL_EC_UNKNOWN_GROUP'); }
function curveBySize(n) { for (var k in CURVES) if (CURVES[k].size === n) return k; throw err('Unsupported EC key size', 'ERR_OSSL_EC_UNKNOWN_GROUP'); }

// ---------------------------------------------------------------- key material
// _k: { kind: 'rsa'|'ec', priv, pss?, n,e,d,p,q,dp,dq,qi (RSA) | curve,x,y,d (EC) }
function rsaFromPkcs1(der0, priv) {
  var s = derParse(der0).children;
  if (priv) return { kind: 'rsa', priv: true, n: intBuf(s[1]), e: intBuf(s[2]), d: intBuf(s[3]), p: intBuf(s[4]), q: intBuf(s[5]), dp: intBuf(s[6]), dq: intBuf(s[7]), qi: intBuf(s[8]) };
  return { kind: 'rsa', priv: false, n: intBuf(s[0]), e: intBuf(s[1]) };
}
function rsaPkcs1(k, priv) {
  if (!priv) return dSeq(dInt(k.n), dInt(k.e));
  return dSeq(dInt(0), dInt(k.n), dInt(k.e), dInt(k.d), dInt(k.p), dInt(k.q), dInt(k.dp), dInt(k.dq), dInt(k.qi));
}
function ecFromPoint(curve, point, d) {
  var size = CURVES[curve].size;
  if (point[0] !== 4 || point.length !== 1 + 2 * size) throw err('Unsupported EC point (only uncompressed points)', 'ERR_OSSL_EC_INVALID_ENCODING');
  var k = { kind: 'ec', priv: !!d, curve: curve, x: Buffer.from(point.subarray(1, 1 + size)), y: Buffer.from(point.subarray(1 + size)) };
  if (d) k.d = leftPad(d, size);
  return k;
}
function ecPoint(k) { return Buffer.concat([Buffer.from([4]), k.x, k.y]); }
function ecFromSec1(der0, curveHint) {
  var s = derParse(der0).children, d = s[1].value, curve = curveHint, pub = null;
  for (var i = 2; i < s.length; i++) {
    if (s[i].tag === 0xa0) curve = curveByOid(oidStr(s[i].children[0]));
    if (s[i].tag === 0xa1) pub = bitsBuf(s[i].children[0]);
  }
  if (!curve) curve = curveBySize(d.length);
  if (!pub) throw err('EC private key without its public point is not supported', 'ERR_OSSL_UNSUPPORTED');
  return ecFromPoint(curve, pub, d);
}
function ecSec1(k, withCurve) {
  var parts = [dInt(1), dOct(k.d)];
  if (withCurve) parts.push(der(0xa0, dOid(CURVES[k.curve].oid)));
  parts.push(der(0xa1, dBits(ecPoint(k))));
  return der(0x30, parts);
}
function algId(k) {
  if (k.kind === 'rsa') return k.pss ? dSeq(dOid(OID.rsaPss)) : dSeq(dOid(OID.rsa), dNull);
  return dSeq(dOid(OID.ec), dOid(CURVES[k.curve].oid));
}
function fromAlg(node) {
  var o = oidStr(node.children[0]);
  if (o === OID.rsa || o === OID.rsaPss) return { kind: 'rsa', pss: o === OID.rsaPss };
  if (o === OID.ec) return { kind: 'ec', curve: curveByOid(oidStr(node.children[1])) };
  if (o === OID.ed25519 || o === OID.x25519) throw err('Ed25519/X25519 keys are not supported by the Berrry iOS host', 'ERR_FEATURE_UNAVAILABLE_ON_PLATFORM');
  throw err('Unsupported key algorithm ' + o, 'ERR_OSSL_UNSUPPORTED');
}
function fromSpki(der0) {
  var s = derParse(der0).children, a = fromAlg(s[0]), bits = bitsBuf(s[1]), k;
  k = a.kind === 'rsa' ? rsaFromPkcs1(bits, false) : ecFromPoint(a.curve, bits, null);
  if (a.pss) k.pss = true;
  return k;
}
function fromPkcs8(der0) {
  var s = derParse(der0).children, a = fromAlg(s[1]), inner = s[2].value, k;
  k = a.kind === 'rsa' ? rsaFromPkcs1(inner, true) : ecFromSec1(inner, a.curve);
  if (a.pss) k.pss = true;
  return k;
}
function spki(k) { return dSeq(algId(k), dBits(k.kind === 'rsa' ? rsaPkcs1(k, false) : ecPoint(k))); }
function pkcs8(k) { return dSeq(dInt(0), algId(k), dOct(k.kind === 'rsa' ? rsaPkcs1(k, true) : ecSec1(k, false))); }
function secRaw(k) { return k.kind === 'rsa' ? rsaPkcs1(k, k.priv) : k.priv ? Buffer.concat([ecPoint(k), k.d]) : ecPoint(k); }
function publicOf(k) { var p = Object.assign({}, k, { priv: false }); delete p.d; delete p.p; delete p.q; delete p.dp; delete p.dq; delete p.qi; return p; }
function pem(label, body) { var b = body.toString('base64').replace(/(.{64})/g, '$1\n').replace(/\n$/, ''); return '-----BEGIN ' + label + '-----\n' + b + '\n-----END ' + label + '-----\n'; }
var PEM_RE = /-----BEGIN ([A-Z0-9 ]+)-----([\s\S]*?)-----END \1-----/;
function fromPem(text, wantPrivate) {
  var m = PEM_RE.exec(text);
  if (!m) throw err('error:1E08010C:DECODER routines::unsupported', 'ERR_OSSL_UNSUPPORTED');
  var label = m[1], body = Buffer.from(m[2].replace(/[^A-Za-z0-9+/=]/g, ''), 'base64');
  switch (label) {
    case 'PRIVATE KEY': return fromPkcs8(body);
    case 'RSA PRIVATE KEY': if (/Proc-Type:.*ENCRYPTED/.test(m[2])) break; return rsaFromPkcs1(body, true);
    case 'EC PRIVATE KEY': if (/Proc-Type:.*ENCRYPTED/.test(m[2])) break; return ecFromSec1(body, null);
    case 'PUBLIC KEY': return fromSpki(body);
    case 'RSA PUBLIC KEY': return rsaFromPkcs1(body, false);
    case 'CERTIFICATE': if (!wantPrivate) return new X509Certificate(body).publicKey._k; break;
    case 'ENCRYPTED PRIVATE KEY': throw err('Encrypted private keys are not supported by the Berrry iOS host', 'ERR_FEATURE_UNAVAILABLE_ON_PLATFORM');
  }
  throw err('Unsupported PEM: ' + label, 'ERR_OSSL_UNSUPPORTED');
}
function fromJwk(j) {
  if (!j || typeof j !== 'object') throw err('Invalid JWK', 'ERR_CRYPTO_INVALID_JWK', TypeError);
  if (j.kty === 'oct') return { secret: unb64u(j.k) };
  if (j.kty === 'RSA') {
    var k = { kind: 'rsa', priv: !!j.d, n: stripLeadingZeros(unb64u(j.n)), e: stripLeadingZeros(unb64u(j.e)) };
    if (j.d) ['d', 'p', 'q', 'dp', 'dq', 'qi'].forEach(function (f) { if (j[f] == null) throw err('Invalid JWK RSA key', 'ERR_CRYPTO_INVALID_JWK', TypeError); k[f] = stripLeadingZeros(unb64u(j[f])); });
    return k;
  }
  if (j.kty === 'EC') {
    var curve = curveByName(j.crv), size = CURVES[curve].size;
    var e = { kind: 'ec', priv: !!j.d, curve: curve, x: leftPad(unb64u(j.x), size), y: leftPad(unb64u(j.y), size) };
    if (j.d) e.d = leftPad(unb64u(j.d), size);
    return e;
  }
  if (j.kty === 'OKP') throw err('Ed25519/X25519 keys are not supported by the Berrry iOS host', 'ERR_FEATURE_UNAVAILABLE_ON_PLATFORM');
  throw err('Invalid JWK key type ' + j.kty, 'ERR_CRYPTO_INVALID_JWK', TypeError);
}
function toJwk(k) {
  if (k.secret) return { kty: 'oct', k: b64u(k.secret) };
  if (k.kind === 'rsa') {
    var r = { kty: 'RSA', n: b64u(k.n), e: b64u(k.e) };
    if (k.priv) ['d', 'p', 'q', 'dp', 'dq', 'qi'].forEach(function (f) { r[f] = b64u(k[f]); });
    return r;
  }
  var e = { kty: 'EC', crv: k.curve, x: b64u(k.x), y: b64u(k.y) };
  if (k.priv) e.d = b64u(k.d);
  return e;
}

class KeyObject {
  constructor(type, k) {
    if (type !== 'secret' && type !== 'public' && type !== 'private') throw err('Invalid key object type', 'ERR_INVALID_ARG_VALUE', TypeError);
    this._type = type; this._k = k;
  }
  get type() { return this._type; }
  get asymmetricKeyType() { return this._k.secret ? undefined : this._k.kind === 'rsa' ? (this._k.pss ? 'rsa-pss' : 'rsa') : 'ec'; }
  get asymmetricKeyDetails() {
    var k = this._k;
    if (k.secret) return undefined;
    if (k.kind === 'rsa') { var n = stripLeadingZeros(k.n); return { modulusLength: (n.length - 1) * 8 + (32 - Math.clz32(n[0])), publicExponent: BigInt('0x' + k.e.toString('hex')) }; }
    return { namedCurve: CURVES[k.curve].node };
  }
  get symmetricKeySize() { return this._k.secret ? this._k.secret.length : undefined; }
  export(o) {
    o = o || {};
    var k = this._k;
    if (o.format === 'jwk') return toJwk(k);
    if (k.secret) return Buffer.from(k.secret);
    if (o.cipher || o.passphrase) throw err('Encrypted key export is not supported by the Berrry iOS host', 'ERR_FEATURE_UNAVAILABLE_ON_PLATFORM');
    var fmt = o.format || 'pem', type = o.type, body, label;
    if (this._type === 'public') {
      if (type === 'pkcs1') { if (k.kind !== 'rsa') throw err('pkcs1 is only for RSA keys', 'ERR_CRYPTO_INCOMPATIBLE_KEY_OPTIONS'); body = rsaPkcs1(k, false); label = 'RSA PUBLIC KEY'; }
      else { body = spki(k); label = 'PUBLIC KEY'; }
    } else if (type === 'pkcs1') { if (k.kind !== 'rsa') throw err('pkcs1 is only for RSA keys', 'ERR_CRYPTO_INCOMPATIBLE_KEY_OPTIONS'); body = rsaPkcs1(k, true); label = 'RSA PRIVATE KEY'; }
    else if (type === 'sec1') { if (k.kind !== 'ec') throw err('sec1 is only for EC keys', 'ERR_CRYPTO_INCOMPATIBLE_KEY_OPTIONS'); body = ecSec1(k, true); label = 'EC PRIVATE KEY'; }
    else { body = pkcs8(k); label = 'PRIVATE KEY'; }
    return fmt === 'der' ? body : pem(label, body);
  }
  equals(other) {
    if (!(other instanceof KeyObject) || other._type !== this._type) return false;
    if (this._k.secret) return Buffer.compare(this._k.secret, other._k.secret) === 0;
    return Buffer.compare(secRaw(this._k), secRaw(other._k)) === 0;
  }
  toCryptoKey(alg, extractable, usages) { return importKeyObject(this, normAlg(alg), extractable, usages); }
  static from(key) { if (G.CryptoKey && key instanceof G.CryptoKey) return key._key; throw err('The "key" argument must be an instance of CryptoKey.', 'ERR_INVALID_ARG_TYPE', TypeError); }
  get [Symbol.toStringTag]() { return 'KeyObject'; }
}
function asymmetric(k) { return new KeyObject(k.priv ? 'private' : 'public', k); }
// Accepts what Node's createPrivateKey/createPublicKey/sign/verify accept.
function keyMaterial(input, wantPrivate) {
  if (input instanceof KeyObject) return input;
  if (G.CryptoKey && input instanceof G.CryptoKey) return input._key;
  var data = input, fmt = 'pem', type, enc;
  if (input && typeof input === 'object' && !Buffer.isBuffer(input) && !ArrayBuffer.isView(input) && !(input instanceof ArrayBuffer)) {
    if (input.key instanceof KeyObject) return input.key;
    if (G.CryptoKey && input.key instanceof G.CryptoKey) return input.key._key;
    data = input.key; fmt = input.format || (input.key && typeof input.key === 'object' && !Buffer.isBuffer(input.key) && !ArrayBuffer.isView(input.key) ? 'jwk' : 'pem');
    type = input.type; enc = input.encoding;
    if (input.passphrase != null && input.passphrase !== '' && fmt !== 'jwk') {
      // Unencrypted keys ignore a passphrase in Node too; encrypted ones fail below.
    }
  }
  var k;
  if (fmt === 'jwk') k = fromJwk(data);
  else if (fmt === 'der') {
    var b = toBuf(data, enc);
    if (type === 'pkcs1') k = rsaFromPkcs1(b, wantPrivate);
    else if (type === 'sec1') k = ecFromSec1(b, null);
    else if (type === 'pkcs8') k = fromPkcs8(b);
    else if (type === 'spki') k = fromSpki(b);
    else throw err('The "type" option is required for DER keys', 'ERR_INVALID_ARG_VALUE', TypeError);
  } else k = fromPem(toBuf(data, enc).toString('latin1'), wantPrivate);
  if (k.secret) return new KeyObject('secret', k);
  return asymmetric(k);
}
c.KeyObject = KeyObject;
c.createSecretKey = function (key, enc) { return new KeyObject('secret', { secret: Buffer.from(toBuf(key, enc)) }); };
c.createPrivateKey = function (input) {
  var k = keyMaterial(input, true);
  if (k.type !== 'private') throw err('error:1E08010C:DECODER routines::unsupported', 'ERR_OSSL_UNSUPPORTED');
  return k;
};
c.createPublicKey = function (input) {
  var k = keyMaterial(input, false);
  if (k.type === 'secret') throw err('Invalid key object type secret, expected private or public.', 'ERR_CRYPTO_INVALID_KEY_OBJECT_TYPE', TypeError);
  return k.type === 'public' ? k : new KeyObject('public', publicOf(k._k));
};

// ---------------------------------------------------------------- signatures
var C = c.constants;
Object.assign(C, { RSA_PKCS1_PADDING: 1, RSA_NO_PADDING: 3, RSA_PKCS1_OAEP_PADDING: 4, RSA_X931_PADDING: 5, RSA_PKCS1_PSS_PADDING: 6,
  RSA_PSS_SALTLEN_DIGEST: -1, RSA_PSS_SALTLEN_MAX_SIGN: -2, RSA_PSS_SALTLEN_AUTO: -2, POINT_CONVERSION_COMPRESSED: 2,
  POINT_CONVERSION_UNCOMPRESSED: 4, POINT_CONVERSION_HYBRID: 6, defaultCoreCipherList: '', defaultCipherList: '' });
function curveSize(k) { return CURVES[k.curve].size; }
function derToP1363(sig, size) {
  var s = derParse(Buffer.from(sig)).children;
  return Buffer.concat([leftPad(s[0].value, size), leftPad(s[1].value, size)]);
}
function p1363ToDer(sig, size) {
  sig = toBuf(sig);
  if (sig.length !== 2 * size) return null;
  return dSeq(dInt(sig.subarray(0, size)), dInt(sig.subarray(size)));
}
function sigAlg(k, digest, padding) {
  if (k.kind === 'ec') return 'ecdsa-' + digest;
  return (padding === C.RSA_PKCS1_PSS_PADDING || (padding == null && k.pss) ? 'rsa-pss-' : 'rsa-pkcs1-') + digest;
}
function opt(input, name) { return input && typeof input === 'object' && !(input instanceof KeyObject) && !Buffer.isBuffer(input) && !ArrayBuffer.isView(input) ? input[name] : undefined; }
function doSign(alg, data, keyInput) {
  var key = c.createPrivateKey(keyInput), k = key._k, digest = digestName(alg);
  var sig = Buffer.from(H.pkSign(k.kind, secRaw(k), sigAlg(k, digest, opt(keyInput, 'padding')), toBuf(data)));
  if (k.kind === 'ec' && opt(keyInput, 'dsaEncoding') === 'ieee-p1363') sig = derToP1363(sig, curveSize(k));
  return sig;
}
function doVerify(alg, data, keyInput, signature) {
  var key = keyMaterial(keyInput, false);
  if (key.type === 'private') key = new KeyObject('public', publicOf(key._k));
  if (key.type !== 'public') throw err('Invalid key object type ' + key.type, 'ERR_CRYPTO_INVALID_KEY_OBJECT_TYPE', TypeError);
  var k = key._k, sig = toBuf(signature);
  if (k.kind === 'ec' && opt(keyInput, 'dsaEncoding') === 'ieee-p1363') { sig = p1363ToDer(sig, curveSize(k)); if (!sig) return false; }
  return !!H.pkVerify(k.kind, secRaw(k), sigAlg(k, digestName(alg), opt(keyInput, 'padding')), toBuf(data), sig);
}
class Sign {
  constructor(alg) { this._alg = alg; this._parts = []; }
  update(d, enc) { this._parts.push(Buffer.from(toBuf(d, enc))); return this; }
  write(d, enc) { this.update(d, enc); return true; }
  end(d, enc) { if (d) this.update(d, enc); return this; }
  on() { return this; } once() { return this; }
  sign(key, enc) { return out(doSign(this._alg, Buffer.concat(this._parts), key), enc); }
  verify(key, sig, enc) { return doVerify(this._alg, Buffer.concat(this._parts), key, typeof sig === 'string' ? Buffer.from(sig, enc || 'utf8') : sig); }
}
c.Sign = Sign; c.Verify = Sign;
c.createSign = function (alg) { return new Sign(alg); };
c.createVerify = function (alg) { return new Sign(alg); };
c.sign = function (alg, data, key, cb) {
  if (typeof cb === 'function') { var r, e = null; try { r = doSign(alg, data, key); } catch (x) { e = x; } G.setImmediate(cb, e, r); return; }
  return doSign(alg, data, key);
};
c.verify = function (alg, data, key, sig, cb) {
  if (typeof cb === 'function') { var r, e = null; try { r = doVerify(alg, data, key, sig); } catch (x) { e = x; } G.setImmediate(cb, e, r); return; }
  return doVerify(alg, data, key, sig);
};
function rsaCrypt(encrypt, usePrivate, keyInput, data) {
  var key = usePrivate ? c.createPrivateKey(keyInput) : keyMaterial(keyInput, false), k = key._k;
  if (k.kind !== 'rsa') throw err('RSA encryption needs an RSA key', 'ERR_OSSL_UNSUPPORTED');
  if (!usePrivate && key.type === 'private') k = publicOf(k);
  var padding = opt(keyInput, 'padding'); if (padding == null) padding = C.RSA_PKCS1_OAEP_PADDING;
  var alg = padding === C.RSA_PKCS1_PADDING ? 'rsa-pkcs1-encrypt' : padding === C.RSA_PKCS1_OAEP_PADDING ? 'rsa-oaep-' + digestName(opt(keyInput, 'oaepHash') || 'sha1') : null;
  if (!alg || opt(keyInput, 'oaepLabel')) throw err('Unsupported RSA padding', 'ERR_FEATURE_UNAVAILABLE_ON_PLATFORM');
  return Buffer.from(H.pkCrypt('rsa', usePrivate, secRaw(k), alg, toBuf(data), encrypt));
}
c.publicEncrypt = function (key, data) { return rsaCrypt(true, false, key, data); };
c.privateDecrypt = function (key, data) { return rsaCrypt(false, true, key, data); };

// ---------------------------------------------------------------- key generation
function rawToKey(kind, curve, privRaw, pubRaw) {
  privRaw = Buffer.from(privRaw); pubRaw = Buffer.from(pubRaw);
  if (kind === 'rsa') return [rsaFromPkcs1(privRaw, true), rsaFromPkcs1(pubRaw, false)];
  var size = CURVES[curve].size;
  return [ecFromPoint(curve, privRaw.subarray(0, 1 + 2 * size), privRaw.subarray(1 + 2 * size)), ecFromPoint(curve, pubRaw, null)];
}
function genPair(type, o) {
  o = o || {};
  var kind, curve, bits;
  if (type === 'rsa' || type === 'rsa-pss') {
    kind = 'rsa'; bits = o.modulusLength;
    if (!(bits >= 1024)) throw err('The "options.modulusLength" property must be >= 1024', 'ERR_OUT_OF_RANGE', RangeError);
    if (o.publicExponent != null && o.publicExponent !== 65537) throw err('Only publicExponent 65537 is supported by the Berrry iOS host', 'ERR_FEATURE_UNAVAILABLE_ON_PLATFORM');
  } else if (type === 'ec') { kind = 'ec'; curve = curveByName(o.namedCurve); bits = CURVES[curve].bits; }
  else throw err('Unsupported key type ' + type + ' (the Berrry iOS host generates rsa and ec keys)', 'ERR_FEATURE_UNAVAILABLE_ON_PLATFORM');
  var raw = H.pkGenerate(kind, bits), ks = rawToKey(kind, curve, raw[0], raw[1]);
  if (type === 'rsa-pss') { ks[0].pss = ks[1].pss = true; }
  var priv = asymmetric(ks[0]), pub = asymmetric(ks[1]);
  return {
    publicKey: o.publicKeyEncoding ? pub.export(o.publicKeyEncoding) : pub,
    privateKey: o.privateKeyEncoding ? priv.export(o.privateKeyEncoding) : priv,
  };
}
c.generateKeyPairSync = genPair;
c.generateKeyPair = function (type, o, cb) {
  if (typeof o === 'function') { cb = o; o = {}; }
  G.setImmediate(function () { var r, e = null; try { r = genPair(type, o); } catch (x) { e = x; } if (e) cb(e); else cb(null, r.publicKey, r.privateKey); });
};
function genSecret(type, o) {
  var len = o && o.length;
  if (type === 'aes' && [128, 192, 256].indexOf(len) < 0) throw err('The "options.length" property must be one of: 128, 192, 256', 'ERR_INVALID_ARG_VALUE', RangeError);
  if (type !== 'aes' && type !== 'hmac') throw err('Invalid key type ' + type, 'ERR_INVALID_ARG_VALUE', TypeError);
  return c.createSecretKey(c.randomBytes(Math.ceil(len / 8)));
}
c.generateKeySync = genSecret;
c.generateKey = function (type, o, cb) { G.setImmediate(function () { var r, e = null; try { r = genSecret(type, o); } catch (x) { e = x; } cb(e, r); }); };

// ---------------------------------------------------------------- KDFs
function pbkdf2Sync(password, salt, iterations, keylen, digest) {
  return Buffer.from(H.pbkdf2(digest || 'sha1', toBuf(password), toBuf(salt), iterations, keylen));
}
c.pbkdf2Sync = pbkdf2Sync;
c.pbkdf2 = function (password, salt, iterations, keylen, digest, cb) {
  if (typeof digest === 'function') { cb = digest; digest = 'sha1'; }
  G.setImmediate(function () { var r, e = null; try { r = pbkdf2Sync(password, salt, iterations, keylen, digest); } catch (x) { e = x; } cb(e, r); });
};
function hkdfBytes(digest, ikm, salt, info, keylen) {
  digest = digestName(digest);
  var hashLen = { sha1: 20, sha224: 28, sha256: 32, sha384: 48, sha512: 64 }[digest];
  if (keylen > 255 * hashLen) throw err('Invalid key length', 'ERR_CRYPTO_INVALID_KEYLEN', RangeError);
  salt = toBuf(salt); if (!salt.length) salt = Buffer.alloc(hashLen);
  var prk = Buffer.from(H.hmac(digest, salt, toBuf(ikm))), t = Buffer.alloc(0), okm = [], n = 0;
  for (var i = 1; n < keylen; i++) { t = Buffer.from(H.hmac(digest, prk, Buffer.concat([t, toBuf(info), Buffer.from([i])]))); okm.push(t); n += t.length; }
  return Buffer.concat(okm).subarray(0, keylen);
}
function ikmOf(k) { return k instanceof KeyObject ? k._k.secret : toBuf(k); }
c.hkdfSync = function (digest, ikm, salt, info, keylen) { var b = hkdfBytes(digest, ikmOf(ikm), salt, info, keylen); return b.buffer.slice(b.byteOffset, b.byteOffset + b.length); };
c.hkdf = function (digest, ikm, salt, info, keylen, cb) { G.setImmediate(function () { var r, e = null; try { r = c.hkdfSync(digest, ikm, salt, info, keylen); } catch (x) { e = x; } cb(e, r); }); };

// ---------------------------------------------------------------- X509Certificate
var NAME_OIDS = { '2.5.4.3': 'CN', '2.5.4.6': 'C', '2.5.4.7': 'L', '2.5.4.8': 'ST', '2.5.4.10': 'O', '2.5.4.11': 'OU', '2.5.4.5': 'serialNumber',
  '2.5.4.4': 'SN', '2.5.4.42': 'GN', '2.5.4.12': 'title', '2.5.4.9': 'street', '2.5.4.17': 'postalCode', '2.5.4.15': 'businessCategory',
  '2.5.4.46': 'dnQualifier', '2.5.4.65': 'pseudonym', '2.5.4.97': 'organizationIdentifier', '1.2.840.113549.1.9.1': 'emailAddress',
  '0.9.2342.19200300.100.1.25': 'DC', '0.9.2342.19200300.100.1.1': 'UID', '1.3.6.1.4.1.311.60.2.1.3': 'jurisdictionC',
  '1.3.6.1.4.1.311.60.2.1.2': 'jurisdictionST', '1.3.6.1.4.1.311.60.2.1.1': 'jurisdictionL' };
var SIG_OIDS = { '1.2.840.113549.1.1.5': ['rsa', 'sha1'], '1.2.840.113549.1.1.11': ['rsa', 'sha256'], '1.2.840.113549.1.1.12': ['rsa', 'sha384'],
  '1.2.840.113549.1.1.13': ['rsa', 'sha512'], '1.2.840.113549.1.1.14': ['rsa', 'sha224'], '1.2.840.10045.4.1': ['ec', 'sha1'],
  '1.2.840.10045.4.3.1': ['ec', 'sha224'], '1.2.840.10045.4.3.2': ['ec', 'sha256'], '1.2.840.10045.4.3.3': ['ec', 'sha384'], '1.2.840.10045.4.3.4': ['ec', 'sha512'] };
var HASH_OIDS = { '1.3.14.3.2.26': 'sha1', '2.16.840.1.101.3.4.2.1': 'sha256', '2.16.840.1.101.3.4.2.2': 'sha384', '2.16.840.1.101.3.4.2.3': 'sha512', '2.16.840.1.101.3.4.2.4': 'sha224' };
function asn1String(n) {
  var v = n.value;
  if (n.tag === 0x1e) { var s = ''; for (var i = 0; i + 1 < v.length; i += 2) s += String.fromCharCode(v[i] << 8 | v[i + 1]); return s; }
  if (n.tag === 0x14) return v.toString('latin1');
  return v.toString('utf8');
}
function parseName(node) {
  var pairs = [];
  (node.children || []).forEach(function (set) { (set.children || []).forEach(function (atv) {
    var o = oidStr(atv.children[0]); pairs.push([NAME_OIDS[o] || o, asn1String(atv.children[1])]);
  }); });
  return pairs;
}
function parseTime(n) {
  var s = n.value.toString('latin1'), y, rest;
  if (n.tag === 0x17) { y = +s.slice(0, 2); y += y < 50 ? 2000 : 1900; rest = s.slice(2); } else { y = +s.slice(0, 4); rest = s.slice(4); }
  return new Date(Date.UTC(y, +rest.slice(0, 2) - 1, +rest.slice(2, 4), +rest.slice(4, 6), +rest.slice(6, 8), +rest.slice(8, 10) || 0));
}
var MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
function opensslTime(d) {
  function p(n) { return (n < 10 ? '0' : '') + n; }
  var day = d.getUTCDate();
  return MONTHS[d.getUTCMonth()] + ' ' + (day < 10 ? ' ' : '') + day + ' ' + p(d.getUTCHours()) + ':' + p(d.getUTCMinutes()) + ':' + p(d.getUTCSeconds()) + ' ' + d.getUTCFullYear() + ' GMT';
}
function colonHex(b) { return b.toString('hex').toUpperCase().replace(/(..)(?!$)/g, '$1:'); }
function ipString(b) {
  if (b.length === 4) return Array.prototype.join.call(b, '.');
  var parts = []; for (var i = 0; i < 16; i += 2) parts.push((b[i] << 8 | b[i + 1]).toString(16));
  return parts.join(':').toUpperCase();
}
class X509Certificate {
  constructor(buffer) {
    var raw = toBuf(buffer), text = raw.toString('latin1');
    if (/-----BEGIN CERTIFICATE-----/.test(text)) {
      var m = /-----BEGIN CERTIFICATE-----([\s\S]*?)-----END CERTIFICATE-----/.exec(text);
      if (!m) throw err('error:0680007B:asn1 encoding routines::header too long', 'ERR_OSSL_ASN1_HEADER_TOO_LONG');
      raw = Buffer.from(m[1].replace(/[^A-Za-z0-9+/=]/g, ''), 'base64');
    }
    var root;
    try { root = derParse(Buffer.from(raw)); } catch (e) { throw err('error:0680007B:asn1 encoding routines::header too long', 'ERR_OSSL_ASN1_HEADER_TOO_LONG'); }
    if (root.tag !== 0x30 || !root.children || root.children.length !== 3 || root.children[0].tag !== 0x30) throw err('error:0680007B:asn1 encoding routines::wrong tag', 'ERR_OSSL_ASN1_WRONG_TAG');
    var tbs = root.children[0], f = tbs.children, i = f[0].tag === 0xa0 ? 1 : 0;
    this._raw = Buffer.from(root.raw);
    this._tbs = tbs.raw; this._sigAlg = root.children[1]; this._sig = bitsBuf(root.children[2]);
    this._serial = f[i].value; this._issuer = parseName(f[i + 2]); this._subject = parseName(f[i + 4]);
    this._from = parseTime(f[i + 3].children[0]); this._to = parseTime(f[i + 3].children[1]);
    this._spki = f[i + 5].raw;
    this._ext = Object.create(null);
    for (var j = i + 6; j < f.length; j++) if (f[j].tag === 0xa3) f[j].children[0].children.forEach(function (e) {
      var o = oidStr(e.children[0]); this._ext[o] = e.children[e.children.length - 1].value;
    }, this);
  }
  get raw() { return Buffer.from(this._raw); }
  get subject() { return this._subject.map(function (p) { return p[0] + '=' + p[1]; }).join('\n'); }
  get issuer() { return this._issuer.map(function (p) { return p[0] + '=' + p[1]; }).join('\n'); }
  get validFrom() { return opensslTime(this._from); }
  get validTo() { return opensslTime(this._to); }
  get validFromDate() { return new Date(this._from); }
  get validToDate() { return new Date(this._to); }
  get serialNumber() { return stripLeadingZeros(this._serial).toString('hex').toUpperCase(); }
  get fingerprint() { return colonHex(Buffer.from(H.digest('sha1', this._raw))); }
  get fingerprint256() { return colonHex(Buffer.from(H.digest('sha256', this._raw))); }
  get fingerprint512() { return colonHex(Buffer.from(H.digest('sha512', this._raw))); }
  get publicKey() { return new KeyObject('public', fromSpki(Buffer.from(this._spki))); }
  get ca() { var b = this._ext['2.5.29.19']; if (!b) return false; var s = derParse(b).children || []; return !!(s[0] && s[0].tag === 0x01 && s[0].value[0]); }
  get keyUsage() {
    var b = this._ext['2.5.29.37']; if (!b) return undefined;
    return derParse(b).children.map(oidStr);
  }
  _sans() {
    var b = this._ext['2.5.29.17']; if (!b) return [];
    return derParse(b).children.map(function (n) {
      var t = n.tag & 0x1f;
      if (t === 2) return ['DNS', n.value.toString('latin1')];
      if (t === 1) return ['email', n.value.toString('latin1')];
      if (t === 6) return ['URI', n.value.toString('latin1')];
      if (t === 7) return ['IP Address', ipString(n.value)];
      return null;
    }).filter(Boolean);
  }
  get subjectAltName() { var s = this._sans(); return s.length ? s.map(function (p) { return p[0] + ':' + p[1]; }).join(', ') : undefined; }
  get infoAccess() { return undefined; }
  get issuerCertificate() { return undefined; }
  checkHost(name, o) {
    name = String(name).toLowerCase();
    var wild = !o || o.wildcards !== false, subj = (o && o.subject) || 'default';
    var dns = this._sans().filter(function (p) { return p[0] === 'DNS'; }).map(function (p) { return p[1]; });
    var cands = dns.slice();
    if (subj === 'always' || (subj === 'default' && !dns.length)) this._subject.forEach(function (p) { if (p[0] === 'CN') cands.push(p[1]); });
    for (var i = 0; i < cands.length; i++) {
      var c0 = cands[i].toLowerCase();
      if (c0 === name) return cands[i];
      if (wild && c0.slice(0, 2) === '*.' && name.indexOf('.') > 0 && name.slice(name.indexOf('.')) === c0.slice(1)) return cands[i];
    }
    return undefined;
  }
  checkEmail(email) { email = String(email).toLowerCase(); var s = this._sans().filter(function (p) { return p[0] === 'email' && p[1].toLowerCase() === email; }); return s.length ? s[0][1] : undefined; }
  checkIP(ip) { var s = this._sans().filter(function (p) { return p[0] === 'IP Address' && p[1].toLowerCase() === String(ip).toLowerCase(); }); return s.length ? s[0][1] : undefined; }
  checkIssued(other) { return other instanceof X509Certificate && this.issuer === other.subject; }
  checkPrivateKey(pk) {
    var k = c.createPrivateKey(pk)._k, p = this.publicKey._k;
    if (k.kind !== p.kind) return false;
    return k.kind === 'rsa' ? Buffer.compare(k.n, p.n) === 0 && Buffer.compare(k.e, p.e) === 0 : k.curve === p.curve && Buffer.compare(k.x, p.x) === 0 && Buffer.compare(k.y, p.y) === 0;
  }
  verify(publicKey) {
    var key = keyMaterial(publicKey, false); if (key.type === 'private') key = new KeyObject('public', publicOf(key._k));
    var o = oidStr(this._sigAlg.children[0]), a = SIG_OIDS[o], padding;
    if (!a && o === OID.rsaPss) {
      var hashOid = '2.16.840.1.101.3.4.2.1';
      try { var params = this._sigAlg.children[1].children[0]; hashOid = oidStr(params.children[0].children[0]); } catch (_) {}
      a = ['rsa', HASH_OIDS[hashOid] || 'sha256']; padding = C.RSA_PKCS1_PSS_PADDING;
    }
    if (!a || a[0] !== key._k.kind) return false;
    try { return doVerify(a[1], this._tbs, { key: key, padding: padding }, this._sig); } catch (_) { return false; }
  }
  toString() { return pem('CERTIFICATE', this._raw); }
  toJSON() { return this.toString(); }
  toLegacyObject() {
    function obj(pairs) { var o = Object.create(null); pairs.forEach(function (p) { if (o[p[0]] === undefined) o[p[0]] = p[1]; else o[p[0]] = [].concat(o[p[0]], p[1]); }); return o; }
    var k = this.publicKey._k, r = { subject: obj(this._subject), issuer: obj(this._issuer), subjectaltname: this.subjectAltName, ca: this.ca,
      valid_from: this.validFrom, valid_to: this.validTo, fingerprint: this.fingerprint, fingerprint256: this.fingerprint256,
      fingerprint512: this.fingerprint512, serialNumber: this.serialNumber, raw: this.raw };
    if (k.kind === 'rsa') { r.modulus = k.n.toString('hex').toUpperCase(); r.exponent = '0x' + BigInt('0x' + k.e.toString('hex')).toString(16); r.bits = this.publicKey.asymmetricKeyDetails.modulusLength; }
    else { r.pubkey = ecPoint(k); r.asn1Curve = CURVES[k.curve].node; r.nistCurve = k.curve; r.bits = CURVES[k.curve].bits; }
    return r;
  }
}
c.X509Certificate = X509Certificate;

// ---------------------------------------------------------------- WebCrypto
var subtle = G.crypto.subtle;
class CryptoKey {
  constructor(type, extractable, algorithm, usages, key) { this.type = type; this.extractable = extractable; this.algorithm = algorithm; this.usages = usages; Object.defineProperty(this, '_key', { value: key }); }
  get [Symbol.toStringTag]() { return 'CryptoKey'; }
}
G.CryptoKey = CryptoKey;
var HASH_LEN = { 'SHA-1': 20, 'SHA-256': 32, 'SHA-384': 48, 'SHA-512': 64 };
var HASH_BLOCK = { 'SHA-1': 64, 'SHA-256': 64, 'SHA-384': 128, 'SHA-512': 128 };
var ALG_NAMES = ['HMAC', 'AES-GCM', 'AES-CBC', 'AES-CTR', 'AES-KW', 'RSASSA-PKCS1-v1_5', 'RSA-PSS', 'RSA-OAEP', 'ECDSA', 'ECDH', 'HKDF', 'PBKDF2', 'Ed25519', 'X25519'];
function normHash(h) {
  var n = String(h && h.name || h).toUpperCase().replace(/^SHA(\d)/, 'SHA-$1');
  if (!HASH_LEN[n]) throw domErr('Unrecognized hash ' + n, 'NotSupportedError');
  return n;
}
function normAlg(a) {
  var o = typeof a === 'string' ? { name: a } : Object.assign({}, a);
  var up = String(o.name).toUpperCase(), name = null;
  for (var i = 0; i < ALG_NAMES.length; i++) if (ALG_NAMES[i].toUpperCase() === up) name = ALG_NAMES[i];
  if (!name) throw domErr('Unrecognized algorithm name', 'NotSupportedError');
  if (name === 'Ed25519' || name === 'X25519' || name === 'AES-KW') throw domErr(name + ' is not supported by the Berrry iOS host', 'NotSupportedError');
  o.name = name;
  if (o.hash) o.hash = { name: normHash(o.hash) };
  if (o.namedCurve) o.namedCurve = curveByName(o.namedCurve);
  return o;
}
function hashDigest(h) { return h.name.replace('-', '').toLowerCase(); }
function bytes(d) { return toBuf(d); }
function ab(b) { b = toBuf(b); return b.buffer.slice(b.byteOffset, b.byteOffset + b.length); }
function keyAlgorithm(alg, key) {
  var k = key._k, a = { name: alg.name };
  if (k.secret) {
    if (alg.name === 'HMAC') { a.hash = alg.hash; a.length = k.secret.length * 8; }
    else if (/^AES/.test(alg.name)) a.length = k.secret.length * 8;
    return a;
  }
  if (k.kind === 'rsa') {
    a.modulusLength = key.asymmetricKeyDetails.modulusLength;
    a.publicExponent = new Uint8Array(k.e); a.hash = alg.hash;
  } else a.namedCurve = k.curve;
  return a;
}
function importKeyObject(key, alg, extractable, usages) {
  var k = key._k;
  if (k.secret) {
    if (/^RSA|^EC/.test(alg.name)) throw domErr('Invalid key for ' + alg.name, 'DataError');
    if (/^AES/.test(alg.name) && [16, 24, 32].indexOf(k.secret.length) < 0) throw domErr('Invalid AES key length', 'DataError');
    if (alg.name === 'HMAC' && !alg.hash) throw domErr('HMAC needs a hash', 'TypeError');
  } else if ((k.kind === 'rsa') !== /^RSA/.test(alg.name) || (k.kind === 'ec') !== /^EC/.test(alg.name)) throw domErr('Invalid key for ' + alg.name, 'DataError');
  if (k.kind === 'ec' && alg.namedCurve && alg.namedCurve !== k.curve) throw domErr('Named curve mismatch', 'DataError');
  return new CryptoKey(key.type, !!extractable, keyAlgorithm(alg, key), Array.from(usages || []), key);
}
subtle.importKey = function (format, keyData, algorithm, extractable, usages) {
  return Promise.resolve().then(function () {
    var alg = normAlg(algorithm), key;
    if (format === 'raw') {
      var b = Buffer.from(bytes(keyData));
      if (alg.name === 'ECDSA' || alg.name === 'ECDH') key = new KeyObject('public', ecFromPoint(alg.namedCurve, b, null));
      else key = new KeyObject('secret', { secret: b });
    } else if (format === 'jwk') key = keyMaterial({ key: keyData, format: 'jwk' }, false);
    else if (format === 'spki') key = asymmetric(fromSpki(Buffer.from(bytes(keyData))));
    else if (format === 'pkcs8') key = asymmetric(fromPkcs8(Buffer.from(bytes(keyData))));
    else throw domErr('Unsupported key format ' + format, 'NotSupportedError');
    return importKeyObject(key, alg, extractable, usages);
  });
};
subtle.exportKey = function (format, ck) {
  return Promise.resolve().then(function () {
    if (!ck.extractable) throw domErr('key is not extractable', 'InvalidAccessError');
    var key = ck._key, k = key._k;
    if (format === 'jwk') {
      var j = toJwk(k), a = ck.algorithm, h = a.hash && a.hash.name.replace('SHA-', '');
      if (a.name === 'HMAC') j.alg = 'HS' + h;
      else if (/^AES-/.test(a.name)) j.alg = 'A' + a.length + a.name.slice(4);
      else if (a.name === 'RSASSA-PKCS1-v1_5') j.alg = 'RS' + h;
      else if (a.name === 'RSA-PSS') j.alg = 'PS' + h;
      else if (a.name === 'RSA-OAEP') j.alg = h === '1' ? 'RSA-OAEP' : 'RSA-OAEP-' + h;
      j.ext = true; j.key_ops = ck.usages.slice();
      return j;
    }
    if (format === 'raw') return ab(k.secret ? k.secret : ecPoint(k));
    if (format === 'spki') return ab(spki(k));
    if (format === 'pkcs8') { if (!k.priv) throw domErr('not a private key', 'InvalidAccessError'); return ab(pkcs8(k)); }
    throw domErr('Unsupported key format ' + format, 'NotSupportedError');
  });
};
subtle.generateKey = function (algorithm, extractable, usages) {
  return Promise.resolve().then(function () {
    var alg = normAlg(algorithm);
    if (alg.name === 'HMAC' || /^AES/.test(alg.name)) {
      var len = alg.length || (alg.name === 'HMAC' ? HASH_BLOCK[alg.hash.name] * 8 : 0);
      if (/^AES/.test(alg.name) && [128, 192, 256].indexOf(len) < 0) throw domErr('AES key length must be 128, 192 or 256 bits', 'OperationError');
      return importKeyObject(c.createSecretKey(c.randomBytes(Math.ceil(len / 8))), alg, extractable, usages);
    }
    var pair = /^RSA/.test(alg.name) ? genPair('rsa', { modulusLength: alg.modulusLength, publicExponent: alg.publicExponent ? Number(BigInt('0x' + (Buffer.from(bytes(alg.publicExponent)).toString('hex') || '0'))) : 65537 })
                                     : genPair('ec', { namedCurve: alg.namedCurve });
    var privU = [], pubU = [];
    (usages || []).forEach(function (u) { (/sign|decrypt|unwrapKey|deriveKey|deriveBits/.test(u) ? privU : pubU).push(u); });
    return { publicKey: importKeyObject(pair.publicKey, alg, true, pubU), privateKey: importKeyObject(pair.privateKey, alg, extractable, privU) };
  });
};
function sigParams(alg, ck) {
  var hash = (alg.hash || ck.algorithm.hash || { name: 'SHA-256' }).name, d = hashDigest({ name: hash });
  if (alg.name === 'ECDSA') return ['ecdsa-' + d, CURVES[ck._key._k.curve].size];
  return [(alg.name === 'RSA-PSS' ? 'rsa-pss-' : 'rsa-pkcs1-') + d, 0];
}
subtle.sign = function (algorithm, ck, data) {
  return Promise.resolve().then(function () {
    var alg = normAlg(algorithm), k = ck._key._k;
    if (alg.name === 'HMAC') return H.hmac(hashDigest(ck.algorithm.hash), k.secret, bytes(data));
    if (!k.priv) throw domErr('key is not a private key', 'InvalidAccessError');
    var p = sigParams(alg, ck), sig = Buffer.from(H.pkSign(k.kind, secRaw(k), p[0], bytes(data)));
    return ab(alg.name === 'ECDSA' ? derToP1363(sig, p[1]) : sig);
  });
};
subtle.verify = function (algorithm, ck, signature, data) {
  return Promise.resolve().then(function () {
    var alg = normAlg(algorithm), k = ck._key._k, sig = Buffer.from(bytes(signature));
    if (alg.name === 'HMAC') { var mac = Buffer.from(H.hmac(hashDigest(ck.algorithm.hash), k.secret, bytes(data))); return mac.length === sig.length && c.timingSafeEqual(mac, sig); }
    if (k.priv) k = publicOf(k);
    var p = sigParams(alg, ck);
    if (alg.name === 'ECDSA') { sig = p1363ToDer(sig, p[1]); if (!sig) return false; }
    return !!H.pkVerify(k.kind, secRaw(k), p[0], bytes(data), sig);
  });
};
function aesOp(encrypt, alg, k, data) {
  var key = k.secret, d = bytes(data);
  if (alg.name === 'AES-GCM') {
    var tagLen = (alg.tagLength || 128) / 8, aad = alg.additionalData ? bytes(alg.additionalData) : Buffer.alloc(0);
    if (encrypt) { var r = H.gcm(true, key, bytes(alg.iv), aad, d, null, tagLen); return ab(Buffer.concat([Buffer.from(r[0]), Buffer.from(r[1])])); }
    if (d.length < tagLen) throw domErr('The provided data is too small.', 'OperationError');
    try { return H.gcm(false, key, bytes(alg.iv), aad, d.subarray(0, d.length - tagLen), d.subarray(d.length - tagLen), tagLen); }
    catch (e) { throw domErr('The operation failed for an operation-specific reason', 'OperationError'); }
  }
  if (alg.name === 'AES-CBC') {
    try { return H.cipher('cbc', encrypt, key, bytes(alg.iv), d, true); } catch (e) { throw domErr('The operation failed for an operation-specific reason', 'OperationError'); }
  }
  if (alg.name === 'AES-CTR') return H.cipher('ctr', encrypt, key, bytes(alg.counter), d, false);
  throw domErr('Unsupported algorithm ' + alg.name, 'NotSupportedError');
}
function cryptOp(encrypt) {
  return function (algorithm, ck, data) {
    return Promise.resolve().then(function () {
      var alg = normAlg(algorithm), k = ck._key._k;
      if (alg.name === 'RSA-OAEP') {
        if (alg.label && bytes(alg.label).length) throw domErr('RSA-OAEP labels are not supported by the Berrry iOS host', 'NotSupportedError');
        var r = H.pkCrypt('rsa', !encrypt, secRaw(encrypt && k.priv ? publicOf(k) : k), 'rsa-oaep-' + hashDigest(ck.algorithm.hash), bytes(data), encrypt);
        return r;
      }
      var res = aesOp(encrypt, alg, k, data);
      return Array.isArray(res) ? res[0] : res;
    });
  };
}
subtle.encrypt = cryptOp(true);
subtle.decrypt = cryptOp(false);
function deriveBitsNow(alg, ck, length) {
  var k = ck._key._k;
  if (alg.name === 'ECDH') {
    var pub = alg.public && alg.public._key._k;
    if (!pub || pub.kind !== 'ec' || pub.curve !== k.curve) throw domErr('ECDH needs a public key on the same curve', 'InvalidAccessError');
    var s = Buffer.from(H.ecdh(secRaw(k), ecPoint(pub)));
    if (length == null) return s;
    if (length > s.length * 8) throw domErr('length too long', 'OperationError');
    return s.subarray(0, Math.ceil(length / 8));
  }
  if (length == null || length % 8) throw domErr('length must be a multiple of 8', 'OperationError');
  if (alg.name === 'HKDF') return hkdfBytes(hashDigest(alg.hash), k.secret, bytes(alg.salt), bytes(alg.info), length / 8);
  if (alg.name === 'PBKDF2') return Buffer.from(H.pbkdf2(hashDigest(alg.hash), k.secret, bytes(alg.salt), alg.iterations, length / 8));
  throw domErr('Unsupported algorithm ' + alg.name, 'NotSupportedError');
}
subtle.deriveBits = function (algorithm, ck, length) {
  return Promise.resolve().then(function () { return ab(deriveBitsNow(normAlg(algorithm), ck, length)); });
};
subtle.deriveKey = function (algorithm, ck, derivedAlg, extractable, usages) {
  return Promise.resolve().then(function () {
    var d = normAlg(derivedAlg), len = d.length || (d.name === 'HMAC' ? HASH_BLOCK[d.hash.name] * 8 : 0);
    var bits = deriveBitsNow(normAlg(algorithm), ck, len);
    return importKeyObject(c.createSecretKey(bits), d, extractable, usages);
  });
};
subtle.wrapKey = function (format, key, wrappingKey, wrapAlg) {
  return subtle.exportKey(format, key).then(function (data) {
    if (format === 'jwk') data = Buffer.from(JSON.stringify(data));
    return subtle.encrypt(wrapAlg, wrappingKey, data);
  });
};
subtle.unwrapKey = function (format, wrapped, unwrappingKey, unwrapAlg, keyAlg, extractable, usages) {
  return subtle.decrypt(unwrapAlg, unwrappingKey, wrapped).then(function (data) {
    if (format === 'jwk') data = JSON.parse(Buffer.from(data).toString('utf8'));
    return subtle.importKey(format, data, keyAlg, extractable, usages);
  });
};
var origDigest = subtle.digest;
subtle.digest = function (alg, data) { return Promise.resolve().then(function () { return origDigest(normHash(alg), data); }); };
c.webcrypto = G.crypto; c.subtle = subtle;
G.crypto.CryptoKey = CryptoKey;
return c;
};
