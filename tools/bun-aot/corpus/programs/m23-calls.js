// A call with many arguments to a function value, and re.test of a RegExp held in a variable (not a literal
// at the call).
function sum() { let s = 0; for (let i = 0; i < arguments.length; i++) s += arguments[i]; return s + ":" + arguments.length; }
const fv = [sum, Math.max];
for (let k = 0; k < fv.length; k++) console.log(fv[k](1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16, 17, 18, 19, 20, 21, 22, 23, 24, 25, 26, 27, 28, 29, 30,
  31, 32, 33, 34, 35, 36, 37, 38, 39, 40, 41, 42, 43, 44, 45, 46, 47, 48, 49, 50, 51, 52, 53, 54, 55, 56, 57, 58, 59, 60,
  61, 62, 63, 64, 65, 66, 67, 68, 69, 70, 71, 72, 73, 74, 75, 76, 77, 78, 79));
const pats = [/^\d+$/, new RegExp("^[a-z]+-[a-z]+$", "i")];
function check(re, s) { return re.test(s) ? "yes" : "no"; }
const ins = ["123", "Foo-Bar", "12a"];
for (let i = 0; i < ins.length; i++) console.log(ins[i], check(pats[0], ins[i]), check(pats[1], ins[i]));
