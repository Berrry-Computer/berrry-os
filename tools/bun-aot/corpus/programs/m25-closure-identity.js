function makeHandler(value) {
  return function handler(suffix) {
    return value + suffix;
  };
}

const first = makeHandler("one");
const second = makeHandler("two");
console.log(first("!"), second("?"), first === second);
