// Plays a set of meetings through meeting-sim.js side by side, then reports them all (meeting-report.mjs).
//
//   node scripts/copilot/meeting-sim-batch.mjs                       every scenario in test/copilot/fixtures/scenarios
//   node scripts/copilot/meeting-sim-batch.mjs --set copilot-logs/sim-set.json --parallel 4 --judge
//   node scripts/copilot/meeting-sim-batch.mjs --ui -- --speed 2   (after --: passed to every run)
//
// A set file: [{ "name": "supplier", "meeting": "copilot-logs/sessions/x.jsonl", "args": ["--help-at", "5:21"] }].
// Runs go to --out (default copilot-logs/sim/batch-<time>/<name>). Exit code 1 when any run fails its checks.
import { spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.join(path.dirname(fileURLToPath(import.meta.url)), "../..");
const argv = process.argv.slice(2);
const dash = argv.indexOf("--");
const own = dash >= 0 ? argv.slice(0, dash) : argv;
const passThrough = dash >= 0 ? argv.slice(dash + 1) : [];
const opt = (n) => (own.includes(n) ? own[own.indexOf(n) + 1] : null);
const parallel = Math.max(1, Number(opt("--parallel")) || 3);
const stamp = new Date().toISOString().replace(/[:.]/g, "-").slice(0, 16);
const outRoot = path.resolve(opt("--out") ?? path.join(root, "copilot-logs", "sim", `batch-${stamp}`));

const scenarios = path.join(root, "test/copilot/fixtures/scenarios");
const set = opt("--set")
  ? JSON.parse(fs.readFileSync(opt("--set"), "utf8"))
  : fs
      .readdirSync(scenarios)
      .filter((f) => f.endsWith(".jsonl"))
      .map((f) => ({ name: f.replace(/\.jsonl$/, ""), meeting: path.join(scenarios, f) }));
fs.mkdirSync(outRoot, { recursive: true });
console.log(`${set.length} meetings, ${parallel} at a time -> ${outRoot}`);

const electron = path.join(root, "node_modules/.bin/electron");
const runOne = (m) =>
  new Promise((resolve) => {
    const out = path.join(outRoot, m.name);
    const args = [
      path.join(root, "scripts/copilot/meeting-sim.js"),
      "--meeting",
      path.resolve(root, m.meeting),
      "--out",
      out,
      ...(own.includes("--ui") ? ["--ui"] : []),
      ...(m.args ?? []),
      ...passThrough,
    ];
    const log = fs.createWriteStream(`${out}.log`);
    const t = Date.now();
    // Linux: keep the machine from sleeping mid-meeting (a suspend makes the run's timings meaningless).
    const inhibit = process.platform === "linux" && spawnSync("which", ["systemd-inhibit"]).status === 0;
    const child = inhibit
      ? spawn("systemd-inhibit", ["--what=sleep:idle", "--why=copilot meeting sim", electron, ...args], { cwd: root, stdio: ["ignore", "pipe", "pipe"] })
      : spawn(electron, args, { cwd: root, stdio: ["ignore", "pipe", "pipe"] });
    child.stdout.pipe(log);
    child.stderr.pipe(log);
    child.on("close", (code) => {
      console.log(`  ${m.name}: ${code === 0 ? "done" : `exit ${code}`} in ${Math.round((Date.now() - t) / 1000)} s`);
      resolve(code === 0 ? out : null);
    });
  });

const queue = [...set];
const done = [];
await Promise.all(
  Array.from({ length: Math.min(parallel, queue.length) }, async () => {
    while (queue.length) {
      const out = await runOne(queue.shift());
      if (out) done.push(out);
    }
  })
);
const report = spawnSync(
  process.execPath,
  [path.join(root, "scripts/copilot/meeting-report.mjs"), ...done, ...(own.includes("--judge") ? ["--judge"] : [])],
  { cwd: root, stdio: "inherit" }
);
process.exit(done.length < set.length || report.status ? 1 : 0);
