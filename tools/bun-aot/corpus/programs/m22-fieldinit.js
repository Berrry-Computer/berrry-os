// class field initializers (the compiled code fills a fresh instance's fields in a separate function, counting
// its progress in the cell's flags word), a store of a field after the counter, and the instance read back
class Panel {
  state = null;
  warnings = [];
  started = false;
  retries = 0;
  timer = null;
  stats = new Map();
  label = "panel";
  limit = 3.5;
  constructor(name) { this.name = name; this.retries++; }
  describe() { return [this.name, this.label, this.retries, this.warnings.length, this.stats.get("a") ?? 0, this.limit].join(":"); }
}
class Wide extends Panel {
  extra = { k: 1 };
  flag = true;
}
function build(n) { const out = []; for (let i = 0; i < n; i++) out.push(i % 2 ? new Wide("w" + i) : new Panel("p" + i)); return out; }
const ps = build(4);
ps[0].warnings.push("x"); ps[1].stats.set("a", 1);
for (const p of ps) console.log(p.describe(), p instanceof Wide ? JSON.stringify(p.extra) + p.flag : "-");
console.log(Object.keys(ps[1]).join(","));
