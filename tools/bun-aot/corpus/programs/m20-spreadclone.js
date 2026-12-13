// a copy of a module-level defaults object of 40 fields ({...defaults}, a slot-copy loop), a list spread
// ([...xs]) and a regex literal's test
const defaults = { f0: 0, f1: 1, f2: 2, f3: 3, f4: 4, f5: 5, f6: 6, f7: 7, f8: 8, f9: 9, f10: 10, f11: 11, f12: 12, f13: 13, f14: 14, f15: 15, f16: 16, f17: 17, f18: 18, f19: 19, f20: 20, f21: 21, f22: 22, f23: 23, f24: 24, f25: 25, f26: 26, f27: 27, f28: 28, f29: 29, f30: 30, f31: 31, f32: 32, f33: 33, f34: 34, f35: 35, f36: 36, f37: 37, f38: 38, f39: 39, s: "two", c: [3] };
function make(over) {
  const o = { ...defaults };
  for (const k of [...Object.keys(over)]) if (!/^_/.test(k)) o[k] = over[k];
  return o;
}
const ov = JSON.parse('{"s":"B","_hidden":1,"e":5,"f3":-3}');
const r = make(ov), r2 = make({});
console.log(JSON.stringify(r), JSON.stringify(r2), r.c === defaults.c);
