#!/usr/bin/env node
// Quick test: render box-drawing chars with the device font
import { createCanvas, registerFont } from 'canvas';
import { writeFileSync, existsSync } from 'fs';
import { join, dirname, resolve } from 'path';
import { fileURLToPath } from 'url';

const __dirname = dirname(fileURLToPath(import.meta.url));
const FONTS_DIR = resolve(__dirname, '../fonts');
const defaultFont = join(FONTS_DIR, 'default.ttf');

if (existsSync(defaultFont)) {
  registerFont(defaultFont, { family: 'TestFont' });
} else {
  console.error('No font. Run: adb pull /sdcard/berry-os/vibe/fonts/default.ttf testbed/fonts/');
  process.exit(1);
}

const W = 600, H = 400;
const canvas = createCanvas(W, H);
const c = canvas.getContext('2d');

c.fillStyle = '#ffffff';
c.fillRect(0, 0, W, H);
c.fillStyle = '#000000';

const size = 14;
c.font = `${size}px TestFont`;

// Box drawing test
const lines = [
  '╭─ Claude Code ──────────────────╮',
  '│                                │',
  '│    Welcome back!               │',
  '╰────────────────────────────────╯',
  '',
  '❯ hello',
  '● response here',
  '✻ Voice mode available · /voice',
  '──────────────────────────────────',
  '',
  'ASCII: abcdefghijklmnopqrstuvwxyz',
  '       ABCDEFGHIJKLMNOPQRSTUVWXYZ',
  '       0123456789 !@#$%^&*()',
];

let y = 30;
for (const line of lines) {
  c.fillText(line, 20, y);
  y += size + 4;
}

// Also show each char individually with its codepoint
y += 10;
c.font = `12px TestFont`;
const testChars = [
  [0x256D, '╭'], [0x256E, '╮'], [0x256F, '╯'], [0x2570, '╰'],
  [0x2500, '─'], [0x2502, '│'], [0x276F, '❯'], [0x25CF, '●'],
  [0x273B, '✻'], [0x00B7, '·'], [0x2026, '…'],
];

for (const [cp, ch] of testChars) {
  const label = `U+${cp.toString(16).toUpperCase().padStart(4,'0')} "${ch}" → `;
  c.fillText(label + ch, 20, y);
  y += 16;
}

const out = resolve(__dirname, 'output/boxdraw-test.png');
writeFileSync(out, canvas.toBuffer('image/png'));
console.log('Written to', out);
