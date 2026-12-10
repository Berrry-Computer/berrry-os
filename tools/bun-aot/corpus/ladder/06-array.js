const a = [];
for (let i = 1; i <= 5; i++) a.push(i);
const b = a.map((x) => x * x);
console.log(b.join(","));
