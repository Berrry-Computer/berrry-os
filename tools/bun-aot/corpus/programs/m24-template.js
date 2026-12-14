function collect(strings, value) {
  return [strings, value];
}

function site(tag, value) {
  return tag`left\n${value}right\uXYZ`;
}

function otherSite(tag, value) {
  return tag`left\n${value}right\uXYZ`;
}

const first = site(collect, 3);
const second = site(collect, 9);
const other = otherSite(collect, 3);
const strings = first[0];
const key = JSON.parse('"raw"');
const raw = strings[key];
console.log(JSON.stringify([
  strings, raw, first[1], second[1], strings === second[0], strings === other[0],
  Object.isFrozen(strings), Object.isFrozen(raw),
  Object.keys(strings).includes(key),
  1 in strings, strings[1] === undefined,
  site(String.raw, 7), site(String.raw, 8)
]));
