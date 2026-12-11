// a constant byte signature checked against binary data (the shape of a compressed-asset loader): copy-on-write
// int32 / double array literals (v5/v6 *InImage storage), new Uint8Array([...]), typed-array mode / length / element loads
const ZSTD = [0x28, 0xb5, 0x2f, 0xfd];
const GZIP = [0x1f, 0x8b];
const SCALE = [0.5, 1.25, 2.75];
function hasMagic(buf, magic) {
  if (buf.length < magic.length) return false;
  for (let i = 0; i < magic.length; i++) if (buf[i] !== magic[i]) return false;
  return true;
}
function firstMismatch(buf, magic) {
  for (let i = 0; i < magic.length; i++) if (buf[i] !== magic[i]) return i;
  return -1;
}
const samples = [
  new Uint8Array([0x28, 0xb5, 0x2f, 0xfd, 1, 2]),
  new Uint8Array([0x1f, 0x8b, 8, 0]),
  new Uint8Array([104, 101, 108, 108, 111]),
  new Uint8Array([0x28, 0xb5]),
];
for (const s of samples) console.log(s.length, hasMagic(s, ZSTD), hasMagic(s, GZIP), firstMismatch(s, ZSTD));
console.log(SCALE.map((x) => x * 4).join(" "), ZSTD.length + GZIP.length);
