// a namespace import of a Node builtin, called as ns.f(..): the namespace is made once (kept in a static) and
// passed as this
import * as fs from "node:fs";
import * as path from "node:path";

function probe(p) {
  const base = path.basename(p);
  if (!fs.existsSync(p)) return base + ":missing";
  const st = fs.statSync(p);
  return base + ":" + (st.isDirectory() ? "dir" : "file");
}
const names = ["/tmp", "/no/such/place-22", "/bin/sh"];
for (const n of names) console.log(probe(n));
console.log(typeof fs.readFileSync, typeof path.extname, path.extname("a/b.txt"));
