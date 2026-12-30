function makeReader(seed, steps, captured) {
  for (let i = 0; i < steps; i++) seed = (seed * 3 + i) | 0;
  if (seed === 0) throw 0;
  return () => captured;
}

const time = Date.now();
const seed = (time & 7) + 2;
const steps = (time & 3) + 1;
const first = makeReader(seed, steps, time < 0 ? undefined : 2);
const second = makeReader(seed + 1, steps + 1, time < 0 ? undefined : 5);
Promise.resolve().then(first).then(console.log);
Promise.resolve().then(second).then(console.log);
Promise.resolve().then(first).then(console.log);
