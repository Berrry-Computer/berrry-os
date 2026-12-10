// stub rules round 5: UnaryOperation (Negate, Increment, Decrement, BitNot, ToNumeric, AddToEmptyString,
// ToString). Operands come from parsed data, so their types are unknown and the generic stubs run.
function neg(v) { return -v; }
function inc(v) { let x = v; x++; return x; }
function dec(v) { let x = v; x--; return x; }
function bnot(v) { return ~v; }
function plus(v) { return +v; }
function empty(v) { return "" + v; }
function tmpl(v) { return `${v}`; }
const D = JSON.parse('[3, -2.5, "7", "x", true, null, 1e10, 0]');
console.log("neg", D.map(neg).join(" "));
console.log("inc", D.map(inc).join(" "));
console.log("dec", D.map(dec).join(" "));
console.log("bnot", D.map(bnot).join(" "));
console.log("plus", D.map(plus).join(" "));
console.log("empty", D.map(empty).join(" "));
console.log("tmpl", D.map(tmpl).join(" "));
// ValueIsTruthy(xN): truthiness of an unknown value
function truth(v) { return v ? "y" : "n"; }
function both(o) { return o.a && o.b ? "both" : o.a || o.b ? "one" : "none"; }
function pick3(o) {   // truth of values held in other registers
  const a = o.a, b = o.b, c = o.c;
  return (a ? "a" : "-") + (b ? "b" : "-") + (c ? "c" : "-") + (a || b || c ? "!" : "?");
}
console.log("truth", D.map(truth).join(" "), JSON.parse('[{"a":1,"b":0,"c":"x"},{"b":[]},{}]').map(pick3).join(" "));
function brs(o) {   // branch on the truth of values held in other registers: ValueIsTruthy(xN)
  const a = o.a, b = o.b, c = o.c;
  let s = "<";
  if (a) s += "a";
  if (b) s += "b";
  if (c) s += "c";
  return s + ">";
}
console.log("brs", JSON.parse('[{"a":1,"b":0,"c":"x"},{"b":[]},{}]').map(brs).join(" "));
console.log("both", JSON.parse('[{"a":1,"b":"x"},{"a":0,"b":[]},{"a":"","b":null},{}]').map(both).join(" "));
