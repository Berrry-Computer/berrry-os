// a string method read off a fresh value and called in tail position (by-value builtin method entry)
function envKey(s) { return s.toUpperCase().replaceAll("-", "_"); }
const xs = JSON.parse('["max-old-space","a-b-c","plain"]');
console.log(xs.map(envKey).join(" "));
