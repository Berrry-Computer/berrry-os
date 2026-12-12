// helper of m6-dynimport (not a program): an int export and an import() of its own
export const v = 42;
export async function more() { const l = await import("./m6-lib.mjs"); return l.greet("from lib2"); }
