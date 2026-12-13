// parseInt(s, radix) of a string with a constant radix: the compiled code parses the string's characters itself
function hex(s) { return parseInt(s, 16); }
function dec(s) { return parseInt(s, 10); }
function rgb(c) { return [hex(c.slice(1, 3)), hex(c.slice(3, 5)), hex(c.slice(5, 7))]; }
console.log(hex("ff"), hex("0x1F"), hex("zz"), hex(""), hex("  7a"), hex("12g"), hex("-a"));
console.log(dec("42px"), Object.is(dec("-0"), -0), dec("1e3"), dec("9007199254740993"), dec("π"));
console.log(rgb("#a0b1c2").join(","), hex("é1"), hex("ffffffffffff"));
