function stripPrototype(value) {
  return Object.setPrototypeOf(value, null);
}

const first = { name: "first" };
const second = Object.create({ inherited: true });
second.data = 42;
const strippedFirst = stripPrototype(first);
const strippedSecond = stripPrototype(second);
console.log(strippedFirst === first, strippedSecond === second,
  Object.getPrototypeOf(first) === null, Object.getPrototypeOf(second) === null,
  first.name, second.data, "inherited" in second);
