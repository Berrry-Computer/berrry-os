// String tables of a Bun AOT image (format v6, non-position-independent):
// string constants (the operand of CreateConstant.String), identifiers and
// strings by number. Ported from the public source (aot/image/AOTImageText.*).
// Coded (compressed) texts: codedText(n), from the canary's CodedTexts::Cursor::at (below).
//
//   import { ImageText } from './imagetext.mjs'; const t = new ImageText(img);
//   t.stringConstant(n) -> string | null
const LENGTH_BITS = 8, LENGTH_MASK = 0xff, HASH_MASK = 0xffffff;
const F_IS16 = 1 << 24, F_HAS_ID = 1 << 26, F_NO_HEADER = 1 << 27, F_HAS_TEXT = 1 << 28, F_LISTED_HASH = 1 << 29, F_CODED = 1 << 31;
const STRINGIMPL_8BIT = 1 << 2;   // StringImpl::flagIs8Bit()
// the coded-text context of a byte (a runtime table, not in the image): a-z 0..25, A-Z 26, 0-9 27, text start 28,
// . 29, ( 30, ) 31, _ 32, $ 33, space 34, " 35, ' 36, [ 37, ] 38, anything else 39
const CODED_CONTEXT = new Uint8Array(256).fill(39);
for (let c = 0; c < 26; c++) { CODED_CONTEXT[97 + c] = c; CODED_CONTEXT[65 + c] = 26; }
for (let c = 48; c < 58; c++) CODED_CONTEXT[c] = 27;
CODED_CONTEXT[0] = 28; [...'.()_$ "\'[]'].forEach((ch, k) => { CODED_CONTEXT[ch.charCodeAt(0)] = 29 + k; });

export class ImageText {
  constructor(img) {
    this.img = img;
    const s = img.sections;
    // ImageHeader.numbers (last member of the header, 7 words); its offset is in the descriptor
    const at = img.desc.header.numbers;
    if (!at) throw new Error('descriptor has no header.numbers offset');
    const n = (k) => img.u32(img.off + at + 4 * k);
    this.numbers = { lastShape: n(0), endOfClosureNumbers: n(1), endOfIdentifiers: n(2), endOfStringHeaders: n(3), numberOfStringWords: n(4), numberOfCodedTexts: n(5), numberOfPlacedConstants: n(6) };
    const sec = (name) => ({ at: img.off + s[name][0], size: s[name][1] });
    this.text = sec('Text'); this.strings = sec('Strings'); this.listed = sec('LongStrings');
    this.headers = sec('StringHeaders'); this.constants = sec('StringConstants');
    this.nConstants = (this.constants.size >>> 2) - this.numbers.numberOfPlacedConstants;
    this.addressOfText = img.address + s.Text[0];
    this.decoder8 = new TextDecoder('latin1'); this.decoder16 = new TextDecoder('utf-16le');
  }

  _chars(off, len, is16) {
    const a = this.text.at + off, d = this.img.data;
    return is16 ? this.decoder16.decode(d.subarray(a, a + 2 * len)) : this.decoder8.decode(d.subarray(a, a + len));
  }

  /** string for an ImageStringWord (bits), or null when coded / absent */
  view(bits) {
    bits >>>= 0;
    if (!bits) return null;
    const img = this.img, num = bits & HASH_MASK;
    const coded = (bits & (F_CODED | F_LISTED_HASH)) >>> 0 === F_CODED >>> 0;
    const placed = (bits & (F_CODED | F_LISTED_HASH)) >>> 0 === (F_CODED | F_LISTED_HASH) >>> 0;
    const hasHeader = !(bits & F_NO_HEADER);
    if (!hasHeader) {
      if (coded) return this.codedText(num);
      let off, len;
      if (placed) { const w = img.u32(this.constants.at + 4 * num); off = w >>> 7; len = w & 0x7f; }
      else {
        const w0 = img.u32(this.listed.at + 4 * num);
        if (w0 & LENGTH_MASK) { off = w0 >>> LENGTH_BITS; len = w0 & LENGTH_MASK; } else { off = img.u32(this.listed.at + 4 * num + 4); len = img.u32(this.listed.at + 4 * num + 8); }
      }
      return this._chars(off, len, !!(bits & F_IS16));
    }
    if (this.img.desc.positionIndependent) {   // StringHeaders holds 8-byte records {rangeOrIndex, hashAndFlags}
      const r = this.headers.at + 8 * num, roi = img.u32(r), hf = img.u32(r + 4);
      if (!hf) return '';
      let off = roi >>> LENGTH_BITS, len = roi & LENGTH_MASK;
      if (!len) { const w0 = img.u32(this.listed.at + 4 * off); if (w0 & LENGTH_MASK) { len = w0 & LENGTH_MASK; off = w0 >>> LENGTH_BITS; } else { len = img.u32(this.listed.at + 4 * off + 8); off = img.u32(this.listed.at + 4 * off + 4); } }
      return this._chars(off, len, !!(hf & F_IS16));
    }
    const h = this.headers.at + 24 * num;
    const len = img.u32(h + 4);
    if (!len) return '';
    const chars = Number(img.dv.getBigUint64(h + 8, true));
    const flags = img.u32(h + 16);
    return this._chars(chars - this.addressOfText, len, !(flags & STRINGIMPL_8BIT));
  }

  stringConstant(n) {
    if (!Number.isInteger(n) || n < 0 || n >= this.nConstants) return null;
    if (n < this.numbers.numberOfPlacedConstants) return this.view((F_HAS_TEXT | F_NO_HEADER | F_CODED | F_LISTED_HASH | n) >>> 0);
    return this.view(this.img.u32(this.constants.at + 4 * n));
  }

  /** is n an identifier of kind Text (what identifier(n) would name), without reading any text */
  isTextIdentifier(n) {
    return !!n && n < this.numbers.endOfIdentifiers && ((this.img.data[this.img.off + this.img.sections.Identifiers[0] + n] >>> 0) & 7) === 0;
  }

  /** property-name identifier number (GetById's name operand, CallMethod...#N) -> text, or null for
   *  symbols / listed identifiers: ImageText::identifier() + ImageStringWord::ofIdentifier() */
  identifier(n) {
    if (!n || n >= this.numbers.endOfIdentifiers) return null;
    const kind = (this.img.data[this.img.off + this.img.sections.Identifiers[0] + n] >>> 0) & 7;   // PropertyKeyKind, 0 = Text
    if (kind !== 0) return null;
    return this.view((F_HAS_TEXT | (1 << 25) | F_HAS_ID | n) >>> 0);
  }

  /** a non-Text identifier's text (a symbol's description, a private name): ImageText::textOfListedIdentifier,
   *  the (number, textPlusOne) pairs sorted by number that follow the kind bytes (4-aligned) in Identifiers */
  listedText(n) {
    const [so, sz] = this.img.sections.Identifiers, E = this.numbers.endOfIdentifiers;
    const at = this.img.off + so + ((E + 3) & ~3); let lo = 0, hi = Math.floor((sz - ((E + 3) & ~3)) / 8);
    while (lo < hi) { const mid = (lo + hi) >> 1; if (this.img.u32(at + 8 * mid) < n) lo = mid + 1; else hi = mid; }
    if (this.img.u32(at + 8 * lo) !== n) return null;
    const tp = this.img.u32(at + 8 * lo + 4);
    return tp ? this.string(tp - 1) : null;
  }

  /** identifier number -> its property key: {kind, text} for Text (0), WellKnownSymbol (3, wks = enum number),
   *  CreatedSymbol (4, `Symbol(text)`), RegisteredSymbol (6, `Symbol.for(text)`); other kinds (private names) with text */
  propertyKey(n) {
    if (!n || n >= this.numbers.endOfIdentifiers) return null;
    const b = this.img.data[this.img.off + this.img.sections.Identifiers[0] + n], kind = b & 7;
    if (kind === 0) return { kind, text: this.identifier(n) };
    if (kind === 3) return { kind, wks: b >> 3 };
    return { kind, text: this.listedText(n) };
  }

  /** string number (StringID) -> text: identifiers first, then the Strings words (ImageText::wordOf); coded -> null */
  string(id) {
    const E = this.numbers.endOfIdentifiers;
    if (id < E) return id ? this.view((F_HAS_TEXT | (1 << 25) | F_HAS_ID | id) >>> 0) : null;
    if (id - E < this.numbers.numberOfStringWords) return this.view(this.img.u32(this.strings.at + 4 * (id - E)));
    // past the string words: coded text (id - E - words)
    const c = id - E - this.numbers.numberOfStringWords;
    return c < this.numbers.numberOfCodedTexts ? this.codedText(c) : null;
  }

  /** coded text n -> string, or null. Read from the canary's JSC::AOT::CodedTexts::Cursor::at and
   *  PrefixCodeReader::findLongWord. The coded texts follow the string words in Strings: the blob
   *  (offsets below count from here): 40 context tables, the prefix-length table and the block-offset table, each
   *  a u32 (byte offset << 6 | 64 - primary bits). Texts come in blocks of 8, each block a bit stream (MSB first,
   *  big-endian 32-bit words) at blockTable + 4 * blocks + blockOffset[n >> 3]. A text after the first of its block
   *  starts with a symbol (prefix-length table) = how many bytes it shares with the previous text; then one byte
   *  per symbol, each from the table of the previous byte's class (CODED_CONTEXT; 0 at the start), to a 0. A
   *  symbol: the primary table, 2^bits u16 entries (length << 8 | symbol) indexed by the next bits; length 0 = a
   *  longer canonical code, read from the table after it (u16 first code, u16 symbols offset, one count byte per
   *  length, symbols at +offset + 0x13). Bytes are UTF-8. */
  codedText(n) {
    if (n < 0 || n >= this.numbers.numberOfCodedTexts) return null;
    const cache = this._coded || (this._coded = new Map());
    if (cache.has(n)) return cache.get(n);
    const img = this.img, d = img.data, B = this.strings.at + 4 * this.numbers.numberOfStringWords;
    const end = this.strings.at + this.strings.size;
    const desc = (j) => img.u32(B + 4 * j);
    const bt = desc(41) >>> 6, nb = ((this.numbers.numberOfCodedTexts + 7) >>> 3) * 4;
    const blk = n >>> 3, start = B + bt + nb + img.u32(B + bt + 4 * blk);
    let pos = 8 * start;   // bit position in the file
    const bitsAt = (p, k) => {   // k <= 24 bits at bit p, MSB first; past the end reads 1s
      const o = p >>> 3, sh = p & 7; let v = 0;
      for (let i = 0; i < 4; i++) v = v * 256 + (o + i < end ? d[o + i] : 0xff);
      return Math.floor(v / 2 ** (32 - sh - k)) & ((1 << k) - 1);
    };
    const sym = (dw) => {
      const bits = 64 - (dw & 63), T = B + (dw >>> 6), e = img.u16(T + 2 * bitsAt(pos, bits));
      if (e >>> 8) { pos += e >>> 8; return e & 0xff; }
      const t2 = T + (2 << bits); let first = img.u16(t2), sb = t2 + img.u16(t2 + 2) + 0x13;
      for (let len = bits + 1; len < 16; len++) {
        const code = bitsAt(pos, len), cnt = d[t2 + 4 + len - 1];
        if (((code - first) >>> 0) < cnt) { pos += len; return d[sb + code - first]; }
        first = (first + cnt) * 2; sb += cnt;
      }
      throw new Error('coded text: no code');
    };
    const dec = new TextDecoder('utf-8');
    let prev = [];
    for (let t = blk * 8; t < Math.min(blk * 8 + 8, this.numbers.numberOfCodedTexts); t++) {
      let cur = [];
      if (t & 7) { const k = sym(desc(40)); cur = prev.slice(0, Math.min(k, prev.length)); }
      for (let c = cur.length ? cur[cur.length - 1] : 0, guard = 0; guard < 1 << 20; guard++) { const b = sym(desc(CODED_CONTEXT[c])); if (!b) break; cur.push(b); c = b; }
      cache.set(t, dec.decode(Uint8Array.from(cur)));
      prev = cur;
    }
    return cache.get(n);
  }

  /** RegExp literal number -> {source, flags} (ImageRegExp records: pattern StringID at +0, Yarr flags u16 at +28) */
  regExp(n) {
    const s = this.img.sections.RegExps, at = this.img.off + s[0] + 32 * n;
    if (32 * n + 32 > s[1]) return null;
    const source = this.string(this.img.u32(at)), raw = this.img.u16(at + 28);
    const flags = [...'dgimsuvy'].filter((_, k) => raw & (1 << k)).join('');
    return source === null ? null : { source, flags };
  }
}
