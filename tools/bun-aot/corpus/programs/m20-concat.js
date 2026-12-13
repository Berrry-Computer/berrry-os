// template literals around an int32 (string + int + string, constant + int + string, string + int + constant)
// and a double parameter turned to a string; inputs from the argument count so nothing folds
const K = process.argv.length;
function three(a, n, b) { return `${a}${n | 0}${b}`; }
function lead(n, b) { return `id-${n | 0}${b}`; }
function tail(a, n) { return `${a}${n | 0}.x`; }
function num(x) { return `v=${x * 0.5}`; }
const fs = [three, lead, tail, num];
const parts = [];
for (let i = 0; i < 4; i++) parts.push(fs[(i + K) % 1](String.fromCharCode(97 + i), i * 7 - K, "b"), fs[1 + (K & 0)](i - K, "!"), fs[2](String(K), -i));
console.log(parts.join(" "));
console.log(fs[3](K + 1), fs[3](K - 0.5), fs[3](-2.5 * K), fs[3](1e21 * K));
