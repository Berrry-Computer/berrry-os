function first(record) {
  const { omit, ...rest } = record;
  return [omit, rest];
}

function both(record) {
  const { omit, second, ...rest } = record;
  return [omit, second, rest];
}

const record = JSON.parse('{"omit":1,"second":2,"keep":3,"__proto__":4}');
console.log(JSON.stringify([first(record), both(record)]));
