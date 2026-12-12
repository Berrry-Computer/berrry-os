"use strict";
// `delete o.name` in module (strict) code: a plain property, an environment variable, a frozen object
const o = { a: 1, b: 2, c: 3 };
function drop(x) { const r = delete x.b; return r; }
console.log(drop(o), JSON.stringify(o));
process.env.M5_DELETE_VAR = "x";
const had = process.env.M5_DELETE_VAR;
delete process.env.M5_DELETE_VAR;
console.log(had, process.env.M5_DELETE_VAR === undefined);
const p = Object.freeze({ k: 1 });
try { (function () { return delete p.k; })(); console.log("deleted"); } catch (e) { console.log(e.name, p.k); }
