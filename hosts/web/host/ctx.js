// ctx: the engine's drawing API (engine/canvas.c, canvas_ext.c, raster.c).
//
// Drawing goes into an RGBA framebuffer in JS (a Uint32Array over an
// ImageData, the same 0xAABBGGRR words as the engine's r->base) and is
// presented with one putImageData per frame. Geometry is a port of the
// engine's: integer truncation under identity, rounding under a scale,
// aliased spans sampled at pixel centres, the engine's AA coverage when
// setAntialias(true), its stroker (joins, caps, dashes) and its image
// sampling. Only glyphs come from Canvas2D: each string is rasterized by the
// browser (HarfBuzz shaping, the same TTFs as webfonts at the engine's size
// rule) into a coverage mask that is blended like stbtt's bitmaps. So text
// antialiasing is the one pixel-level difference by design.

const PAPER = [0xf5, 0xf0, 0xe6], INK = [0x2e, 0x2a, 0x25];
const CTX_SAVE_MAX = 32, CTX_DASH_MAX = 16;
const CAP = { butt: 0, round: 1, square: 2 }, JOIN = { miter: 0, round: 1, bevel: 2 };
const ALIGN_LEFT = 0, ALIGN_CENTER = 1, ALIGN_RIGHT = 2;
const BASE_TOP = 0, BASE_MIDDLE = 1, BASE_ALPHA = 2, BASE_BOTTOM = 3;
// Chrome shapes word by word (a per-word cache) unless text-rendering asks
// for legibility; HarfBuzz in engine/shape.c shapes the whole run, so a
// contextual alternate across a space (Inter: "6 x 8" -> multiplication x)
// only matches with this on.
const SHAPE_WHOLE_LINE = 'optimizeLegibility';

// ---- numbers as QuickJS hands them to C ---------------------------------
const toNum = (v) => { const n = +v; return n; };            // JS_ToFloat64 (NaN stays NaN)
const toInt32 = (v) => (+v) | 0;                              // JS_ToInt32
function ctxTrunc(v) {                                         // ctx_trunc
  if (!(v > -2147483648 && v < 2147483648)) return 0;
  return Math.trunc(v);
}
const packRgb = (r, g, b) => (0xff000000 | (b << 16) | (g << 8) | r) >>> 0;
const packGray = (v) => { v = v < 0 ? 0 : v > 255 ? 255 : v; return packRgb(v, v, v); };

function hexNib(c) {
  const n = c.charCodeAt(0);
  return (n >= 48 && n <= 57) ? n - 48 : 10 + (n | 32) - 97;
}
// parse_rgb / color_to_gray. Returns [r,g,b] or null (unparsed).
function parseRgb(s) {
  s = String(s == null ? '' : s).replace(/^[ \t]+/, '');
  if (s[0] === '#') {
    if (s.length >= 7) {
      const m = /^#([0-9a-fA-F]{1,2})([0-9a-fA-F]{1,2})([0-9a-fA-F]{1,2})/.exec(s.slice(0, 7));
      if (m && m[0].length === 7) return [parseInt(m[1], 16), parseInt(m[2], 16), parseInt(m[3], 16)];
    }
    if (s.length >= 4) return [(hexNib(s[1]) * 17) & 0xff, (hexNib(s[2]) * 17) & 0xff, (hexNib(s[3]) * 17) & 0xff];
  }
  if (s.toLowerCase() === 'white') return [255, 255, 255];
  return null;
}

export function paperColor(on, c) {
  const r = c & 0xff, g = (c >>> 8) & 0xff, b = (c >>> 16) & 0xff;
  if (!on || r !== g || g !== b) return c >>> 0;
  return ((c & 0xff000000) | ((INK[2] + Math.trunc((PAPER[2] - INK[2]) * r / 255)) << 16) |
          ((INK[1] + Math.trunc((PAPER[1] - INK[1]) * r / 255)) << 8) |
          (INK[0] + Math.trunc((PAPER[0] - INK[0]) * r / 255))) >>> 0;
}

// raster.c raster_straight_alpha: while env.layers paints a texture (a
// transparent buffer), blending over a pixel that is not opaque is
// source-over in straight alpha, so the texture composites later unchanged.
let straightAlpha = false;
export function setStraightAlpha(on) { const prev = straightAlpha; straightAlpha = !!on; return prev; }
function blendPxStraight(dst, color, a) {
  const da = dst >>> 24;
  const dw = Math.trunc(da * (255 - a) / 255);
  const oa = a + dw;
  if (oa === 0) return 0;
  const h = oa >>> 1;
  const r = Math.trunc(((color & 0xff) * a + (dst & 0xff) * dw + h) / oa);
  const g = Math.trunc((((color >>> 8) & 0xff) * a + ((dst >>> 8) & 0xff) * dw + h) / oa);
  const b = Math.trunc((((color >>> 16) & 0xff) * a + ((dst >>> 16) & 0xff) * dw + h) / oa);
  return ((oa << 24) | (b << 16) | (g << 8) | r) >>> 0;
}
function blendPx(dst, color, a) {
  if (straightAlpha && (dst >>> 24) !== 0xff) return blendPxStraight(dst, color, a);
  const ia = 255 - a;
  const r = Math.trunc(((color & 0xff) * a + (dst & 0xff) * ia + 127) / 255);
  const g = Math.trunc((((color >>> 8) & 0xff) * a + ((dst >>> 8) & 0xff) * ia + 127) / 255);
  const b = Math.trunc((((color >>> 16) & 0xff) * a + ((dst >>> 16) & 0xff) * ia + 127) / 255);
  return (0xff000000 | (b << 16) | (g << 8) | r) >>> 0;
}

// ---- the raster ----------------------------------------------------------

export class Raster {
  constructor(w, h, fonts, opts = {}) {
    this.fonts = fonts;
    this.keepsColor = opts.color !== false;    // BerrryHost.raster_color
    this.paperDefault = !!opts.paper;
    this.antialiasDefault = !!opts.antialias;
    this.resize(w, h);
    this.maskCanvas = new OffscreenCanvas(64, 64);
    this.mctx = this.maskCanvas.getContext('2d', { willReadFrequently: true });
    this.masks = new Map();
    this.measures = new Map();
    this.frameReset();
    this.offX = 0; this.offY = 0;
    this.saves = []; this.saveBase = 0;
  }

  resize(w, h) {
    this.width = w; this.height = h;
    this.image = new ImageData(w, h);
    this.base = new Uint32Array(this.image.data.buffer);
    this.base.fill(0xffffffff);
  }

  styleReset() {
    this.style = { lineCap: 0, lineJoin: 0, miterLimit: 10, dash: [], dashOffset: 0,
                   textAlign: 0, textBaseline: 0, imageSmoothing: true };
  }
  tfReset() { this.tf = { sx: 1, sy: 1, tx: 0, ty: 0 }; }

  // runtime.c render_frame: what every frame starts from.
  frameReset() {
    this.color = 0xff000000;
    this.alpha = 1;
    this.lineWidth = 1;
    this.fontSize = 18;
    this.activeFont = 'regular';
    this.antialias = this.antialiasDefault;
    this.paper = this.paperDefault;
    this.clipOn = false; this.clipX = 0; this.clipY = 0; this.clipW = 0; this.clipH = 0;
    this.offX = 0; this.offY = 0;
    this.styleReset();
    this.tfReset();
    this.saves = []; this.saveBase = 0;
    this.path = null;
  }

  colorParse(s) {
    const rgb = parseRgb(s);
    if (!this.keepsColor) {
      const v = rgb ? Math.trunc((rgb[0] * 299 + rgb[1] * 587 + rgb[2] * 114) / 1000) : 0;
      return packGray(v);
    }
    return rgb ? packRgb(rgb[0], rgb[1], rgb[2]) : 0xff000000;
  }

  // ---- transform helpers (engine.h) ----
  tfIdentity() { const t = this.tf; return t.sx === 1 && t.sy === 1 && t.tx === Math.trunc(t.tx) && t.ty === Math.trunc(t.ty); }
  tfX(x) { return this.offX + this.tf.tx + x * this.tf.sx; }
  tfY(y) { return this.offY + this.tf.ty + y * this.tf.sy; }
  tfLen(d) { const t = this.tf; return t.sx === t.sy ? d * Math.abs(t.sx) : d * Math.sqrt(Math.abs(t.sx * t.sy)); }
  tfRect(x, y, w, h) {
    if (this.tfIdentity()) {
      return [this.offX + Math.trunc(this.tf.tx) + ctxTrunc(x), this.offY + Math.trunc(this.tf.ty) + ctxTrunc(y),
              ctxTrunc(w), ctxTrunc(h)];
    }
    let x0 = this.tfX(x), y0 = this.tfY(y), x1 = this.tfX(x + w), y1 = this.tfY(y + h);
    if (x1 < x0) { const t = x0; x0 = x1; x1 = t; }
    if (y1 < y0) { const t = y0; y0 = y1; y1 = t; }
    const rx0 = ctxTrunc(Math.floor(x0 + 0.5)), ry0 = ctxTrunc(Math.floor(y0 + 0.5));
    return [rx0, ry0, ctxTrunc(Math.floor(x1 + 0.5)) - rx0, ctxTrunc(Math.floor(y1 + 0.5)) - ry0];
  }
  pointX(v) { return this.tfIdentity() ? this.offX + Math.trunc(this.tf.tx) + ctxTrunc(v) : ctxTrunc(Math.floor(this.tfX(v) + 0.5)); }
  pointY(v) { return this.tfIdentity() ? this.offY + Math.trunc(this.tf.ty) + ctxTrunc(v) : ctxTrunc(Math.floor(this.tfY(v) + 0.5)); }
  lenArg(v) { return this.tfIdentity() ? ctxTrunc(v) : ctxTrunc(Math.floor(this.tfLen(v) + 0.5)); }

  // ---- pixel primitives (raster.c) ----
  alphaByte(a) {
    if (a <= 0 || this.alpha <= 0) return 0;
    if (a > 255) a = 255;
    if (this.alpha >= 1) return a;
    const o = Math.trunc(a * this.alpha + 0.5);
    return o < 0 ? 0 : o > 255 ? 255 : o;
  }
  inClip(x, y) {
    return !this.clipOn || (x >= this.clipX && y >= this.clipY && x < this.clipX + this.clipW && y < this.clipY + this.clipH);
  }
  fillRect(x, y, w, h, color) {
    if (w <= 0 || h <= 0) return;
    let x0 = x < 0 ? 0 : x, y0 = y < 0 ? 0 : y;
    let x1 = x + w > this.width ? this.width : x + w, y1 = y + h > this.height ? this.height : y + h;
    if (this.clipOn) {
      if (x0 < this.clipX) x0 = this.clipX;
      if (y0 < this.clipY) y0 = this.clipY;
      if (x1 > this.clipX + this.clipW) x1 = this.clipX + this.clipW;
      if (y1 > this.clipY + this.clipH) y1 = this.clipY + this.clipH;
    }
    if (x1 <= x0 || y1 <= y0) return;
    const a = this.alphaByte(255);
    if (a <= 0) return;
    const W = this.width, B = this.base;
    for (let yy = y0; yy < y1; yy++) {
      const row = yy * W;
      if (a >= 255) B.fill(color, row + x0, row + x1);
      else for (let xx = x0; xx < x1; xx++) B[row + xx] = blendPx(B[row + xx], color, a);
    }
  }
  putPixel(x, y, color) {
    if (x < 0 || y < 0 || x >= this.width || y >= this.height || !this.inClip(x, y)) return;
    const a = this.alphaByte(255);
    if (a <= 0) return;
    const i = y * this.width + x;
    this.base[i] = a >= 255 ? color : blendPx(this.base[i], color, a);
  }
  blendPixel(x, y, color, alpha) {
    alpha = this.alphaByte(alpha);
    if (alpha <= 0 || x < 0 || y < 0 || x >= this.width || y >= this.height || !this.inClip(x, y)) return;
    const i = y * this.width + x;
    this.base[i] = alpha >= 255 ? color : blendPx(this.base[i], color, alpha);
  }
  blendCov(x, y, color, cov) {
    const a = Math.trunc(cov * 255 + 0.5);
    if (a > 0) this.blendPixel(x, y, color, a > 255 ? 255 : a);
  }

  fillRoundRect(x, y, w, h, radius, color) {
    if (w <= 0 || h <= 0) return;
    if (radius <= 0) return this.fillRect(x, y, w, h, color);
    const maxR = w < h ? (w / 2) | 0 : (h / 2) | 0;
    if (radius > maxR) radius = maxR;
    if (radius <= 0) return this.fillRect(x, y, w, h, color);
    const rr = radius * radius;
    for (let yy = 0; yy < h; yy++) {
      let inset = 0;
      if (yy < radius) { const dy = radius - yy - 1; inset = radius - Math.trunc(Math.sqrt(rr - dy * dy) + 0.5); }
      else if (yy >= h - radius) { const dy = yy - (h - radius); inset = radius - Math.trunc(Math.sqrt(rr - dy * dy) + 0.5); }
      if (inset < 0) inset = 0;
      this.fillRect(x + inset, y + yy, w - inset * 2, 1, color);
    }
  }
  strokeRect(x, y, w, h, color) {
    const t = this.lineWidth > 0 ? this.lineWidth : 1;
    this.fillRect(x, y, w, t, color);
    this.fillRect(x, y + h - t, w, t, color);
    this.fillRect(x, y, t, h, color);
    this.fillRect(x + w - t, y, t, h, color);
  }
  drawLineF(x0, y0, x1, y1, color) {
    const t = this.lineWidth > 0 ? this.lineWidth : 1;
    if (t > 1 || this.antialias) {
      const o = (t & 1) ? 0.5 : 0;
      x0 += o; y0 += o; x1 += o; y1 += o;
      const dx = x1 - x0, dy = y1 - y0, len = Math.sqrt(dx * dx + dy * dy);
      if (len < 0.001) return this.fillCircle(ctxTrunc(x0), ctxTrunc(y0), (t / 2) | 0, color);
      const nx = -dy / len * t * 0.5, ny = dx / len * t * 0.5;
      return this.fillPolygonF([x0 + nx, y0 + ny, x1 + nx, y1 + ny, x1 - nx, y1 - ny, x0 - nx, y0 - ny], 4, color);
    }
    this.drawLine(ctxTrunc(x0), ctxTrunc(y0), ctxTrunc(x1), ctxTrunc(y1), color);
  }
  drawLine(x0, y0, x1, y1, color) {
    const dx = Math.abs(x1 - x0), sx = x0 < x1 ? 1 : -1, dy = -Math.abs(y1 - y0), sy = y0 < y1 ? 1 : -1;
    let err = dx + dy;
    for (let guard = 0; guard < 1 << 24; guard++) {
      this.putPixel(x0, y0, color);
      if (x0 === x1 && y0 === y1) break;
      const e2 = 2 * err;
      if (e2 >= dy) { err += dy; x0 += sx; }
      if (e2 <= dx) { err += dx; y0 += sy; }
    }
  }
  fillCircle(cx, cy, radius, color) {
    if (radius <= 0) return;
    if (this.antialias) {
      for (let y = -radius - 1; y <= radius + 1; y++)
        for (let x = -radius - 1; x <= radius + 1; x++) {
          const d = Math.sqrt(x * x + y * y), c = radius + 0.5 - d;
          this.blendCov(cx + x, cy + y, color, c <= 0 ? 0 : c >= 1 ? 1 : c);
        }
      return;
    }
    const rr = radius * radius + radius;
    for (let y = -radius; y <= radius; y++) {
      // One span per row: the same pixel set as the per-pixel test.
      const xs = Math.floor(Math.sqrt(rr - y * y));
      if (y * y > rr) continue;
      this.fillRect(cx - xs, cy + y, xs * 2 + 1, 1, color);
    }
  }
  drawCircle(cx, cy, radius, color) {
    if (radius <= 0) return;
    const t = this.lineWidth > 0 ? this.lineWidth : 1;
    if (this.antialias) {
      const inR = radius - t;
      for (let y = -radius - 1; y <= radius + 1; y++)
        for (let x = -radius - 1; x <= radius + 1; x++) {
          const d = Math.sqrt(x * x + y * y);
          const a = radius + 0.5 - d, b = d - inR + 0.5;
          this.blendCov(cx + x, cy + y, color, (a <= 0 ? 0 : a >= 1 ? 1 : a) * (b <= 0 ? 0 : b >= 1 ? 1 : b));
        }
      return;
    }
    const outer = radius * radius + radius, ir = radius - t, inner = ir > 0 ? ir * ir : 0;
    for (let y = -radius; y <= radius; y++)
      for (let x = -radius; x <= radius; x++) {
        const d = x * x + y * y;
        if (d <= outer && d >= inner) this.putPixel(cx + x, cy + y, color);
      }
  }

  fillPolygonF(pts, n, color) {
    if (n < 3) return;
    if (this.antialias) this.fillPolygonAA(pts, n, color);
    else this.fillPolygonRound(pts, n, color);
  }
  static crossings(pts, n, sy, nodes) {
    let count = 0;
    for (let i = 0, j = n - 1; i < n; j = i++) {
      const yi = pts[i * 2 + 1], yj = pts[j * 2 + 1];
      if ((yi <= sy && yj > sy) || (yj <= sy && yi > sy)) {
        const xi = pts[i * 2], xj = pts[j * 2];
        nodes[count++] = xi + (sy - yi) * (xj - xi) / (yj - yi);
      }
    }
    const a = nodes.slice(0, count).sort((p, q) => p - q);
    return a;
  }
  fillPolygonRound(pts, n, color) {
    let miny = pts[1], maxy = pts[1];
    for (let i = 1; i < n; i++) { const y = pts[i * 2 + 1]; if (y < miny) miny = y; if (y > maxy) maxy = y; }
    let y0 = Math.ceil(miny - 0.5), y1 = Math.floor(maxy - 0.5);
    if (!isFinite(y0) || !isFinite(y1)) return;
    if (y0 < 0) y0 = 0;
    if (y1 >= this.height) y1 = this.height - 1;
    const nodes = new Array(n);
    for (let y = y0; y <= y1; y++) {
      const a = Raster.crossings(pts, n, y + 0.5, nodes);
      for (let i = 0; i + 1 < a.length; i += 2) {
        const xa = Math.ceil(a[i] - 0.5), xb = Math.ceil(a[i + 1] - 0.5);
        if (xb > xa) this.fillRect(xa, y, xb - xa, 1, color);
      }
    }
  }
  fillPolygonAA(pts, n, color) {
    let minx = pts[0], maxx = pts[0], miny = pts[1], maxy = pts[1];
    for (let i = 1; i < n; i++) {
      const x = pts[i * 2], y = pts[i * 2 + 1];
      if (x < minx) minx = x; if (x > maxx) maxx = x; if (y < miny) miny = y; if (y > maxy) maxy = y;
    }
    let ix0 = Math.floor(minx), ix1 = Math.ceil(maxx), iy0 = Math.floor(miny), iy1 = Math.ceil(maxy);
    if (ix0 < 0) ix0 = 0; if (iy0 < 0) iy0 = 0;
    if (ix1 > this.width) ix1 = this.width; if (iy1 > this.height) iy1 = this.height;
    const w = ix1 - ix0;
    if (!(w > 0) || !(iy1 > iy0)) return;
    const cov = new Float32Array(w), nodes = new Array(n);
    for (let py = iy0; py < iy1; py++) {
      cov.fill(0);
      for (let sub = 0; sub < 4; sub++) {
        const a = Raster.crossings(pts, n, py + (sub + 0.5) / 4, nodes);
        for (let i = 0; i + 1 < a.length; i += 2) covSpan(cov, w, a[i] - ix0, a[i + 1] - ix0, 0.25);
      }
      for (let x = 0; x < w; x++) if (cov[x] > 0) this.blendCov(ix0 + x, py, color, cov[x]);
    }
  }

  // canvas_ext.c fill_contours: several contours, nonzero or even-odd.
  fillContours(pts, starts, evenodd, color) {
    const npts = pts.length / 2, nc = starts.length;
    if (nc <= 0 || npts < 3) return;
    const edges = [];
    let minx = Infinity, maxx = -Infinity, miny = Infinity, maxy = -Infinity;
    for (let c = 0; c < nc; c++) {
      const a = starts[c], b = c + 1 < nc ? starts[c + 1] : npts;
      for (let i = a; i < b; i++) {
        const j = i + 1 < b ? i + 1 : a;
        const x0 = pts[i * 2], y0 = pts[i * 2 + 1], x1 = pts[j * 2], y1 = pts[j * 2 + 1];
        if (x0 < minx) minx = x0; if (x0 > maxx) maxx = x0; if (y0 < miny) miny = y0; if (y0 > maxy) maxy = y0;
        if (y0 === y1 || !isFinite(x0) || !isFinite(y0) || !isFinite(x1) || !isFinite(y1)) continue;
        edges.push(y0 < y1 ? { x0, y0, y1, dir: 1, dxdy: (x1 - x0) / (y1 - y0) }
                           : { x0: x1, y0: y1, y1: y0, dir: -1, dxdy: (x1 - x0) / (y1 - y0) });
      }
    }
    let cx0 = 0, cy0 = 0, cx1 = this.width, cy1 = this.height;
    if (this.clipOn) {
      if (this.clipX > cx0) cx0 = this.clipX; if (this.clipY > cy0) cy0 = this.clipY;
      if (this.clipX + this.clipW < cx1) cx1 = this.clipX + this.clipW;
      if (this.clipY + this.clipH < cy1) cy1 = this.clipY + this.clipH;
    }
    if (!edges.length || maxx < cx0 || minx > cx1 || maxy < cy0 || miny > cy1) return;
    const cross = (sy) => {
      const out = [];
      for (const e of edges) if (e.y0 <= sy && e.y1 > sy) out.push({ x: e.x0 + (sy - e.y0) * e.dxdy, dir: e.dir });
      out.sort((p, q) => p.x - q.x);
      return out;
    };
    const inside = (w) => evenodd ? (w & 1) : w !== 0;
    if (this.antialias) {
      let ix0 = Math.floor(minx), ix1 = Math.ceil(maxx);
      if (ix0 < cx0) ix0 = cx0; if (ix1 > cx1) ix1 = cx1;
      const w = ix1 - ix0;
      let py0 = Math.floor(miny), py1 = Math.ceil(maxy);
      if (py0 < cy0) py0 = cy0; if (py1 > cy1) py1 = cy1;
      if (!(w > 0)) return;
      const cov = new Float32Array(w);
      for (let py = py0; py < py1; py++) {
        cov.fill(0);
        let any = false;
        for (let sub = 0; sub < 4; sub++) {
          const cs = cross(py + (sub + 0.5) / 4);
          let wind = 0, start = 0;
          for (const k of cs) {
            const was = inside(wind); wind += k.dir; const now = inside(wind);
            if (!was && now) start = k.x;
            else if (was && !now) { covSpan(cov, w, start - ix0, k.x - ix0, 0.25); any = true; }
          }
        }
        if (!any) continue;
        for (let x = 0; x < w; x++) {
          if (cov[x] <= 0) continue;
          const a = Math.trunc(cov[x] * 255 + 0.5);
          if (a > 0) this.blendPixel(ix0 + x, py, color, a > 255 ? 255 : a);
        }
      }
    } else {
      let y0 = Math.ceil(miny - 0.5), y1 = Math.floor(maxy - 0.5);
      if (y0 < cy0) y0 = cy0; if (y1 > cy1 - 1) y1 = cy1 - 1;
      for (let y = y0; y <= y1; y++) {
        const cs = cross(y + 0.5);
        let wind = 0, start = 0;
        for (const k of cs) {
          const was = inside(wind); wind += k.dir; const now = inside(wind);
          if (!was && now) start = k.x;
          else if (was && !now) {
            const xa = Math.ceil(start - 0.5), xb = Math.ceil(k.x - 0.5);
            if (xb > xa) this.fillRect(xa, y, xb - xa, 1, color);
          }
        }
      }
    }
  }

  // ---- the stroker (canvas_ext.c) ----
  strokeInto(c, p, closed) {
    const t = this.lineWidth > 0 ? this.lineWidth : 1, hw = t * 0.5, b = (t & 1) ? 0.5 : 0;
    const q = p.map(v => v + b);
    if (this.style.dash.length > 0) strokeDashed(c, q, closed, hw, this.style);
    else strokeOne(c, q, closed, hw, this.style);
  }
  strokePolylineAbs(pts, closed, color) {
    const c = { pts: [], starts: [] };
    this.strokeInto(c, pts, closed);
    this.fillContours(c.pts, c.starts, false, color);
  }

  // ---- text ----
  fontMetrics() { return this.fonts.metrics(this.activeFont, this.fontSize); }
  textWidth(s) {
    s = String(s);
    if (!s) return 0;
    const m = this.fontMetrics();
    const key = m.css + '\0' + s;
    let w = this.measures.get(key);
    if (w === undefined) {
      if (m.unitCss) {
        this.mctx.font = m.unitCss;
        this.mctx.textRendering = SHAPE_WHOLE_LINE;
        w = Math.trunc(Math.fround(Math.fround(this.mctx.measureText(s).width) * Math.fround(m.scale)) + 0.5);
      } else {
        this.mctx.font = m.css;
        this.mctx.textRendering = SHAPE_WHOLE_LINE;
        w = Math.trunc(this.mctx.measureText(s).width + 0.5);
      }
      if (this.measures.size > 20000) this.measures.clear();
      this.measures.set(key, w);
    }
    return w;
  }
  textHeight() { return this.fontMetrics().height; }
  textAscent() { return this.fontMetrics().ascent; }

  // Coverage mask of s with the cell top-left at (pad, pad): {w, h, a: Uint8Array}.
  textMask(s, pad) {
    const m = this.fontMetrics();
    const key = m.css + '\0' + pad + '\0' + s;
    let mk = this.masks.get(key);
    if (mk) return mk;
    const tw = this.textWidth(s);
    // Glyphs overhang their advance (italic-ish shapes, emoji): give the
    // mask a margin so nothing is cut, and remember where the cell starts.
    const margin = Math.ceil(m.height / 2) + 2;
    const mw = tw + pad * 2 + margin * 2, mh = m.height + pad * 2 + margin * 2;
    if (mw <= 0 || mh <= 0 || tw <= 0) return null;
    if (this.maskCanvas.width < mw || this.maskCanvas.height < mh) {
      this.maskCanvas.width = Math.max(mw, this.maskCanvas.width);
      this.maskCanvas.height = Math.max(mh, this.maskCanvas.height);
    }
    const g = this.mctx;
    g.clearRect(0, 0, mw, mh);
    g.font = m.css;
    g.textRendering = SHAPE_WHOLE_LINE;   // a resize resets it: set every time
    g.textBaseline = 'alphabetic';
    g.textAlign = 'left';
    g.fillStyle = '#000';
    g.fillText(s, margin + pad, margin + pad + m.ascent);
    const d = g.getImageData(0, 0, mw, mh).data;
    const a = new Uint8Array(mw * mh);
    for (let i = 0; i < a.length; i++) a[i] = d[i * 4 + 3];
    mk = { w: mw, h: mh, a, ox: -margin, oy: -margin };
    if (this.masks.size > 4000) this.masks.clear();
    this.masks.set(key, mk);
    return mk;
  }
  drawText(x, y, s, color) {
    s = String(s);
    if (!s) return;
    const mk = this.textMask(s, 0);
    if (!mk) return;
    const gx = x + mk.ox, gy = y + mk.oy;
    let x0 = gx < 0 ? 0 : gx, y0 = gy < 0 ? 0 : gy;
    let x1 = gx + mk.w > this.width ? this.width : gx + mk.w, y1 = gy + mk.h > this.height ? this.height : gy + mk.h;
    if (this.clipOn) {
      if (x0 < this.clipX) x0 = this.clipX; if (y0 < this.clipY) y0 = this.clipY;
      if (x1 > this.clipX + this.clipW) x1 = this.clipX + this.clipW;
      if (y1 > this.clipY + this.clipH) y1 = this.clipY + this.clipH;
    }
    const W = this.width, B = this.base;
    for (let yy = y0; yy < y1; yy++) {
      const mrow = (yy - gy) * mk.w - gx;
      for (let xx = x0; xx < x1; xx++) {
        const v = mk.a[mrow + xx];
        if (!v) continue;
        const a = this.alphaByte(v);
        if (a <= 0) continue;
        const i = yy * W + xx;
        B[i] = a >= 255 ? color : blendPx(B[i], color, a);
      }
    }
  }
  drawTextRotated(ax, ay, ox, oy, angle, s, color) {
    const c = Math.cos(angle), sn = Math.sin(angle);
    if (Math.abs(sn) < 1e-9 && c > 0) return this.drawText(Math.floor(ax + ox + 0.5), Math.floor(ay + oy + 0.5), s, color);
    const pad = 2;
    const mk = this.textMask(String(s), pad);
    if (!mk) return;
    // Mask pixel (u, v) sits at text-frame (ox - pad + u + mk.ox, ...).
    const u0 = ox - pad + mk.ox + pad, v0 = oy - pad + mk.oy + pad;
    const mw = mk.w, mh = mk.h;
    let minx = Infinity, miny = Infinity, maxx = -Infinity, maxy = -Infinity;
    for (let k = 0; k < 4; k++) {
      const tx = u0 + ((k & 1) ? mw : 0), ty = v0 + ((k & 2) ? mh : 0);
      const px = ax + tx * c - ty * sn, py = ay + tx * sn + ty * c;
      if (px < minx) minx = px; if (px > maxx) maxx = px; if (py < miny) miny = py; if (py > maxy) maxy = py;
    }
    let x0 = Math.floor(minx), x1 = Math.ceil(maxx), y0 = Math.floor(miny), y1 = Math.ceil(maxy);
    if (x0 < 0) x0 = 0; if (y0 < 0) y0 = 0; if (x1 > this.width) x1 = this.width; if (y1 > this.height) y1 = this.height;
    for (let y = y0; y < y1; y++) for (let x = x0; x < x1; x++) {
      const dx = x + 0.5 - ax, dy = y + 0.5 - ay;
      const u = dx * c + dy * sn - u0 - 0.5, v = -dx * sn + dy * c - v0 - 0.5;
      const iu = Math.floor(u), iv = Math.floor(v);
      if (iu < -1 || iv < -1 || iu >= mw || iv >= mh) continue;
      const fu = u - iu, fv = v - iv;
      let acc = 0;
      for (let k = 0; k < 4; k++) {
        const su = iu + (k & 1), sv = iv + (k >> 1);
        if (su < 0 || sv < 0 || su >= mw || sv >= mh) continue;
        acc += ((k & 1) ? fu : 1 - fu) * ((k >> 1) ? fv : 1 - fv) * mk.a[sv * mw + su];
      }
      const a = Math.trunc(acc + 0.5);
      if (a > 0) this.blendPixel(x, y, color, a > 255 ? 255 : a);
    }
  }
  fitText(s, maxW) {
    if (!(maxW > 0) || this.textWidth(s) <= maxW) return null;
    const cps = Array.from(s);
    const cuts = [];
    let off = 0;
    for (const cp of cps) { cuts.push(off); off += cp.length; }
    const probe = (k) => {
      let t = s.slice(0, k);
      t = t.replace(/ +$/, '');
      return t + '…';
    };
    let lo = -1, hi = cuts.length;
    while (hi - lo > 1) {
      const mid = lo + ((hi - lo) >> 1);
      if (this.textWidth(probe(cuts[mid])) <= maxW) lo = mid; else hi = mid;
    }
    return lo < 0 ? '' : probe(cuts[lo]);
  }
  textOffsets(s) {
    const al = this.style.textAlign, bl = this.style.textBaseline;
    const w = al === ALIGN_LEFT ? 0 : this.textWidth(s);
    const ox = al === ALIGN_CENTER ? -Math.floor(w / 2) : al === ALIGN_RIGHT ? -w : 0;
    const h = bl === BASE_TOP ? 0 : this.textHeight();
    const oy = bl === BASE_MIDDLE ? -Math.floor(h / 2) : bl === BASE_BOTTOM ? -h : bl === BASE_ALPHA ? -this.textAscent() : 0;
    return [ox, oy];
  }

  // ---- blitLuma (raster.c blit_luma_scaled) ----
  blitLumaScaled(src, sw, sh, dx, dy, dw, dh, dither, levels) {
    if (sw >= 2 * dw || sh >= 2 * dh) {
      src = boxDownscale(src, sw, sh, 1, dw, dh); sw = dw; sh = dh;
    }
    const sample = (x, y) => {
      let sy = Math.trunc(y * sh / dh); if (sy >= sh) sy = sh - 1;
      let sx = Math.trunc(x * sw / dw); if (sx >= sw) sx = sw - 1;
      return src[sy * sw + sx];
    };
    if (dither === 2) {
      let lv = levels < 2 ? 2 : levels > 256 ? 256 : levels, p = 1;
      while ((p << 1) <= lv) p <<= 1;
      const maxQ = (p < 2 ? 2 : p) - 1;
      for (let y = 0; y < dh; y++) for (let x = 0; x < dw; x++) {
        const scaled = sample(x, y) * maxQ;
        let q = Math.trunc(scaled / 255);
        const rem = scaled - q * 255;
        const t = BAYER8[((dy + y) & 7) * 8 + ((dx + x) & 7)] * 4 + 2;
        if (q < maxQ && rem > t) q++;
        this.putPixel(dx + x, dy + y, packGray(Math.trunc((q * 255 + (maxQ >> 1)) / maxQ)));
      }
      return;
    }
    if (dither !== 1) {
      for (let y = 0; y < dh; y++) for (let x = 0; x < dw; x++) this.putPixel(dx + x, dy + y, packGray(sample(x, y)));
      return;
    }
    const buf = new Int32Array(dw * dh);
    for (let y = 0; y < dh; y++) for (let x = 0; x < dw; x++) buf[y * dw + x] = sample(x, y);
    const OX = [1, 2, -1, 0, 1, 0], OY = [0, 0, 1, 1, 1, 2];
    for (let y = 0; y < dh; y++) for (let x = 0; x < dw; x++) {
      const i = y * dw + x;
      let old = buf[i]; old = old < 0 ? 0 : old > 255 ? 255 : old;
      const nv = old < 128 ? 0 : 255, err = (old - nv) >> 3;
      buf[i] = nv;
      for (let k = 0; k < 6; k++) {
        const X = x + OX[k], Y = y + OY[k];
        if (X >= 0 && X < dw && Y >= 0 && Y < dh) buf[Y * dw + X] += err;
      }
    }
    for (let y = 0; y < dh; y++) for (let x = 0; x < dw; x++) this.putPixel(dx + x, dy + y, packGray(buf[y * dw + x]));
  }

  // Present onto a 2D canvas context.
  present(g) { g.putImageData(this.image, 0, 0); }
}

const BAYER8 = [0, 32, 8, 40, 2, 34, 10, 42, 48, 16, 56, 24, 50, 18, 58, 26, 12, 44, 4, 36, 14, 46, 6, 38,
  60, 28, 52, 20, 62, 30, 54, 22, 3, 35, 11, 43, 1, 33, 9, 41, 51, 19, 59, 27, 49, 17, 57, 25,
  15, 47, 7, 39, 13, 45, 5, 37, 63, 31, 55, 23, 61, 29, 53, 21];

function covSpan(cov, w, a, b, weight) {
  if (a < 0) a = 0;
  if (b > w) b = w;
  if (b <= a) return;
  const ia = Math.trunc(a), ib = Math.trunc(b);
  if (ia === ib) { cov[ia] += (b - a) * weight; return; }
  cov[ia] += (ia + 1 - a) * weight;
  for (let k = ia + 1; k < ib; k++) cov[k] += weight;
  if (ib < w) cov[ib] += (b - ib) * weight;
}

function boxDownscale(src, sw, sh, bpp, dw, dh) {
  const out = new Uint8Array(dw * dh * bpp);
  for (let y = 0; y < dh; y++) {
    const y0 = Math.trunc(y * sh / dh); let y1 = Math.trunc((y + 1) * sh / dh); if (y1 <= y0) y1 = y0 + 1;
    for (let x = 0; x < dw; x++) {
      const x0 = Math.trunc(x * sw / dw); let x1 = Math.trunc((x + 1) * sw / dw); if (x1 <= x0) x1 = x0 + 1;
      let a0 = 0, a1 = 0, a2 = 0, a3 = 0, n = 0;
      for (let yy = y0; yy < y1; yy++) for (let xx = x0; xx < x1; xx++, n++) {
        const p = (yy * sw + xx) * bpp;
        if (bpp === 1) { a0 += src[p]; continue; }
        a0 += src[p] * src[p + 3]; a1 += src[p + 1] * src[p + 3]; a2 += src[p + 2] * src[p + 3]; a3 += src[p + 3];
      }
      const o = (y * dw + x) * bpp;
      if (bpp === 1) { out[o] = Math.trunc((a0 + Math.trunc(n / 2)) / n); continue; }
      out[o] = a3 ? Math.trunc((a0 + Math.trunc(a3 / 2)) / a3) : 0;
      out[o + 1] = a3 ? Math.trunc((a1 + Math.trunc(a3 / 2)) / a3) : 0;
      out[o + 2] = a3 ? Math.trunc((a2 + Math.trunc(a3 / 2)) / a3) : 0;
      out[o + 3] = Math.trunc((a3 + Math.trunc(n / 2)) / n);
    }
  }
  return out;
}

// ---- stroker pieces (canvas_ext.c) ----
function circleSegments(r) { const n = Math.trunc(r * 4.2) + 8; return n < 8 ? 8 : n > 256 ? 256 : n; }
function addPiece(c, p) {
  const n = p.length / 2;
  if (n < 3) return;
  c.starts.push(c.pts.length / 2);
  let a = 0;
  for (let i = 0, j = n - 1; i < n; j = i++) a += p[j * 2] * p[i * 2 + 1] - p[i * 2] * p[j * 2 + 1];
  for (let k = 0; k < n; k++) { const i = a >= 0 ? k : n - 1 - k; c.pts.push(p[i * 2], p[i * 2 + 1]); }
}
function addDisc(c, cx, cy, r) {
  const n = circleSegments(r), p = [];
  for (let i = 0; i < n; i++) { const a = 2 * Math.PI * i / n; p.push(cx + Math.cos(a) * r, cy + Math.sin(a) * r); }
  addPiece(c, p);
}
function addJoin(c, st, vx, vy, d1x, d1y, d2x, d2y, hw) {
  const dot = d1x * d2x + d1y * d2y, cr = d1x * d2y - d1y * d2x;
  if (Math.abs(cr) < 1e-9 && dot > 0) return;
  if (st.lineJoin === JOIN.round) return addDisc(c, vx, vy, hw);
  const n1x = -d1y * hw, n1y = d1x * hw, n2x = -d2y * hw, n2y = d2x * hw;
  const s = (n1x * d2x + n1y * d2y) > 0 ? -1 : 1;
  const ax = vx + s * n1x, ay = vy + s * n1y, bx = vx + s * n2x, by = vy + s * n2y;
  if (st.lineJoin === JOIN.miter) {
    const ratio = Math.sqrt(2 / (1 + dot));
    const mx = n1x + n2x, my = n1y + n2y, ml = Math.sqrt(mx * mx + my * my);
    if (dot > -0.9999 && ml > 1e-9 && ratio <= st.miterLimit) {
      const k = s * hw * ratio / ml;
      return addPiece(c, [vx, vy, ax, ay, vx + mx * k, vy + my * k, bx, by]);
    }
  }
  addPiece(c, [vx, vy, ax, ay, bx, by]);
}
function addCap(c, st, x, y, dx, dy, hw) {
  if (st.lineCap === CAP.round) addDisc(c, x, y, hw);
  else if (st.lineCap === CAP.square) {
    const nx = -dy * hw, ny = dx * hw, ex = dx * hw, ey = dy * hw;
    addPiece(c, [x + nx, y + ny, x - nx, y - ny, x - nx + ex, y - ny + ey, x + nx + ex, y + ny + ey]);
  }
}
function strokeOne(c, inp, closed, hw, st) {
  const p = [];
  for (let i = 0; i < inp.length / 2; i++) {
    const x = inp[i * 2], y = inp[i * 2 + 1];
    if (!isFinite(x) || !isFinite(y)) continue;
    const m = p.length / 2;
    if (m > 0 && Math.abs(x - p[(m - 1) * 2]) < 1e-9 && Math.abs(y - p[(m - 1) * 2 + 1]) < 1e-9) continue;
    p.push(x, y);
  }
  let m = p.length / 2;
  if (closed && m > 1 && Math.abs(p[0] - p[(m - 1) * 2]) < 1e-9 && Math.abs(p[1] - p[(m - 1) * 2 + 1]) < 1e-9) m--;
  if (m === 1 && !closed) {
    if (st.lineCap === CAP.round) addDisc(c, p[0], p[1], hw);
    else if (st.lineCap === CAP.square) addPiece(c, [p[0] - hw, p[1] - hw, p[0] + hw, p[1] - hw, p[0] + hw, p[1] + hw, p[0] - hw, p[1] + hw]);
  }
  if (m < 2) return;
  if (m === 2) closed = false;
  const segs = closed ? m : m - 1;
  let pdx = 0, pdy = 0, fdx = 0, fdy = 0;
  for (let i = 0; i < segs; i++) {
    const j = (i + 1) % m;
    const ax = p[i * 2], ay = p[i * 2 + 1], bx = p[j * 2], by = p[j * 2 + 1];
    let dx = bx - ax, dy = by - ay; const len = Math.sqrt(dx * dx + dy * dy);
    dx /= len; dy /= len;
    const nx = -dy * hw, ny = dx * hw;
    addPiece(c, [ax + nx, ay + ny, bx + nx, by + ny, bx - nx, by - ny, ax - nx, ay - ny]);
    if (i === 0) { fdx = dx; fdy = dy; } else addJoin(c, st, ax, ay, pdx, pdy, dx, dy, hw);
    pdx = dx; pdy = dy;
  }
  if (closed) addJoin(c, st, p[0], p[1], pdx, pdy, fdx, fdy, hw);
  else { addCap(c, st, p[0], p[1], -fdx, -fdy, hw); addCap(c, st, p[(m - 1) * 2], p[(m - 1) * 2 + 1], pdx, pdy, hw); }
}
function strokeDashed(c, p, closed, hw, st) {
  let dash = st.dash.slice(), dn = dash.length, total = dash.reduce((a, b) => a + b, 0);
  const n = p.length / 2;
  if (dn & 1) { dash = dash.concat(dash); dn *= 2; total *= 2; }
  if (!(total >= 1) || n < 2) return strokeOne(c, p, closed, hw, st);
  let off = st.dashOffset % total;
  if (off < 0) off += total;
  let idx = 0;
  while (off >= dash[idx] && off > 0) { off -= dash[idx]; idx = (idx + 1) % dn; }
  let rem = dash[idx] - off, on = (idx & 1) === 0;
  let cur = [];
  if (on) cur.push(p[0], p[1]);
  const segs = closed ? n : n - 1;
  for (let i = 0; i < segs; i++) {
    const j = (i + 1) % n;
    const ax = p[i * 2], ay = p[i * 2 + 1], bx = p[j * 2], by = p[j * 2 + 1];
    const dx = bx - ax, dy = by - ay, len = Math.sqrt(dx * dx + dy * dy);
    if (!(len > 0)) continue;
    let pos = 0;
    while (len - pos > rem) {
      pos += rem;
      const qx = ax + dx * pos / len, qy = ay + dy * pos / len;
      if (on) { cur.push(qx, qy); strokeOne(c, cur, false, hw, st); cur = []; }
      else { cur = [qx, qy]; }
      idx = (idx + 1) % dn; rem = dash[idx]; on = !on;
    }
    rem -= len - pos;
    if (on) cur.push(bx, by);
  }
  if (on && cur.length > 0) strokeOne(c, cur, false, hw, st);
}

// ---- images ----
function imageRef(img) {
  if (!img || typeof img !== 'object') return null;
  const w = toInt32(img.width), h = toInt32(img.height);
  if (w <= 0 || h <= 0 || w > 16384 || h > 16384) return null;
  let d = img.data;
  if (!d || !ArrayBuffer.isView(d) || d.BYTES_PER_ELEMENT !== 1) return null;
  if (!(d instanceof Uint8Array) && !(d instanceof Uint8ClampedArray)) d = new Uint8Array(d.buffer, d.byteOffset, d.byteLength);
  const npx = w * h;
  let bpp = img.format === 'rgba' ? 4 : img.format === 'rgb' ? 3 : img.format === 'luma' ? 1 : 0;
  if (!bpp) bpp = d.length >= npx * 4 ? 4 : d.length >= npx * 3 ? 3 : 1;
  if (d.length < npx * bpp) return null;
  return { w, h, bpp, px: d };
}
function texel(im, x, y, o) {
  const p = (y * im.w + x) * im.bpp, d = im.px;
  if (im.bpp === 1) { o[0] = o[1] = o[2] = d[p]; o[3] = 255; }
  else { o[0] = d[p]; o[1] = d[p + 1]; o[2] = d[p + 2]; o[3] = im.bpp === 4 ? d[p + 3] : 255; }
}

// ---- the ctx object ------------------------------------------------------

export function makeCtx(R) {
  const S = () => R.style;
  const pathOf = () => R.path || (R.path = { pts: [], starts: [], closed: [], hasCur: false, reopen: false, cx: 0, cy: 0, sx: 0, sy: 0 });
  const pMove = (p, x, y) => { p.starts.push(p.pts.length / 2); p.closed.push(false); p.pts.push(x, y); p.cx = p.sx = x; p.cy = p.sy = y; p.hasCur = true; p.reopen = false; };
  const pLine = (p, x, y) => { if (!p.hasCur) return pMove(p, x, y); if (p.reopen) pMove(p, p.sx, p.sy); p.pts.push(x, y); p.cx = x; p.cy = y; };
  const curveSteps = (len) => { const n = Math.trunc(len / 3) + 1; return n < 1 ? 1 : n > 200 ? 200 : n; };
  const finiteArgs = (args, n) => { if (args.length < n) return null; const o = []; for (let i = 0; i < n; i++) { const v = toNum(args[i]); if (!isFinite(v)) return null; o.push(v); } return o; };
  const closePath = () => { const p = pathOf(); if (p.hasCur && p.starts.length > 0 && !p.reopen) { p.closed[p.closed.length - 1] = true; p.cx = p.sx; p.cy = p.sy; p.reopen = true; } };
  const arcSweep = (a0, a1, ccw) => {
    const tau = 2 * Math.PI;
    if (!ccw && a1 - a0 >= tau) return tau;
    if (ccw && a0 - a1 >= tau) return -tau;
    if (!ccw && a0 > a1) return tau - ((a0 - a1) % tau);
    if (ccw && a0 < a1) return -(tau - ((a1 - a0) % tau));
    return a1 - a0;
  };
  const pathEllipse = (p, cx, cy, rx, ry, rot, a0, a1, ccw) => {
    const sweep = arcSweep(a0, a1, ccw), t = R.tf;
    let dr = Math.max(rx * Math.abs(t.sx), ry * Math.abs(t.sy));
    dr = Math.max(dr, Math.max(rx * Math.abs(t.sy), ry * Math.abs(t.sx)));
    let n = Math.ceil(Math.abs(sweep) / (2 * Math.PI) * circleSegments(dr));
    if (!(n >= 1)) n = 1;
    const cr = Math.cos(rot), sr = Math.sin(rot);
    for (let i = 0; i <= n; i++) {
      const a = a0 + sweep * i / n, ex = rx * Math.cos(a), ey = ry * Math.sin(a);
      const x = R.tfX(cx + ex * cr - ey * sr), y = R.tfY(cy + ex * sr + ey * cr);
      if (i === 0 && !p.hasCur) pMove(p, x, y); else pLine(p, x, y);
    }
  };
  const readPoints = (v) => {
    let raw;
    if (Array.isArray(v)) {
      const n = toInt32(v.length) >> 1; if (n <= 0) return null;
      raw = new Array(n * 2); for (let i = 0; i < n * 2; i++) raw[i] = toNum(v[i]);
    } else if (v && ArrayBuffer.isView(v) && [2, 4, 8].includes(v.BYTES_PER_ELEMENT) && !(v instanceof DataView)) {
      const n = v.length >> 1; if (n <= 0) return null;
      raw = Array.from(v.subarray(0, n * 2), Number);
    } else return null;
    for (let i = 0; i < raw.length; i += 2) { raw[i] = R.tfX(raw[i]); raw[i + 1] = R.tfY(raw[i + 1]); }
    return raw;
  };
  const choice = (v, names) => { const s = String(v); return names.indexOf(s); };

  const ctx = {
    clear(color) {
      const c = arguments.length > 0 ? R.colorParse(color) : 0xffffffff;
      R.fillRect(0, 0, R.width, R.height, paperColor(R.paper, c));
    },
    setColor(s) { if (arguments.length > 0) R.color = paperColor(R.paper, R.colorParse(s)); },
    setAlpha(a) { if (arguments.length > 0) { const v = toNum(a); R.alpha = v < 0 ? 0 : v > 1 ? 1 : (v === v ? v : R.alpha); } },
    // canvas.c js_ctx_clear_rect: transparent pixels whatever alpha and color.
    clearRect(x, y, w, h) {
      if (arguments.length < 4) return;
      const r = R.tfRect(toNum(x), toNum(y), toNum(w), toNum(h));
      const a = R.alpha; R.alpha = 1;
      try { R.fillRect(r[0], r[1], r[2], r[3], 0); } finally { R.alpha = a; }
    },
    fillRect(x, y, w, h) { if (arguments.length < 4) return; const r = R.tfRect(toNum(x), toNum(y), toNum(w), toNum(h)); R.fillRect(r[0], r[1], r[2], r[3], R.color); },
    fillRoundRect(x, y, w, h, rad) {
      if (arguments.length < 5) return;
      const r = R.tfRect(toNum(x), toNum(y), toNum(w), toNum(h));
      R.fillRoundRect(r[0], r[1], r[2], r[3], R.lenArg(toNum(rad)), R.color);
    },
    strokeRect(x, y, w, h) { if (arguments.length < 4) return; const r = R.tfRect(toNum(x), toNum(y), toNum(w), toNum(h)); R.strokeRect(r[0], r[1], r[2], r[3], R.color); },
    setLineWidth(w) { if (arguments.length > 0) { const v = toInt32(w); R.lineWidth = v < 1 ? 1 : v; } },
    setAntialias(on) { if (arguments.length > 0) R.antialias = !!on; },
    setPaper(on) { if (arguments.length > 0) R.paper = !!on && R.paperDefault; },
    drawLine(x1, y1, x2, y2) {
      if (arguments.length < 4) return;
      const c = [toNum(x1), toNum(y1), toNum(x2), toNum(y2)];
      if (S().lineCap !== CAP.butt || S().dash.length > 0) {
        R.strokePolylineAbs([R.tfX(c[0]), R.tfY(c[1]), R.tfX(c[2]), R.tfY(c[3])], false, R.color);
      } else R.drawLineF(R.tfX(c[0]), R.tfY(c[1]), R.tfX(c[2]), R.tfY(c[3]), R.color);
    },
    fillCircle(cx, cy, r) { if (arguments.length < 3) return; R.fillCircle(R.pointX(toNum(cx)), R.pointY(toNum(cy)), R.lenArg(toNum(r)), R.color); },
    drawCircle(cx, cy, r) { if (arguments.length < 3) return; R.drawCircle(R.pointX(toNum(cx)), R.pointY(toNum(cy)), R.lenArg(toNum(r)), R.color); },
    fillPolygon(points, scale, dx, dy) {
      if (arguments.length < 1) return;
      if (!Array.isArray(points)) {
        const v = points;
        if (!v || typeof v !== 'object' || !ArrayBuffer.isView(v) || v instanceof DataView || ![2, 4, 8].includes(v.BYTES_PER_ELEMENT)) return;
        const n = v.length >> 1;
        if (n < 3) return;
        let s = 1, ox = 0, oy = 0;
        if (arguments.length > 1) s = toNum(scale);
        if (arguments.length > 2) ox = toNum(dx);
        if (arguments.length > 3) oy = toNum(dy);
        const sx = s * R.tf.sx, sy = s * R.tf.sy; ox = R.tfX(ox); oy = R.tfY(oy);
        const pts = new Array(n * 2);
        let minx = Infinity, miny = Infinity, maxx = -Infinity, maxy = -Infinity;
        for (let i = 0; i < n * 2; i++) {
          const val = (i & 1) ? v[i] * sy + oy : v[i] * sx + ox;
          pts[i] = val;
          if (i & 1) { if (val < miny) miny = val; if (val > maxy) maxy = val; } else { if (val < minx) minx = val; if (val > maxx) maxx = val; }
        }
        let x0 = 0, y0 = 0, x1 = R.width, y1 = R.height;
        if (R.clipOn) { x0 = R.clipX; y0 = R.clipY; x1 = R.clipX + R.clipW; y1 = R.clipY + R.clipH; }
        if (maxx >= x0 && minx <= x1 && maxy >= y0 && miny <= y1) R.fillPolygonF(pts, n, R.color);
        return;
      }
      let len = toInt32(points.length); if (len < 0) len = 0;
      if (len < 6) return;
      const n = len >> 1, pts = new Array(n * 2);
      for (let i = 0; i < n * 2; i++) { const d = toNum(points[i]); pts[i] = (i % 2 === 0) ? R.tfX(d === d ? d : NaN) : R.tfY(d === d ? d : NaN); }
      R.fillPolygonF(pts, n, R.color);
    },
    setFont(size, name) {
      if (arguments.length > 0) { let v = toInt32(size); if (arguments[0] === undefined) v = 0; R.fontSize = v < 7 ? 7 : v; }
      R.activeFont = 'regular';
      if (arguments.length > 1 && typeof name === 'string') {
        if ((name === 'mono' || name === 'monospace') && R.fonts.faces.mono) R.activeFont = 'mono';
        else if (name === 'bold' && R.fonts.faces.bold) R.activeFont = 'bold';
      }
    },
    measureText(s) {
      const t = arguments.length > 0 ? String(s) : '';
      const h = R.textHeight(), a = R.textAscent();
      return { width: R.textWidth(t), height: h, ascent: a, descent: h - a };
    },
    fillText(s, x, y, maxW) {
      if (arguments.length < 3) return;
      s = String(s);
      const mw = arguments.length > 3 ? toNum(maxW) * Math.abs(R.tf.sx) : 0;
      const cut = R.fitText(s, mw);
      const t = cut != null ? cut : s;
      const [ox, oy] = R.textOffsets(t);
      R.drawText(R.pointX(toNum(x)) + Math.trunc(ox), R.pointY(toNum(y)) + Math.trunc(oy), t, R.color);
    },
    fillTextRotated(s, x, y, angle, maxW) {
      if (arguments.length < 4) return;
      s = String(s);
      const ang = toNum(angle);
      if (!isFinite(ang)) return;
      const mw = arguments.length > 4 ? toNum(maxW) * Math.abs(R.tf.sx) : 0;
      const cut = R.fitText(s, mw);
      const t = cut != null ? cut : s;
      const [ox, oy] = R.textOffsets(t);
      R.drawTextRotated(R.tfX(toNum(x)), R.tfY(toNum(y)), ox, oy, ang, t, R.color);
    },
    blitLuma(data, sw, sh, dx, dy, dw, dh, opts) {
      if (arguments.length < 7) return;
      if (!data || !ArrayBuffer.isView(data)) return;
      const bytes = new Uint8Array(data.buffer, data.byteOffset, data.byteLength);
      sw = toInt32(sw); sh = toInt32(sh); dx = toInt32(dx); dy = toInt32(dy); dw = toInt32(dw); dh = toInt32(dh);
      if (sw <= 0 || sh <= 0 || dw <= 0 || dh <= 0 || sw * sh > bytes.length) return;
      let dither = 0, levels = 2;
      if (arguments.length >= 8 && opts && typeof opts === 'object') {
        if (typeof opts.dither === 'string') {
          if (opts.dither === 'atkinson') dither = 1;
          else if (opts.dither === 'bayer' || opts.dither === 'ordered') dither = 2;
          else if (opts.dither === 'none') dither = 0;
        }
        for (const k of ['levels', 'ditherLevels', 'grayLevels']) if (typeof opts[k] === 'number') { const v = toInt32(opts[k]); if (v > 0) levels = v; }
      }
      const r = R.tfRect(dx, dy, dw, dh);
      if (r[2] > 0 && r[3] > 0) R.blitLumaScaled(bytes, sw, sh, r[0], r[1], r[2], r[3], dither, levels);
    },
    clip(x, y, w, h) {
      if (arguments.length < 4) return;
      R.clipOn = true;
      [R.clipX, R.clipY, R.clipW, R.clipH] = R.tfRect(toNum(x), toNum(y), toNum(w), toNum(h));
    },
    unclip() { R.clipOn = false; },
    save() {
      if (R.saves.length >= CTX_SAVE_MAX) throw new RangeError('ctx.save: more than ' + CTX_SAVE_MAX + ' unrestored saves');
      R.saves.push({ tf: { ...R.tf }, style: { ...R.style, dash: R.style.dash.slice() }, color: R.color, alpha: R.alpha,
                     lineWidth: R.lineWidth, fontSize: R.fontSize, antialias: R.antialias, activeFont: R.activeFont,
                     clipOn: R.clipOn, clipX: R.clipX, clipY: R.clipY, clipW: R.clipW, clipH: R.clipH });
    },
    restore() {
      if (R.saves.length <= R.saveBase) return;
      const s = R.saves.pop();
      R.tf = s.tf; R.style = s.style; R.color = s.color; R.alpha = s.alpha; R.lineWidth = s.lineWidth;
      R.fontSize = s.fontSize; R.antialias = s.antialias; R.activeFont = s.activeFont;
      R.clipOn = s.clipOn; R.clipX = s.clipX; R.clipY = s.clipY; R.clipW = s.clipW; R.clipH = s.clipH;
    },
    translate(x, y) {
      if (arguments.length < 2) return;
      x = toNum(x); y = toNum(y);
      if (!isFinite(x) || !isFinite(y)) return;
      R.tf.tx += x * R.tf.sx; R.tf.ty += y * R.tf.sy;
    },
    scale(sx, sy) {
      if (arguments.length < 1) return;
      sx = toNum(sx); sy = arguments.length > 1 ? toNum(sy) : sx;
      if (!isFinite(sx) || !isFinite(sy)) return;
      R.tf.sx *= sx; R.tf.sy *= sy;
    },
    setTransform(a, b, c, d, e, f) {
      if (arguments.length < 6) return;
      const m = [a, b, c, d, e, f].map(toNum);
      if (!m.every(isFinite)) return;
      if (m[1] !== 0 || m[2] !== 0) throw new RangeError('ctx.setTransform: rotation and skew are not supported (b and c must be 0)');
      R.tf = { sx: m[0], sy: m[3], tx: m[4], ty: m[5] };
    },
    resetTransform() { R.tfReset(); },
    getTransform() { return { a: R.tf.sx, b: 0, c: 0, d: R.tf.sy, e: R.tf.tx, f: R.tf.ty }; },

    // ---- canvas_ext.c ----
    beginPath() { const p = pathOf(); p.pts = []; p.starts = []; p.closed = []; p.hasCur = false; p.reopen = false; },
    moveTo(x, y) { const a = finiteArgs(arguments, 2); if (a) pMove(pathOf(), R.tfX(a[0]), R.tfY(a[1])); },
    lineTo(x, y) { const a = finiteArgs(arguments, 2); if (a) pLine(pathOf(), R.tfX(a[0]), R.tfY(a[1])); },
    quadraticCurveTo(cpx, cpy, x, y) {
      const a = finiteArgs(arguments, 4); if (!a) return;
      const p = pathOf();
      const x1 = R.tfX(a[0]), y1 = R.tfY(a[1]), x2 = R.tfX(a[2]), y2 = R.tfY(a[3]);
      if (!p.hasCur) pMove(p, x1, y1);
      if (p.reopen) pMove(p, p.sx, p.sy);
      const x0 = p.cx, y0 = p.cy;
      const n = curveSteps(Math.hypot(x1 - x0, y1 - y0) + Math.hypot(x2 - x1, y2 - y1));
      for (let i = 1; i <= n; i++) { const t = i / n, u = 1 - t; pLine(p, u * u * x0 + 2 * u * t * x1 + t * t * x2, u * u * y0 + 2 * u * t * y1 + t * t * y2); }
    },
    bezierCurveTo(c1x, c1y, c2x, c2y, x, y) {
      const a = finiteArgs(arguments, 6); if (!a) return;
      const p = pathOf();
      const x1 = R.tfX(a[0]), y1 = R.tfY(a[1]), x2 = R.tfX(a[2]), y2 = R.tfY(a[3]), x3 = R.tfX(a[4]), y3 = R.tfY(a[5]);
      if (!p.hasCur) pMove(p, x1, y1);
      if (p.reopen) pMove(p, p.sx, p.sy);
      const x0 = p.cx, y0 = p.cy;
      const n = curveSteps(Math.hypot(x1 - x0, y1 - y0) + Math.hypot(x2 - x1, y2 - y1) + Math.hypot(x3 - x2, y3 - y2));
      for (let i = 1; i <= n; i++) {
        const t = i / n, u = 1 - t, b0 = u * u * u, b1 = 3 * u * u * t, b2 = 3 * u * t * t, b3 = t * t * t;
        pLine(p, b0 * x0 + b1 * x1 + b2 * x2 + b3 * x3, b0 * y0 + b1 * y1 + b2 * y2 + b3 * y3);
      }
    },
    arc(x, y, r, a0, a1, ccw) {
      const a = finiteArgs(arguments, 5); if (!a || a[2] < 0) return;
      pathEllipse(pathOf(), a[0], a[1], a[2], a[2], 0, a[3], a[4], arguments.length > 5 && !!ccw);
    },
    ellipse(x, y, rx, ry, rot, a0, a1, ccw) {
      const a = finiteArgs(arguments, 7); if (!a || a[2] < 0 || a[3] < 0) return;
      pathEllipse(pathOf(), a[0], a[1], a[2], a[3], a[4], a[5], a[6], arguments.length > 7 && !!ccw);
    },
    rect(x, y, w, h) {
      const a = finiteArgs(arguments, 4); if (!a) return;
      const p = pathOf();
      pMove(p, R.tfX(a[0]), R.tfY(a[1]));
      pLine(p, R.tfX(a[0] + a[2]), R.tfY(a[1]));
      pLine(p, R.tfX(a[0] + a[2]), R.tfY(a[1] + a[3]));
      pLine(p, R.tfX(a[0]), R.tfY(a[1] + a[3]));
      closePath();
    },
    roundRect(x, y, w, h, rad) {
      const a = finiteArgs(arguments, 5); if (!a) return;
      let [X, Y, W, H, r] = a;
      if (W < 0) { X += W; W = -W; }
      if (H < 0) { Y += H; H = -H; }
      if (r < 0) r = 0; if (r > W / 2) r = W / 2; if (r > H / 2) r = H / 2;
      const p = pathOf();
      p.hasCur = false;
      pathEllipse(p, X + W - r, Y + r, r, r, 0, -Math.PI / 2, 0, false);
      pathEllipse(p, X + W - r, Y + H - r, r, r, 0, 0, Math.PI / 2, false);
      pathEllipse(p, X + r, Y + H - r, r, r, 0, Math.PI / 2, Math.PI, false);
      pathEllipse(p, X + r, Y + r, r, r, 0, Math.PI, 3 * Math.PI / 2, false);
      closePath();
    },
    closePath() { closePath(); },
    fill(rule) {
      const p = R.path; if (!p || p.starts.length === 0) return;
      R.fillContours(p.pts, p.starts, typeof rule === 'string' && rule === 'evenodd', R.color);
    },
    stroke() {
      const p = R.path; if (!p || p.starts.length === 0) return;
      const c = { pts: [], starts: [] }, np = p.pts.length / 2;
      for (let i = 0; i < p.starts.length; i++) {
        const a = p.starts[i], b = i + 1 < p.starts.length ? p.starts[i + 1] : np;
        R.strokeInto(c, p.pts.slice(a * 2, b * 2), p.closed[i]);
      }
      R.fillContours(c.pts, c.starts, false, R.color);
    },
    // canvas_ext.c js_stroke_polyline, with the map's (scale, dx, dy, tol,
    // cut) form. The C capsule rasterizer for round joins is not ported: the
    // generic stroker draws the same outline.
    strokePolyline(points, closed, scale, dx, dy, tol, cut) {
      const argc = arguments.length;
      if (argc < 1) return;
      let pts;
      const saved = R.tf;
      let s = 1, ox = 0, oy = 0, tl = 0, ct = 0;
      if (argc > 2) {
        s = toNum(scale); if (argc > 3) ox = toNum(dx); if (argc > 4) oy = toNum(dy);
        if (argc > 5) tl = toNum(tol); if (argc > 6) ct = toNum(cut);
        R.tf = { sx: saved.sx * s, sy: saved.sy * s, tx: saved.tx + saved.sx * ox, ty: saved.ty + saved.sy * oy };
      }
      try { pts = readPoints(points); } finally { R.tf = saved; }
      if (!pts) return;
      const isClosed = argc > 1 && !!closed;
      const n = pts.length >> 1;
      if (ct > 0 && n > 1) {
        const sx = saved.sx * s, sy = saved.sy * s;
        const tx = R.offX + saved.tx + saved.sx * ox, ty = R.offY + saved.ty + saved.sy * oy;
        let start = 0;
        for (let i = 0; i + 1 < n; i++) {
          const ax = (pts[i * 2] - tx) / sx, ay = (pts[i * 2 + 1] - ty) / sy;
          const bx = (pts[i * 2 + 2] - tx) / sx, by = (pts[i * 2 + 3] - ty) / sy;
          const off = (ax <= 0.5 && bx <= 0.5) || (ax >= ct - 0.5 && bx >= ct - 0.5) ||
                      (ay <= 0.5 && by <= 0.5) || (ay >= ct - 0.5 && by >= ct - 0.5);
          if (off) {
            if (i > start) R.strokePolylineAbs(pts.slice(start * 2, (i + 1) * 2), false, R.color);
            start = i + 1;
          }
        }
        if (n - 1 > start) R.strokePolylineAbs(pts.slice(start * 2), false, R.color);
        return;
      }
      if (tl > 0 && n > 2) {
        const out = [pts[0], pts[1]];
        for (let i = 1; i < n; i++) {
          const x = pts[i * 2], y = pts[i * 2 + 1];
          if (i + 1 < n && Math.abs(x - out[out.length - 2]) + Math.abs(y - out[out.length - 1]) < tl) continue;
          out.push(x, y);
        }
        pts = out;
      }
      R.strokePolylineAbs(pts, isClosed, R.color);
    },
    setLineCap(v) { const i = arguments.length > 0 ? choice(v, ['butt', 'round', 'square']) : -1; if (i >= 0) S().lineCap = i; },
    setLineJoin(v) { const i = arguments.length > 0 ? choice(v, ['miter', 'round', 'bevel']) : -1; if (i >= 0) S().lineJoin = i; },
    setMiterLimit(v) { const n = arguments.length > 0 ? toNum(v) : NaN; if (isFinite(n) && n > 0) S().miterLimit = n; },
    setLineDash(list) {
      if (arguments.length < 1 || !Array.isArray(list)) return;
      const len = toInt32(list.length);
      if (len < 0 || len > CTX_DASH_MAX) throw new RangeError('ctx.setLineDash: at most ' + CTX_DASH_MAX + ' entries');
      const d = [];
      for (let i = 0; i < len; i++) { const v = toNum(list[i]); if (!isFinite(v) || v < 0) return; d.push(v); }
      S().dash = d;
    },
    getLineDash() { return S().dash.slice(); },
    setLineDashOffset(v) { const n = arguments.length > 0 ? toNum(v) : NaN; if (isFinite(n)) S().dashOffset = n; },
    setTextAlign(v) { const i = arguments.length > 0 ? choice(v, ['left', 'center', 'right', 'start', 'end']) : -1; if (i >= 0) S().textAlign = i === 3 ? 0 : i === 4 ? 2 : i; },
    setTextBaseline(v) { const i = arguments.length > 0 ? choice(v, ['top', 'middle', 'alphabetic', 'bottom']) : -1; if (i >= 0) S().textBaseline = i; },
    setImageSmoothing(on) { if (arguments.length > 0) S().imageSmoothing = !!on; },
    drawImage(img) {
      const args = arguments;
      const im = args.length >= 3 ? imageRef(img) : null;
      if (!im) return;
      let sx = 0, sy = 0, sw = im.w, sh = im.h, dx, dy, dw = im.w, dh = im.h;
      const ad = (i) => (i < args.length ? toNum(args[i]) : 0);
      if (args.length >= 9) { sx = ad(1); sy = ad(2); sw = ad(3); sh = ad(4); dx = ad(5); dy = ad(6); dw = ad(7); dh = ad(8); }
      else { dx = ad(1); dy = ad(2); if (args.length >= 5) { dw = ad(3); dh = ad(4); } }
      if (![sx, sy, sw, sh, dx, dy, dw, dh].every(isFinite)) return;
      if (sw < 0) { sx += sw; sw = -sw; }
      if (sh < 0) { sy += sh; sh = -sh; }
      if (sx < 0) sx = 0; if (sy < 0) sy = 0;
      if (sx + sw > im.w) sw = im.w - sx;
      if (sy + sh > im.h) sh = im.h - sy;
      if (!(sw > 0) || !(sh > 0) || dw === 0 || dh === 0) return;
      const X0 = R.tfX(dx), X1 = R.tfX(dx + dw), Y0 = R.tfY(dy), Y1 = R.tfY(dy + dh);
      let px0 = Math.floor(Math.min(X0, X1)), px1 = Math.ceil(Math.max(X0, X1));
      let py0 = Math.floor(Math.min(Y0, Y1)), py1 = Math.ceil(Math.max(Y0, Y1));
      if (px0 < 0) px0 = 0; if (py0 < 0) py0 = 0; if (px1 > R.width) px1 = R.width; if (py1 > R.height) py1 = R.height;
      if (R.clipOn) {
        if (px0 < R.clipX) px0 = R.clipX; if (py0 < R.clipY) py0 = R.clipY;
        if (px1 > R.clipX + R.clipW) px1 = R.clipX + R.clipW; if (py1 > R.clipY + R.clipH) py1 = R.clipY + R.clipH;
      }
      const smooth = R.style.imageSmoothing;
      const ix0 = Math.floor(sx), iy0 = Math.floor(sy), ix1 = Math.ceil(sx + sw) - 1, iy1 = Math.ceil(sy + sh) - 1;
      const hx = 0.5 * sw / Math.abs(X1 - X0), hy = 0.5 * sh / Math.abs(Y1 - Y0);
      const box = smooth && (hx > 1 || hy > 1);
      const t = [0, 0, 0, 0];
      for (let y = py0; y < py1; y++) {
        const vf = (y + 0.5 - Y0) / (Y1 - Y0);
        if (vf < 0 || vf >= 1) continue;
        const fy = sy + vf * sh;
        for (let x = px0; x < px1; x++) {
          const uf = (x + 0.5 - X0) / (X1 - X0);
          if (uf < 0 || uf >= 1) continue;
          const fx = sx + uf * sw;
          let c0 = 0, c1 = 0, c2 = 0, c3 = 0;
          if (box) {
            let qx0 = Math.floor(fx - hx), qx1 = Math.ceil(fx + hx) - 1, qy0 = Math.floor(fy - hy), qy1 = Math.ceil(fy + hy) - 1;
            if (qx0 < ix0) qx0 = ix0; if (qy0 < iy0) qy0 = iy0; if (qx1 > ix1) qx1 = ix1; if (qy1 > iy1) qy1 = iy1;
            if (qx1 < qx0) qx1 = qx0; if (qy1 < qy0) qy1 = qy0;
            let aw = 0;
            for (let qy = qy0; qy <= qy1; qy++) for (let qx = qx0; qx <= qx1; qx++) {
              texel(im, qx, qy, t); c0 += t[0] * t[3]; c1 += t[1] * t[3]; c2 += t[2] * t[3]; aw += t[3];
            }
            if (aw <= 0) continue;
            c0 /= aw; c1 /= aw; c2 /= aw; c3 = aw / ((qx1 - qx0 + 1) * (qy1 - qy0 + 1));
          } else if (!smooth) {
            let tx = Math.floor(fx), ty = Math.floor(fy);
            if (tx > ix1) tx = ix1; if (ty > iy1) ty = iy1;
            texel(im, tx, ty, t); c0 = t[0]; c1 = t[1]; c2 = t[2]; c3 = t[3];
            if (R.alpha >= 1 && c3 === 255) {   // the engine's fast path stores opaque texels
              if (x >= 0 && y >= 0 && x < R.width && y < R.height) R.base[y * R.width + x] = packRgb(c0, c1, c2);
              continue;
            }
          } else {
            const gx = fx - 0.5, gy = fy - 0.5, tx = Math.floor(gx), ty = Math.floor(gy), ax = gx - tx, ay = gy - ty;
            let aw = 0;
            for (let k = 0; k < 4; k++) {
              let qx = tx + (k & 1), qy = ty + (k >> 1);
              if (qx < ix0) qx = ix0; if (qy < iy0) qy = iy0; if (qx > ix1) qx = ix1; if (qy > iy1) qy = iy1;
              const wgt = ((k & 1) ? ax : 1 - ax) * ((k >> 1) ? ay : 1 - ay);
              texel(im, qx, qy, t);
              const wa = wgt * t[3];
              c0 += t[0] * wa; c1 += t[1] * wa; c2 += t[2] * wa; aw += wa;
            }
            if (aw <= 0) continue;
            c0 /= aw; c1 /= aw; c2 /= aw; c3 = aw;
          }
          const a = Math.trunc(c3 + 0.5);
          if (a <= 0) continue;
          R.blendPixel(x, y, packRgb(Math.trunc(c0 + 0.5), Math.trunc(c1 + 0.5), Math.trunc(c2 + 0.5)), a > 255 ? 255 : a);
        }
      }
    },
    getImageData(x, y, w, h) {
      if (arguments.length < 4) return null;
      x = R.offX + toInt32(x); y = R.offY + toInt32(y); w = toInt32(w); h = toInt32(h);
      if (w <= 0 || h <= 0 || w * h > 16 * 1024 * 1024) throw new RangeError('ctx.getImageData: bad size ' + w + 'x' + h);
      const data = new Uint8Array(w * h * 4);
      for (let yy = 0; yy < h; yy++) {
        const sy = y + yy; if (sy < 0 || sy >= R.height) continue;
        for (let xx = 0; xx < w; xx++) {
          const sx = x + xx; if (sx < 0 || sx >= R.width) continue;
          const p = R.base[sy * R.width + sx], o = (yy * w + xx) * 4;
          data[o] = p & 0xff; data[o + 1] = (p >>> 8) & 0xff; data[o + 2] = (p >>> 16) & 0xff; data[o + 3] = p >>> 24;
        }
      }
      return { width: w, height: h, format: 'rgba', data };
    },
    putImageData(img, x, y) {
      const im = arguments.length >= 3 ? imageRef(img) : null;
      if (!im) return;
      const x0 = R.offX + toInt32(x), y0 = R.offY + toInt32(y), t = [0, 0, 0, 0];
      for (let yy = 0; yy < im.h; yy++) {
        const py = y0 + yy;
        if (py < 0 || py >= R.height) continue;
        if (R.clipOn && (py < R.clipY || py >= R.clipY + R.clipH)) continue;
        for (let xx = 0; xx < im.w; xx++) {
          const px = x0 + xx;
          if (px < 0 || px >= R.width) continue;
          if (R.clipOn && (px < R.clipX || px >= R.clipX + R.clipW)) continue;
          texel(im, xx, yy, t);
          R.base[py * R.width + px] = packRgb(t[0], t[1], t[2]);
        }
      }
    },
  };
  // QuickJS function lengths, so introspection (api.json) matches the engine.
  const LEN = { clear: 1, setColor: 1, setAlpha: 1, fillRect: 4, fillRoundRect: 5, strokeRect: 4, setLineWidth: 1,
    setAntialias: 1, setPaper: 1, drawLine: 4, fillCircle: 3, drawCircle: 3, fillPolygon: 4, setFont: 1,
    measureText: 1, fillText: 3, fillTextRotated: 4, blitLuma: 8, clip: 4, unclip: 0, save: 0, restore: 0,
    translate: 2, scale: 2, setTransform: 6, resetTransform: 0, getTransform: 0,
    beginPath: 0, moveTo: 2, lineTo: 2, quadraticCurveTo: 4, bezierCurveTo: 6, arc: 5, ellipse: 7, rect: 4,
    roundRect: 5, closePath: 0, fill: 0, stroke: 0, strokePolyline: 7, clearRect: 4, setLineCap: 1, setLineJoin: 1,
    setMiterLimit: 1, setLineDash: 1, getLineDash: 0, setLineDashOffset: 1, setTextAlign: 1, setTextBaseline: 1,
    setImageSmoothing: 1, drawImage: 3, getImageData: 4, putImageData: 3 };
  for (const k of Object.keys(ctx)) {
    if (k in LEN) Object.defineProperty(ctx[k], 'length', { value: LEN[k] });
  }
  return ctx;
}

// The placeholder for a missing child or icon (widgets.c draw_placeholder_icon).
export function drawPlaceholder(R, x, y, w, h, spec) {
  if (w <= 0 || h <= 0) return;
  const saved = [R.color, R.lineWidth, R.fontSize, R.alpha];
  let radius = ((w < h ? w : h) / 8) | 0;
  if (radius < 4) radius = 4;
  R.alpha = 1; R.lineWidth = 2;
  R.fillRoundRect(x, y, w, h, radius, 0xffffffff);
  R.strokeRect(x, y, w, h, 0xff000000);
  const label = specAbbrev(spec);
  R.fontSize = Math.max(14, Math.min(30, (w / 4) | 0));
  const tw = R.textWidth(label), th = R.textHeight();
  R.drawText(x + ((w - tw) / 2 | 0), y + ((h - th) / 2 | 0), label, 0xff000000);
  [R.color, R.lineWidth, R.fontSize, R.alpha] = saved;
}
function specAbbrev(spec) {
  spec = String(spec || '');
  let end = spec.search(/[@(]/); if (end < 0) end = spec.length;
  let start = 0;
  for (let i = 0; i < end; i++) if (spec[i] === '.') start = i + 1;
  let out = '';
  for (let i = start; i < end && out.length < 2; i++) if (/[A-Za-z0-9]/.test(spec[i])) out += spec[i].toUpperCase();
  return out || '?';
}
