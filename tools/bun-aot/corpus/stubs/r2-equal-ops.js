// stub rules round 5: Equal.Strict / Equal.Loose / Equal.StrictInFlags / DistinctStringsAreEqual.
// Needs the inline "either operand a number" tag test (orr of two values) raised first.
function pairs(a, b, i) {
  if (i >= a.length) return "";
  return (a[i] === b[i] ? "T" : "F") + (a[i] == b[i] ? "t " : "f ") + pairs(a, b, i + 1);
}
const D = JSON.parse('{"left":[1,1,null,"ab","a",0,1.5,null],"right":[1,"1",null,"ab","b",false,1.5,0]}');
console.log(pairs(D.left, D.right, 0));
