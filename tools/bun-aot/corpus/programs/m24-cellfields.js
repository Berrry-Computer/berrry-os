function makeList(n) {
  return [n, n + 1];
}

function makeText(n) {
  return "item " + n;
}

function makeRecord(n) {
  const list = makeList(n);
  const label = makeText(n);
  return { list, label };
}

const first = makeRecord(5);
const second = makeRecord(8);
first.list[1] = 12;
console.log(first.label, first.list.join(","), second.label, second.list.join(","),
  first.list !== second.list);
