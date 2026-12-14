let amount;
function save(value) {
  amount = value;
}
function read() {
  return amount ?? -0.5;
}
save(0.25);
console.log(read());
save(NaN);
console.log(Number.isNaN(read()));
save(undefined);
console.log(read());
