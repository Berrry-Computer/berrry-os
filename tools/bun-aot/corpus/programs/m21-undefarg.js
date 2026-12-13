// a class constructed with no argument, an optional parent, null and booleans passed directly: the callee
// tests its parameter as a value (`parent ? new Map(parent) : new Map()`, `x === undefined`, `x === null`)
class Context {
  constructor(parent) { this.map = parent ? new Map(parent) : new Map(); }
  set(k, v) { const c = new Context(this.map); c.map.set(k, v); return c; }
  get(k) { return this.map.get(k); }
}
function kind(x) { return x === undefined ? "undef" : x === null ? "null" : x === true ? "true" : x === false ? "false" : typeof x; }
function pair(a, b) { return kind(a) + "/" + kind(b); }
const root = new Context();
const c1 = root.set("a", 1).set("b", 2);
console.log(String(root.get("a")), c1.get("a"), c1.get("b"), c1.set("c", 3).get("c"));
console.log(pair(), pair(undefined, null), pair(true, false), pair(null, 3), pair(false, "s"));
