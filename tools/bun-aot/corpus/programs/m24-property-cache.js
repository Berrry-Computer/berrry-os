function read(record) {
  return record.label + ":" + record.count;
}

const first = { label: "first", count: 7 };
const second = { count: 11, extra: true, label: "second" };
const third = Object.create({ label: "inherited" });
third.count = 13;

console.log(read(first), read(second), read(third), read(first));
