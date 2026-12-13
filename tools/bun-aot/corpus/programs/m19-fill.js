// Array(n).fill(v): an inlined fill of a fresh array (value, double, int and object fills; a non-int length)
function filled(n, v) { return Array(n).fill(v); }
function grid(w, h) { const rows = []; for (let y = 0; y < h; y++) rows.push(new Array(w).fill(0)); return rows; }
const a = filled(5, "x"), b = filled(3, 1.5), c = filled(10, 7), d = filled(2, { k: 1 }), e = filled(0, 1);
console.log(a.join(""), b.join(","), c.reduce((s, x) => s + x, 0), d[1].k, e.length, d[0] === d[1]);
console.log(grid(3, 2).map((r) => r.join("")).join("|"), filled(19, null).length);
try { filled(-1, 0); } catch (err) { console.log(err.name); }
console.log(filled(2.0, "y").join("-"));
