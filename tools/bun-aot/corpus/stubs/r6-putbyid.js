// raise.mjs round 6: stores by identifier (`PutById[AtSite][.Strict|.Define]`: x0 = object,
// x1 = value, x9 = identifier number), on objects of several shapes
function tag(o, v, n) { if (n > 0) return tag(o, v + 1, n - 1); o.tagged = v; o.label = "t" + v; return o; }
function build(list, i) {
  if (i >= list.length) return "";
  const o = tag(list[i], i, 1);
  return o.label + ":" + o.tagged + " " + build(list, i + 1);
}
const L = JSON.parse('[{"a":1},{"b":2,"c":3},{},{"d":4,"e":5,"f":6}]');
console.log(build(L, 0));
