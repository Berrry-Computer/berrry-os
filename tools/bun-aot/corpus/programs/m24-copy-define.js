function extend(record, label, count) {
  return { ...record, label, count };
}

const first = { count: -1, name: "one" };
const second = Object.create({ inherited: "ignored" });
second.name = "two";
console.log(JSON.stringify([extend(first, "a", 5), extend(second, "b", 8),
  extend(null, "c", 13), first.count]));
