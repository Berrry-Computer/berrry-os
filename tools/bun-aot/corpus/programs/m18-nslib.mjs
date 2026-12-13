// helper of m18-nsdyn (not a program)
export let count = 1;
export const label = "lib-" + [1, 2].join("");
export function greet(x) { return "hello " + x; }
export const twice = (x) => x * 2;
export class Box { constructor(v) { this.v = v; } get() { return this.v + 1; } }
export function bump() { count += 10; }
