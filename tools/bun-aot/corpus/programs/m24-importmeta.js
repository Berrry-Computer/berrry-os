import { createRequire } from "node:module";

function fromModule() {
  const meta = import.meta;
  const load = meta.require ?? createRequire(meta.url);
  return load("node:path");
}

const first = fromModule();
const second = fromModule();
console.log(first.basename("/sample/input.txt"), first === second);
