// speed: int32 / double arithmetic loop (no stubs inside the loop)
let s = 0;
for (let i = 0; i < 20000; i++) s += ((i * 7) ^ (i >> 3)) % 1000 - (i & 15);
console.log(s);
