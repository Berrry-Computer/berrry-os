// a switch over string cases (a hashed case table), a value that is not a string, a default, and a long case
function kind(v) {
  switch (v) {
    case "alpha": return 1;
    case "beta": return 2;
    case "gamma-delta-epsilon-zeta": return 3;
    case "x": return 4;
    case "": return 5;
    case "omega": return 6;
    default: return 0;
  }
}
const inputs = ["alpha", "beta", "gamma-delta-epsilon-zeta", "x", "", "omega", "alph", "betA", 7, null, undefined, "zeta", "gamma"];
let sum = 0;
for (const v of inputs) { const k = kind(v); sum = sum * 7 + k; console.log(String(v), k); }
const word = ["al", "pha"].join("");
console.log("built", kind(word), "sum", sum);
