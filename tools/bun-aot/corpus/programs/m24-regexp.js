function captures(input) {
  const match = /^((a+))(?:-(a+))?$/.exec(input);
  if (match === null) return null;
  const [whole, outer, inner, optional] = match;
  return [whole, outer, inner, optional, match.index];
}

console.log(JSON.stringify([
  captures(process.argv[2]), captures(process.argv[3]), captures(process.argv[4])
]));
