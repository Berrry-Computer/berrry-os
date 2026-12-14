function copy(source, extra) {
  return { ...source, extra };
}

const first = { left: 1, right: 2 };
const second = Object.create({ inherited: 3 });
second.left = 4;
const a = copy(first, 2);
const b = copy(second, 5);
console.log(a.left, a.right, a.extra, "inherited" in a);
console.log(b.left, b.right, b.extra, "inherited" in b);
