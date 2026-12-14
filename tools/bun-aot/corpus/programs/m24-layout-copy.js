function copy(record, label) {
  const result = Object.assign(Object.create(Object.getPrototypeOf(record)), record);
  result.label = label;
  return result;
}

const first = { value: 1 };
const second = { extra: true, value: 2 };
const third = Object.create({ inherited: 3 });
third.value = 4;

console.log(JSON.stringify([copy(first, "a"), copy(second, "b"), copy(third, "c")]));
