// _xml.js -- a small XML tokenizer for Office parts. No DOM: it walks tags
// and reports where each one sits in the source string, so an editor can
// splice a changed element back in and leave every other byte alone
// (docs/office.md, "Splice, don't serialize").
//
//   tags(xml, fn[, from]) fn({name, start, end, close, self, attrs()}) per tag;
//                      return false from fn to stop. start/end are string
//                      offsets ([start, end) covers '<' .. '>').
//   element(xml, tag)  the matching close for an open tag -> {start, end,
//                      inner: [innerStart, innerEnd]} (end past '</x>').
//   attrs(text)        parse 'a="1" b=\'2\'' -> {a: '1', b: '2'} (decoded)
//   decode(s) / encode(s) / encodeAttr(s)

function decode(s) {
  if (s.indexOf('&') < 0) return s;
  return s.replace(/&(#x[0-9a-fA-F]+|#[0-9]+|amp|lt|gt|quot|apos);/g, function (m, e) {
    if (e === 'amp') return '&';
    if (e === 'lt') return '<';
    if (e === 'gt') return '>';
    if (e === 'quot') return '"';
    if (e === 'apos') return "'";
    var n = e.charAt(1) === 'x' ? parseInt(e.slice(2), 16) : parseInt(e.slice(1), 10);
    return String.fromCodePoint(n);
  });
}

function encode(s) {
  return String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

function encodeAttr(s) {
  return encode(s).replace(/"/g, '&quot;');
}

function attrs(text) {
  var out = {}, re = /([^\s=\/]+)\s*=\s*("([^"]*)"|'([^']*)')/g, m;
  while ((m = re.exec(text))) out[m[1]] = decode(m[3] != null ? m[3] : m[4]);
  return out;
}

// Local name: 'x:row' -> 'row'. Office parts use prefixes inconsistently
// (Excel writes none, other producers write 'x:'), so match on this.
function local(name) {
  var i = name.indexOf(':');
  return i < 0 ? name : name.slice(i + 1);
}

function tags(xml, fn, from) {
  var i = from || 0, n = xml.length;
  while (i < n) {
    var lt = xml.indexOf('<', i);
    if (lt < 0) return;
    var c = xml.charCodeAt(lt + 1);
    if (c === 33) { // '!': comment, CDATA or doctype
      if (xml.startsWith('<!--', lt)) { i = xml.indexOf('-->', lt); i = i < 0 ? n : i + 3; continue; }
      if (xml.startsWith('<![CDATA[', lt)) { i = xml.indexOf(']]>', lt); i = i < 0 ? n : i + 3; continue; }
      i = xml.indexOf('>', lt); i = i < 0 ? n : i + 1; continue;
    }
    if (c === 63) { i = xml.indexOf('?>', lt); i = i < 0 ? n : i + 2; continue; } // '?'
    // Find the closing '>' outside quoted attribute values.
    var j = lt + 1, q = 0;
    while (j < n) {
      var ch = xml.charCodeAt(j);
      if (q) { if (ch === q) q = 0; }
      else if (ch === 34 || ch === 39) q = ch;
      else if (ch === 62) break;
      j++;
    }
    var close = c === 47, self = xml.charCodeAt(j - 1) === 47;
    var body = xml.slice(lt + (close ? 2 : 1), self ? j - 1 : j);
    var sp = body.search(/[\s]/), name = sp < 0 ? body : body.slice(0, sp);
    var tag = {
      name: name, local: local(name), start: lt, end: j + 1, close: close, self: self && !close,
      attrText: sp < 0 ? '' : body.slice(sp),
      attrs: function () { return attrs(this.attrText); }
    };
    if (fn(tag) === false) return;
    i = j + 1;
  }
}

// The matching close for an open tag (depth-counted by name).
function element(xml, open) {
  if (open.self) return { start: open.start, end: open.end, inner: [open.end, open.end] };
  var depth = 0, found = null;
  tags(xml, function (t) {
    if (t.name !== open.name || t.self) return;
    if (!t.close) { depth++; return; }
    if (depth === 0) { found = { start: open.start, end: t.end, inner: [open.end, t.start] }; return false; }
    depth--;
  }, open.end);
  return found;
}

// Text inside an element, entities decoded, nested tags dropped.
function text(xml, el) {
  var s = xml.slice(el.inner[0], el.inner[1]);
  return decode(s.replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, function (m, c) { return encode(c); })
                 .replace(/<[^>]*>/g, ''));
}

module.exports = { tags: tags, element: element, text: text, attrs: attrs,
                   local: local, decode: decode, encode: encode, encodeAttr: encodeAttr };
