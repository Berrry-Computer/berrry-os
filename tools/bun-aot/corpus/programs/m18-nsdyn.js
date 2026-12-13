// import() namespaces read by a computed name: the namespace object itself (export rows: closures, live
// local bindings, a function declaration, a class) rather than the module's statics
const pick = (s) => s.split(",");
async function main() {
  const m = await import("./m18-nslib.mjs");
  const names = Object.keys(m);
  console.log(names.join(" "));
  for (const k of pick("greet,twice,count,Box,label")) {
    const v = m[k];
    console.log(k, typeof v, typeof v === "function" && k !== "Box" ? v(3) : typeof v === "function" ? new v(4).get() : v);
  }
  m.bump(); m.bump();
  console.log("count after bump", m[pick("count")[0]]);
  console.log(String(m[Symbol.toStringTag]), Object.getPrototypeOf(m) === null);
}
await main();
