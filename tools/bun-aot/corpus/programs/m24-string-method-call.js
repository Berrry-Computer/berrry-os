function match(value, prefix) {
  return value.startsWith(prefix);
}

const args = JSON.parse('["sample", "sam", "else"]');
console.log(match(args[0], args[1]), match(args[0], args[2]));
