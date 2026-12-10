// speed: nested loops, float math
let h = 0;
for (let y = 0; y < 100; y++) for (let x = 0; x < 200; x++) { const d = Math.sqrt(x * x + y * y); h += d > 50 ? d * 0.25 : d; }
console.log(h.toFixed(3));
