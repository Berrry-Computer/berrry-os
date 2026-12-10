// raise.mjs round 6: `new Set(iterable)` through CallOperation...->NewSetFromIterable (x1 = iterable)
function uniq(list, n) { if (n > 0) return uniq(list, n - 1); return new Set(list); }
function count(lists, i) {
  if (i >= lists.length) return "";
  const s = uniq(lists[i], 1);
  return typeof s + " " + count(lists, i + 1);
}
const D = JSON.parse('[["a","b","a"],[1,1,1,2],[],["c","a","c","d"]]');
console.log(count(D, 0));
