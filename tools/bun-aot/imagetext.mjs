// String tables of a Bun AOT image (format v6, non-position-independent):
// string constants (the operand of CreateConstant.String), identifiers and
// strings by number. Ported from the public source (aot/image/AOTImageText.*).
// Coded (compressed) texts are not decoded yet: they come back as null.
//
//   import { ImageText } from './imagetext.mjs'; const t = new ImageText(img);
//   t.stringConstant(n) -> string | null
const LENGTH_BITS = 8, LENGTH_MASK = 0xff, HASH_MASK = 0xffffff;
const F_IS16 = 1 << 24, F_HAS_ID = 1 << 26, F_NO_HEADER = 1 << 27, F_HAS_TEXT = 1 << 28, F_LISTED_HASH = 1 << 29, F_CODED = 1 << 31;
const STRINGIMPL_8BIT = 1 << 2;   // StringImpl::flagIs8Bit()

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
      if (coded) return null;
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
    if (n < this.numbers.numberOfPlacedConstants) return this.view((F_HAS_TEXT | F_NO_HEADER | F_CODED | F_LISTED_HASH | n) >>> 0);
    return this.view(this.img.u32(this.constants.at + 4 * n));
  }

  /** identifier / string number (StringID) -> text, via the Strings words */
  string(id) {
    if (id < this.numbers.numberOfStringWords) return this.view(this.img.u32(this.strings.at + 4 * id));
    return null;
  }
}
