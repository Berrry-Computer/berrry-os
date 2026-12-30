// Reading pieces and the length of a split without letting the array escape.
function counted(text) {
  const parts = text.split("|");
  return [parts.length, parts[0], parts[1], parts[3]];
}

function firstTwo(text) {
  const parts = text.split("|");
  return [parts[0], parts[1]];
}

for (const text of ["", "abc", "|", "a||b|", "café|olé", "外|🦉|末|尾|終"]) {
  console.log(JSON.stringify([counted(text), firstTwo(text)]));
}
