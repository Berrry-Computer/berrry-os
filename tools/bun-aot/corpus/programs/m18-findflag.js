// an index found by a loop or -1, merged and tested (a boxed -1 meets a loop counter)
function find(args, flag) {
  let i = 0;
  for (; i < args.length; i++) { const a = args[i]; if (a === "--") { i = -1; break; } if (a === flag) break; }
  if (i === args.length) i = -1;
  return i === -1 ? "none" : "at " + i;
}
const argv = ["node", "x", "--add", "a", "--cwd", "--", "--late"];
console.log(find(argv, "--cwd"), find(argv, "--late"), find(argv, "--none"), find([], "--x"), find(argv, "node"));
