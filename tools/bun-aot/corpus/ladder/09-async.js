async function twice(x) { const y = await Promise.resolve(x); return y * 2; }
async function main() { const a = await twice(4); console.log(a + 1); }
main();
