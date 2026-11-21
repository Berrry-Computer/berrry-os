#!/usr/bin/env node
// Bundle only command registrations whose frameworks Berrry actually ships.
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
const source = join(root, 'build/ios-system/Resources');
const target = join(root, 'build/ios-resources/commands');
mkdirSync(target, { recursive: true });

// Read any plist (XML or binary) through plutil; these hold only strings.
const readPlist = (path) =>
  JSON.parse(execFileSync('plutil', ['-convert', 'json', '-o', '-', path], { encoding: 'utf8' }));
// XML plist in the exact layout Python's plistlib.dumps wrote (sorted keys, tabs).
const escape = (text) => text.replace(/\r\n?/g, '\n').replace(/&/g, '&amp;')
  .replace(/</g, '&lt;').replace(/>/g, '&gt;');
function plistValue(value, depth, lines) {
  const pad = '\t'.repeat(depth);
  if (typeof value === 'string') lines.push(`${pad}<string>${escape(value)}</string>`);
  else if (Array.isArray(value)) {
    if (!value.length) { lines.push(`${pad}<array/>`); return; }
    lines.push(`${pad}<array>`);
    for (const item of value) plistValue(item, depth + 1, lines);
    lines.push(`${pad}</array>`);
  } else if (value && typeof value === 'object') {
    const keys = Object.keys(value).sort();
    if (!keys.length) { lines.push(`${pad}<dict/>`); return; }
    lines.push(`${pad}<dict>`);
    for (const key of keys) {
      lines.push(`${pad}\t<key>${escape(key)}</key>`);
      plistValue(value[key], depth + 1, lines);
    }
    lines.push(`${pad}</dict>`);
  } else throw new TypeError('Unsupported plist value: ' + JSON.stringify(value));
}
function plistDumps(value) {
  const lines = [
    '<?xml version="1.0" encoding="UTF-8"?>',
    '<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">',
    '<plist version="1.0">',
  ];
  plistValue(value, 0, lines);
  lines.push('</plist>', '');
  return lines.join('\n');
}
// Text up to and including the first comment terminator: the license header.
const licenseHeader = (path) =>
  readFileSync(path, 'utf8').replace(/\r\n?/g, '\n').split('*/')[0] + '*/\n';

const frameworks = new Set(['SELF', 'files.framework/files', 'shell.framework/shell', 'text.framework/text', 'awk.framework/awk']);
const commands = {};
for (const name of ['commandDictionary', 'extraCommandsDictionary']) {
  const entries = readPlist(join(source, name + '.plist'));
  for (const [key, value] of Object.entries(entries)) {
    if (frameworks.has(value[0])) commands[key] = value;
  }
}
commands.wasm3 = ['shell.framework/shell', 'wasm3', '', 'file'];
commands.printf = ['shell.framework/shell', 'printf_main', '', 'no'];
// Optional lg2 (tools/ios/build-lg2-framework.sh); `git` is an alias, as in
// a-Shell. Registered only when the framework was built, so a build without it
// has no dangling command. BERRRY_LG2=0 leaves it out.
const lg2Products = join(root, 'build/ios-lg2-products');
const lg2Built = existsSync(lg2Products) && readdirSync(lg2Products)
  .some((entry) => entry.startsWith('Debug-') && existsSync(join(lg2Products, entry, 'lg2.framework/lg2')));
if ((process.env.BERRRY_LG2 ?? '1') !== '0' && lg2Built) {
  for (const name of ['lg2', 'git']) commands[name] = ['lg2.framework/lg2', 'lg2_main', '', 'file'];
  // Ed25519-only ssh-keygen built into the same dylib, for git over SSH.
  commands['ssh-keygen'] = ['lg2.framework/lg2', 'ssh_keygen_main', '', 'file'];
}
writeFileSync(join(target, 'commandDictionary.plist'), plistDumps(commands));
writeFileSync(join(target, 'extraCommandsDictionary.plist'), plistDumps({}));
// Preserve printf's individual copyright and license in the built application.
writeFileSync(join(target, 'printf-LICENSE.txt'), licenseHeader(join(root, 'build/ios-system/shell_cmds/printf/printf.c')));
writeFileSync(join(target, 'awk-LICENSE.txt'), licenseHeader(join(root, 'build/ios-system/awk-awk-35/src/main.c')));
writeFileSync(join(target, 'cut-LICENSE.txt'), licenseHeader(join(root, 'build/ios-system/text_cmds/cut/cut.c')));
