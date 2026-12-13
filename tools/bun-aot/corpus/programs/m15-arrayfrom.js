// Array.from with a map function over strings (round 15: the inlined string walk, surrogate pairs included).
function codes(s) { return Array.from(s, (ch, i) => ch.charCodeAt(0) + i); }
function upper(s) { return Array.from(s, (ch) => ch.toUpperCase()).join(""); }
function points(s) { return Array.from(s, (ch) => ch.codePointAt(0).toString(16)); }
console.log(codes("abc").join(","), upper("mixed Case"), codes("").length, upper("\u00e9t\u00e9"), points("a\u{1F600}b\u4e2d").join(" "));
function hex(n, k) { return (n + k).toString(16) + "/" + (n * 2).toString(2); }
console.log(hex(10, 21), hex(255, 2 ** 31), hex(-3, 1));
function rx(words) { const r = new RegExp(words.join("|"), "gu"); return "a-b-c-a".replace(r, "_") + " " + (r instanceof RegExp) + " " + (new Date(0) instanceof Date); }
console.log(rx(["a", "c"]), rx(["-"]));
