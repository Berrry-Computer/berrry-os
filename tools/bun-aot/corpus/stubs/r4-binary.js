// stub rules round 5: BinaryOperation (Add .. GreaterEq) on operands of unknown type, so the generic
// stubs run; v5 images name these only by family, and the rule tells the operation from the body.
function add(p) { return p[0] + p[1]; }
function sub(p) { return p[0] - p[1]; }
function mul(p) { return p[0] * p[1]; }
function div(p) { return p[0] / p[1]; }
function mod(p) { return p[0] % p[1]; }
function band(p) { return p[0] & p[1]; }
function bor(p) { return p[0] | p[1]; }
function bxor(p) { return p[0] ^ p[1]; }
function shl(p) { return p[0] << p[1]; }
function shr(p) { return p[0] >> p[1]; }
function ushr(p) { return p[0] >>> p[1]; }
function lt(p) { return p[0] < p[1] ? "<" : "."; }
function le(p) { return p[0] <= p[1] ? "<=" : "."; }
function gt(p) { return p[0] > p[1] ? ">" : "."; }
function ge(p) { return p[0] >= p[1] ? ">=" : "."; }
const P = JSON.parse('[[7,3],[2.5,-1.5],["a",1],[-9,2],[1e10,3],["8","2"],[null,5],[true,true]]');
console.log("add", P.map(add).join(" "));
console.log("sub", P.map(sub).join(" "));
console.log("mul", P.map(mul).join(" "));
console.log("div", P.map(div).join(" "));
console.log("mod", P.map(mod).join(" "));
console.log("and", P.map(band).join(" "));
console.log("or", P.map(bor).join(" "));
console.log("xor", P.map(bxor).join(" "));
console.log("shl", P.map(shl).join(" "));
console.log("shr", P.map(shr).join(" "));
console.log("ushr", P.map(ushr).join(" "));
console.log("lt", P.map(lt).join(" "));
console.log("le", P.map(le).join(" "));
console.log("gt", P.map(gt).join(" "));
console.log("ge", P.map(ge).join(" "));
