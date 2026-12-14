function frozenEmpty() { return Object.freeze([]); }
function holes() { return new Array(3); }
function intLiteral(n) { return [n | 0, (n + 1) | 0, (n - 1) | 0]; }
function arrays(n) {
  const empty = [];
  for (let i = 0; i < n; i++) empty.push(i);
  const grown = new Array(n);
  for (let i = 0; i < n; i++) grown[i] = i | 0;
  return [empty, grown, holes(), frozenEmpty(), intLiteral(n)];
}
console.log(JSON.stringify(arrays(4)));
