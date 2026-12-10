// indirect calls through function values the compiler cannot see, and calls in tail position
function sq(x) { return x * x; }
function neg(x) { return -x; }
function half(x) { return x / 2; }
const table = [sq, neg, half];
function applyAt(i, x) { return table[i](x); }
function compose(f, g) { return function (x) { return f(g(x)); }; }
function walk(n, acc) { if (n <= 0) return acc; return walk(n - 1, acc + n); }
function pick(n) { return n > 0 ? pos(n) : other(n); }
function pos(n) { return n * 10; }
function other(n) { return n - 10; }
const ix = JSON.parse("[0, 1, 2, 0, 2]");
for (let k = 0; k < ix.length; k++) console.log(applyAt(ix[k], k + 3));
const h = compose(table[ix[1]], table[ix[0]]);
console.log(h(4), h(7));
console.log(walk(ix.length * 20, 0), pick(ix[2]), pick(ix[1] - 5));
