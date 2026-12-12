// import() of modules compiled into the image: the namespace is awaited, then its exports used by name
async function main(arg) {
  if (arg === "--lib") {
    const m = await import("./m6-lib.mjs");
    console.log(m.greet(m.name));
    return;
  }
  const q = await import("./m6-lib2.mjs");
  console.log(q.v, await q.more());
}
console.log("start");
await main("x");
await main("--lib");
console.log("end");
