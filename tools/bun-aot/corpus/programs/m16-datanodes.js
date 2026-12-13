// constant objects and arrays built from ProgramTables data nodes: layouts with optional fields (kind 4),
// extra properties (kind 2 + 3), ordinary objects (kind 5), nested arrays, doubles, -0
const KINDS = Object.freeze({ low: 1, medium: 2, high: 3 });
const TABLE = [{ id: 1, name: "a", on: true, tags: ["x", "y"] }, { id: 2, name: "b", on: false, tags: [] }, { id: 3, name: "c", on: true, extra: { deep: [1, 2, { z: "q" }] } }];
const CFG = { mode: "fast", limits: { max: 10, min: -1 }, list: [1.5, 2.5], flag: null, big: 12n, nested: { a: { b: { c: "d" } } } };
const ODD = { "a-b": 1, "with space": "v", 3: "three", valueOf: "x" };
class P { constructor() { this.a = null; this.b = undefined; this.c = { k: 1 }; } }
const p = new P();
console.log(JSON.stringify(KINDS), JSON.stringify(TABLE), JSON.stringify(CFG, (k, v) => typeof v === "bigint" ? String(v) : v), JSON.stringify(ODD), JSON.stringify(p));
console.log(TABLE.length, TABLE[0].tags.join("+"), TABLE[1].tags.length, TABLE[2].extra.deep.length);
console.log(CFG.limits.max + CFG.limits.min, CFG.nested.a.b.c);
const BIG = {k0: 0, k1: 1, k2: 2, k3: 3, k4: 4, k5: 5, k6: 6, k7: 7, k8: 8, k9: 9, k10: 10, k11: 11, k12: 12, k13: 13, k14: 14, k15: 15, k16: 16, k17: 17, k18: 18, k19: 19, k20: 20, k21: 21, k22: 22, k23: 23, k24: 24, k25: 25, k26: 26, k27: 27, k28: 28, k29: 29, k30: 30, k31: 31, k32: 32, k33: 33, k34: 34, k35: 35, k36: 36, k37: 37, k38: 38, k39: 39, k40: 40, k41: 41, k42: 42, k43: 43, k44: 44, k45: 45, k46: 46, k47: 47, k48: 48, k49: 49, k50: 50, k51: 51, k52: 52, k53: 53, k54: 54, k55: 55, k56: 56, k57: 57, k58: 58, k59: 59, k60: 60, k61: 61, k62: 62, k63: 63, k64: 64, k65: 65, k66: 66, k67: 67, k68: 68, k69: 69, k70: 70, k71: 71, k72: 72, k73: 73, k74: 74, k75: 75, k76: 76, k77: 77, k78: 78, k79: 79};
const NUMS = { 1: "a", 2: "b", 10: "c" };
const ARRS = [[1, 2], [3.5, -0], ["s", null, undefined, true]];
const DUP = [{ a: 1, b: 2 }, { b: 3, a: 4 }, { a: 5 }, { a: 6, b: 7, c: 8 }];
console.log(Object.keys(BIG).length, BIG.k79, JSON.stringify(NUMS), JSON.stringify(ARRS), Object.is(ARRS[1][1], -0), ARRS[2].length, JSON.stringify(DUP));
console.log(Object.keys(BIG).slice(0, 12).join(","), Object.keys(TABLE[2]).join(","), Object.keys(CFG).join(","));
function halves(a) { return [a / 2, a / 4, 0.5]; }
const W = { w: 1.25, list: [0.5, 1.5], n: { x: 2.5 } };
console.log(halves(3).join(","), halves(7)[1], W.list[1] + W.n.x, JSON.stringify(W));
