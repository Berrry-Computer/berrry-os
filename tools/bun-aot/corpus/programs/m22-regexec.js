// exec of a RegExp object (not a literal at the call) on a string: the match array or null
function parse(re, s) {
  const m = re.exec(s);
  if (m === null) return "none";
  return m.index + ":" + m.slice(1).map(String).join(",");
}
const res = [new RegExp("(\\w+)=(\\d+)"), new RegExp("^v(\\d+)\\.(\\d+)(?:\\.(\\d+))?$")];
for (const s of ["a=1", "key = 2", "x y=42 z", "v1.2", "v10.20.30", "w1.2"])
  console.log(s, parse(res[0], s), parse(res[1], s));
