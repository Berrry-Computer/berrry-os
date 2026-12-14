function first(value) {
  return value + 1;
}

function second(value) {
  return value * 2;
}

function third(value) {
  return value - 3;
}

function table() {
  return [first, second, third];
}

const a = table();
const b = table();
console.log(a[0](6), a[1](6), a[2](6), a[0] === b[0], a[0] !== a[1]);
