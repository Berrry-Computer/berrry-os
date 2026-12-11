// ESM CLI entry with a top-level await and an early --version exit (the shape of a bundled CLI's startup)
import { parseArgs, NAME } from "./m1-lib.mjs";
const VERSION = "1.2.3";
let initialized = false;
function lazyInit() { if (!initialized) { initialized = true; } return initialized; }
async function main() {
  const args = process.argv.slice(2);
  if (args.length === 1 && (args[0] === "--version" || args[0] === "-v" || args[0] === "-V")) {
    console.log(`${VERSION} (${NAME})`);
    return;
  }
  lazyInit();
  const o = parseArgs(args);
  console.log(JSON.stringify(o));
}
await main();
