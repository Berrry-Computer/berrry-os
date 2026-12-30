function copy(target, source) {
  return Object.defineProperties(target, Object.getOwnPropertyDescriptors(source));
}

let reads = 0;
const source = { label: "original" };
Object.defineProperty(source, "value", {
  get() {
    reads++;
    return this.label;
  },
  enumerable: true,
});
const target = { label: "before" };
const result = copy(target, source);
console.log(result === target, reads);
result.label = "copy";
console.log(result.value, reads, source.label, Object.keys(result).join(","));

function list(input) {
  const result = [];
  const chosen = input ? { left: 2 } : { right: 3 };
  for (const [name, count] of Object.entries(chosen)) result.push(name + count);
  return result.join(",");
}
console.log(list(true), list(false));
