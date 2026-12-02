// berrry-claude-ios-flat 0 host test
// Node builtins the iOS Claude host fills in for Claude Code: fs.watch /
// watchFile / fs.promises.watch (kqueue) and crypto (ciphers, keys, sign /
// verify, KDFs, X509Certificate, WebCrypto subtle). Runs as a plain script on
// the Mac harness (tools/ios/test-claude-host-mac.sh), in the simulator
// (ClaudeCommandTests via BERRRY_CLAUDE_CLI) and under real node for parity:
//   node tools/ios/claude-host-builtins-test.js
// Prints "ok <name>" / "FAIL <name>: <why>" and "builtins: N passed, M failed",
// then exits with a persistent:false watcher still open (it must not hang).
// (The host never lets a watcher keep the process alive; node does for
// persistent ones, which is why the open one here is persistent:false.)
// The keys and certificates below are throwaway test fixtures (openssl, 2026):
// fake, test only, never used anywhere else (.gitleaks.toml allowlists them).
'use strict';
const fs = require('fs'), path = require('path'), os = require('os'), crypto = require('crypto');
const FX = {
 "rsaKey": "-----BEGIN PRIVATE KEY-----\nMIIEvgIBADANBgkqhkiG9w0BAQEFAASCBKgwggSkAgEAAoIBAQDjvBVpIr5y90PS\nxUf/J2ep4Isn7R8NzB7Ao5PlcWCQJmve9pWVQsNP8W6Nsjb4Aart6omh1GAIiRJB\nUdk68CE7+emMxUOejoaID5eSztpK8z2dVtkqPn7rzhFiHbKMWGY6lv8VgxRZ6pRw\nh6sMLRunQ7QS8y2CCoYOENB4y3fFjc9qMQDjiJdHa6Vr5GuNP4B/L3BLV3Iu2PM4\nnDHSk16Zu2ubjcUMFV98QQ6kcJJfXEYqZ8eH7S8HfpXDMiQqtogwgHFKiJ/sWe1Q\naDTJQF6DGq+LMwZdlETfRQiKd1adoWO0shkvPY/ZHZYRDaf8YSp6tilHuKrvSFbo\nz2ZMhtNdAgMBAAECggEABkAfi1Dtjry8IxEQmo9zkC1OTHR85XVMg8eJk+LSfmpb\njBVTAjOAplVPTjrNuO1cymZlTCiG0T0n39yV/IDiPKHtl9RDOJsbVKku5RPh2GxI\nLOUZFUh9Vc4EWp/LioAToDiMPEQqfxRJ6jPDDVTAnUzlqJ59iYPt7X1nJ2WYPjcK\nq4KAo7svgJUZ5WMJHtaNNnvIoi2Hk0yE4nxIvbI6BVnUH52Y50fu+sEIvdQ8tJIV\nWIpYDf0HDmbOT/HGLqfWfZt2+N+fFK1R0pNzKRPcXeB/GPSshzLVTjwcHsapS5en\n6c+qZDV8C9fDQTzXr/Z3QcAocgXUgNOJ0SDuAjSxyQKBgQD/kszAptzlFTKwDslK\niD9SCC3PGYJ8z/lk41ihynX+S+chtPOMZevpaYN9AkwLZUKlvc1D3aG1hWEwViFx\nLkIg4Rijt3s0u2XXAuak7eDHDCrTHy5I1BbVdlojL3TDf1exwaTlf37ZnArjnEQ7\ncgn/B9mSQoWyOJrBuefwhUsLmQKBgQDkHWOW13g/1rIBbVcdw52Cm3Dod6cYVbc3\nqKz0aAszCO6D1Vmj8N4+OJiQ59jzKxavdQJS8bFVp0e96gLE7bi7gDpbEIfbXnBw\nsQVaaVXr+C8XPjAmjXWJKQcGY+aQF+0LFSlsfY8RtFRmYrK8BNJRPVxv/6Ub/KiU\nxKBZ5k1AZQKBgQC6PrGFp1QMgVEp6eyYqwdx8VHovU9RQ4IcGm1JojAwfAHYl3Rw\nmQm9VE4k+FqQZ1+VRubiEQ46KRP1VJ8USsCYE1GQZTKc7/+8G3oXMN8ATwaaSfvB\nyQVG0/PF9lxh51fxywsuz6WSUVvCGOvEYkuUlZThOCcUBJoKmT7EEW7p6QKBgEYt\njG/hhgsNv+GUg9KSVajSrV+3P97Kr/0dlWfzgk6HFunT/ynidlzqCHW7/hCBVw9P\njhF6bbYOKpIQph1zjPuSLWHKqiEg4rKoox73fQmFZuddqG6T4m76AkFDBrGZysE4\nF3BbCGLH+ZcuEhKp4RJBMGj8Ww1LI4nxG+vMYEPJAoGBALbVbKicmWbw5R2wDMvn\n+LL1XmI9TzW02NFt1BKceKxt+AF596vaRJoAHYDl0l6786zKzVhOL1f0Cj/q0Kv6\n+2bhXvrw0DxrDk7/fxB2puPLxw2v6tP3q2wfWQHdzH7QAYef5fCzkUNyJfk3BuVU\nm0Wug08p2EILZd9qii88gpSX\n-----END PRIVATE KEY-----\n",
 "rsaCrt": "-----BEGIN CERTIFICATE-----\nMIIDgTCCAmmgAwIBAgIUMUa4eTXmEkTvfe260WNZcaOhuO8wDQYJKoZIhvcNAQEL\nBQAwNjELMAkGA1UEBhMCVVMxFDASBgNVBAoMC0JlcnJyeSBUZXN0MREwDwYDVQQD\nDAhyc2EudGVzdDAeFw0yNjEwMjcwMTIwMDJaFw0zNjEwMjQwMTIwMDJaMDYxCzAJ\nBgNVBAYTAlVTMRQwEgYDVQQKDAtCZXJycnkgVGVzdDERMA8GA1UEAwwIcnNhLnRl\nc3QwggEiMA0GCSqGSIb3DQEBAQUAA4IBDwAwggEKAoIBAQDjvBVpIr5y90PSxUf/\nJ2ep4Isn7R8NzB7Ao5PlcWCQJmve9pWVQsNP8W6Nsjb4Aart6omh1GAIiRJBUdk6\n8CE7+emMxUOejoaID5eSztpK8z2dVtkqPn7rzhFiHbKMWGY6lv8VgxRZ6pRwh6sM\nLRunQ7QS8y2CCoYOENB4y3fFjc9qMQDjiJdHa6Vr5GuNP4B/L3BLV3Iu2PM4nDHS\nk16Zu2ubjcUMFV98QQ6kcJJfXEYqZ8eH7S8HfpXDMiQqtogwgHFKiJ/sWe1QaDTJ\nQF6DGq+LMwZdlETfRQiKd1adoWO0shkvPY/ZHZYRDaf8YSp6tilHuKrvSFboz2ZM\nhtNdAgMBAAGjgYYwgYMwHQYDVR0OBBYEFJHZfRb+nSuHD83XEOst5X3Ph2DBMB8G\nA1UdIwQYMBaAFJHZfRb+nSuHD83XEOst5X3Ph2DBMA8GA1UdEwEB/wQFMAMBAf8w\nMAYDVR0RBCkwJ4IIcnNhLnRlc3SCCyoud2lsZC50ZXN0hwR/AAABgQhhQGIudGVz\ndDANBgkqhkiG9w0BAQsFAAOCAQEA0ajuYz8bXOnZDqZjZQeolYUahane603knPwq\nQvJAtf1ANLQMhPN3XquK2LqWMbRiiw4FOvQQgXiwglICy61LuiAk7Pg/IVd9wyxc\nOx4UY2G3ThOa6S27JQ4IYzfQJdT0HkRo2/jyQKGv1+40TA+ii3M/LJZphw2KVH5V\neeJ/XMj8WuyQYmkvBYOGQvC1Dtt8QstO7imxpV8I0IRI8w3vQF7R3jBS9Uk5kFy4\nVNlQCil/ggxpVSh5ho8b/+CgRGCOe3WsU62yNd77Ap3pZW88QmNe1VS/g5fYsvoL\nNHsbOfpTJsgxyoB1uB/4P5+hRksnasMz0QobGaAhkelMWWbOVw==\n-----END CERTIFICATE-----\n",
 "ecKey": "-----BEGIN EC PRIVATE KEY-----\nMHcCAQEEILn8AE9XNFNOW0hlwsM+yL7IleIHKxT3BoQLr2ONlwJioAoGCCqGSM49\nAwEHoUQDQgAEM0Z0Hoy+h56rdJ1Br7VMIVFcb5ZksoG7A5K7B07aYqtslBGTNLdx\nDtG0UhIFqjpkIkN0Y1rsBhb9tTLkFiSiyQ==\n-----END EC PRIVATE KEY-----\n",
 "ecCrt": "-----BEGIN CERTIFICATE-----\nMIIBejCCAR+gAwIBAgIUAt2px+lm3DHYweIa+X8+lMcOLtUwCgYIKoZIzj0EAwIw\nEjEQMA4GA1UEAwwHZWMudGVzdDAeFw0yNjEwMjcwMTIwMDJaFw0zNjEwMjQwMTIw\nMDJaMBIxEDAOBgNVBAMMB2VjLnRlc3QwWTATBgcqhkjOPQIBBggqhkjOPQMBBwNC\nAAQzRnQejL6Hnqt0nUGvtUwhUVxvlmSygbsDkrsHTtpiq2yUEZM0t3EO0bRSEgWq\nOmQiQ3RjWuwGFv21MuQWJKLJo1MwUTAdBgNVHQ4EFgQU+wICD4L+NMltHrhOYBpw\nC9bjPxgwHwYDVR0jBBgwFoAU+wICD4L+NMltHrhOYBpwC9bjPxgwDwYDVR0TAQH/\nBAUwAwEB/zAKBggqhkjOPQQDAgNJADBGAiEA6OjjX4Lq88cmUGQet6GW/qtTddDZ\n1OOiSAWS1LZOiLECIQDCteN5W6DT/qDsPM3OBKakN+o1UlOgK+iSemlufnJmVg==\n-----END CERTIFICATE-----\n",
 "rsaSig": "j3thyeLPqlDmfHOiztw6F+xD3Gdc/ZA1Qq+RnTTQrfggKmWnq0YsSCVar500N1VRHFVC5n55jwUn5cVosRfkdcw9rHMZRIex4GjozmomidrUZZlh/bPbfgspBqg3cU1gTWRxwD+sXy6fKKi5n4OsBOtVNb2OKaQ/E1k+dVFokuUz1ke5Bv0UoaYOV9We6yN+rDdF3m8DA9/YJP9IFuLh1XvFbR9Yi6IaLnbQTCqCmlS5aEN0wlf51pBl3qAeKXMIeL8FjVVHsRFtMvhEx+W/E1pC4eXcUMkwPBTqcDWKBuFioxX/O3HJ+H6/ck1dGdlF/5rO+g2/D1Jk0kmiyswWXw==",
 "ecSig": "MEQCIHjYngH6yosCDGmKk7aSMDvSWNdEmY42NrUqsXBP0GdrAiA1VDYSH8fSdQq5PwGKK47XY1/PkKwbG0/iu5cj2VWa4A=="
};
let pass = 0, fail = 0;
async function t(name, fn) {
  try { await fn(); console.log('ok   ' + name); pass++; }
  catch (e) { console.log('FAIL ' + name + ': ' + String(e && e.message || e) + ' | ' + String(e && e.stack || '').split('\n').slice(0, 2).join(' | ')); fail++; }
}
function eq(a, b, what) { if (a !== b) throw new Error((what || 'value') + ': ' + JSON.stringify(a) + ' !== ' + JSON.stringify(b)); }
function ok(v, what) { if (!v) throw new Error(what || 'assertion failed'); }
function throws(fn, re, what) { try { fn(); } catch (e) { if (re && !re.test(String(e.code) + ' ' + e.message)) throw new Error((what || 'error') + ': ' + e.code + ' ' + e.message); return; } throw new Error((what || 'call') + ' did not throw'); }
const hex = (h) => Buffer.from(h, 'hex');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
// Resolve when the emitter fires `ev` with args matching pred, else reject.
function waitFor(em, ev, pred, ms) {
  return new Promise((resolve, reject) => {
    const seen = [];
    const timer = setTimeout(() => { em.removeListener(ev, on); reject(new Error('timed out; saw ' + JSON.stringify(seen))); }, ms || 3000);
    function on(...a) { seen.push(a.map((x) => typeof x === 'object' && x ? (x.size !== undefined ? 'size=' + x.size : String(x)) : x)); if (pred(...a)) { clearTimeout(timer); em.removeListener(ev, on); resolve(a); } }
    em.on(ev, on);
  });
}

(async () => {
  // ------------------------------------------------------------ natives see a view's own bytes
  await t('Buffer.subarray views reach natives at their offset', () => {
    const f = path.join(os.tmpdir(), 'subarray-' + process.pid), whole = Buffer.from('abcdefgh');
    fs.writeFileSync(f, whole.subarray(4)); eq(fs.readFileSync(f, 'utf8'), 'efgh', 'writeFileSync');
    const fd = fs.openSync(f, 'w'); fs.writeSync(fd, whole.subarray(2, 5)); fs.closeSync(fd);
    eq(fs.readFileSync(f, 'utf8'), 'cde', 'writeSync'); fs.unlinkSync(f);
    const sealed = Buffer.concat([Buffer.alloc(3), crypto.createHmac('sha256', 'k').update('x').digest()]);
    eq(crypto.createHmac('sha256', sealed.subarray(3)).update('y').digest('hex'), crypto.createHmac('sha256', Buffer.from(sealed.subarray(3))).update('y').digest('hex'), 'hmac key view');
  });

  // ------------------------------------------------------------ ciphers
  await t('aes-128-gcm NIST vector (aad, 60-byte plaintext)', () => {
    const key = hex('feffe9928665731c6d6a8f9467308308'), iv = hex('cafebabefacedbaddecaf888'), aad = hex('feedfacedeadbeeffeedfacedeadbeefabaddad2');
    const pt = hex('d9313225f88406e5a55909c5aff5269a86a7a9531534f7da2e4c303d8a318a721c3c0c95956809532fcf0e2449a6b525b16aedf5aa0de657ba637b39');
    const c = crypto.createCipheriv('aes-128-gcm', key, iv); c.setAAD(aad);
    const ct = Buffer.concat([c.update(pt), c.final()]);
    eq(ct.toString('hex'), '42831ec2217774244b7221b784d0d49ce3aa212f2c02a4e035c17e2329aca12e21d514b25466931c7d8f6a5aac84aa051ba30b396a0aac973d58e091', 'ciphertext');
    eq(c.getAuthTag().toString('hex'), '5bc94fbc3221a5db94fae95ae7121a47', 'tag');
    const d = crypto.createDecipheriv('aes-128-gcm', key, iv); d.setAAD(aad); d.setAuthTag(hex('5bc94fbc3221a5db94fae95ae7121a47'));
    eq(Buffer.concat([d.update(ct), d.final()]).toString('hex'), pt.toString('hex'), 'plaintext');
  });
  await t('aes-256-gcm round trip, tampered tag rejected', () => {
    const key = crypto.randomBytes(32), iv = crypto.randomBytes(12), msg = JSON.stringify({ servers: ['a', 'b'], n: 42 });
    const c = crypto.createCipheriv('aes-256-gcm', key, iv);
    const ct = Buffer.concat([c.update(msg, 'utf8'), c.final()]), tag = c.getAuthTag();
    const d = crypto.createDecipheriv('aes-256-gcm', key, iv); d.setAuthTag(tag);
    eq(d.update(ct, undefined, 'utf8') + d.final('utf8'), msg, 'plaintext');
    const bad = Buffer.from(tag); bad[0] ^= 1;
    const d2 = crypto.createDecipheriv('aes-256-gcm', key, iv); d2.setAuthTag(bad); d2.update(ct);
    throws(() => d2.final(), /authenticate/, 'bad tag');
  });
  await t('aes-128-cbc and aes-128-ctr NIST SP 800-38A vectors', () => {
    const key = hex('2b7e151628aed2a6abf7158809cf4f3c'), pt = hex('6bc1bee22e409f96e93d7e117393172a');
    const c = crypto.createCipheriv('aes-128-cbc', key, hex('000102030405060708090a0b0c0d0e0f')); c.setAutoPadding(false);
    eq(Buffer.concat([c.update(pt), c.final()]).toString('hex'), '7649abac8119b246cee98e9b12e9197d', 'cbc');
    const r = crypto.createCipheriv('aes-128-ctr', key, hex('f0f1f2f3f4f5f6f7f8f9fafbfcfdfeff'));
    eq(Buffer.concat([r.update(pt), r.final()]).toString('hex'), '874d6191b620e3261bef6864990db6ce', 'ctr');
  });
  await t('aes-256-cbc PKCS#7 round trip, wrong key fails', () => {
    const key = crypto.randomBytes(32), iv = crypto.randomBytes(16);
    const c = crypto.createCipheriv('aes-256-cbc', key, iv);
    const ct = c.update('attack at dawn, ', 'utf8', 'hex') + c.update('bring snacks', 'utf8', 'hex') + c.final('hex');
    eq(ct.length, 64, 'padded length');
    const d = crypto.createDecipheriv('aes-256-cbc', key, iv);
    eq(d.update(ct, 'hex', 'utf8') + d.final('utf8'), 'attack at dawn, bring snacks');
    throws(() => crypto.createCipheriv('aes-256-cbc', Buffer.alloc(16), iv), /KEYLEN|key length/i, 'short key');
    ok(crypto.getCiphers().includes('aes-256-gcm'), 'getCiphers');
  });

  // ------------------------------------------------------------ keys and signatures
  await t('RSA-SHA256 sign matches openssl, verify with cert key', () => {
    const priv = crypto.createPrivateKey(FX.rsaKey);
    eq(priv.type, 'private'); eq(priv.asymmetricKeyType, 'rsa'); eq(priv.asymmetricKeyDetails.modulusLength, 2048, 'modulus');
    eq(crypto.createSign('RSA-SHA256').update('hel').update('lo').sign(priv, 'base64'), FX.rsaSig, 'signature');
    const pub = crypto.createPublicKey(FX.rsaCrt);
    ok(crypto.createVerify('sha256').update('hello').verify(pub, FX.rsaSig, 'base64'), 'verify');
    ok(!crypto.verify('sha256', Buffer.from('hellO'), pub, Buffer.from(FX.rsaSig, 'base64')), 'verify rejects');
    ok(crypto.verify('sha256', Buffer.from('hello'), { key: priv, padding: crypto.constants.RSA_PKCS1_PSS_PADDING },
      crypto.sign('sha256', Buffer.from('hello'), { key: FX.rsaKey, padding: crypto.constants.RSA_PKCS1_PSS_PADDING })), 'pss');
  });
  await t('EC P-256: openssl signature, sec1 PEM, ieee-p1363', () => {
    const priv = crypto.createPrivateKey(FX.ecKey), pub = crypto.createPublicKey(FX.ecCrt);
    eq(priv.asymmetricKeyDetails.namedCurve, 'prime256v1', 'curve');
    ok(crypto.verify('sha256', Buffer.from('hello'), pub, Buffer.from(FX.ecSig, 'base64')), 'openssl sig');
    const sig = crypto.sign('sha256', Buffer.from('payload'), { key: priv, dsaEncoding: 'ieee-p1363' });
    eq(sig.length, 64, 'p1363 length');
    ok(crypto.verify('sha256', Buffer.from('payload'), { key: pub, dsaEncoding: 'ieee-p1363' }, sig), 'p1363 verify');
    ok(crypto.createPublicKey(priv).export({ format: 'pem', type: 'spki' }) === pub.export({ format: 'pem', type: 'spki' }), 'public from private');
  });
  await t('generateKeyPairSync ec + pkcs8 DER + spki export (device key flow)', () => {
    const { privateKey, publicKey } = crypto.generateKeyPairSync('ec', { namedCurve: 'P-256' });
    const der = privateKey.export({ format: 'der', type: 'pkcs8' });
    const back = crypto.createPrivateKey({ key: der, format: 'der', type: 'pkcs8' });
    const spki = crypto.createPublicKey(back).export({ format: 'der', type: 'spki' });
    eq(spki.toString('hex'), publicKey.export({ format: 'der', type: 'spki' }).toString('hex'), 'spki');
    const sig = crypto.sign('sha256', Buffer.from('bind'), { key: back, dsaEncoding: 'ieee-p1363' });
    ok(crypto.verify('sha256', Buffer.from('bind'), { key: crypto.createPublicKey({ key: spki, format: 'der', type: 'spki' }), dsaEncoding: 'ieee-p1363' }, sig), 'verify');
    const pems = crypto.generateKeyPairSync('ec', { namedCurve: 'prime256v1', publicKeyEncoding: { type: 'spki', format: 'pem' }, privateKeyEncoding: { type: 'sec1', format: 'pem' } });
    ok(/BEGIN EC PRIVATE KEY/.test(pems.privateKey) && /BEGIN PUBLIC KEY/.test(pems.publicKey), 'pem encodings');
  });
  await t('JWK import/export, KeyObject.equals, RSA OAEP', () => {
    const priv = crypto.createPrivateKey(FX.rsaKey), jwk = priv.export({ format: 'jwk' });
    eq(jwk.kty, 'RSA'); eq(jwk.e, 'AQAB');
    ok(crypto.createPrivateKey({ key: jwk, format: 'jwk' }).equals(priv), 'round trip');
    const pubJwk = crypto.createPublicKey(FX.ecCrt).export({ format: 'jwk' });
    eq(pubJwk.crv, 'P-256'); ok(crypto.createPublicKey({ key: pubJwk, format: 'jwk' }).equals(crypto.createPublicKey(FX.ecKey)), 'ec jwk');
    const ct = crypto.publicEncrypt({ key: FX.rsaCrt, oaepHash: 'sha256' }, Buffer.from('secret'));
    eq(crypto.privateDecrypt({ key: priv, oaepHash: 'sha256' }, ct).toString(), 'secret', 'oaep');
  });
  await t('pbkdf2 (RFC 6070), hkdf (RFC 5869), secret KeyObject HMAC', async () => {
    eq(crypto.pbkdf2Sync('password', 'salt', 1, 20, 'sha1').toString('hex'), '0c60c80f961f0e71f3a9b524af6012062fe037a6', 'pbkdf2');
    const viaCb = await new Promise((r, j) => crypto.pbkdf2('password', 'salt', 4096, 20, 'sha1', (e, k) => e ? j(e) : r(k)));
    eq(viaCb.toString('hex'), '4b007901b765489abead49d926f721d065a429c1', 'pbkdf2 4096');
    const okm = crypto.hkdfSync('sha256', Buffer.alloc(22, 0x0b), hex('000102030405060708090a0b0c'), hex('f0f1f2f3f4f5f6f7f8f9'), 42);
    eq(Buffer.from(okm).toString('hex'), '3cb25f25faacd57a90434f64d0362f2a2d2d0a90cf1a5a4c5db02d56ecc4c5bf34007208d5b887185865', 'hkdf');
    const k = crypto.createSecretKey(Buffer.from('key'));
    eq(crypto.createHmac('sha256', k).update('The quick brown fox jumps over the lazy dog').digest('hex'), 'f7bc83f430538424b13298e6aa6fb143ef4d59a14946175997479dbc2d1a3cd8', 'hmac');
  });
  await t('X509Certificate fields, host/IP checks, self-signature', () => {
    const x = new crypto.X509Certificate(FX.rsaCrt);
    eq(x.subject, 'C=US\nO=Berrry Test\nCN=rsa.test', 'subject');
    eq(x.fingerprint256, '42:D7:E5:2B:CE:25:C2:BE:A4:D6:E5:26:71:4A:B8:A8:75:8F:BF:17:43:D1:9A:54:81:50:CF:C9:3E:9F:0F:F1', 'fingerprint256');
    eq(x.serialNumber, '3146B87935E61244EF7DEDBAD1635971A3A1B8EF', 'serial');
    eq(x.validTo, 'Oct 24 01:20:02 2036 GMT', 'validTo');
    eq(x.subjectAltName, 'DNS:rsa.test, DNS:*.wild.test, IP Address:127.0.0.1, email:a@b.test', 'SAN');
    eq(x.checkHost('a.wild.test'), '*.wild.test', 'wildcard'); eq(x.checkHost('other.test'), undefined, 'no match');
    eq(x.checkIP('127.0.0.1'), '127.0.0.1', 'ip'); eq(x.ca, true, 'ca (openssl 3 marks self-signed CA:TRUE)');
    ok(x.verify(x.publicKey), 'self-signed'); ok(x.checkPrivateKey(crypto.createPrivateKey(FX.rsaKey)), 'checkPrivateKey');
    const e = new crypto.X509Certificate(Buffer.from(FX.ecCrt));
    eq(e.ca, true, 'ec ca'); ok(e.verify(e.publicKey), 'ec self-signed'); ok(!x.verify(e.publicKey), 'wrong key');
    ok(e.checkIssued(e) && !x.checkIssued(e), 'checkIssued');
    throws(() => new crypto.X509Certificate(Buffer.from('not a cert')), null, 'garbage');
  });
  await t('WebCrypto subtle: ECDSA, HMAC, AES-GCM, ECDH, HKDF, RSASSA', async () => {
    const s = globalThis.crypto.subtle, data = new TextEncoder().encode('hello');
    const ec = await s.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, true, ['sign', 'verify']);
    const sig = await s.sign({ name: 'ECDSA', hash: 'SHA-256' }, ec.privateKey, data);
    eq(sig.byteLength, 64, 'ecdsa sig'); ok(await s.verify({ name: 'ECDSA', hash: 'SHA-256' }, ec.publicKey, sig, data), 'ecdsa verify');
    const jwk = await s.exportKey('jwk', ec.publicKey);
    const imp = await s.importKey('jwk', jwk, { name: 'ECDSA', namedCurve: 'P-256' }, true, ['verify']);
    ok(await s.verify({ name: 'ECDSA', hash: 'SHA-256' }, imp, sig, data), 'jwk import verify');
    const hk = await s.importKey('raw', new TextEncoder().encode('key'), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
    eq(Buffer.from(await s.sign('HMAC', hk, new TextEncoder().encode('The quick brown fox jumps over the lazy dog'))).toString('hex'), 'f7bc83f430538424b13298e6aa6fb143ef4d59a14946175997479dbc2d1a3cd8', 'hmac');
    const aes = await s.generateKey({ name: 'AES-GCM', length: 256 }, true, ['encrypt', 'decrypt']), iv = crypto.randomBytes(12);
    const ct = await s.encrypt({ name: 'AES-GCM', iv }, aes, data);
    eq(ct.byteLength, 5 + 16, 'gcm length'); eq(Buffer.from(await s.decrypt({ name: 'AES-GCM', iv }, aes, ct)).toString(), 'hello', 'gcm');
    const a = await s.generateKey({ name: 'ECDH', namedCurve: 'P-256' }, false, ['deriveBits']), b = await s.generateKey({ name: 'ECDH', namedCurve: 'P-256' }, false, ['deriveBits']);
    const ab = Buffer.from(await s.deriveBits({ name: 'ECDH', public: b.publicKey }, a.privateKey, 256)), ba = Buffer.from(await s.deriveBits({ name: 'ECDH', public: a.publicKey }, b.privateKey, 256));
    ok(ab.length === 32 && ab.equals(ba), 'ecdh agree');
    const ikm = await s.importKey('raw', Buffer.alloc(22, 0x0b), 'HKDF', false, ['deriveBits']);
    eq(Buffer.from(await s.deriveBits({ name: 'HKDF', hash: 'SHA-256', salt: hex('000102030405060708090a0b0c'), info: hex('f0f1f2f3f4f5f6f7f8f9') }, ikm, 336)).toString('hex'),
      '3cb25f25faacd57a90434f64d0362f2a2d2d0a90cf1a5a4c5db02d56ecc4c5bf34007208d5b887185865', 'hkdf');
    const der = crypto.createPublicKey(FX.rsaCrt).export({ format: 'der', type: 'spki' });
    const rk = await s.importKey('spki', der, { name: 'RSASSA-PKCS1-v1_5', hash: 'SHA-256' }, false, ['verify']);
    ok(await s.verify('RSASSA-PKCS1-v1_5', rk, Buffer.from(FX.rsaSig, 'base64'), data), 'rsassa');
    ok(rk instanceof CryptoKey, 'CryptoKey global');
  });

  // ------------------------------------------------------------ fs.watch / watchFile
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'watch-'));
  await t('fs.watch file: in-place write -> change', async () => {
    const f = path.join(dir, 'settings.json'); fs.writeFileSync(f, '{}');
    const w = fs.watch(f); await sleep(50);
    const p = waitFor(w, 'change', (ev, name) => ev === 'change' && name === 'settings.json');
    fs.writeFileSync(f, '{"a":1}'); await p;
    const closed = waitFor(w, 'close', () => true); w.close(); await closed;
  });
  await t('fs.watch dir: create, child write, delete (filename filter)', async () => {
    const d = path.join(dir, 'proj'); fs.mkdirSync(d); fs.writeFileSync(path.join(d, 'old.txt'), 'x');
    const w = fs.watch(d, { persistent: false }); await sleep(50);
    let p = waitFor(w, 'change', (ev, name) => ev === 'rename' && name === 'settings.local.json');
    fs.writeFileSync(path.join(d, 'settings.local.json'), '{}'); await p;
    await sleep(100);
    // Node on macOS (FSEvents) reports this as 'rename'; inotify and the host say 'change'.
    p = waitFor(w, 'change', (ev, name) => name === 'old.txt');
    fs.appendFileSync(path.join(d, 'old.txt'), 'more'); await p;
    p = waitFor(w, 'change', (ev, name) => ev === 'rename' && name === 'old.txt');
    fs.unlinkSync(path.join(d, 'old.txt')); await p;
    w.close();
  });
  await t('fs.watch recursive: nested file reports relative path', async () => {
    const d = path.join(dir, 'tree'); fs.mkdirSync(path.join(d, 'sub'), { recursive: true });
    const w = fs.watch(d, { recursive: true }); await sleep(50);
    const p = waitFor(w, 'change', (ev, name) => name === path.join('sub', 'deep.txt'));
    fs.writeFileSync(path.join(d, 'sub', 'deep.txt'), 'x'); await p;
    w.close();
  });
  await t('fs.watch missing path -> ENOENT', () => { throws(() => fs.watch(path.join(dir, 'nope')), /ENOENT/, 'missing'); });
  await t('fs.watchFile / unwatchFile', async () => {
    const f = path.join(dir, 'HEAD'); fs.writeFileSync(f, 'ref: refs/heads/main\n');
    const got = new Promise((resolve) => fs.watchFile(f, { interval: 100 }, function l(curr, prev) { fs.unwatchFile(f, l); resolve([curr, prev]); }));
    await sleep(150); fs.writeFileSync(f, 'ref: refs/heads/feature-branch\n');
    const [curr, prev] = await Promise.race([got, sleep(3000).then(() => { throw new Error('no change event'); })]);
    ok(curr.size !== prev.size && curr.mtimeMs >= prev.mtimeMs, 'stats');
  });
  await t('fs.promises.watch async iterator + AbortSignal', async () => {
    const f = path.join(dir, 'tasks.json'); fs.writeFileSync(f, '[]');
    const ac = new AbortController(), it = fs.promises.watch(f, { signal: ac.signal });
    setTimeout(() => fs.writeFileSync(f, '[1]'), 100);
    const timer = setTimeout(() => ac.abort(), 3000);
    let got = null;
    try { for await (const ev of it) { got = ev; break; } } finally { clearTimeout(timer); }
    ok(got && got.filename === 'tasks.json', 'event ' + JSON.stringify(got));
  });

  // http/https client (the host runs it over fetch/NSURLSession): what
  // axios's http adapter, which Claude Code forces for policy limits and
  // remote settings, needs from it. Against a loopback http.createServer.
  await t('process tag (axios enables its http adapter)', () => { eq(Object.prototype.toString.call(process), '[object process]', 'tag'); });
  await t('process.kill on self: probe, ignored and handled signals', async () => {
    eq(process.kill(process.pid, 0), true, 'signal 0');
    eq(process.kill(process.pid, 'SIGWINCH'), true, 'SIGWINCH ignored by default');
    let got = null;
    const h = (s) => { got = s; };
    process.on('SIGUSR2', h);
    process.kill(process.pid, 'SIGUSR2');
    for (let i = 0; i < 50 && !got; i++) await new Promise((r) => setTimeout(r, 10));
    process.removeListener('SIGUSR2', h);
    eq(got, 'SIGUSR2', 'handler ran');
    let threw = null;
    try { process.kill(process.pid, 'SIGBOGUS'); } catch (e) { threw = e.code; }
    eq(threw, 'ERR_UNKNOWN_SIGNAL', 'unknown signal');
  });
  {
    const http = require('http');
    const big = 'x'.repeat(200000);
    const srv = http.createServer((req, res) => {
      let body = '';
      req.on('data', (d) => { body += d; });
      req.on('end', () => {
        if (req.url === '/redirect') { res.writeHead(302, { Location: '/target' }); res.end('moved'); return; }
        if (req.url === '/slow') { setTimeout(() => { try { res.end('late'); } catch (e) {} }, 1500); return; }
        res.setHeader('Set-Cookie', ['a=1', 'b=2']);
        res.writeHead(201, 'Made It', { 'X-Echo-Method': req.method, 'X-Echo-Len': String(body.length), 'X-Got-Header': String(req.headers['x-test'] || '') });
        res.end(req.url === '/big' ? big : 'body:' + body);
      });
    });
    await new Promise((r) => srv.listen(0, '127.0.0.1', r));
    const base = 'http://127.0.0.1:' + srv.address().port;
    const call = (opts, body) => new Promise((resolve, reject) => {
      const ev = [];
      const req = http.request(base + (opts.path || '/'), opts, (res) => {
        ev.push('response'); const chunks = [];
        res.on('data', (d) => chunks.push(d));
        res.on('end', () => { ev.push('end'); });
        req.on('close', () => { ev.push('close'); resolve({ res, body: Buffer.concat(chunks).toString(), ev, req }); });
      });
      req.on('socket', (s) => { ev.push('socket'); s.setKeepAlive(true, 60000); s.on('error', () => {}); });
      req.on('error', reject);
      if (body) req.write(body);
      req.end();
    });
    await t('http.request: status, headers, body, event order', async () => {
      const { res, body, ev } = await call({ method: 'POST', headers: { 'X-Test': 'yes', 'Content-Length': 5 } }, 'hello');
      eq(res.statusCode, 201, 'status'); ok(res.statusMessage, 'statusMessage'); // NSURLSession has no reason phrase: the host uses the standard one
      eq(res.headers['x-echo-method'], 'POST', 'method'); eq(res.headers['x-echo-len'], '5', 'request body length');
      eq(res.headers['x-got-header'], 'yes', 'request header'); eq(JSON.stringify(res.headers['set-cookie']), '["a=1","b=2"]', 'set-cookie');
      ok(res.rawHeaders.length >= 2, 'rawHeaders'); eq(body, 'body:hello', 'body');
      eq(ev.join(','), 'socket,response,end,close', 'events');
    });
    await t('http.get: streamed 200 KB body', async () => {
      const got = await new Promise((resolve, reject) => http.get(base + '/big', (res) => { let n = 0, c = 0; res.on('data', (d) => { n += d.length; c++; }); res.on('end', () => resolve([n, c])); }).on('error', reject));
      eq(got[0], 200000, 'bytes');
    });
    await t('http.request does not follow redirects', async () => {
      const { res, body } = await call({ path: '/redirect' });
      eq(res.statusCode, 302, 'status'); eq(res.headers.location, '/target', 'location'); eq(body, 'moved', 'body');
    });
    await t('http.request setTimeout emits timeout; destroy -> ECONNRESET', async () => {
      const r = await new Promise((resolve) => {
        const ev = [];
        const req = http.request(base + '/slow', (res) => ev.push('response'));
        req.setTimeout(200, () => { ev.push('timeout'); req.destroy(); });
        req.on('error', (e) => ev.push('error:' + e.code));
        req.on('close', () => resolve(ev));
        req.end();
      });
      eq(r.join(','), 'timeout,error:ECONNRESET', 'events');
    });
    await t('http.request abort via AbortSignal', async () => {
      const ac = new AbortController();
      const e = await new Promise((resolve) => {
        const req = http.request(base + '/slow', { signal: ac.signal }, () => resolve(new Error('got a response')));
        req.on('error', resolve); req.end();
        setTimeout(() => ac.abort(), 100);
      });
      eq(e.name, 'AbortError', 'name');
    });
    await t('http.request req.abort() before the response', async () => {
      const ev = await new Promise((resolve) => {
        const ev = [];
        const req = http.request(base + '/slow', () => ev.push('response'));
        req.on('abort', () => ev.push('abort')); req.on('error', (e) => ev.push('error:' + e.code));
        req.on('close', () => setTimeout(() => resolve(ev), 50));
        req.end(); setTimeout(() => req.abort(), 100);
      });
      eq(ev.join(','), 'abort,error:ECONNRESET', 'events');
    });
    await new Promise((r) => srv.close(r)); await sleep(400);
    await t('http.request connection refused -> ECONNREFUSED', async () => {
      const e = await new Promise((resolve) => { const req = http.request(base + '/', () => resolve(new Error('response'))); req.on('error', resolve); req.end(); });
      eq(e.code, 'ECONNREFUSED', 'code');
    });
  }

  // Unix-domain sockets, as Claude Code's uds-messaging inbox uses them:
  // listen on a path, a peer connects and writes a line, close unlinks.
  {
    const net = require('net');
    // A socket path must fit in 103 bytes: the simulator's tmpdir is too
    // long, so use /tmp there, as Claude Code's own fallback does.
    const base = [process.env.XDG_RUNTIME_DIR, os.tmpdir(), '/tmp'].find((d) => d && d.length + 20 <= 103);
    const dir = fs.mkdtempSync(path.join(base, 'uds-'));
    const sock = path.join(dir, 's.sock');
    await t('net.Server on a Unix socket: listen, connect, echo, close unlinks', async () => {
      const srv = net.createServer({ allowHalfOpen: true }, (c) => {
        let got = '';
        c.on('data', (d) => { got += d; });
        c.on('end', () => { c.end('echo:' + got); });
      });
      await new Promise((r, j) => { srv.once('error', j); srv.listen(sock, r); });
      eq(srv.address(), sock, 'address() is the path');
      eq(fs.statSync(sock).isSocket(), true, 'socket file');
      const reply = await new Promise((resolve, reject) => {
        const c = net.connect({ path: sock }, () => { c.end('hi\n'); });
        let out = ''; c.on('data', (d) => { out += d; }); c.on('end', () => resolve(out)); c.on('error', reject);
      });
      eq(reply, 'echo:hi\n', 'reply');
      await new Promise((r) => srv.close(r));
      eq(fs.existsSync(sock), false, 'unlinked on close');
    });
    await t('net.connect to a missing / stale Unix socket', async () => {
      const err = (p) => new Promise((resolve) => { const c = net.createConnection(p); c.on('connect', () => resolve('connected')); c.on('error', (e) => resolve(e.code)); });
      eq(await err(sock), 'ENOENT', 'missing');
      fs.writeFileSync(sock, '');
      const stale = await err(sock);
      eq(stale === 'ECONNREFUSED' || stale === 'ENOTSOCK', true, 'not a listening socket (' + stale + ')');
      fs.rmSync(dir, { recursive: true, force: true });
    });
  }

  // Bun.spawn as Claude Code uses it (host only: the Bun shim). Its ripgrep
  // first-use test reads `stdout.text()`; embedded-ripgrep mode spawns
  // process.execPath with argv0 'rg', which must run the tool named argv0.
  if (typeof Bun !== 'undefined' && process.versions.berrry) {
    await t('Bun.spawn stdout.text() / bytes() / exited', async () => {
      const p = Bun.spawn(['echo', 'hello'], { stdout: 'pipe', stderr: 'ignore' });
      const [text, code] = await Promise.all([p.stdout.text(), p.exited]);
      eq(text, 'hello\n', 'text'); eq(code, 0, 'exit');
      const q = Bun.spawn(['echo', 'x'], { stdout: 'pipe' });
      eq((await q.stdout.bytes()).length, 2, 'bytes');
    });
    await t('Bun.spawn argv0 runs execPath as argv0', async () => {
      const p = Bun.spawn([process.execPath, 'as', 'echo'], { argv0: 'echo', stdout: 'pipe', stderr: 'ignore' });
      eq(await p.stdout.text(), 'as echo\n', 'output'); eq(await p.exited, 0, 'exit');
    });
    // posix_spawn (Mac host) fails up front: ENOENT, as in Bun. In the app,
    // ios_system starts the job and reports "command not found" as exit 127.
    // Either way `exited` must settle (it used to hang).
    await t('Bun.spawn of a missing command: ENOENT or a nonzero exit', async () => {
      let p = null, err = null;
      try { p = Bun.spawn(['berrry-no-such-command-x'], { stdout: 'pipe', stderr: 'pipe' }); } catch (e) { err = e; }
      if (err) { eq(/ENOENT/.test(err.message) || err.code === 'ENOENT', true, 'ENOENT: ' + err.message); return; }
      const code = await Promise.race([p.exited, sleep(10000).then(() => 'hang')]);
      eq(code !== 'hang' && code !== 0, true, 'exit ' + code);
    });
    await t('child_process.spawn argv0 runs execPath as argv0', async () => {
      const c = require('child_process').spawn(process.execPath, ['cp'], { argv0: 'echo' });
      let out = ''; c.stdout.on('data', (d) => { out += d; });
      const code = await new Promise((r) => c.on('close', r));
      eq(out, 'cp\n', 'output'); eq(code, 0, 'exit');
    });
  }

  console.log('WebAssembly: ' + (typeof WebAssembly === 'undefined' ? 'absent' : (() => {
    try { new WebAssembly.Module(new Uint8Array([0, 97, 115, 109, 1, 0, 0, 0])); return 'works'; } catch (e) { return 'stub (' + e.message + ')'; } })()));
  console.log('builtins: ' + pass + ' passed, ' + fail + ' failed');
  // Leave a non-persistent watcher open: the process must still exit.
  fs.watch(dir, { persistent: false });
  process.exitCode = fail ? 1 : 0;
})();
