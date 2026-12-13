// BigInt literals (small, negative, past 2^64, zero) stored to module statics and used in BigInt math
const SMALL = 24n;
const ZERO = 0n;
const NEG = -7n;
const WIDE = 18446744073709551617n;
const HUGE = 0x1234567890abcdef1234567890abcdefn;
function mix(a, b) { return a * b + SMALL - NEG; }
function fact(n) { let r = 1n; for (let i = 2n; i <= n; i++) r *= i; return r; }
const parts = [SMALL, ZERO, NEG, WIDE, HUGE, mix(3n, 5n), fact(25n), WIDE % 1000n, HUGE >> 64n, -WIDE];
console.log(parts.map((x) => x.toString()).join(" "));
console.log(typeof SMALL, SMALL === 24n, ZERO < 1n, BigInt.asUintN(32, NEG).toString(16));
// loops whose BigInt compares leave the one-digit fast path: past 2^64 and below zero
function sumRange(lo, hi) { let acc = 0n; for (let x = lo; x <= hi; x++) acc += x; return acc; }
function countDown(n) { let k = 0; while (n > -3n) { n--; k++; } return k; }
console.log(sumRange(WIDE - 3n, WIDE + 1n).toString(), sumRange(-4n, 2n).toString(), countDown(5n), countDown(1n));
