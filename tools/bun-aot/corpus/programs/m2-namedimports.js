// ESM named imports from Node builtins (import bindings the loader fills), import.meta.dirname, and an
// array the caller fills element by element
import { isAbsolute, join, basename } from "node:path";
import { existsSync, readFileSync } from "fs";
import { readFile } from "fs/promises";
import { EOL } from "os";
const here = import.meta.dirname;
const rel = (p) => (isAbsolute(p) ? p : join(here, p));
const names = ["alpha", "beta", "gamma", "delta", "epsilon", "zeta", "eta", "theta", "iota"];
const picked = [names[8], names[0], names[3], rel("x.txt").length > 0 ? "rel" : "?", typeof readFileSync, typeof existsSync, typeof readFile, EOL === "\n" ? "lf" : "crlf", basename("/a/b/c.txt")];
console.log(picked.join(","));
console.log(isAbsolute("/x"), isAbsolute("y"), basename(join("/a", "b", "c.js"), ".js"));
