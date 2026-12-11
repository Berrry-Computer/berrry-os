// helper module for m1-cliversion (a second module unit in the image)
export function parseArgs(argv) {
  const o = { _: [] };
  for (const a of argv) {
    if (a.startsWith("--")) { const eq = a.indexOf("="); if (eq > 0) o[a.slice(2, eq)] = a.slice(eq + 1); else o[a.slice(2)] = true; }
    else o._.push(a);
  }
  return o;
}
export const NAME = "Demo CLI";
