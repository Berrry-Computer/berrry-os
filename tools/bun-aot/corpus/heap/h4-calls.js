// tail calls and indirect calls through function values
function twice(f, x) { return f(f(x)); }
function apply(f, a, b) { return f(a, b); }
function pick(n) { return n > 0 ? pos(n) : neg(n); }
function pos(n) { return "pos" + n; }
function neg(n) { return "neg" + n; }
function each(xs, cb) { for (let i = 0; i < xs.length; i++) cb(xs[i], i); }
const sq = (x) => x * x;
console.log(twice(sq, 3), apply(Math.max, 4, 9), apply((a, b) => a + "-" + b, "p", "q"));
console.log(pick(2), pick(-1));
each(["a", "b"], (x, i) => console.log(i, x));
const o = { m(k) { return this.v + k; }, v: 10 };
const g = o.m;
console.log(o.m(1), g.call({ v: 5 }, 2));
