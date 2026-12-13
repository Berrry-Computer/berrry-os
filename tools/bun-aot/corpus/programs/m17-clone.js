// a descriptor-preserving clone: Object.entries of getOwnPropertyDescriptors, `in`, a computed key, an object
// spread, Object.setPrototypeOf, and a WeakMap set (its inlined get / has hash the key's address: not raised yet)
const seen = new WeakMap();
function clone(src) {
  const out = {};
  const descs = Object.getOwnPropertyDescriptors(src);
  for (const [k, d] of Object.entries(descs)) {
    if (k in out) continue;
    Object.defineProperty(out, k, { ...d, enumerable: d.enumerable });
  }
  Object.setPrototypeOf(out, Object.getPrototypeOf(src));
  seen.set(out, src);
  return out;
}
function keyed(obj, key, v) { return { ...obj, [key]: v }; }
const base = { greet() { return "hi " + this.name; } };
const a = Object.create(base);
a.name = "ann";
Object.defineProperty(a, "hidden", { value: 42, enumerable: false });
Object.defineProperty(a, "upper", { get() { return this.name.toUpperCase(); }, enumerable: true });
const b = clone(a);
console.log(b.greet(), b.upper, b.hidden, Object.keys(b).join(","));
console.log(Object.getPrototypeOf(b) === base, "hidden" in b, "nope" in b);
const sym = Symbol("s");
const c = keyed({ x: 1 }, sym, 2), d = keyed(c, 7, "seven"), e = keyed(d, { toString() { return "obj"; } }, 3);
console.log(c[sym], d[7], d["7"], e.obj, Object.keys(e).join(","));
const arr = clone([1, 2, 3]);
console.log(Array.isArray(arr), arr.length, arr[2], Object.keys(arr).join(","));
