let s = 0;
for (let i = 0; i < 100; i++) s += i * 3 - (i >> 1);
console.log(s);
