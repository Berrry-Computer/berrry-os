function compare(a, b) {
  return a < b ? -1 : a > b ? 1 : 0;
}

const values = ["", "a", "ab", "é", "\u{1f600}", "\ue000"];
for (let i = 0; i + 1 < values.length; ++i) {
  console.log(compare(values[i], values[i + 1]), compare(values[i + 1], values[i]));
}
console.log(compare(values[1], values[1].repeat(1)));
