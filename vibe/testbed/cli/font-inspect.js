#!/usr/bin/env node
// Inspect TTF cmap tables and dump character coverage
import { readFileSync, writeFileSync } from 'fs';
import { resolve, dirname, join } from 'path';
import { fileURLToPath } from 'url';

const __dirname = dirname(fileURLToPath(import.meta.url));
const FONTS_DIR = resolve(__dirname, '../fonts');

const fontPath = process.argv[2] || join(FONTS_DIR, 'default.ttf');
const buf = readFileSync(fontPath);
const data = new DataView(buf.buffer, buf.byteOffset, buf.byteLength);

function u16(off) { return data.getUint16(off); }
function u32(off) { return data.getUint32(off); }
function i16(off) { return data.getInt16(off); }

// Find table
function findTable(tag) {
  const numTables = u16(4);
  for (let i = 0; i < numTables; i++) {
    const rec = 12 + i * 16;
    const t = String.fromCharCode(buf[rec], buf[rec+1], buf[rec+2], buf[rec+3]);
    if (t === tag) return { offset: u32(rec + 8), length: u32(rec + 12) };
  }
  return null;
}

const cmap = findTable('cmap');
if (!cmap) { console.error('No cmap table'); process.exit(1); }

const numSubtables = u16(cmap.offset + 2);
console.log(`Font: ${fontPath}`);
console.log(`cmap subtables: ${numSubtables}\n`);

const PLATFORM = ['Unicode', 'Mac', 'ISO', 'Microsoft'];

// Parse each subtable
const subtables = [];
for (let i = 0; i < numSubtables; i++) {
  const rec = cmap.offset + 4 + i * 8;
  const platformID = u16(rec);
  const encodingID = u16(rec + 2);
  const subtableOffset = cmap.offset + u32(rec + 4);
  const format = u16(subtableOffset);

  console.log(`Subtable ${i}: platform=${platformID} (${PLATFORM[platformID] || '?'}) encoding=${encodingID} format=${format} offset=${subtableOffset}`);

  subtables.push({ platformID, encodingID, format, offset: subtableOffset });
}

// Simulate stbtt's cmap selection logic
let stbttChoice = null;
for (let i = 0; i < subtables.length; i++) {
  const s = subtables[i];
  if (s.platformID === 3) { // Microsoft
    if (s.encodingID === 1 || s.encodingID === 10) {
      stbttChoice = s;
    }
  }
  if (s.platformID === 0) { // Unicode
    stbttChoice = s; // stbtt takes the last one it finds
  }
}
console.log(`\nstbtt would pick: platform=${stbttChoice?.platformID} encoding=${stbttChoice?.encodingID} format=${stbttChoice?.format}\n`);

// Parse the chosen subtable to get all mapped codepoints
function parseCmap(st) {
  const mapped = new Map(); // codepoint -> glyphIndex

  if (st.format === 4) {
    // Format 4: Segment mapping to delta values (BMP only)
    const segCount = u16(st.offset + 6) / 2;
    const endCodes = st.offset + 14;
    const startCodes = endCodes + segCount * 2 + 2;
    const idDeltas = startCodes + segCount * 2;
    const idRangeOffsets = idDeltas + segCount * 2;

    for (let seg = 0; seg < segCount; seg++) {
      const endCode = u16(endCodes + seg * 2);
      const startCode = u16(startCodes + seg * 2);
      const idDelta = i16(idDeltas + seg * 2);
      const rangeOffset = u16(idRangeOffsets + seg * 2);

      if (startCode === 0xFFFF) break;

      for (let cp = startCode; cp <= endCode; cp++) {
        let glyphIndex;
        if (rangeOffset === 0) {
          glyphIndex = (cp + idDelta) & 0xFFFF;
        } else {
          const addr = idRangeOffsets + seg * 2 + rangeOffset + (cp - startCode) * 2;
          glyphIndex = u16(addr);
          if (glyphIndex !== 0) glyphIndex = (glyphIndex + idDelta) & 0xFFFF;
        }
        if (glyphIndex !== 0) mapped.set(cp, glyphIndex);
      }
    }
  } else if (st.format === 12) {
    // Format 12: Segmented coverage (full Unicode)
    const nGroups = u32(st.offset + 12);
    for (let g = 0; g < nGroups; g++) {
      const grp = st.offset + 16 + g * 12;
      const startCode = u32(grp);
      const endCode = u32(grp + 4);
      const startGlyph = u32(grp + 8);
      for (let cp = startCode; cp <= endCode; cp++) {
        mapped.set(cp, startGlyph + (cp - startCode));
      }
    }
  } else {
    console.log(`Format ${st.format} parsing not implemented`);
  }

  return mapped;
}

// Parse all subtables and show coverage
for (const st of subtables) {
  const mapped = parseCmap(st);
  if (mapped.size === 0) continue;

  console.log(`--- Subtable platform=${st.platformID} encoding=${st.encodingID} format=${st.format}: ${mapped.size} glyphs ---`);

  // Group by Unicode block
  const blocks = {};
  for (const [cp, gi] of mapped) {
    let blockName;
    if (cp < 0x80) blockName = 'Basic Latin';
    else if (cp < 0x100) blockName = 'Latin-1 Supplement';
    else if (cp < 0x180) blockName = 'Latin Extended-A';
    else if (cp < 0x250) blockName = 'Latin Extended-B';
    else if (cp < 0x2B0) blockName = 'IPA Extensions';
    else if (cp < 0x300) blockName = 'Spacing Modifiers';
    else if (cp < 0x370) blockName = 'Combining Diacriticals';
    else if (cp < 0x400) blockName = 'Greek';
    else if (cp < 0x530) blockName = 'Cyrillic';
    else if (cp < 0x2000) blockName = 'Other Scripts';
    else if (cp < 0x2070) blockName = 'General Punctuation';
    else if (cp < 0x20A0) blockName = 'Superscripts/Subscripts';
    else if (cp < 0x2100) blockName = 'Currency Symbols';
    else if (cp < 0x2150) blockName = 'Letterlike Symbols';
    else if (cp < 0x2200) blockName = 'Number Forms';
    else if (cp < 0x2300) blockName = 'Math Operators';
    else if (cp < 0x2400) blockName = 'Misc Technical';
    else if (cp < 0x2500) blockName = 'Control Pictures';
    else if (cp < 0x2580) blockName = 'Box Drawing';
    else if (cp < 0x25A0) blockName = 'Block Elements';
    else if (cp < 0x2600) blockName = 'Geometric Shapes';
    else if (cp < 0x2700) blockName = 'Misc Symbols';
    else if (cp < 0x2800) blockName = 'Dingbats';
    else if (cp < 0xFB00) blockName = 'Other';
    else blockName = 'Other High';

    if (!blocks[blockName]) blocks[blockName] = [];
    blocks[blockName].push(cp);
  }

  for (const [block, cps] of Object.entries(blocks).sort((a,b) => a[1][0] - b[1][0])) {
    const range = cps.length <= 10
      ? cps.map(c => `U+${c.toString(16).toUpperCase().padStart(4,'0')}`).join(' ')
      : `U+${cps[0].toString(16).toUpperCase().padStart(4,'0')}..U+${cps[cps.length-1].toString(16).toUpperCase().padStart(4,'0')}`;
    console.log(`  ${block}: ${cps.length} chars (${range})`);
  }

  // Specific check for box-drawing
  const boxChars = [0x2500, 0x2502, 0x256D, 0x256E, 0x256F, 0x2570, 0x276F, 0x25CF, 0x273B];
  console.log('\n  Box-drawing / symbol check:');
  for (const cp of boxChars) {
    const gi = mapped.get(cp);
    console.log(`    U+${cp.toString(16).toUpperCase().padStart(4,'0')}: ${gi !== undefined ? `glyph ${gi}` : 'MISSING'}`);
  }
  console.log('');
}
