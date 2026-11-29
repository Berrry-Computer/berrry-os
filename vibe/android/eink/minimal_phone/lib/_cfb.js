// _cfb.js -- read-only Compound File Binary (OLE2) reader: the container of
// the 97-2003 Office files (.xls 'Workbook', .doc 'WordDocument', .ppt
// 'PowerPoint Document'). [MS-CFB]. Writing is never needed: an old file that
// gets edited is saved as its modern XML twin (docs/office.md).
//
//   open(u8) -> { names: [...], has(name), stream(name) -> Uint8Array | null }
//   Names are matched case-insensitively, flat (storages are not walked by
//   path; the streams we want live at the root).

var END = 0xFFFFFFFE, FREE = 0xFFFFFFFF;

function open(u8) {
  var dv = new DataView(u8.buffer, u8.byteOffset, u8.byteLength);
  var sig = [0xD0, 0xCF, 0x11, 0xE0, 0xA1, 0xB1, 0x1A, 0xE1];
  for (var i = 0; i < 8; i++) if (u8[i] !== sig[i]) throw new Error('not an OLE2 file');
  var shift = dv.getUint16(0x1E, true), size = 1 << shift;
  var miniShift = dv.getUint16(0x20, true), miniSize = 1 << miniShift;
  var nFat = dv.getUint32(0x2C, true), dirStart = dv.getUint32(0x30, true);
  var cutoff = dv.getUint32(0x38, true), miniFatStart = dv.getUint32(0x3C, true);
  var difatStart = dv.getUint32(0x44, true);

  function off(sec) { return (sec + 1) * size; }
  function u32(o) { return o + 4 <= u8.length ? dv.getUint32(o, true) : FREE; }

  // FAT sector list: 109 in the header, the rest in the DIFAT chain.
  var fatSecs = [];
  for (i = 0; i < 109 && fatSecs.length < nFat; i++) fatSecs.push(u32(0x4C + i * 4));
  var d = difatStart, guard = 0, per = size / 4 - 1;
  while (d !== END && d !== FREE && fatSecs.length < nFat && guard++ < 100000) {
    for (i = 0; i < per && fatSecs.length < nFat; i++) fatSecs.push(u32(off(d) + i * 4));
    d = u32(off(d) + per * 4);
  }
  var fat = [];
  fatSecs.forEach(function (s) { for (var k = 0; k < size / 4; k++) fat.push(u32(off(s) + k * 4)); });

  function chain(start, table) {
    var out = [], s = start, seen = 0;
    while (s !== END && s !== FREE && s < table.length && seen++ < table.length) { out.push(s); s = table[s]; }
    return out;
  }

  function readChain(start, len) {
    var secs = chain(start, fat), out = new Uint8Array(len == null ? secs.length * size : len), p = 0;
    for (var k = 0; k < secs.length && p < out.length; k++) {
      var o = off(secs[k]), n = Math.min(size, out.length - p);
      out.set(u8.subarray(o, o + n), p); p += n;
    }
    return out;
  }

  // Directory: 128-byte entries.
  var dir = readChain(dirStart), dd = new DataView(dir.buffer), entries = [];
  for (var e = 0; e + 128 <= dir.length; e += 128) {
    var nameLen = dd.getUint16(e + 64, true), type = dir[e + 66];
    if (!type || nameLen < 2) continue;
    var name = '';
    for (var c = 0; c < nameLen - 2; c += 2) name += String.fromCharCode(dd.getUint16(e + c, true));
    entries.push({ name: name, type: type, start: dd.getUint32(e + 116, true), size: dd.getUint32(e + 120, true) });
  }
  var root = entries.filter(function (x) { return x.type === 5; })[0];
  var miniStream = root ? readChain(root.start, root.size) : new Uint8Array(0);
  var miniFat = [];
  if (miniFatStart !== END) {
    var mf = readChain(miniFatStart), mdv = new DataView(mf.buffer);
    for (i = 0; i + 4 <= mf.length; i += 4) miniFat.push(mdv.getUint32(i, true));
  }

  function find(name) {
    var lo = name.toLowerCase();
    for (var k = 0; k < entries.length; k++) if (entries[k].type === 2 && entries[k].name.toLowerCase() === lo) return entries[k];
    return null;
  }

  function stream(name) {
    var en = find(name);
    if (!en) return null;
    if (en.size >= cutoff) return readChain(en.start, en.size);
    var secs = chain(en.start, miniFat), out = new Uint8Array(en.size), p = 0;
    for (var k = 0; k < secs.length && p < out.length; k++) {
      var o = secs[k] * miniSize, n = Math.min(miniSize, out.length - p);
      out.set(miniStream.subarray(o, o + n), p); p += n;
    }
    return out;
  }

  return {
    names: entries.map(function (x) { return x.name; }),
    has: function (n) { return !!find(n) || entries.some(function (x) { return x.name.toLowerCase() === n.toLowerCase(); }); },
    stream: stream
  };
}

function isCfb(u8) { return u8 && u8.length > 8 && u8[0] === 0xD0 && u8[1] === 0xCF && u8[2] === 0x11 && u8[3] === 0xE0; }

module.exports = { open: open, isCfb: isCfb };
