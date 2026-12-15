const reading = {
  value: 5,
  get doubled() { return this.value * 2; },
  set doubled(next) { this.value = next / 2; },
};

const flags = Object.getOwnPropertyDescriptor(reading, "doubled");
console.log(reading.doubled, flags.enumerable, flags.configurable);
reading.doubled = 14;
console.log(reading.doubled, reading.value, Object.keys(reading).join(","));
