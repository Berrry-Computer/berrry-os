#!/usr/bin/env node
// Verify persisted bytes after the simulator Files-provider UI round trip.
//
// Usage: node tools/ios/check-document-transfer.mjs TEST_LOG SIMULATOR_UDID
// The UI test prints its unique fixture ID; no personal files are read.
import { execFileSync } from 'node:child_process';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join, relative } from 'node:path';

const fail = (message) => { console.error(message); process.exit(1); };

const log = readFileSync(process.argv[2], 'utf8');
const runs = [...log.matchAll(/DOCUMENT_TRANSFER_RUN=([A-F0-9-]{36})/g)].map((m) => m[1]);
if (runs.length !== 1 || !log.includes('** TEST SUCCEEDED **'))
  fail('Expected one completed document-transfer UI test');
const container = execFileSync('xcrun', [
  'simctl', 'get_app_container', process.argv[3], 'com.berrry.os', 'data',
], { encoding: 'utf8' }).trim();
const root = join(container, 'Documents');
const name = 'Transfer-' + runs[0] + '.txt';
// Same match as the glob Import-*/<name>.
const copies = readdirSync(root)
  .filter((entry) => entry.startsWith('Import-'))
  .map((entry) => join(root, entry, name))
  .filter((path) => existsSync(path));
if (copies.length !== 1) fail(`Expected one imported copy, found ${copies.length}`);
const expected = Buffer.from('Berrry document transfer fixture\n');
for (const path of [join(root, name), copies[0], join(root, 'data', name)]) {
  if (!readFileSync(path).equals(expected)) fail(`Fixture bytes differ: ${relative(root, path)}`);
}
console.log(JSON.stringify({
  run: runs[0], sourceRetained: true,
  importMatches: true, exportMatches: true,
  importPath: relative(root, copies[0]),
  exportPath: 'data/' + name,
}, null, 2));
