// object literals with getters and setters next to plain fields
function makeBox(start) {
  let v = start, writes = 0;
  return {
    label: "box",
    get value() { return v; },
    set value(n) { v = n; writes++; },
    get writes() { return writes; },
    get doubled() { return v * 2; },
  };
}
const a = makeBox(3), b = makeBox(10);
a.value = 7; a.value += 1; b.value = b.doubled;
const d = Object.getOwnPropertyDescriptor(a, "doubled");
console.log(a.label, a.value, a.writes, a.doubled, b.value, b.writes, typeof d.get, d.set === undefined, Object.keys(a).join(","));
