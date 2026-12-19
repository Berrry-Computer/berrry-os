#!/usr/bin/env node
// app-closure.mjs <spec> [--json] -- the files one exported app needs.
// See tools/export/README.md.

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { closureWithDynamic } from './lib/dynamic.mjs';
import { stageClosure } from './lib/stage.mjs';

const USAGE = `usage: app-closure.mjs <spec> [options]
  --json              print the closure as JSON (default: a readable summary)
  --out FILE          also write the JSON to FILE
  --no-dynamic        skip the host-runner pass (static scan only)
  --root-only         dynamic pass renders only the root widget
  --strict            exit 3 on a missing font, an unexpected require miss, a JS exception or
                      a file only the dynamic pass found
  --stage DIR         copy the closure into DIR (widgets/, fonts/, closure.json)
  --widgets-dir NAME  subdir for --stage (default widgets; the web uses app)
  --no-optional-fonts leave the symbol/emoji fallback faces out of --stage
  --exclude PATH      extra exclude (module-root path or spec), repeatable
  --include PATH      extra module-root file or dir, as export.json files
                      (scanned if JS), repeatable
  --no-manifest       ignore the app's export.json
  --module-root DIR   widget tree (default os)
  --fonts-dir DIR     font source (default vibe/fonts)`;

function parseArgs(argv) {
  const o = { exclude: [], include: [] };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    const val = () => { if (i + 1 >= argv.length) throw new Error(`${a} needs a value`); return argv[++i]; };
    if (a === '--json') o.json = true;
    else if (a === '--out') o.out = val();
    else if (a === '--no-dynamic') o.noDynamic = true;
    else if (a === '--root-only') o.rootOnly = true;
    else if (a === '--strict') o.strict = true;
    else if (a === '--stage') o.stage = val();
    else if (a === '--widgets-dir') o.widgetsDir = val();
    else if (a === '--no-optional-fonts') o.noOptionalFonts = true;
    else if (a === '--exclude') o.exclude.push(val());
    else if (a === '--include') o.include.push(val());
    else if (a === '--no-manifest') o.noManifest = true;
    else if (a === '--module-root') o.moduleRoot = val();
    else if (a === '--fonts-dir') o.fontsDir = val();
    else if (a === '-h' || a === '--help') { console.log(USAGE); process.exit(0); }
    else if (a.startsWith('--')) throw new Error(`unknown option ${a}`);
    else if (!o.spec) o.spec = a;
    else throw new Error(`unexpected argument ${a}`);
  }
  if (!o.spec) { console.error(USAGE); process.exit(2); }
  return o;
}

const kb = (n) => (n >= 1 << 20 ? (n / (1 << 20)).toFixed(2) + ' MB' : (n / 1024).toFixed(1) + ' KB');

function printSummary(c) {
  const L = (s = '') => console.log(s);
  L(`${c.spec}  "${c.name}"  ${c.bundleId}${c.version ? '  v' + c.version : ''}`);
  L(`entry ${c.entry}   icon ${c.icon || '(none)'}${c.manifestPath ? '   manifest ' + c.manifestPath : ''}`);
  L(`closure: ${c.totals.files} files, ${kb(c.totals.bytes)} JS/assets; fonts ${c.totals.fonts} (${kb(c.totals.fontBytes)}) + optional ${c.totals.optionalFonts} (${kb(c.totals.optionalFontBytes)})`);
  L();
  L('widgets:');
  for (const w of c.widgets) L(`  ${w.why.padEnd(8)} ${w.spec.padEnd(34)} ${w.dir}${w.iconOnly ? '  (icon.js only)' : ''}${w.from ? '   <- ' + w.from : ''}`);
  L('files:');
  for (const f of c.files) L(`  ${String(f.bytes).padStart(7)}  ${f.path.padEnd(58)} ${f.why}${f.from ? '  <- ' + f.from : ''}`);
  L('fonts:');
  for (const f of c.fonts) L(`  ${String(f.bytes).padStart(9)}  ${f.file.padEnd(32)} ${f.optional ? '[optional] ' : ''}${f.why}`);
  if (c.excluded.length) {
    L('excluded:');
    const seen = new Set();
    for (const e of c.excluded) { const k = e.path + e.from; if (seen.has(k)) continue; seen.add(k); L(`  ${e.path}${e.spec ? ' (' + e.spec + ')' : ''}  ${e.why}${e.from ? ' <- ' + e.from : ''}`); }
  }
  if (c.data.length) {
    L('data paths (static):');
    for (const d of c.data) L(`  ${d.op.padEnd(11)} ${d.kind.padEnd(9)} ${d.path}${d.exists === true ? '  [exists in vibe/data]' : ''}   <- ${d.from}`);
  }
  if (c.dataSeed.length) { L('data seeds:'); for (const d of c.dataSeed) L(`  ${d.path}  <- ${d.src}`); }
  L('capabilities:');
  L(`  requires (launcher/export.json): ${c.caps.requires.join(', ') || '-'}`);
  L(`  uses:   ${Object.keys(c.caps.uses).sort().join(', ') || '-'}`);
  L(`  checks: ${Object.keys(c.caps.checks).sort().join(', ') || '-'}`);
  L(`  via libs (hints): uses ${Object.keys(c.caps.libUses).sort().join(', ') || '-'}; checks ${Object.keys(c.caps.libChecks).sort().join(', ') || '-'}`);
  if (c.mentions.length) L(`spec literals not followed (not rendered/navigated by a literal call): ${c.mentions.map((m) => m.spec).join(', ')}`);
  if (c.dynamic) {
    const d = c.dynamic;
    L(`dynamic pass (${d.runs.length} render${d.runs.length === 1 ? '' : 's'}, BERRRY_TRACE_FILES ${d.traceFiles ? 'on' : 'not in this runner: require log only'}):`);
    for (const r of d.runs) L(`  ${r.spec.padEnd(34)} ${r.renderOk ? 'render ok' : 'NO RENDER'}  required=${r.required} missing=${r.missing}${r.exceptions.length ? '  JS EXCEPTION' : ''}`);
    for (const r of d.runs) for (const e of r.exceptions) L('    ' + e.replace(/\n/g, '\n    '));
    L(`  dynamic-only (static scan missed; added): ${d.dynamicOnly.length ? '' : 'none'}`);
    for (const f of d.dynamicOnly) L(`    ${f.path}  <- ${f.by}`);
    L(`  static-only JS (not loaded on the first frame; kept): ${d.staticOnlyJs.length ? d.staticOnlyJs.map((f) => f.path).join(', ') : 'none'}`);
    for (const m of d.missing) L(`  require missing: ${m.id} from ${m.from} (${m.spec})${m.expected ? '  [excluded, expected]' : '  !! UNEXPECTED'}`);
    for (const m of d.outside) L(`  !! loaded outside the module root: ${m.path}`);
    if (d.dataTraced.length) L(`  data files touched: ${d.dataTraced.join(', ')}`);
  }
  if (c.warnings.length) { L('warnings:'); for (const w of c.warnings) L('  ' + w); }
  if (c.notes.length) { L('notes:'); for (const w of c.notes) L('  ' + w); }
}

function failures(c) {
  const f = [];
  // A fresh checkout has none (vibe/fonts is git-ignored), and an app without
  // them still runs: wrong text face, no arrows, no emoji.
  if (c.missingFonts.length) f.push(`fonts missing: ${c.missingFonts.join(', ')} (run scripts/fetch-fonts.sh)`);
  if (!c.dynamic) return f;
  for (const m of c.dynamic.missing) if (!m.expected) f.push(`require missing ${m.id} from ${m.from}`);
  for (const r of c.dynamic.runs) if (r.exceptions.length) f.push(`JS exception rendering ${r.spec}`);
  for (const d of c.dynamic.dynamicOnly) f.push(`static scan missed ${d.path}`);
  return f;
}

if (process.argv[1] && fs.realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
  let o;
  try { o = parseArgs(process.argv.slice(2)); } catch (e) { console.error(e.message); console.error(USAGE); process.exit(2); }
  let c;
  try { c = closureWithDynamic(o.spec, o); } catch (e) { console.error('app-closure: ' + e.message); process.exit(1); }
  if (o.stage) {
    const s = stageClosure(c, o.stage, { widgetsDir: o.widgetsDir || 'widgets', optionalFonts: !o.noOptionalFonts });
    c.staged = { dir: path.resolve(o.stage), bytes: s.bytes };
  }
  if (o.out) fs.writeFileSync(o.out, JSON.stringify(c, null, 2) + '\n');
  if (o.json) console.log(JSON.stringify(c, null, 2));
  else printSummary(c);
  const f = failures(c);
  if (o.strict && f.length) { console.error('strict: ' + f.join('; ')); process.exit(3); }
}
