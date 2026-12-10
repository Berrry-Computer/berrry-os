// straight-line async arithmetic: awaited values feed operators
async function add(a, b) { return a + b; }
async function main() {
  const x = await add(2, 3);
  const y = await add(x, 10);
  console.log(x * y);
}
main();
