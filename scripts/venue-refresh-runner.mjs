#!/usr/bin/env node
// The job runner for the venues provider's stale-while-revalidate refresh. The JSC
// provider/widget can only ENQUEUE (write sources/_refresh/_request.json); it can't
// spawn a process. This standalone loop watches for that request and runs the actual
// sweep: venue-fetch --fill --rebuild for the requested date/combo, which republishes
// the summary + progress marker the widget already polls. Run it in the background:
//   nohup node scripts/venue-refresh-runner.mjs >/tmp/refresh.log 2>&1 &
// or on a --loop. Deletes the request when claimed so it fires once per enqueue.
import fs from "node:fs";
import path from "node:path";
import { spawnSync } from "node:child_process";

const ROOT = "/storage/emulated/0/berry-os";
const REQ = path.join(ROOT, "vibe/data/sources/_refresh/_request.json");
const FETCH = path.join(ROOT, "scripts/venue-fetch.mjs");
const POLL = Number(process.env.POLL || 3000);
const CONC = process.env.CONC || "8";

let busy = false;
function tick() {
  if (busy || !fs.existsSync(REQ)) return;
  let r; try { r = JSON.parse(fs.readFileSync(REQ, "utf8")); } catch { return; }
  try { fs.unlinkSync(REQ); } catch {}                 // claim it (fire once)
  if (!r || !r.date || !r.combo) return;
  busy = true;
  const month = r.month || String(r.date).slice(0, 7);
  console.log(new Date().toISOString(), "servicing", r.date, r.combo, `(${month})`);
  const res = spawnSync("node", [FETCH, "--fill", month, "--rebuild", r.date, "--combo", r.combo, "--conc", CONC, "--publish", "3000"], { stdio: "inherit" });
  console.log(new Date().toISOString(), "done, exit", res.status);
  busy = false;
}
console.log("venue-refresh-runner: watching", REQ, `(poll ${POLL}ms)`);
setInterval(tick, POLL);
