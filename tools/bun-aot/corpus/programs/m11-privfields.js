// private instance fields set in a constructor, read and written by methods, and a brand check
class Counter {
  #count = 0;
  #label;
  #done = false;
  constructor(label) { this.#label = label; }
  bump(n) { this.#count += n; if (this.#count > 5) this.#done = true; return this; }
  show() { return this.#label + ":" + this.#count + ":" + (this.#done ? "done" : "open"); }
  static is(o) { return #count in o; }
}
const a = new Counter('a').bump(2).bump(4), b = new Counter('b').bump(1);
console.log(a.show(), b.show(), Counter.is(a), Counter.is({}));
