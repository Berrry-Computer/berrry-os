#!/usr/bin/env node
// Create an isolated, pinned Zig standard library for embedded iOS probes.
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { cpSync, mkdirSync, readdirSync, readFileSync, symlinkSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const fail = (message) => { console.error(message); process.exit(1); };
const sha256 = (path) => createHash('sha256').update(readFileSync(path)).digest('hex');

const source = resolve(process.argv[2]);
const target = resolve(process.argv[3]);
const root = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
const expected = '7d783807ef7ebd04c422995c1611094d57f682c5a4ec86cf40731854dae7b4d4';
if (sha256(join(source, 'std/Io/Threaded.zig')) !== expected)
  fail('Unexpected Zig Threaded source; refusing to patch it');
if (sha256(join(source, 'std/crypto/tls/Client.zig')) !== 'c6fbf80138bcf5cf5e46090294e94159815e2e175df56256679ddec87cf64d2c')
  fail('Unexpected Zig TLS client source; refusing to patch it');
mkdirSync(target); // Never overwrite a prior build's source.
for (const entry of readdirSync(source, { withFileTypes: true })) {
  const from = join(source, entry.name);
  if (entry.name === 'std') {
    cpSync(from, join(target, entry.name), { recursive: true, dereference: true, preserveTimestamps: true });
  } else {
    symlinkSync(from, join(target, entry.name));
  }
}
execFileSync('git', ['init', '--quiet', target], { stdio: 'inherit' });
execFileSync('git', ['-C', target, 'apply', join(root, 'tools/ios/patches/zig-ios-embedded-io.patch')], { stdio: 'inherit' });
execFileSync('git', ['-C', target, 'apply', join(root, 'tools/ios/patches/zig-ios-platform-trust.patch')], { stdio: 'inherit' });
console.log(`Embedded Zig library: ${target}`);
