// a list joined as "a, b and c": slice(0, -1) on a run-time array
function list(xs) {
  if (xs.length === 0) return "";
  if (xs.length === 1) return "" + xs[0];
  return xs.slice(0, -1).join(", ") + " and " + xs[xs.length - 1];
}
const xs = JSON.parse('[["a"],["a","b"],["a","b","c"],[]]');
console.log(xs.map(list).join(" | "));
