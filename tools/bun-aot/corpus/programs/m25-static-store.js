let previous = 0;
let total = 0;

function record(value) {
  previous = value;
  total += value;
}

function report() {
  console.log(previous, total);
}

report();
for (const value of [2, 5, -1]) {
  record(value);
  report();
}
