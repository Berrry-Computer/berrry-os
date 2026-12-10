// raise.mjs round 6: a call in tail position whose callee is a value (`return g(a, b)`) jumps into the
// call stub after the frame is torn down (`b CallValueCell`); the stub returns to our caller.
// The functions recurse so that the compiler keeps them out of line.
function apply2(g, a, b, n) { if (n > 0) return apply2(g, a + 1, b, n - 1); return g(a, b); }
function twice(g, a, n) { if (n > 0) return twice(g, g(a), n - 1); return g(a); }
function walk(list, i, acc) {
  if (i >= list.length) return acc;
  return walk(list, i + 1, apply2(list[i], acc, i, i));
}
const D = JSON.parse('[1,2,3]');
const fns = [(a, i) => a + i * D[0], (a, i) => a * (i + D[1]), (a, i) => a - D[2] + i];
console.log(walk(fns, 0, 10), twice((x) => x * 3, 7, 2), apply2(Math.max, 4, 9, 3));
