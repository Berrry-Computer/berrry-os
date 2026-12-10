// rules-heap round 6: the inline array push fast path loads the butterfly's length + capacity pair
// and checks the cell's header word against the instance's write-barrier threshold ([x26+0x80])
function add(list, item) { list.push(item); return list.length; }
function collect(src, keep) {
  const out = [];
  for (let i = 0; i < src.length; i++) if (keep(src[i])) add(out, { name: src[i], n: src[i].length });
  return out;
}
const words = JSON.parse('["alpha","be","gamma","de","epsilon","zeta"]');
const long = collect(words, (w) => w.length > 2);
const groups = [[], []];
for (let i = 0; i < words.length; i++) add(groups[words[i].length % 2], words[i]);
console.log(long.length, long[0].name + ":" + long[0].n, long[3].name + ":" + long[3].n, groups[0].length, groups[1].length, groups[0][0], groups[1][2]);
