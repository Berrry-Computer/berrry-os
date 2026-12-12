// private number fields: initialized from int and double constants, then updated by int and double math
class Meter {
  #n = 2;
  #zero = 0;
  #half = 1.5;
  #neg = -1;
  #big = 4294967296;
  #name;
  constructor(name) { this.#name = name; }
  step(k) { this.#n = this.#n * 2 + k; this.#half = this.#half * 0.5; this.#zero += 1; this.#neg -= k; this.#big += k; return this; }
  show() { return [this.#name, this.#n, this.#zero, this.#half, this.#neg, this.#big].join(":"); }
}
const m = new Meter('m').step(1).step(3);
console.log(m.show(), new Meter('z').show());
