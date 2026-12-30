function transform(view) {
  const mapped = view.map((value, index) => value * 1.5 + index);
  return mapped[0] + mapped[1] + mapped[2];
}

console.log(transform(new Int8Array([-4, 2, 11])));
console.log(transform(new Uint8ClampedArray([170, 8, 255])));
console.log(transform(new Float32Array([-4, 2, 11])));
console.log(transform(new Float64Array([0.25, -0.25, 3])));
