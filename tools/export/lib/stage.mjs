// Copy a closure into a directory laid out the way the exported runtimes
// read it:
//
//   <out>/widgets/...      the module root subset (same relative paths)
//   <out>/fonts/...        faces + a fallback.conf naming the staged chain
//   <out>/data/...         export.json "data" seeds (if any)
//   <out>/closure.json     the closure that produced it
//
// The Mac exporter stages into Contents/Resources (widgetsDir "widgets"),
// the Web packager into its output dir (widgetsDir "app").

import fs from 'node:fs';
import path from 'node:path';

export function stageClosure(closure, outDir, { widgetsDir = 'widgets', optionalFonts = true, fontsDir = 'fonts' } = {}) {
  const wroot = path.join(outDir, widgetsDir);
  const froot = path.join(outDir, fontsDir);
  fs.mkdirSync(wroot, { recursive: true });
  fs.mkdirSync(froot, { recursive: true });
  let bytes = 0;
  for (const f of closure.files) {
    const dst = path.join(wroot, f.path);
    fs.mkdirSync(path.dirname(dst), { recursive: true });
    fs.copyFileSync(path.join(closure.moduleRoot, f.path), dst);
    bytes += f.bytes;
  }
  const chain = [];
  for (const f of closure.fonts) {
    if (f.optional && !optionalFonts) continue;
    fs.copyFileSync(f.src, path.join(froot, f.file));
    bytes += f.bytes;
    if (f.optional) chain.push(f.file);
  }
  // The engine reads fallback.conf from the fonts dir; listing exactly what
  // was staged keeps an opt-in CJK face in the chain (the engine's built-in
  // default list does not name it).
  fs.writeFileSync(path.join(froot, 'fallback.conf'),
    '# Symbol fallback chain for this export (tools/export/lib/stage.mjs).\n' + chain.join('\n') + '\n');
  for (const s of closure.dataSeed || []) {
    const dst = path.join(outDir, 'data', s.path);
    fs.mkdirSync(path.dirname(dst), { recursive: true });
    fs.cpSync(s.src, dst, { recursive: true });
  }
  fs.writeFileSync(path.join(outDir, 'closure.json'), JSON.stringify(closure, null, 2) + '\n');
  return {
    moduleRoot: wroot,
    fontsDir: froot,
    monoFont: closure.fonts.some((f) => f.file === 'Hack-Regular.ttf') ? path.join(froot, 'Hack-Regular.ttf') : null,
    bytes,
  };
}
