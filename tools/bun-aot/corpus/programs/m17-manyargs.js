// Calls with many arguments (the caller passes them in a stack-allocated vector).
function f9(a, b, c, d, e, f, g, h, i) { return [a, b, c, d, e, f, g, h, i].join("-"); }
function f12(a, b, c, d, e, f, g, h, i, j, k, l) { return a + b * 2 + c * 3 + d - e + f + g + h + i + j + k + l; }
function variadic() { var s = 0; for (var i = 0; i < arguments.length; i++) s += arguments[i]; return s + ":" + arguments.length; }
class P { constructor(a, b, c, d, e, f, g, h) { this.v = [a, b, c, d, e, f, g, h]; } m(a, b, c, d, e, f, g, h, i, j) { return this.v.length + a + j; } }
var objs = [{ n: 1 }, { n: 2 }];
console.log(f9(1, "two", 3.5, null, undefined, true, objs[0].n, -8, 9));
console.log(f12(1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12));
console.log(variadic(1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16));
var p = new P(1, 2, 3, 4, 5, 6, 7, 8);
console.log(p.v.join(""), p.m(10, 0, 0, 0, 0, 0, 0, 0, 0, 20));
console.log(Math.max(3, 9, 1, 7, 2, 8, 4, 6, 5, 0), String.fromCharCode(72, 101, 108, 108, 111, 44, 32, 98, 117, 110));
var fns = [f9, variadic];
for (var q = 0; q < 2; q++) console.log(fns[q]("a", "b", "c", "d", "e", "f", "g", "h", "i", "j"));
console.log([1, 2].concat(3, 4, 5, 6, 7, 8, 9, 10).length, Reflect.apply(f12, null, [1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1]));
