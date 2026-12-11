// Registered and created symbols held as key constants, Set / Map literals built from constant data,
// and module-level boolean / small-integer bindings (statics stored as JS values, not double bits).
const MEMO = Symbol.for("demo.memo_sentinel");
const EARLY = Symbol.for("demo.early_return");
const kState = Symbol("kState");
let ready = false;
let mode = 0;
const COLORS = new Set(["red", "green", "blue"]);
const NUMS = new Set([1, 2, 3, 5, 8]);
const SIZES = new Map([["s", 1], ["m", 2], ["l", 3]]);

function cache(n) {
  const c = [EARLY];
  for (let i = 1; i < n; i++) c.push(MEMO);
  return c;
}


function main() {
  const c = cache(3);
  console.log(c[0] === Symbol.for("demo.early_return"), c[1] === MEMO, c[2] === Symbol.for("demo.memo_sentinel"));
  console.log(String(MEMO), String(kState), typeof kState);
  console.log(ready, mode);
  ready = true; mode = 3;
  console.log(ready, mode, typeof ready);
  console.log(COLORS.has("green"), COLORS.has("pink"), COLORS.size, [...COLORS].join(","));
  console.log(NUMS.has(5), NUMS.has(4), [...NUMS].reduce((a, b) => a + b, 0));
  console.log(SIZES.get("m"), SIZES.size, [...SIZES.keys()].join(""));
}
main();
class Tagged { get [Symbol.toStringTag]() { return "Tagged"; } *[Symbol.iterator]() { yield 1; yield 2; } }
console.log(new Tagged()[Symbol.toStringTag], [...new Tagged()].length);
