// async pipeline with try/catch: each stage awaits the previous one
async function parse(s) { const n = Number(s); if (Number.isNaN(n)) throw new Error("bad " + s); return n; }
async function double(n) { return n * 2; }
async function run(inputs) {
  let total = 0;
  for (const s of inputs) {
    try { total += await double(await parse(s)); }
    catch (e) { console.log("skip: " + e.message); }
  }
  return total;
}
run(["1", "x", "20"]).then((t) => console.log("total " + t));
