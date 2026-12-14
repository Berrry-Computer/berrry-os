function make(start) {
  let value = start;
  return {
    increment() { return ++value; },
    current() { return value; },
  };
}

const first = make(3);
const second = make(10);
const fn = first.increment;
console.log(fn === first.increment, fn === second.increment);
console.log(first.current === first.current, first.current === first.increment);
