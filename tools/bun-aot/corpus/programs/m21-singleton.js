// lazily made singletons behind static getters (`new C()` of a captured class), a derived class with only a
// default constructor (`super(...args)`), and a store into a known field of an object of another layout
function make(tag) {
  class Base {
    constructor(a, b) { this.a = a; this.b = b === undefined ? tag : b; }
    sum() { return this.a + ":" + this.b; }
  }
  class Kid extends Base {}
  class Svc {
    static get instance() { if (!this._instance) this._instance = new Svc(); return this._instance; }
    constructor() { this.n = 0; }
    bump() { return ++this.n; }
  }
  return { Base, Kid, Svc };
}
const { Base, Kid, Svc } = make(process.argv.length > 99 ? "never" : "t");
const k = new Kid(1, 2), k2 = new Kid(3);
console.log(k.sum(), k2.sum(), k instanceof Base, Object.getPrototypeOf(Kid) === Base);
Svc.instance.bump(); Svc.instance.bump();
console.log(Svc.instance.n, Svc.instance === Svc.instance);
function reset(o) { o.x = undefined; o.y = undefined; o.z = undefined; return o; }
const shaped = { x: 1, y: 2, z: 3 }, other = { q: 0, z: 9, y: 8, x: 7 };
console.log(JSON.stringify(reset(shaped)), JSON.stringify(reset(other)), JSON.stringify(reset({ x: 1, y: 2, z: 3 })));
