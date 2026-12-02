'use strict';
// Pure-JS stand-ins for the Bun APIs that Claude Code >= 2.1.28x reaches for
// beyond the basic shim: Bun.ant.* (Anthropic's bun-internal natives), sliceAnsi
// and a small YAML subset. Loaded by bun-shim.js.
//
// CellSegmenter is the one that matters: the ink renderer refuses to start
// without it. Contract, as reverse-read from the bundle (src/ink screen code):
//
//   seg = new CellSegmenter({substitute: [[lo,hi],...], screen: {widthMask,
//           narrow, wide, spacerTail, spacerHead, emptyCharIndex,
//           spacerCharIndex, emptyWord, tabWidth}})
//   seg.graphemes / sgrKeys / sgrCloseKeys / uris   interned tables, appended in
//           place (the caller holds the array references). Index 0 of sgrKeys,
//           sgrCloseKeys and uris means "none".
//   seg.segment(text, cells, runs, reordered) -> count, or -needed when the
//           Int32Arrays are too small. cells[2i] = grapheme index,
//           cells[2i+1] = width (0..255) | 256 if tab | runIndex << 10.
//           runs[2r] = sgrKey index, runs[2r+1] = uri index.
//   seg.paint(screen, screenW, x, y, cells, count, _, charMap, runWords) and
//   seg.setCell(screen, screenW, x, y, charId, word) write screen cells
//           [charId, word|widthCode] and return damage packed as
//           x0 * 2^20 + x1 * 2^36 + cursorX (x0 >= x1 means nothing changed).

const TAB_BIT = 256;
const RUN_SHIFT = 10;
const P20 = 1048576;
const P36 = 68719476736;

// ---------------------------------------------------------------- widths
const EMOJI_RE = /\p{Extended_Pictographic}|\p{Regional_Indicator}/u;
const EMOJI_PRES_RE = /\p{Emoji_Presentation}|️/u;
const ZERO_RE = /^[\p{M}\p{Cf}\p{Cc}]+$/u;

function wideCp(c) {
  return (c >= 0x1100 && c <= 0x115F) || (c >= 0x2E80 && c <= 0x303E) ||
    (c >= 0x3041 && c <= 0x33FF) || (c >= 0x3400 && c <= 0x4DBF) ||
    (c >= 0x4E00 && c <= 0x9FFF) || (c >= 0xA000 && c <= 0xA4CF) ||
    (c >= 0xAC00 && c <= 0xD7A3) || (c >= 0xF900 && c <= 0xFAFF) ||
    (c >= 0xFE30 && c <= 0xFE4F) || (c >= 0xFF00 && c <= 0xFF60) ||
    (c >= 0xFFE0 && c <= 0xFFE6) || (c >= 0x1F300 && c <= 0x1F64F) ||
    (c >= 0x1F900 && c <= 0x1F9FF) || (c >= 0x20000 && c <= 0x3FFFD);
}

function graphemeWidth(g) {
  if (ZERO_RE.test(g)) return 0;
  const c = g.codePointAt(0);
  if (c < 32 || c === 127) return 0;
  if (EMOJI_RE.test(g) && (EMOJI_PRES_RE.test(g) || c >= 0x1F000)) return 2;
  return wideCp(c) ? 2 : 1;
}

let _seg = null;
function graphemesOf(s) {
  if (_seg === null) {
    try { _seg = new Intl.Segmenter(undefined, { granularity: 'grapheme' }); }
    catch (e) { _seg = false; }
  }
  if (_seg) return Array.from(_seg.segment(s), (x) => x.segment);
  // No ICU: code points, with combining marks glued to the previous one.
  const out = [];
  for (const ch of s) {
    if (out.length && /^[\p{M}‍️]$/u.test(ch)) out[out.length - 1] += ch;
    else out.push(ch);
  }
  return out;
}

// ---------------------------------------------------------------- ANSI
// SGR code -> the code that turns it off (ansi-styles table).
function closeFor(n) {
  if (n === 1 || n === 2) return 22;
  if (n === 3) return 23;
  if (n === 4 || n === 21) return 24;
  if (n === 5 || n === 6) return 25;
  if (n === 7) return 27;
  if (n === 8) return 28;
  if (n === 9) return 29;
  if (n === 53) return 55;
  if ((n >= 30 && n <= 38) || (n >= 90 && n <= 97)) return 39;
  if ((n >= 40 && n <= 48) || (n >= 100 && n <= 107)) return 49;
  return null;
}
const CLOSERS = new Set([22, 23, 24, 25, 27, 28, 29, 39, 49, 55]);

// Apply one SGR parameter string to the active list [{code, end}].
function applySgr(active, params) {
  const p = params === '' ? [0] : params.split(/[;:]/).map((x) => (x === '' ? 0 : +x));
  for (let i = 0; i < p.length; i++) {
    const n = p[i];
    if (n === 0) { active.length = 0; continue; }
    if (n === 38 || n === 48 || n === 58) {
      let code;
      if (p[i + 1] === 5) { code = `\x1b[${n};5;${p[i + 2]}m`; i += 2; }
      else if (p[i + 1] === 2) { code = `\x1b[${n};2;${p[i + 2]};${p[i + 3]};${p[i + 4]}m`; i += 4; }
      else continue;
      if (n === 58) continue; // underline colour: not a style the renderer keeps
      const end = `\x1b[${n === 38 ? 39 : 49}m`;
      for (let k = active.length - 1; k >= 0; k--) if (active[k].end === end) active.splice(k, 1);
      active.push({ code, end });
      continue;
    }
    if (CLOSERS.has(n)) {
      const end = `\x1b[${n}m`;
      for (let k = active.length - 1; k >= 0; k--) if (active[k].end === end) active.splice(k, 1);
      continue;
    }
    const c = closeFor(n);
    if (c === null) continue;
    const code = `\x1b[${n}m`, end = `\x1b[${c}m`;
    // Same-slot colours replace each other; attributes just stack once.
    for (let k = active.length - 1; k >= 0; k--) {
      if (active[k].code === code || (c >= 39 && active[k].end === end)) active.splice(k, 1);
    }
    active.push({ code, end });
  }
}

// Tokenize into [{t:'text', s}] / [{t:'sgr', p}] / [{t:'link', uri}] / other escapes dropped.
function tokenize(s) {
  const out = [];
  let i = 0, buf = '';
  const flush = () => { if (buf) { out.push({ t: 'text', s: buf }); buf = ''; } };
  while (i < s.length) {
    const ch = s.charCodeAt(i);
    if (ch === 0x1b || ch === 0x9b) {
      flush();
      const csi = ch === 0x9b ? i + 1 : (s[i + 1] === '[' ? i + 2 : -1);
      if (csi >= 0) {
        let j = csi;
        while (j < s.length && !(s.charCodeAt(j) >= 0x40 && s.charCodeAt(j) <= 0x7e)) j++;
        if (s[j] === 'm') out.push({ t: 'sgr', p: s.slice(csi, j) });
        i = j + 1;
        continue;
      }
      if (s[i + 1] === ']') {
        let j = i + 2, end = -1, stLen = 0;
        while (j < s.length) {
          if (s.charCodeAt(j) === 7) { end = j; stLen = 1; break; }
          if (s[j] === '\x1b' && s[j + 1] === '\\') { end = j; stLen = 2; break; }
          j++;
        }
        if (end < 0) { i = s.length; continue; }
        const body = s.slice(i + 2, end);
        if (body.startsWith('8;')) {
          const semi = body.indexOf(';', 2);
          out.push({ t: 'link', uri: semi < 0 ? '' : body.slice(semi + 1) });
        }
        i = end + stLen;
        continue;
      }
      i += 2; // ESC x: two-byte escape
      continue;
    }
    buf += s[i++];
  }
  flush();
  return out;
}

// ---------------------------------------------------------------- CellSegmenter
class CellSegmenter {
  constructor(opts = {}) {
    const sc = opts.screen || {};
    this.widthMask = sc.widthMask ?? 3;
    this.NARROW = sc.narrow ?? 0;
    this.WIDE = sc.wide ?? 1;
    this.TAIL = sc.spacerTail ?? 2;
    this.HEAD = sc.spacerHead ?? 3;
    this.EMPTY = sc.emptyCharIndex ?? 0;
    this.SPACER = sc.spacerCharIndex ?? 1;
    this.EMPTY_WORD = sc.emptyWord ?? 0;
    this.tabWidth = sc.tabWidth || 8;
    const ranges = opts.substitute || [];
    this.subRe = ranges.length
      ? new RegExp('[' + ranges.map(([a, b]) => `\\u{${a.toString(16)}}` + (b > a ? `-\\u{${b.toString(16)}}` : '')).join('') + ']', 'gu')
      : null;
    this.graphemes = [];
    this.sgrKeys = [''];
    this.sgrCloseKeys = [''];
    this.uris = [''];
    this._g = new Map();
    this._k = new Map([['', 0]]);
    this._u = new Map([['', 0]]);
  }

  _grapheme(g) {
    let id = this._g.get(g);
    if (id === undefined) { id = this.graphemes.length; this.graphemes.push(g); this._g.set(g, id); }
    return id;
  }

  _key(active) {
    const key = active.map((a) => a.code).join('\x00');
    let id = this._k.get(key);
    if (id === undefined) {
      id = this.sgrKeys.length;
      this.sgrKeys.push(key);
      this.sgrCloseKeys.push(active.map((a) => a.end).join('\x00'));
      this._k.set(key, id);
    }
    return id;
  }

  _uri(u) {
    let id = this._u.get(u);
    if (id === undefined) { id = this.uris.length; this.uris.push(u); this._u.set(u, id); }
    return id;
  }

  segment(text, cells, runs /*, reordered */) {
    const active = [];
    let uri = 0, count = 0, nRuns = 0, lastKey = -1, lastUri = -1;
    const cellCap = cells.length >> 1, runCap = runs.length >> 1;
    let over = false;
    for (const tok of tokenize(String(text ?? ''))) {
      if (tok.t === 'sgr') { applySgr(active, tok.p); continue; }
      if (tok.t === 'link') { uri = tok.uri ? this._uri(tok.uri) : 0; continue; }
      const s = this.subRe ? tok.s.replace(this.subRe, '') : tok.s;
      if (!s) continue;
      const key = this._key(active);
      for (const g of graphemesOf(s)) {
        const isTab = g === '\t';
        const w = isTab ? 0 : graphemeWidth(g);
        if (!isTab && w === 0) continue;
        if (key !== lastKey || uri !== lastUri) {
          if (nRuns < runCap) { runs[2 * nRuns] = key; runs[2 * nRuns + 1] = uri; }
          else over = true;
          nRuns++; lastKey = key; lastUri = uri;
        }
        if (count < cellCap) {
          cells[2 * count] = this._grapheme(isTab ? ' ' : g);
          cells[2 * count + 1] = w | (isTab ? TAB_BIT : 0) | ((nRuns - 1) << RUN_SHIFT);
        } else over = true;
        count++;
      }
    }
    if (over) return -Math.max(count, nRuns);
    return count;
  }

  // Write one screen cell; unpair any wide char the write cuts in half.
  _put(screen, sw, rowBase, x, charId, word, dmg) {
    const i = (rowBase + x) << 1;
    const oldCode = screen[i + 1] & this.widthMask;
    const newCode = word & this.widthMask;
    if (oldCode === this.WIDE && newCode !== this.WIDE && x + 1 < sw) {
      const t = (rowBase + x + 1) << 1;
      if ((screen[t + 1] & this.widthMask) === this.TAIL) this._blank(screen, t, x + 1, dmg);
    }
    if (oldCode === this.TAIL && newCode !== this.TAIL && x > 0) {
      const h = (rowBase + x - 1) << 1;
      if ((screen[h + 1] & this.widthMask) === this.WIDE) this._blank(screen, h, x - 1, dmg);
    }
    if (screen[i] !== charId || screen[i + 1] !== word) {
      screen[i] = charId; screen[i + 1] = word;
      if (x < dmg[0]) dmg[0] = x;
      if (x + 1 > dmg[1]) dmg[1] = x + 1;
    }
  }

  _blank(screen, i, x, dmg) {
    // Keep the style (background) so a cut wide char leaves a styled space.
    const word = (screen[i + 1] & ~this.widthMask & ~(0x7fff << 2)) | this.NARROW;
    screen[i] = this.EMPTY; screen[i + 1] = word;
    if (x < dmg[0]) dmg[0] = x;
    if (x + 1 > dmg[1]) dmg[1] = x + 1;
  }

  paint(screen, sw, x, y, cells, count, _unused, charMap, words) {
    const rowBase = y * sw;
    const dmg = [Infinity, -Infinity];
    const blankId = charMap[this._grapheme(' ')] ?? this.EMPTY;
    for (let k = 0; k < count; k++) {
      const meta = cells[2 * k + 1];
      const word = words[meta >>> RUN_SHIFT] | 0;
      if (meta & TAB_BIT) {
        const to = x + this.tabWidth - (((x % this.tabWidth) + this.tabWidth) % this.tabWidth);
        for (; x < to; x++) if (x >= 0 && x < sw) this._put(screen, sw, rowBase, x, blankId, word | this.NARROW, dmg);
        continue;
      }
      const w = meta & 255;
      const charId = charMap[cells[2 * k]];
      if (w >= 2) {
        if (x >= 0 && x < sw) {
          this._put(screen, sw, rowBase, x, charId, word | this.WIDE, dmg);
          if (x + 1 < sw) this._put(screen, sw, rowBase, x + 1, this.SPACER, word | this.TAIL, dmg);
        } else if (x === -1 && sw > 0) {
          this._put(screen, sw, rowBase, 0, this.EMPTY, word | this.NARROW, dmg);
        }
        x += 2;
      } else {
        if (x >= 0 && x < sw) this._put(screen, sw, rowBase, x, charId, word | this.NARROW, dmg);
        x += 1;
      }
    }
    return pack(dmg, x);
  }

  setCell(screen, sw, x, y, charId, word) {
    const dmg = [Infinity, -Infinity];
    if (x >= 0 && x < sw) this._put(screen, sw, y * sw, x, charId, word, dmg);
    return pack(dmg, x + 1);
  }
}

function pack(dmg, cursor) {
  let x0 = dmg[0], x1 = dmg[1];
  if (!(x1 > x0)) { x0 = 0; x1 = 0; }
  const c = Math.max(0, Math.min(P20 - 1, cursor | 0));
  return x0 * P20 + x1 * P36 + c;
}

// ---------------------------------------------------------------- sliceAnsi
// Slice by display columns [start, end), keeping escape sequences so styles and
// links stay balanced (escapes after the cut are kept too; they are zero-width).
function sliceAnsi(str, start = 0, end) {
  str = String(str ?? '');
  const re = /\x1b\[[0-9;:?]*[ -\/]*[@-~]|\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)|\x1b./g;
  let out = '', col = 0, last = 0, m;
  const text = (seg) => {
    for (const g of graphemesOf(seg)) {
      const w = graphemeWidth(g);
      if (col >= start && (end === undefined || col + w <= end) && (w > 0 || col > start)) out += g;
      col += w;
    }
  };
  while ((m = re.exec(str))) {
    text(str.slice(last, m.index));
    out += m[0];
    last = re.lastIndex;
  }
  text(str.slice(last));
  return out;
}

// ---------------------------------------------------------------- YAML subset
// Enough for SKILL.md / agent frontmatter: maps, lists, flow [a, b] / {a: b},
// quoted and plain scalars, | and > block scalars, comments.
function yamlScalar(v) {
  v = v.trim();
  if (v === '' || v === '~' || v === 'null') return null;
  if (v === 'true') return true;
  if (v === 'false') return false;
  if (/^-?\d+(\.\d+)?$/.test(v)) return Number(v);
  if (v[0] === '"') { try { return JSON.parse(v); } catch (e) { return v.slice(1, -1); } }
  if (v[0] === "'") return v.slice(1, -1).replace(/''/g, "'");
  if (v[0] === '[' || v[0] === '{') return yamlFlow(v);
  return v;
}

function yamlFlow(v) {
  let i = 0;
  const ws = () => { while (/\s/.test(v[i] || '')) i++; };
  const val = () => {
    ws();
    if (v[i] === '[') {
      i++; const a = [];
      for (;;) { ws(); if (v[i] === ']') { i++; return a; } a.push(val()); ws(); if (v[i] === ',') i++; else if (v[i] !== ']') return a; }
    }
    if (v[i] === '{') {
      i++; const o = {};
      for (;;) {
        ws(); if (v[i] === '}') { i++; return o; }
        const k = atom(':'); i++; o[String(k)] = val(); ws();
        if (v[i] === ',') i++; else if (v[i] !== '}') return o;
      }
    }
    return atom(',]}');
  };
  const atom = (stops) => {
    ws();
    if (v[i] === '"' || v[i] === "'") {
      const q = v[i]; let j = i + 1;
      while (j < v.length && !(v[j] === q && v[j - 1] !== '\\')) j++;
      const s = v.slice(i, j + 1); i = j + 1; return yamlScalar(s);
    }
    let j = i;
    while (j < v.length && !stops.includes(v[j])) j++;
    const s = v.slice(i, j); i = j; return yamlScalar(s);
  };
  return val();
}

function yamlParse(src) {
  const lines = String(src ?? '').replace(/\r\n?/g, '\n').split('\n')
    .map((l) => ({ ind: l.match(/^ */)[0].length, raw: l }))
    .filter((l) => l.raw.trim() !== '' && !/^\s*#/.test(l.raw) && l.raw.trim() !== '---');
  let pos = 0;
  const stripComment = (s) => s.replace(/\s+#.*$/, '');

  const block = (ind, style) => {
    const out = [];
    while (pos < lines.length && lines[pos].ind >= ind) out.push(lines[pos++].raw.slice(ind));
    return style === '|' ? out.join('\n') + '\n' : out.join(' ') + '\n';
  };

  const node = (ind) => {
    if (pos >= lines.length) return null;
    const first = lines[pos];
    if (first.raw.trim().startsWith('- ') || first.raw.trim() === '-') return list(first.ind);
    return map(first.ind);
  };

  const valueAfter = (rest, ind) => {
    rest = stripComment(rest).trim();
    if (rest === '|' || rest === '>' || /^[|>][-+]?$/.test(rest)) {
      const next = pos < lines.length ? lines[pos].ind : 0;
      return next > ind ? block(next, rest[0]) : '';
    }
    if (rest === '') return pos < lines.length && lines[pos].ind > ind ? node(lines[pos].ind) :
      (pos < lines.length && lines[pos].ind === ind && lines[pos].raw.trim().startsWith('-') ? node(ind) : null);
    return yamlScalar(rest);
  };

  const map = (ind) => {
    const o = {};
    while (pos < lines.length && lines[pos].ind === ind) {
      const t = lines[pos].raw.slice(ind);
      const m = t.match(/^("[^"]*"|'[^']*'|[^:]+?)\s*:(?:\s+|$)(.*)$/);
      pos++;
      if (!m) continue;
      o[String(yamlScalar(m[1]))] = valueAfter(m[2], ind);
    }
    return o;
  };

  const list = (ind) => {
    const a = [];
    while (pos < lines.length && lines[pos].ind === ind && lines[pos].raw.trim().startsWith('-')) {
      const rest = lines[pos].raw.slice(ind).replace(/^-\s?/, '');
      if (/^[^"'\[{][^:]*:(\s|$)/.test(rest)) {
        // "- key: v" starts an inline map at the dash's content column.
        const col = ind + (lines[pos].raw.slice(ind).length - rest.length);
        lines[pos] = { ind: col, raw: ' '.repeat(col) + rest };
        a.push(map(col));
      } else {
        pos++;
        a.push(valueAfter(rest, ind));
      }
    }
    return a;
  };

  const t = String(src ?? '').trim();
  if (t[0] === '[' || t[0] === '{') return yamlFlow(t);
  if (lines.length === 1 && !/:(\s|$)/.test(lines[0].raw) && !lines[0].raw.trim().startsWith('-')) return yamlScalar(lines[0].raw);
  return node(lines.length ? lines[0].ind : 0);
}

const ant = {
  CellSegmenter,
  memoryPressureLevel: () => null,
  getPeerUid: () => null,
  getPeerPid: () => null,
  setDumpable: () => true,
};

module.exports = { ant, sliceAnsi, yamlParse, graphemeWidth };
