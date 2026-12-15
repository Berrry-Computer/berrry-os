function make(value) {
  return { payload: value, count: 0 };
}

function read(box) {
  const payload = box.payload;
  return payload === null ? "missing" : payload[0];
}

const boxes = [make([13]), make(null), make([29])];
for (const box of boxes) console.log(read(box));
