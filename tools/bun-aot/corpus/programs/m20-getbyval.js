// a keyed read of two parameters as a function's first operation (the stub reads x0 and x1 at entry, so
// every caller passes both); recursive so it is not inlined
const table = { a: 1, b: "two", 3: [3], z: "zed" };
function pick(o, k) { const v = o[k]; if (v === undefined) return typeof k === "string" && k.length > 1 ? pick(o, k.slice(1)) : "none"; return v; }
function run(ks) { const out = []; for (const k of ks) out.push(String(pick(table, k))); return out.join(","); }
console.log(run(["a", "b", 3, "zz", "qa", "q"]), pick([5, 6, 7], 1));
