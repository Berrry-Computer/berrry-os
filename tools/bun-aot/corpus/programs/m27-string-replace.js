function once(s, a, b) {
  return String(s).replace(String(a), String(b));
}
function every(s, a, b) {
  return String(s).replaceAll(String(a), String(b));
}

const words = ["a-b-c", "--", "", "x", "path/to/file", "café-café"];
const finds = ["-", "", "/", "café", "-", "b"];
const puts = ["+", "!", "\\", "tea", "$&$&", "$`|$'"];
for (let i = 0; i < words.length; i++) {
  let line = "";
  for (let j = 0; j < finds.length; j++) line += once(words[i], finds[j], puts[j]) + " " + every(words[i], finds[j], puts[j]) + " ";
  console.log(line);
}
