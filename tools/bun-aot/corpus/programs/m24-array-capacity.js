var words = ["delta", "echo", "foxtrot"];
var letters = ["a", "b", "c", "d", "e", "f", "g", "h", "i", "j", "k", "l"];
for (var i = 0; i < words.length; i++) {
  var hits = [];
  for (var j = 0; j < letters.length; j++) {
    hits.push(words[i].includes(letters[j]) ? 1 : 0);
  }
  console.log(hits.length, hits.join(""));
}
