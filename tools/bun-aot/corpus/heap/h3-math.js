// arithmetic on boxed values of unknown type (int or double; JSON.parse hides them)
function add(a, b) { return a + b; }
function mul(a, b) { return a * b; }
function mix(a, b) { return (a - b) * 2 + a / 4; }
function cmp(a, b) { return a < b ? -1 : a > b ? 1 : 0; }
function inc(a) { return a + 1; }
const ps = JSON.parse("[1, 2, 2147483647, 1, 1.5, 2.25, -3, 0.5, 1e300, 1e300, -2147483648, -1]");
for (let i = 0; i < ps.length; i += 2) {
  const a = ps[i], b = ps[i + 1];
  console.log(add(a, b), mul(a, b), mix(a, b), cmp(a, b), inc(a));
}
