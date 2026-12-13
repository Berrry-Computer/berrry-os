// a global read through globalThis (no ReferenceError when missing), a typeof, a bare read that throws
const cfg = globalThis.__m19_cfg ?? (globalThis.__m19_cfg = { n: 1 });
cfg.n++;
const again = globalThis.__m19_cfg ?? { n: -1 };
console.log(cfg.n, again.n, typeof __m19_missing, typeof __m19_cfg, globalThis.__m19_none === undefined);
try { console.log(__m19_bare); } catch (e) { console.log(e.name); }
globalThis.__m19_set = 5;
console.log(__m19_set);
