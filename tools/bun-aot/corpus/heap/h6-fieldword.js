// field words of objects the callee gets without a shape test: class instances passed to plain
// functions (recursive, so they stay out-of-line), and updates through them
class Node { constructor(v, next) { this.v = v; this.next = next; this.hits = 0; } }
function sumList(n) { if (n === null) return 0; n.hits = n.hits + 1; return n.v + sumList(n.next); }
function depth(n) { return n === null ? 0 : 1 + depth(n.next); }
function bump(n, k) { if (n === null || k === 0) return; n.v = n.v * 2; bump(n.next, k - 1); }
const vals = JSON.parse("[4, 7, 1, 9, 3]");
let head = null;
for (let i = vals.length - 1; i >= 0; i--) head = new Node(vals[i], head);
console.log(sumList(head), depth(head));
bump(head, 3);
console.log(sumList(head), head.hits, head.next.next.next.hits);
