// for...of over a module-level Map / Set the compiler knows the class of (an inlined iterator), with a
// string built in the loop; keys(), values(), entries(), forEach; deletes and adds during the loop
const M = new Map([["a", "1"], ["b", "2"], ["c", "3"]]);
const S = new Set(["x", "y", "z"]);
function lookup(key) { let s = ""; for (const [k, v] of M) if (k === key) s += v; return s; }
function joinAll() { let s = ""; for (const [k, v] of M) s += k + "=" + v + ";"; return s; }
function keysOf() { const r = []; for (const k of M.keys()) r.push(k); return r.join(","); }
function valuesOf() { let n = 0; for (const v of M.values()) n += +v; return n; }
function setJoin() { let s = ""; for (const x of S) s += x; return s; }
function eachMap() { const r = []; M.forEach((v, k) => r.push(k + v)); return r.join(" "); }
function eachSet() { let n = 0; S.forEach((x) => { n += x.charCodeAt(0); }); return n; }
function mutate() { const r = []; for (const [k] of M) { r.push(k); if (k === "a") { M.delete("b"); M.set("d", "4"); } } return r.join(""); }
function setMutate() { const r = []; for (const x of S) { r.push(x); if (x === "x") { S.delete("y"); S.add("w"); } } return r.join(""); }
console.log(lookup("b"), lookup("q") === "", joinAll());
console.log(keysOf(), valuesOf(), setJoin(), eachMap(), eachSet());
console.log(mutate(), [...M.keys()].join(""), setMutate(), [...S].join(""));
for (let i = 0; i < 3; i++) M.set("k" + i, String(i));
console.log(joinAll(), lookup("k2"), M.size);
