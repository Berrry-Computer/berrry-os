// _ppt.js -- PowerPoint 97-2003 (.ppt) -> deck pages, read-only ([MS-PPT]).
// Text comes from the document's SlideListWithText (the outline, in slide
// order), falling back to the text boxes inside each slide's drawing when a
// slide keeps its text there. Title text -> heading, body text -> bullets,
// subtitle/other boxes -> body. Formatting, pictures and layout are counted
// in `kept`, not read.
//
//   read(u8) -> { pages: [{ type: 'slide', title, heading, body, bullets, notes }], kept }

var CFB = require('_cfb');

var DOC = 0x03E8, SLWT = 0x0FF0, PERSIST = 0x03F3, SLIDE = 0x03EE, NOTES = 0x03F0;
var THEAD = 0x0F9F, TCHARS = 0x0FA0, TBYTES = 0x0FA8;

// Walk records; fn(type, instance, data, path) for atoms, path = container types.
function walk(u8, start, end, path, fn) {
  var dv = new DataView(u8.buffer, u8.byteOffset, u8.byteLength), p = start;
  while (p + 8 <= end) {
    var vi = dv.getUint16(p, true), type = dv.getUint16(p + 2, true), len = dv.getUint32(p + 4, true);
    var body = p + 8, stop = Math.min(end, body + len);
    if ((vi & 0xF) === 0xF) {
      fn(type, vi >> 4, null, path, true);
      walk(u8, body, stop, path.concat([{ type: type, inst: vi >> 4 }]), fn);
      fn(type, vi >> 4, null, path, false);
    } else fn(type, vi >> 4, u8.subarray(body, stop), path);
    if (len === 0 && (vi & 0xF) !== 0xF && type === 0) break;
    p = body + len;
  }
}

function decode(type, d) {
  var s = '';
  if (type === TCHARS) for (var i = 0; i + 1 < d.length; i += 2) s += String.fromCharCode(d[i] | (d[i + 1] << 8));
  else for (var k = 0; k < d.length; k++) s += String.fromCharCode(d[k]);
  return s;
}

function read(u8) {
  var cf = CFB.open(u8);
  var st = cf.stream('PowerPoint Document');
  if (!st) throw new Error('no PowerPoint Document stream (not a PowerPoint 97-2003 file)');
  var outline = null, outlineNotes = null, slides = [], curList = null, curSlide = null, textType = 4;
  var listDepth = 0, inSlide = 0;
  walk(st, 0, st.length, [], function (type, inst, data, path, open) {
    if (data == null) {   // container open/close
      if (type === SLWT) {
        if (open) { curList = []; listDepth++; if (inst === 0) outline = curList; else if (inst === 2) outlineNotes = curList; }
        else { listDepth--; curList = null; }
      } else if (type === SLIDE) {
        if (open) { inSlide++; slides.push({ texts: [] }); } else inSlide--;
      } else if (type === DOC && open) { outline = null; outlineNotes = null; }   // a later copy (fast save) wins
      return;
    }
    if (type === PERSIST && curList) { curSlide = { texts: [] }; curList.push(curSlide); return; }
    if (type === THEAD) { textType = data.length >= 4 ? data[0] | (data[1] << 8) : 4; return; }
    if (type === TCHARS || type === TBYTES) {
      var t = { type: textType, text: decode(type, data) };
      if (curList && curSlide) curSlide.texts.push(t);
      else if (inSlide && slides.length) slides[slides.length - 1].texts.push(t);
    }
  });
  outline = outline || [];
  var n = Math.max(outline.length, outline.length ? 0 : slides.length);
  var pages = [];
  for (var i = 0; i < n; i++) {
    var texts = outline[i] && outline[i].texts.length ? outline[i].texts : (slides[i] ? slides[i].texts : []);
    var heading = '', body = [], bullets = [];
    texts.forEach(function (t) {
      var lines = t.text.split(/[\r\n]+/).map(function (l) { return l.replace(/[\u000B\s]+/g, ' ').trim(); }).filter(Boolean);
      if (!lines.length) return;
      if (t.type === 0 || t.type === 6) { if (!heading) heading = lines.join(' '); else body.push(lines.join(' ')); }
      else if (t.type === 1 || t.type === 7 || t.type === 8) lines.forEach(function (l) { bullets.push(l); });
      else if (t.type !== 2) body.push(lines.join(' '));
    });
    var page = { type: 'slide', title: heading || 'Slide ' + (i + 1) };
    if (heading) page.heading = heading;
    if (body.length) page.body = body.join('\n');
    if (bullets.length) page.bullets = bullets;
    if (outlineNotes && outlineNotes.length === n && outlineNotes[i]) {
      var nt = outlineNotes[i].texts.map(function (t) { return t.text.replace(/\s+/g, ' ').trim(); }).filter(Boolean).join(' ');
      if (nt) page.notes = nt;
    }
    if (!heading && !body.length && !bullets.length) page.body = '(no text on this slide)';
    pages.push(page);
  }
  var kept = ['layouts, formatting and bullet levels'];
  if (cf.has('Pictures')) kept.unshift('pictures');
  return { pages: pages, kept: kept };
}

module.exports = { read: read };
