// booleans boxed from compare results (cset + orr #6) and kept as values
function big(x) { return x > 10; }
function inRange(x, lo, hi) { return x >= lo && x <= hi; }
const xs = JSON.parse("[3, 12, 10, 40]");
console.log(big(xs[0]), big(xs[1]), inRange(xs[2], xs[0], xs[1]), inRange(xs[3], xs[0], xs[1]));
