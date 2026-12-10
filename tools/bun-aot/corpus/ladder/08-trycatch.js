function f(x) { if (x > 1) throw new Error("big " + x); return x; }
let r;
try { r = f(1) + f(2); } catch (e) { r = e.message; }
console.log(r);
