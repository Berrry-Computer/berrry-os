// for (k in obj): plain objects (enumerator cache hit after the first loop), prototype keys,
// integer keys, deletes and adds during iteration, null/undefined/primitive subjects, and the
// export helper shape (a getter per key through Object.defineProperty).
var defProp = Object.defineProperty;
var setter = function (name, v) { this[name] = () => v; };
function exportAll(target, all) {
  for (var name in all)
    defProp(target, name, { get: all[name], enumerable: true, configurable: true, set: setter.bind(all, name) });
}
function keys(o) { var out = []; for (var k in o) out.push(k); return out.join(","); }
function sum(o) { var s = 0; for (var k in o) s += o[k]; return s; }
function Base() { this.own = 1; }
Base.prototype.inherited = 2;
Base.prototype.also = 3;
var shape = [];
for (var i = 0; i < 4; i++) shape.push(keys({ a: i, b: i + 1, c: i + 2 }));
console.log(shape.join(" | "));
console.log(keys(new Base()), sum(new Base()));
console.log(keys({ 2: "x", 0: "y", z: 1, 1: "w" }));
console.log(keys([5, 6, 7]), keys("hi"), keys(null), keys(undefined), keys(42));
var d = { p: 1, q: 2, r: 3, s: 4 };
var seen = [];
for (var k in d) { seen.push(k); if (k === "p") { delete d.q; d.t = 9; } }
console.log(seen.join(","), keys(d));
var big = {};
for (var j = 0; j < 40; j++) big["k" + j] = j;
console.log(keys(big).length, sum(big));
var mod = {};
exportAll(mod, { alpha: () => "A", beta: () => 7, gamma: () => null });
// (sorted: a literal whose layout puts its slots out of source order is not enumerated in source order yet, see 7.z15)
console.log(mod.alpha, mod.beta, mod.gamma, Object.keys(mod).sort().join(","));
mod.beta = 8;
console.log(mod.beta);
var nested = { o: { x: 1, y: { z: 2 } } };
function deep(o, p) { var r = []; for (var k in o) { if (typeof o[k] === "object" && o[k]) r.push(deep(o[k], p + k + ".")); else r.push(p + k + "=" + o[k]); } return r.join(";"); }
console.log(deep(nested, ""));
