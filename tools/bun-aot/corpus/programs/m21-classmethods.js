// class members that close over a function's locals: the compiler defines them one by one (DefineMethod:
// methods, accessors, statics), rest parameters through the generic entry, an accessor entered at its guard
function make(prefix) {
  const tag = prefix + "!";
  class Logger {
    constructor(props) { this._ns = props.ns || "x"; }
    debug(...args) { return tag + "debug:" + this._ns + ":" + args.join(","); }
    error(...args) { return tag + "error:" + this._ns + ":" + args.join(","); }
    get name() { return tag + this._ns; }
    set name(v) { this._ns = v + tag; }
    static make(ns) { return new Logger({ ns }); }
    static get kind() { return tag + "K"; }
    plain(a) { return tag + a * 2; }
  }
  return Logger;
}
const Logger = make(process.argv.length > 99 ? "never" : "p");
const l = Logger.make("q");
console.log(l.debug(1, 2), l.error("e"), l.name, Logger.kind, l.plain(4));
l.name = "z"; console.log(l.name);
for (const k of ["debug", "name", "plain"]) { const d = Object.getOwnPropertyDescriptor(Logger.prototype, k); console.log(k, d.enumerable, d.writable, d.configurable, typeof d.get, typeof d.set); }
const s = Object.getOwnPropertyDescriptor(Logger, "kind"); console.log("kind", s.enumerable, s.configurable, typeof s.get);
