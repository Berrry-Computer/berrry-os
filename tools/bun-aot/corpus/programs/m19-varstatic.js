// module-scope `var` bindings with no initializer are undefined before their first store (the runtime fills
// the statics from a table; no code stores them), next to a let, a regex literal's cache and a counter
var hook;
let la = 1;
var count;
const re = /\d+/g;
var vc;
let other = null;
function setHook(f) { hook = f; }
function current() { const s = hook?.(); return s?.session ?? other ?? "none"; }
console.log(current(), typeof count, count === undefined, vc === undefined, la, "a1b22".replace(re, "#"));
const pick = [() => ({ session: "s" + process.argv.length }), (x) => x, 5];
setHook(pick[process.argv.length > 99 ? 1 : 0]);
console.log(current());
count = (count ?? 0) + 1; vc = 3; la = 2;
console.log("count", count, vc, la, typeof later);
function later() { return 1; }
