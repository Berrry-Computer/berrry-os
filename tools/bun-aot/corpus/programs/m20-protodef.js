// a class's prototype read in a module body right after the class is made (the per-class prototype cache,
// empty in raised code, filled by GetClassPrototype on the out-of-line path), passed to a builtin
class Point { sum() { return 7; } }
Object.defineProperty(Point.prototype, "tag", { value: "pt" });
const P = Point.prototype;
console.log(P.tag, P.sum(), Object.getPrototypeOf(P) === Object.prototype);
