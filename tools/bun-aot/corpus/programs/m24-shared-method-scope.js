function counter(start) {
  let count = start;
  return {
    step() { return ++count; },
    value() { return count; },
    set(to) { count = to; }
  };
}

const first = counter(1);
const second = counter(7);
const [stepKey, valueKey, setKey] = JSON.parse('["step","value","set"]');
const step = first[stepKey];
console.log(step(), first[stepKey] === step, first[valueKey](), second[stepKey]());
first[setKey](20);
console.log(step(), first[valueKey](), second[valueKey]());
