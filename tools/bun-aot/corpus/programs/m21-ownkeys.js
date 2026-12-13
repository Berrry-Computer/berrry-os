// own-key listings of objects the code cannot see the layout of (OwnPropertyKeys with its mode), and the
// esbuild-style re-export copy loop over Object.getOwnPropertyNames
const S = Symbol("s");
function mk(n) { const o = JSON.parse('{"7":3,"b":' + n + ',"a":1}'); Object.defineProperty(o, "hid", { value: 1, enumerable: false }); Object.defineProperty(o, S, { value: 2, enumerable: true }); return o; }
function keys(o) { return Object.keys(o); }
function names(o) { return Object.getOwnPropertyNames(o); }
function syms(o) { return Object.getOwnPropertySymbols(o).length; }
function all(o) { return Reflect.ownKeys(o).length; }
function copy(to, from, except) {
  for (let key of Object.getOwnPropertyNames(from))
    if (!Object.prototype.hasOwnProperty.call(to, key) && key !== except) Object.defineProperty(to, key, { get: () => from[key], enumerable: true });
  return to;
}
const xs = [mk(1), mk(process.argv.length), JSON.parse('{"z":1,"y":2}')];
for (const o of xs) console.log(keys(o).join(","), names(o).join(","), syms(o), all(o));
const c = copy({ y: 0 }, xs[0], "a");
console.log(Object.keys(c).join(","), c.b, c.hid, c.y);
