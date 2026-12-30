// runtime-library ops on strings (round 28): trim (TrimmedEnds), pad, split / replace by RegExp, URI coding
// (URICoding), localeCompare; each line calls a runtime operation the raiser has no rule of its own for
function show(label, v) { console.log(label + " " + JSON.stringify(v)); }
const words = ["  a-b c  ", "Hello World", "x=1&y=2", "café olé", "", "aaa"];
for (const w of words) {
  show("trim", [w.trim(), w.trimStart(), w.trimEnd()]);
  show("pad", [w.padStart(12, "*"), w.padEnd(12, "-")]);
  show("split", [w.split(/[\s=&-]+/), w.split(/(o)/, 2), w.split(" ")]);
  show("replace", [w.replace(/[aeiou]/g, (m) => m.toUpperCase()), w.replaceAll(/a/g, "4"), w.replace(/(\w+)/, "<$1>")]);
  show("uri", [encodeURIComponent(w), encodeURI(w), decodeURIComponent(encodeURIComponent(w))]);
  show("t1", [w.trim().length, w.padStart(3).padEnd(4, "ab")]);
  show("cmp", [w.localeCompare("m"), w < "m"]);
}
