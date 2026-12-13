// Object.getPrototypeOf on objects of known and unknown layout, Object.create of the result, and an object copy
// that keeps the prototype (the compiler reads the prototype from the cell's Structure).
var protoA = { kind: "A", hi: function () { return "A" + this.a; } };
function cloneKeep(o) { const c = Object.create(Object.getPrototypeOf(o)); return Object.assign(c, o); }
function protoName(o) { const p = Object.getPrototypeOf(o); return p === null ? "null" : p === Object.prototype ? "Object" : p === Array.prototype ? "Array" : p.kind || "?"; }
var a = Object.create(protoA); a.a = 1;
var xs = [a, { x: 1 }, Object.create(null), [1, 2], { y: 2, z: 3 }];
for (var i = 0; i < xs.length; i++) console.log(protoName(xs[i]));
var c = cloneKeep(a);
console.log(c.hi(), Object.getPrototypeOf(c) === protoA, Object.keys(c).join(","));
var d = cloneKeep({ k: 3, j: 4 });
console.log(JSON.stringify(d), Object.getPrototypeOf(d) === Object.prototype);
var e = Object.setPrototypeOf({ z: 1 }, protoA);
console.log(protoName(e), cloneKeep(e).z, protoName(cloneKeep(e)));
