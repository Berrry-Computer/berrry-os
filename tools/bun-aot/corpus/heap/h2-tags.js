// tag tests on values of unknown type (JSON.parse hides the types from the compiler)
function kind(v) {
  if (v === undefined) return "undef";
  if (v === null) return "null";
  if (typeof v === "number") return Number.isInteger(v) ? "int" : "dbl";
  if (typeof v === "string") return v.length ? "str" : "str0";
  if (typeof v === "boolean") return v ? "T" : "F";
  if (Array.isArray(v)) return "arr";
  return "obj";
}
function orDefault(v, d) { return v ?? d; }
const vals = JSON.parse('[null, 3, 2.5, -0, "hey", "", true, false, [1, 2], {"a": 1}, 0]');
for (let i = 0; i < vals.length; i++) console.log(i, kind(vals[i]));
console.log(kind(vals[99]));
console.log(orDefault(vals[0], "d0"), orDefault(vals[1], "d1"), orDefault(vals[10], "d10"), orDefault(vals[42], "d42"));
