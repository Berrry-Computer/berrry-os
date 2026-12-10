function counter(start) { let n = start; return function () { n += 2; return n; }; }
const c = counter(5);
c(); c();
console.log(c());
