// Moment bench: replays recorded card moments with the current prompt rules, instead of a whole meeting.
//
//   node scripts/copilot/moment-bench.mjs <run dir...> [--only unasked|help|all] [--verdicts noise,wrong] [--ids run/j2,...] [--max-cost 0.3] [--web]
//
// Every judged answer_call in a run's trace is the exact request that made one card (or SKIP). The bench swaps the rule
// texts of copilot-logs/prompt-snapshot-before.json (SKIP_RULE, PROACTIVE_CHECK, BY_DELIVERABLE.*, as they were when
// the run was recorded) for their current values in src/copilot/prompts/main.js, sends only the requests that
// changed, and prints old -> new beside the judge's verdict on the old card (judge.json, when the run was judged).
// Calls go through the model cache in record mode, so a rerun with the same prompts costs nothing. Web search is
// off unless --web (a search adds cost and the rules under test rarely need it).
// Snapshot the rules before editing them:
//   node -e 'const m=require("./src/copilot/prompts/main.js");require("fs").writeFileSync("copilot-logs/prompt-snapshot-before.json",JSON.stringify({SKIP_RULE:m.SKIP_RULE,PROACTIVE_CHECK:m.PROACTIVE_CHECK,...Object.fromEntries(Object.entries(m.BY_DELIVERABLE).filter(([,v])=>typeof v==="string"))}))'
import fs from "node:fs";
import path from "node:path";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";

const require = createRequire(import.meta.url);
const root = path.join(path.dirname(fileURLToPath(import.meta.url)), "../..");
require("dotenv").config({ path: path.join(root, ".env"), quiet: true });
const { installModelCache } = require("./lib/modelCache.js");
const { createMainModel } = require(path.join(root, "src/copilot/main/mainCall.js"));
const prompts = require(path.join(root, "src/copilot/prompts/main.js"));

const argv = process.argv.slice(2);
const opt = (name, dflt) => (argv.includes(name) ? argv[argv.indexOf(name) + 1] : dflt);
const only = opt("--only", "all");
// --verdicts noise,wrong,keep: only cards the judge gave one of these verdicts (default: every judged card)
const verdicts = opt("--verdicts", null)?.split(",");
// --ids client-1128/j2,trading-1012a/j2: only these moments (run folder/card id)
const ids = opt("--ids", null)?.split(",");
const dirs = argv.filter((a) => fs.existsSync(path.join(a, "meta.json")));
const snapFile = path.join(root, "copilot-logs", "prompt-snapshot-before.json");
if (!dirs.length || !fs.existsSync(snapFile)) {
  console.log(fs.readFileSync(fileURLToPath(import.meta.url), "utf8").split("\n").filter((l) => l.startsWith("//")).join("\n"));
  process.exit(2);
}
const before = JSON.parse(fs.readFileSync(snapFile, "utf8"));
const current = { SKIP_RULE: prompts.SKIP_RULE, PROACTIVE_CHECK: prompts.PROACTIVE_CHECK, ...prompts.BY_DELIVERABLE };
const swaps = Object.entries(before).filter(([k, v]) => typeof current[k] === "string" && current[k] !== v);
console.log(`changed rules: ${swaps.map(([k]) => k).join(", ") || "none"}`);

const cache = installModelCache({
  dir: path.join(root, "copilot-logs", "model-cache"),
  mode: "record",
  maxCost: Number(opt("--max-cost", 0.3)),
  log: (m) => console.log(m),
});
const stream = createMainModel({ apiKey: process.env.OPENROUTER_API_KEY, model: "anthropic/claude-sonnet-5.5" });

const readJsonl = (f) =>
  fs.readFileSync(f, "utf8").split("\n").filter(Boolean).map((l) => {
    try {
      return JSON.parse(l);
    } catch {
      return {};
    }
  });
const head = (t) => String(t ?? "").trim().split("\n")[0].slice(0, 70);

const jobs = [];
for (const dir of dirs) {
  const trace = fs.readdirSync(path.join(dir, "sessions")).flatMap((f) => readJsonl(path.join(dir, "sessions", f)));
  const judge = fs.existsSync(path.join(dir, "judge.json")) ? JSON.parse(fs.readFileSync(path.join(dir, "judge.json"), "utf8")) : null;
  const verdict = new Map((judge?.verdicts ?? []).map((v) => [v.id, v.verdict]));
  for (let i = 0; i < trace.length; i++) {
    const call = trace[i];
    if (call.type !== "answer_call" || call.tier === "recap") continue;
    const next = trace.slice(i + 1).find((r) => r.type === "card_done" || r.type === "card_skip");
    const text = JSON.stringify(call.messages);
    const proactive = text.includes(JSON.stringify(before.SKIP_RULE).slice(1, -1));
    if (only === "unasked" && !proactive) continue;
    if (only === "help" && call.tier !== "help") continue;
    let changed = false;
    const messages = call.messages.map((m) => {
      if (typeof m.content !== "string") return m;
      let c = m.content;
      for (const [k, v] of swaps) if (c.includes(v)) ((c = c.split(v).join(current[k])), (changed = true));
      return { ...m, content: c };
    });
    if (!changed) continue;
    const v = verdict.get(next?.id);
    if (!v || (verdicts && !verdicts.includes(v))) continue; // judged cards only: old verdict -> new answer
    if (ids && !ids.includes(`${path.basename(path.resolve(dir))}/${next?.id}`)) continue;
    jobs.push({ run: path.basename(path.resolve(dir)), id: next?.id, verdict: verdict.get(next?.id) ?? (next?.type === "card_skip" ? "(skipped)" : "–"), old: call.text, call, messages });
  }
}
console.log(`${jobs.length} moments to replay`);

const out = [];
for (const j of jobs) {
  try {
    const r = await stream({ messages: j.messages, tier: j.call.tier, web: argv.includes("--web") && j.call.web === true });
    out.push({ ...j, new: r.text });
  } catch (e) {
    out.push({ ...j, new: `ERROR ${e.message}` });
  }
  const o = out.at(-1);
  console.log(`${o.run} ${o.id} [${o.verdict}]\n   old: ${head(o.old)}\n   new: ${head(o.new)}`);
}
const isSkip = (t) => /^\s*SKIP\b/.test(t ?? "");
const tally = {};
for (const o of out) {
  const k = `${o.verdict}: ${isSkip(o.old) ? "skip" : "card"} -> ${isSkip(o.new) ? "skip" : "card"}`;
  tally[k] = (tally[k] ?? 0) + 1;
}
console.log("\n", tally);
const file = path.join(root, "copilot-logs", `moment-bench-${new Date().toISOString().replace(/[:.]/g, "-").slice(0, 19)}.json`);
fs.writeFileSync(file, JSON.stringify(out.map(({ call, messages, ...o }) => o), null, 1));
const st = cache.stats;
console.log(`saved ${path.relative(root, file)} · ${st.hits} from cache, ${st.recorded} paid ($${st.spent.toFixed(3)}), ${st.offline} over the cap`);
