// class members installed by NewClass: methods, getters, setters, statics, symbol keys, enumerability,
// a derived class's super(...) (the base constructor allocates the subclass's Instance layout), held-field checks
let made = 0;
class Base {
  constructor(n) { this.n = n; made++; }
  get twice() { return this.n * 2; }
  set twice(v) { this.n = v / 2; }
  describe() { return "Base(" + this.n + ")"; }
  static create(n) { return new this(n); }
  static get kind() { return "base"; }
  *[Symbol.iterator]() { for (let i = 0; i < this.n; i++) yield i; }
}
class Child extends Base {
  constructor(n, tag) { super(n + 1); this.tag = tag; }
  describe() { return "Child:" + this.tag + "/" + super.describe(); }
  static get kind() { return "child"; }
}
function show(o) { return o.describe() + " twice=" + o.twice + " iter=" + [...o].join(","); }
const objs = [new Base(2), new Child(1, "a"), Base.create(3), Child.create(4)];
for (const o of objs) console.log(show(o));
objs[0].twice = 10;
console.log(objs[0].n, Base.kind, Child.kind, made);
