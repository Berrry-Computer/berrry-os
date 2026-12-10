// stub rules round 5: string-literal compares (ValueEqualsLiteralOfLength, ValueEqualsCharacters,
// StringEquals*), GetByValKeepingRegisters, CallMethodByIdLending.
// Callbacks over parsed data keep the compares in real functions with unknown operands.
function kind(v) {
  if (v === "a") return "one-char";
  if (v === "ab") return "two";
  if (v === "abcd") return "four";
  if (v === "hello world, this is long") return "long";
  return "other";
}
function pick(o) {
  const k = o.k;
  return k === "x" ? 1 : k === "yy" ? 2 : 0;
}
function word(s) {   // s is known to be a string here: StringEqualsLiteralOfLength / StringEqualsCharacters
  if (typeof s !== "string") return "-";
  return s === "ab" ? "AB" : s === "abcd" ? "ABCD" : s === "hello world, this is long" ? "LONG" : s;
}
const D = JSON.parse('{"vals":["a","ab","abcd","b","hello world, this is long",null,7,{},"abcde"],' +
  '"objs":[{"k":"x"},{"k":"yy"},{"k":"zz"},{"k":3}]}');
console.log(D.vals.map(kind).join(" "));   // kind runs as a callback: out of line, its compares call the stubs
console.log(D.objs.map(pick).join(" "));
console.log(D.vals.map(word).join(" "));
