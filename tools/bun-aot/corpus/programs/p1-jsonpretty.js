// tiny JSON pretty-printer: recursive walk over a parsed document
function pretty(v, ind) {
  if (v === null || typeof v !== "object") return JSON.stringify(v);
  const pad = "  ".repeat(ind + 1), end = "  ".repeat(ind);
  if (Array.isArray(v)) {
    if (v.length === 0) return "[]";
    return "[\n" + v.map((x) => pad + pretty(x, ind + 1)).join(",\n") + "\n" + end + "]";
  }
  const keys = Object.keys(v);
  if (keys.length === 0) return "{}";
  return "{\n" + keys.map((k) => pad + JSON.stringify(k) + ": " + pretty(v[k], ind + 1)).join(",\n") + "\n" + end + "}";
}
console.log(pretty(JSON.parse('{"name":"berrry","tags":["a","b"],"n":3,"deep":{"ok":true,"none":null,"e":[]}}'), 0));
