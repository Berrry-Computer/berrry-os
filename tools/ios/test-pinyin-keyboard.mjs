#!/usr/bin/env node
// Run the real Pinyin UI test, verify clipboard bytes, restore simulator keyboards.
//
// Usage: node tools/ios/test-pinyin-keyboard.mjs SIMULATOR
//   SIMULATOR  Booted iOS simulator UDID
import { execFileSync, spawnSync } from 'node:child_process';
import { closeSync, openSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const usage = 'usage: test-pinyin-keyboard.mjs [-h] simulator';
const args = process.argv.slice(2);
if (args.includes('-h') || args.includes('--help')) {
  console.log(usage + '\n\nRun the real Pinyin UI test, verify clipboard bytes, restore simulator keyboards.\n\n' +
    'positional arguments:\n  simulator   Booted iOS simulator UDID');
  process.exit(0);
}
if (args.length !== 1) {
  console.error(usage + '\ntest-pinyin-keyboard.mjs: error: ' +
    (args.length ? 'unrecognized arguments: ' + args.slice(1).join(' ') : 'the following arguments are required: simulator'));
  process.exit(2);
}
const simulator = args[0];
const pad = (n) => String(n).padStart(2, '0');
const now = new Date();
const stamp = `${now.getFullYear()}${pad(now.getMonth() + 1)}${pad(now.getDate())}-` +
  `${pad(now.getHours())}${pad(now.getMinutes())}${pad(now.getSeconds())}`;
const root = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
const stem = join(root, 'build', 'ios-pinyin-' + stamp);
const log = stem + '.log';
const result = stem + '.xcresult';
const defaults = ['simctl', 'spawn', simulator, 'defaults'];
const run = (argv) => execFileSync('xcrun', argv, { stdio: 'inherit' });

// The keyboard list as an array of strings, or null when the key is absent.
// NSGlobalDomain holds dates/data, so plutil cannot convert all of it to JSON;
// extract just this key as XML instead.
function appleKeyboards() {
  const domain = execFileSync('xcrun', [...defaults, 'export', 'NSGlobalDomain', '-']);
  const extract = spawnSync('plutil', ['-extract', 'AppleKeyboards', 'xml1', '-o', '-', '-'], { input: domain });
  if (extract.status !== 0) {
    // plutil reports a missing key path on stdout.
    const message = String(extract.stdout) + String(extract.stderr);
    if (message.includes('No value at that key path')) return null;
    throw new Error('plutil failed: ' + message);
  }
  const xml = String(extract.stdout);
  if (!/<array\s*\/>|<array>/.test(xml)) throw new Error('AppleKeyboards is not an array: ' + xml);
  const unescape = (text) => text.replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&amp;/g, '&');
  return [...xml.matchAll(/<string>([^<]*)<\/string>/g)].map((m) => unescape(m[1]));
}

const original = appleKeyboards();
const keyboards = [...(original ?? [])];
const pinyin = 'zh_Hans-Pinyin@sw=Pinyin;hw=Automatic';
if (!keyboards.includes(pinyin)) keyboards.push(pinyin);
// Same text Python's json.dumps wrote: ", " between items, null when absent.
writeFileSync(stem + '.keyboards.json',
  original === null ? 'null' : '[' + original.map((k) => JSON.stringify(k)).join(', ') + ']');
try {
  run([...defaults, 'write', '-g', 'AppleKeyboards', '-array', ...keyboards]);
  const output = openSync(log, 'w');
  try {
    execFileSync('xcodebuild', [
      '-project', 'hosts/ios/Berrry.xcodeproj', '-scheme', 'Berrry',
      '-configuration', 'Debug', '-sdk', 'iphonesimulator',
      '-destination', 'platform=iOS Simulator,id=' + simulator,
      '-derivedDataPath', 'build/ios', '-resultBundlePath', result,
      '-only-testing:BerrryUITests/SmokeTests/testPinyinCompositionKeyboard',
      '-parallel-testing-enabled', 'NO', 'CODE_SIGN_IDENTITY=-', 'test',
    ], { cwd: root, stdio: ['inherit', output, output] });
  } finally {
    closeSync(output);
  }
  if (!readFileSync(log, 'utf8').includes("testPinyinCompositionKeyboard]' passed"))
    throw new Error('Pinyin test did not run to a pass (possibly skipped); see ' + log);
  const actual = execFileSync('xcrun', ['simctl', 'pbpaste', simulator]);
  if (!actual.equals(Buffer.from('你')))
    throw new Error('Clipboard differs from confirmed candidate; see ' + log);
  writeFileSync(stem + '.clipboard.json',
    `{"expected": "你", "actual": ${JSON.stringify(actual.toString('utf8'))}, "exact": true}\n`);
  console.log('PASS: real Pinyin candidate commits exactly once:', result);
} finally {
  if (original === null) run([...defaults, 'delete', '-g', 'AppleKeyboards']);
  else run([...defaults, 'write', '-g', 'AppleKeyboards', '-array', ...original]);
  console.log('Restored original simulator keyboard list');
}
