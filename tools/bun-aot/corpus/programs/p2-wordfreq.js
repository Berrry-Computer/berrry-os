// word-frequency counter with a Map, sorted by count then word
const text = "the quick brown fox jumps over the lazy dog the fox barks";
const freq = new Map();
for (const w of text.split(" ")) freq.set(w, (freq.get(w) || 0) + 1);
const rows = [...freq].sort((a, b) => b[1] - a[1] || (a[0] < b[0] ? -1 : 1));
for (const [w, n] of rows.slice(0, 4)) console.log(w + " " + n);
