function merge(first, second) {
  return { start: true, ...first, ...second };
}

const left = JSON.parse('{"value":2,"left":3}');
const right = JSON.parse('{"value":4,"right":5}');
console.log(JSON.stringify(merge(left, right)));
console.log(JSON.stringify(merge(null, "ok")));
