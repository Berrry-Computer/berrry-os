// Object.defineProperty with descriptor literals of every field combination (the compiler passes them as a flags word)
const o = {};
function g() { return 1; } function s(v) {}
Object.defineProperty(o, "a", { value: 1 });
Object.defineProperty(o, "b", { value: 2, writable: true });
Object.defineProperty(o, "c", { value: 3, writable: false });
Object.defineProperty(o, "d", { value: 4, configurable: true });
Object.defineProperty(o, "e", { value: 5, configurable: false });
Object.defineProperty(o, "f", { value: 6, enumerable: true });
Object.defineProperty(o, "h", { get: g });
Object.defineProperty(o, "i", { set: s });
Object.defineProperty(o, "j", { get: g, set: s, configurable: true });
Object.defineProperty(o, "k", {});
console.log(JSON.stringify(Object.getOwnPropertyDescriptors(o)));
