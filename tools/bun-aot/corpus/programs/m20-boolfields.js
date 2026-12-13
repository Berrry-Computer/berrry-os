// an object literal of boolean fields computed from data, read back (one-byte boolean slots)
const env = JSON.parse('{"A":"1","C":""}');
const flags = { a: env.A !== undefined, b: env.B !== undefined, c: !!env.C, d: false };
let n = 0;
for (const k of ["a", "b", "c", "d"]) if (flags[k]) n++;
console.log(flags.a, flags.b, flags.c, flags.d, n);
