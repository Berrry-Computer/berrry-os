// runtime-library ops on arrays (round 28): unshift, indexOf / includes, at, copyWithin, join / reverse,
// typed-array subarray, propertyIsEnumerable / isPrototypeOf
function show(label, v) { console.log(label + " " + JSON.stringify(v)); }
function make(n) { const a = []; let x = 3; for (let i = 0; i < n; i++) { a.push(x); x = x + 2; if (x > 4) x = x - 5; } return a; }
for (const n of [0, 1, 4, 9]) {
  { const a = make(n); a.unshift(-1); a.unshift(-2, -3); show("unshift", a); }
  { const a = make(n); show("search", [a.indexOf(4), a.includes(3), a.indexOf(1, 2), a.lastIndexOf(0)]); }
  { const a = make(n); show("at", [a.at(0), a.at(-1), a.slice(1, -1)]); }
  { const c = make(n); c.copyWithin(0, 2); show("copy", c); }
  { const a = make(n); show("join", [a.join("-"), String(a), a.reverse()]); }
  { const t = new Uint8Array(make(n)); show("typed", [Array.from(t), Array.from(t.subarray(1, 3)), t.length]); }
  { const a = make(n); show("pe", [Object.prototype.propertyIsEnumerable.call(a, "length"), Object.prototype.isPrototypeOf.call(Array.prototype, a), 0 in a]); }
}
