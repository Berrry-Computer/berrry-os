// a typed array made over a buffer (`new Int32Array(new SharedArrayBuffer(n))`), handed to builtins
const view = new Int32Array(new SharedArrayBuffer(16));
Atomics.store(view, 1, 7); Atomics.add(view, 1, 5);
console.log(view.length, Atomics.load(view, 1), Array.from(view).join(","), new Int16Array([1, 2, 70000]).join(","));
