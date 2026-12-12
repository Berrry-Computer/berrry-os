const x = process.argv.length > 99 ? "b" : "c";
const a = new RegExp("[a" + x + "]", "u"), b = new RegExp("^" + x, "gim"), c = new RegExp(x + "+$", "sy"), d = new RegExp(x, "d");
console.log(a.flags, b.flags, c.flags, d.flags, a.test("c"));
