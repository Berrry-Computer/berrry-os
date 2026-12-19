function counter(initial) {
  let value = initial;
  return {
    step() { return ++value; },
    read() { return value; },
  };
}

const first = counter(3);
const second = counter(20);
const [stepKey, readKey] = JSON.parse('["step","read"]');
const saved = first[stepKey];
console.log(saved(), first[readKey](), second[readKey]());
first[stepKey] = second[stepKey];
console.log(saved(), first[stepKey](), first[readKey](), second[readKey]());
