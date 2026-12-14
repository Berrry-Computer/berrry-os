// tslib-style re-exports in a CommonJS bundle: a lazily made module holder (the __commonJS helper), a for-in that
// skips "default", and __exportStar over a module object
var __createBinding = Object.create ? function (o, m, k, k2) {
  if (k2 === undefined) k2 = k;
  Object.defineProperty(o, k2, { enumerable: true, get: function () { return m[k]; } });
} : function (o, m, k, k2) { if (k2 === undefined) k2 = k; o[k2] = m[k]; };
var __exportStar = function (m, exports) {
  for (var p in m) if (p !== "default" && !Object.prototype.hasOwnProperty.call(exports, p)) __createBinding(exports, m, p);
};
var __commonJS = (cb, mod) => () => (mod || cb((mod = { exports: {} }).exports, mod), mod.exports);
var require_a = __commonJS((exports) => { exports.one = 1; exports.two = 2; exports.default = "skip"; });
var require_b = __commonJS((exports) => { Object.defineProperty(exports, "__esModule", { value: true }); __exportStar(require_a(), exports); exports.three = 3; });
var b = require_b();
const keys = [];
for (const k of JSON.parse('["one","two","three","default","__esModule"]')) keys.push(k + "=" + String(b[k]));
console.log(keys.join(" "), require_a() === require_a(), Object.keys(b).join(","));
