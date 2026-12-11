// The engine's faces as webfonts, with the metrics stb_truetype uses.
//
// The engine's text size N is a line height: stbtt_ScaleForPixelHeight(N) =
// N / (hhea.ascender - hhea.descender) pixels per font unit, so the CSS em
// that matches is N * unitsPerEm / (ascender - descender). Ascent (the
// baseline offset) is (int)(ascender * scale) and the cell height is
// (int)((ascender - descender) * scale + 0.5) (raster.c text metrics).
// Fallback faces (fallback.conf) are drawn at the primary's em, which is what
// a CSS family list at one font-size does too.

export const FACES = {
  regular: { file: 'Inter-Regular.ttf', family: 'BerrryInter' },
  bold: { file: 'Inter-Bold.ttf', family: 'BerrryInterBold' },
  mono: { file: 'DroidSansMono.ttf', family: 'BerrryMono' },
};
const FALLBACK = [
  { file: 'NotoSansSymbols.ttf', family: 'BerrrySym1' },
  { file: 'NotoSansSymbols2-Regular.ttf', family: 'BerrrySym2' },
  { file: 'NotoEmoji.ttf', family: 'BerrryEmoji' },
];

function readMetrics(buf) {
  const dv = new DataView(buf);
  const n = dv.getUint16(4);
  const tables = {};
  for (let i = 0; i < n; i++) {
    const o = 12 + i * 16;
    const tag = String.fromCharCode(dv.getUint8(o), dv.getUint8(o + 1), dv.getUint8(o + 2), dv.getUint8(o + 3));
    tables[tag] = dv.getUint32(o + 8);
  }
  const upem = dv.getUint16(tables.head + 18);
  const asc = dv.getInt16(tables.hhea + 4);
  const desc = dv.getInt16(tables.hhea + 6);
  return { upem, asc, desc };
}

export class Fonts {
  constructor(base = '/fonts/') { this.base = base; this.faces = {}; this.ready = false; }

  async load() {
    const all = [...Object.entries(FACES), ...FALLBACK.map((f, i) => ['fb' + i, f])];
    await Promise.all(all.map(async ([key, f]) => {
      const res = await fetch(this.base + f.file);
      if (!res.ok) { console.warn('font missing', f.file); return; }
      const buf = await res.arrayBuffer();
      const face = new FontFace(f.family, buf);
      await face.load();
      document.fonts.add(face);
      this.faces[key] = { ...f, ...readMetrics(buf) };
    }));
    const fb = FALLBACK.map(f => `"${f.family}"`).join(', ');
    for (const key of Object.keys(FACES)) {
      const f = this.faces[key];
      if (f) f.css = `"${f.family}", ${fb}`;
    }
    this.ready = true;
  }

  // The face record for a setFont name: 'mono'/'monospace' -> mono,
  // 'bold' -> bold (when loaded), anything else regular.
  face(kind) {
    return this.faces[kind] || this.faces.regular;
  }

  // Metrics for size N on a face: {em, ascent, height, css}.
  metrics(kind, size) {
    const f = this.face(kind);
    if (!f) return { em: size, ascent: Math.trunc(size * 0.8), height: size, css: `${size}px sans-serif` };
    const scale = size / (f.asc - f.desc);
    const em = size * f.upem / (f.asc - f.desc);
    return {
      em,
      ascent: Math.trunc(f.asc * scale),
      height: Math.trunc((f.asc - f.desc) * scale + 0.5) || size,
      css: `${em}px ${f.css}`,
      // Widths are measured at an em of unitsPerEm px, where an advance in
      // px is its value in font units, then scaled like shape.c does. At the
      // drawing em Chrome quantizes each advance (43.499 where HarfBuzz's
      // float sum is 43.504), which flips the half-up rounding.
      unitCss: `${f.upem}px ${f.css}`,
      scale,
    };
  }
}
