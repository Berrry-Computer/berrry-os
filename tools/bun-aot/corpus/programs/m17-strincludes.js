// String includes, startsWith, endsWith and indexOf on short and long strings (an inlined includes fast path
// scans for the needle's first two bytes and falls back to the full search).
var hay = ["--help", "--version", "a-b-c-d-e", "the quick brown fox jumps over the lazy dog, twice over and again", "x", ""];
var needles = ["-", "he", "help", "fox", "dog", "zz", "", "over the lazy dog, twice over and again", "the quick brown fox jumps over the lazy dog, twice over and again!"];
for (var i = 0; i < hay.length; i++) {
  var row = [];
  for (var j = 0; j < needles.length; j++) row.push(hay[i].includes(needles[j]) ? 1 : 0);
  console.log(JSON.stringify(hay[i]).slice(0, 12), row.join(""));
}
var args = ["node", "cli", "--help", "-p", "say hi"];
console.log(args.filter(function (a) { return a.includes("-"); }).join(" "), args.some(function (a) { return a.includes("help"); }));
console.log("héllo wörld".includes("wö"), "héllo".includes("ll"), "abc".includes("abcd"), "aaab".includes("ab"));
console.log("a.b.c".startsWith("a."), "a.b.c".endsWith(".c"), "a.b.c".indexOf("b"), "a.b.c".lastIndexOf("."));
