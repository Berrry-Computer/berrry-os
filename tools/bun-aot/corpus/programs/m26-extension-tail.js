function makeRecord(includeTail) {
  const record = { head: "head" };
  if (includeTail) {
    record.first = 1;
    record.second = 2;
    record.tail = "tail";
  }
  return record;
}

const full = makeRecord(true);
const short = makeRecord(false);
console.log(full.head, full.first, full.second, full.tail);
console.log(short.head, short.first, short.second, short.tail);
