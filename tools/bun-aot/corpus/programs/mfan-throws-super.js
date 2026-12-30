"use strict";

class Base {
  constructor(value) {
    this.value = value;
    this.fromLeaf = new.target === Leaf;
  }
}

class Middle extends Base {}
class Leaf extends Middle {}

const middle = new Middle(8);
const leaf = new Leaf(13);
console.log(middle.value, middle.fromLeaf, leaf.value, leaf.fromLeaf);
