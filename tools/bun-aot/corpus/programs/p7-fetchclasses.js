// async fetch-like flow over a fake promise source, a class hierarchy with getters, template strings
class Resource {
  constructor(id, body) { this.id = id; this.body = body; }
  get size() { return this.body.length; }
  get kind() { return "raw"; }
  describe() { return `${this.kind}#${this.id} (${this.size}b)`; }
}
class JsonResource extends Resource {
  get kind() { return "json"; }
  get data() { return JSON.parse(this.body); }
}
class TextResource extends Resource {
  get kind() { return "text"; }
  get lines() { return this.body.split("\n").length; }
}
const store = { "/a.json": '{"x":1,"y":[2,3]}', "/b.txt": "one\ntwo\nthree", "/c.json": '{"ok":true}' };
let attempts = 0;
function fakeFetch(path) {
  attempts++;
  return new Promise((resolve, reject) => {
    if (!(path in store)) reject(new Error("404 " + path));
    else resolve({ status: 200, text: () => Promise.resolve(store[path]) });
  });
}
async function load(path) {
  try {
    const res = await fakeFetch(path);
    const body = await res.text();
    return path.endsWith(".json") ? new JsonResource(path, body) : new TextResource(path, body);
  } catch (e) {
    return null;
  }
}
async function main() {
  const rs = await Promise.all(["/a.json", "/b.txt", "/missing", "/c.json"].map(load));
  for (const r of rs) console.log(r ? r.describe() : "missing");
  const total = rs.filter(Boolean).reduce((s, r) => s + r.size, 0);
  console.log(`total=${total} attempts=${attempts}`);
  console.log(JSON.stringify(rs[0].data.y) + " " + rs[1].lines);
}
main();
