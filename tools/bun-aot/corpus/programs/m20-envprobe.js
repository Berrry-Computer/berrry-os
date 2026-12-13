// Number() of a maybe-missing field (NumberOfAnyValue: an int passes through, undefined is NaN, true is 1)
function num(o) { const n = Number(o.lvl ?? 0); return n > 2 ? 3 : n; }
const objs = JSON.parse('[{}, {"CI": 1}, {"TF": 0, "CI": 1, "lvl": "2"}, {"lvl": 9, "k": 1}, {"lvl": true}, {"lvl": 1.5}]');
let t = 0;
for (let i = 0; i < objs.length; i++) t = t * 4 + num(objs[i]);
console.log(t);
