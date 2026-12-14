function rotate(word, count) {
  return (word >>> count) | (word << -count);
}

const words = JSON.parse('[2147483649, 305419896]');
for (const count of [0, 1, 15, 31, 32, -1]) {
  console.log(count, rotate(words[0], count), rotate(words[1], count));
}
