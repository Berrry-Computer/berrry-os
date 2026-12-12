// string building with non-string parts: template literals and + with constants around numbers and objects
function f(n, o, s) {
  const a = `n=${n}`;
  const c = `${n} items`;
  const d = `[${n}:${o}]`;
  const e = 'x' + n + 'y';
  const g = `<${o}>`;
  const h = s + n;
  const i = `${n}${s}`;
  return [a, c, d, e, g, h, i].join('|');
}
const obj = { toString() { return 'O'; } };
console.log(f(3, obj, 'z'));
console.log(f(1.5, [1, 2], 'w'));
console.log(f(-0, { valueOf() { return 7; }, toString() { return 'T'; } }, ''));
