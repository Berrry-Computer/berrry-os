// a constant array literal's includes() on a run-time value (inlined literal compare, generic search otherwise)
const NAMES = ["ALPHA_BETA_GAMMA_", "DELTA_EPSILON_ZETA_"];
function known(k) { return !NAMES.includes(k); }
const ks = JSON.parse('["ALPHA_BETA_GAMMA_","x",null,"DELTA_EPSILON_ZETA_",1.5]');
let out = [];
for (const k of ks) out.push(known(k));
console.log(out.join(","), [1, NaN].includes(NaN), [, 1].includes(undefined));
