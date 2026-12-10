// speed: captured double updated through direct calls
function acc(k) { let t = 0.5; return function (x) { t = t * 0.999 + x * k; return t; }; }
const a = acc(3);
let r = 0;
for (let i = 0; i < 20000; i++) r = a(i & 7);
console.log(r);
