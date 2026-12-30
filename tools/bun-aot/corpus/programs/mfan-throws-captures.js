"use strict";

function makeCounter(start, step) {
  let count = start;
  const counter = {
    advance() { count += step; },
    read() { return count; }
  };
  return function (times) {
    for (let i = 0; i < times; i++) counter.advance();
    return counter.read();
  };
}

const first = makeCounter(2, 5);
const second = makeCounter(20, -3);
console.log(first(3), second(2), first(1), second(0));
