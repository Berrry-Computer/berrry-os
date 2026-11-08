#!/usr/bin/env node
// Print one field of the "box" object from an Ascii Box API response on stdin.
//
//   printf '%s' "$INFO" | node scripts/box-field.mjs state
//
// Missing box or field prints an empty line; a JSON null prints "None" (what
// the Python one-liners this replaces printed). Unparseable input exits 1.
import { readFileSync } from "node:fs";

const field = process.argv[2];
const data = JSON.parse(readFileSync(0, "utf8"));
const box = data.box === undefined ? {} : data.box;
const v = box[field];
console.log(v === undefined ? "" : v === null ? "None"
  : v === true ? "True" : v === false ? "False"
  : typeof v === "object" ? JSON.stringify(v) : String(v));
