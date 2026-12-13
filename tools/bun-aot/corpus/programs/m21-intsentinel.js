// integer fields that also hold undefined / null: a 32-bit slot (0x80000002 / 0x80000003) and a whole-word slot
// (0x4000 / 0x4001 << 48), stored and read back
function reset3(o) { o.x = undefined; o.y = null; o.z = undefined; return o; }
function reset4(o) { o.x = undefined; o.y = null; o.z = true; o.w = false; return o; }
const a = reset3({ x: 1, y: 2, z: 3 }), b = reset4({ x: 1, y: 2, z: 3, w: 4 });
console.log(JSON.stringify(a), String(a.x), String(a.y), JSON.stringify(b), String(b.x), String(b.y));
const c = { x: 1, y: 2, z: 3 }; c.x = 41;
console.log(c.x + 1, a.x === undefined, b.y === null);
