const values = JSON.parse('[2,4,8]');
function sum(total, value) {
  return total + value;
}

console.log(values.reduce(sum), values.reduce(sum, 5));
