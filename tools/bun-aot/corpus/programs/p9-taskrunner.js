// CLI: run shell tasks from argv as child processes with bounded concurrency; spawn + events,
// spawnSync, exit codes, stdin piping, async queue class, EventEmitter subclass
const { spawn, spawnSync } = require("child_process");
const { EventEmitter } = require("events");

class Task {
  constructor(id, cmd) { this.id = id; this.cmd = cmd; this.out = ""; this.code = null; }
  get ok() { return this.code === 0; }
  run(input) {
    return new Promise((resolve) => {
      const p = spawn("sh", ["-c", this.cmd], { stdio: ["pipe", "pipe", "pipe"] });
      p.stdout.on("data", (d) => { this.out += d.toString(); });
      p.on("close", (code) => { this.code = code; resolve(this); });
      if (input) p.stdin.write(input);
      p.stdin.end();
    });
  }
}

class Runner extends EventEmitter {
  constructor(limit) { super(); this.limit = limit; this.active = 0; this.maxActive = 0; this.done = []; }
  async runAll(tasks, input) {
    const queue = tasks.slice();
    const worker = async () => {
      while (queue.length) {
        const t = queue.shift();
        this.active++; this.maxActive = Math.max(this.maxActive, this.active);
        await t.run(input);
        this.active--;
        this.done.push(t);
        this.emit("done", t);
      }
    };
    const ws = [];
    for (let i = 0; i < this.limit; i++) ws.push(worker());
    await Promise.all(ws);
    return this.done;
  }
}

async function main() {
  const argv = process.argv.slice(2);
  let limit = 2, input = "";
  const cmds = [];
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === "-j") limit = parseInt(argv[++i], 10);
    else if (argv[i] === "--stdin") input = argv[++i] + "\n";
    else cmds.push(argv[i]);
  }
  const tasks = cmds.map((c, i) => new Task(i + 1, c));
  const r = new Runner(limit);
  let events = 0;
  r.on("done", () => { events++; });
  await r.runAll(tasks, input);
  for (const t of tasks) console.log(`#${t.id} ${t.ok ? "ok  " : "fail"} code=${t.code} out=${JSON.stringify(t.out.trim())}`);
  console.log(`events=${events} maxActive<=${limit}:${r.maxActive <= limit} failed=${tasks.filter((t) => !t.ok).length}`);
  const s = spawnSync("sh", ["-c", "printf '%s' \"$0\"; exit 4", "sync-arg"], { encoding: "utf8" });
  console.log(`sync status=${s.status} stdout=${s.stdout}`);
}
main();
