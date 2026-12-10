const o = { a: 1, b: "two" };
o.c = o.a + 41;
o.a = 7;
console.log(o.a, o.b, o.c);
