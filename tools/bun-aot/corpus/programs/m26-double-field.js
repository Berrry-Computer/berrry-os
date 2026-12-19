function makeSample(numerator, denominator, includeRate) {
  const sample = { label: "sample" };
  if (includeRate) sample.rate = numerator / denominator;
  return sample;
}

function describe(sample) {
  const rate = sample.rate;
  if (rate === undefined) return "missing";
  const integer = Math.trunc(rate);
  return integer === rate ? "whole " + integer : "fraction " + rate;
}

console.log(describe(makeSample(10, 2, true)));
console.log(describe(makeSample(-7, 2, true)));
console.log(describe(makeSample(10, 2, false)));
