// methods that end in a call to another method of the same object (tail position): the jump
// enters the callee past its this / argument moves
class Acc {
  constructor(base) { this.base = base; this.n = 0; }
  step(x) { this.n = this.n + 1; return this.scale(x + 1); }
  scale(y) { if (y > 100) return this.clamp(y); return y * this.base; }
  clamp(z) { this.n = this.n + 10; return 100 * this.base - z; }
  run(k) { return k <= 0 ? this.n : this.again(k); }
  again(k) { this.step(k); return this.run(k - 1); }
}
const ks = JSON.parse("[2, 50, 150]");
const a = new Acc(ks[0]);
console.log(a.step(ks[1]), a.step(ks[2]), a.n, a.run(5), a.n);
