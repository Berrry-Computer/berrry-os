#!/usr/bin/env node
// Verify Notes Unicode selection across native Copy-menu dismissal on a simulator.
//
// Usage: node tools/ios/test-notes-selection.mjs SIMULATOR
//   SIMULATOR  Booted iOS simulator UDID
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { closeSync, mkdirSync, openSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const usage = 'usage: test-notes-selection.mjs [-h] simulator';
const args = process.argv.slice(2);
if (args.includes('-h') || args.includes('--help')) {
  console.log(usage + '\n\nVerify Notes Unicode selection across native Copy-menu dismissal on a simulator.\n\n' +
    'positional arguments:\n  simulator   Booted iOS simulator UDID');
  process.exit(0);
}
if (args.length !== 1) {
  console.error(usage + '\ntest-notes-selection.mjs: error: ' +
    (args.length ? 'unrecognized arguments: ' + args.slice(1).join(' ') : 'the following arguments are required: simulator'));
  process.exit(2);
}
const simulator = args[0];
const pad = (n) => String(n).padStart(2, '0');
const now = new Date();
const stamp = `${now.getFullYear()}${pad(now.getMonth() + 1)}${pad(now.getDate())}-` +
  `${pad(now.getHours())}${pad(now.getMinutes())}${pad(now.getSeconds())}`;
const root = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
const stem = join(root, 'build', 'ios-notes-selection-' + stamp);
mkdirSync(dirname(stem), { recursive: true });
const log = stem + '.log';
const result = stem + '.xcresult';
// A failed Copy must not inherit the expected text from an earlier run.
execFileSync('xcrun', ['simctl', 'pbcopy', simulator],
  { input: 'notes-selection-fixture-' + randomUUID(), stdio: ['pipe', 'inherit', 'inherit'] });
const output = openSync(log, 'w');
try {
  execFileSync('xcodebuild', [
    '-project', 'hosts/ios/Berrry.xcodeproj', '-scheme', 'Berrry',
    '-configuration', 'Debug', '-sdk', 'iphonesimulator',
    '-destination', 'platform=iOS Simulator,id=' + simulator,
    '-derivedDataPath', 'build/ios', '-resultBundlePath', result,
    '-only-testing:BerrryUITests/SmokeTests/testNotesUnicodeWordSelection',
    '-parallel-testing-enabled', 'NO', 'CODE_SIGN_IDENTITY=-', 'test',
  ], { cwd: root, stdio: ['inherit', output, output] });
} finally {
  closeSync(output);
}
if (!readFileSync(log, 'utf8').includes("testNotesUnicodeWordSelection]' passed"))
  throw new Error('Notes selection test did not run to a pass; see ' + log);
const expected = 'café monde';
const actual = execFileSync('xcrun', ['simctl', 'pbpaste', simulator]);
const exact = actual.equals(Buffer.from(expected));
writeFileSync(stem + '.clipboard.json', `{"expected": ${JSON.stringify(expected)}, "exact": ${exact}}\n`);
if (!exact) throw new Error('Clipboard differs from extended selection; see ' + log);
console.log('PASS: Unicode hold, Copy, menu dismissal, drag, Copy:', result);
