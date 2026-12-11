// global bindings: names the program does not declare (GetGlobalBinding: the host's globals,
// a property put on globalThis, typeof of a missing name)
globalThis.counter = 5;
function bump(n) { counter = counter + n; return counter; }
function kinds() { return [typeof setTimeout, typeof notDefinedAnywhere, typeof queueMicrotask].join(","); }
function size(o) { return JSON.stringify(o).length + parseInt("12", 10) + Math.max(1, 2); }
console.log(bump(2), bump(3), kinds(), size({ a: [1, 2] }), isNaN(parseFloat("x")));
