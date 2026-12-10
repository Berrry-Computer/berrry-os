const m = new Map();
m.set("a", 1); m.set("b", 2);
const st = new Set([1, 2, 2, 3]);
console.log(m.get("b") + st.size);
