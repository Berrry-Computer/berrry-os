// raise.mjs round 6: `throw v` through CallOperation...->Throw (x1 = the value), caught by a caller
function check(list, i) {
  if (i >= list.length) return 0;
  if (typeof list[i] !== "number") throw list[i];
  return list[i] + check(list, i + 1);
}
function safe(list) {
  try { return "sum " + check(list, 0); } catch (e) { return "bad " + e; }
}
const D = JSON.parse('[[1,2,3],[4,"x",6],[7,8,null]]');
console.log(safe(D[0]), safe(D[1]), safe(D[2]));
