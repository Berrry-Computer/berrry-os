"use strict";

const original = `[${Date.now()}ac-f]`;
const inner = original.slice(1, -1);
const extended = new RegExp(`[${inner}z]`, "u");
console.log(extended.test("d"), extended.test("z"), extended.test("b"));
