// a number in a template literal: integral -> integer string, else the double's string (-0 prints "0")
let size = Number(process.argv.length > 99 ? 1 : 3145728);
const mb = size * 9.5367431640625e-7;
const half = (size + 524288) * 9.5367431640625e-7;
const neg = -0 * size;
console.log(`max ${mb}MB, ${half}MB, ${neg}, ${mb / 7}`);
for (const v of [0.5, -3, 1e21, NaN, 2 ** 31]) console.log(`v=${v * 1}`);
