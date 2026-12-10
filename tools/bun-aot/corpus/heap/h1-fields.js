// heap reads through objects whose shape the callee does not know
function area(r) { return r.w * r.h; }
function label(p) { return p.name + ":" + p.age; }
function total(items) { let s = 0; for (let i = 0; i < items.length; i++) s += items[i].price * items[i].qty; return s; }
function deep(o) { return o.a.b.c; }
function setX(o, v) { o.x = v; return o; }
const rs = [{ w: 3, h: 4 }, { h: 5, w: 6 }, { w: 1.5, h: 2, z: 0 }];
for (const r of rs) console.log(area(r));
console.log(label({ name: "ann", age: 31 }), label({ age: 7, name: "bo" }));
console.log(total([{ price: 2, qty: 3 }, { qty: 1, price: 10, sku: "x" }]));
console.log(deep({ a: { b: { c: "deep" } } }));
console.log(JSON.stringify(setX({ y: 1 }, 9)), JSON.stringify(setX({}, "s")));
