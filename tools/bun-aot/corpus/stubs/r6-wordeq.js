// raise.mjs round 6: a JS value compared with a constant word in a register (a double literal too wide
// for an immediate), and two values loaded from the heap compared as words (=== on fields)
function limits(a, i) {
  if (i >= a.length) return "";
  return (a[i] === 80.5 ? "L" : a[i] === -2.25 ? "M" : "-") + limits(a, i + 1);
}
function same(a, i) {
  if (i >= a.length) return "";
  return (a[i].a === a[i].b ? "=" : "!") + same(a, i + 1);
}
const D = JSON.parse('{"n":[80.5,80,-2.25,1e300,80.5],"o":[{"a":1,"b":1},{"a":"x","b":"x"},{"a":null,"b":0},{"a":2.5,"b":"2.5"}]}');
console.log(limits(D.n, 0), same(D.o, 0));
