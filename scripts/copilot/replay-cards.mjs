// Replays every card call of a finished moment-run with the current prompts, model settings and card filters (the real
// answerRunner and mainCall), and writes one sheet to grade by hand. Cheapest honest check of a prompt or model change:
// it keeps the recorded lookup, so it says nothing about when a card starts. Without --pay it prints the price and stops.
//
//   node scripts/copilot/replay-cards.mjs --run <dir> [--only contract,vendor] [--kind live|check] [--max-cost 0.05] [--pay]
//        [--body '{"reasoning":{"effort":"low"}}']   merged over every request, to try a setting (no backup call then)
import fs from "node:fs";
import path from "node:path";
import { createRequire } from "node:module";
const require = createRequire(import.meta.url);
const root = path.resolve(import.meta.dirname, "../..");
require("dotenv").config({ path: path.join(root, ".env"), quiet: true });
const { buildSystemPrompt, STATEMENT_CHECK } = require("../../src/copilot/prompts/main.js");
const { createMainModel } = require("../../src/copilot/main/mainCall.js");
const { createAnswerRunner } = require("../../src/copilot/main/answerRunner.js");
const { DEFAULT_COPILOT_MODEL } = require("../../src/copilot/config/aiDefaults.js");

const argv = process.argv.slice(2);
const opt = (n, d) => (argv.includes(n) ? argv[argv.indexOf(n) + 1] : d);
const run = path.resolve(opt("--run"));
const only = opt("--only")?.split(",");
const maxCost = Number(opt("--max-cost", 0.05));
const labelDir = path.join(root, "copilot-logs/arena/labels");

const CHECK_TAIL = /Your reply starts with one line in exactly this form[\s\S]*$/;
const kindOf = (system, user) => {
  if (/pressed Help/.test(system)) return "help";
  if (/^You are a silent copilot\. The USER is in a live call/.test(system)) return "reply";
  return CHECK_TAIL.test(user) ? "check" : null;
};

const items = [];
for (const f of fs.readdirSync(run).filter((x) => x.endsWith(".json"))) {
  const name = f.slice(0, -5);
  const label = path.join(labelDir, f);
  if (!fs.existsSync(label) || (only && !only.includes(name))) continue;
  const { moments } = JSON.parse(fs.readFileSync(label, "utf8"));
  for (const c of JSON.parse(fs.readFileSync(path.join(run, f), "utf8")).trace) {
    if (c.type !== "answer_call" || typeof c.messages?.[1]?.content !== "string") continue;
    const [system, user] = c.messages.map((m) => m.content);
    const kind = kindOf(system, user);
    if (!kind) continue;
    if (opt("--kind") && (kind === "check" ? "check" : "live") !== opt("--kind")) continue;
    const cited = /\[S1 ·/.test(user);
    const tail =
      kind === "check"
        ? user.replace(CHECK_TAIL, () => STATEMENT_CHECK)
        : user.replace(/\nReply now[^\n]*$/, "\nReply now, starting with FACTS:.");
    items.push({
      name,
      kind,
      t: c.t,
      old: c.text,
      moment: kind === "check" ? null : moments.find((m) => c.t >= m.t - 1 && c.t <= m.to + 5),
      passages: user.match(/<passages>[\s\S]*<\/passages>/)?.[0] ?? "",
      focus: user.match(/Help with:\n([\s\S]*?)\n<\/question>/)?.[1] ?? "",
      messages: [
        {
          role: "system",
          content: buildSystemPrompt({ deliverable: kind, cited, needDeep: cited }),
        },
        { role: "user", content: tail },
      ],
    });
  }
}
const size = (i) => i.messages[0].content.length + i.messages[1].content.length;
const chars = items.reduce((a, i) => a + size(i), 0);
// DeepSeek V4.1 Flash on Relace: $0.02 in, $0.10 out per million tokens, thinking included in the 900.
const estimate = (chars / 4) * 2e-8 + items.length * 900 * 1e-7;
console.log(
  `${items.length} calls to ${DEFAULT_COPILOT_MODEL}, about $${estimate.toFixed(3)} (cap $${maxCost})`
);
if (!argv.includes("--pay")) process.exit(0);

const patch = opt("--body") && JSON.parse(opt("--body"));
const real = createMainModel({
  apiKey: process.env.OPENROUTER_API_KEY,
  model: DEFAULT_COPILOT_MODEL,
  ...(patch && {
    backupMs: () => null,
    fetchImpl: (url, init) =>
      fetch(url, { ...init, body: JSON.stringify({ ...JSON.parse(init.body), ...patch }) }),
  }),
});
let spent = 0;
const rows = [];
const todo = [...items.keys()];
async function one(n) {
  const it = items[n];
  let raw = null;
  const events = [];
  const runner = createAnswerRunner({
    emit: (e) => events.push(e),
    model: async (o) => {
      raw = await real({ ...o, messages: it.messages });
      spent += raw.usage?.cost ?? 0;
      return raw;
    },
  });
  await runner.run({
    id: "x",
    deliverable: it.kind,
    tier: "fast",
    web: false,
    proactive: it.kind !== "help",
    silentSkip: it.kind === "check",
    focus: it.focus,
    context: { meeting: {}, summary: "", transcript: [], contextSeconds: 0, thread: [] },
    // planned: the recorded call was made, so the local "is it worth checking" filter already let it pass
    prepare: async () => ({ passages: it.passages, planned: true, files: ["x"] }),
  }).done;
  const { messages: _m, passages: _p, ...rest } = it;
  const end = events.findLast((e) => /^card_(done|skip|error)$/.test(e.type));
  rows[n] = {
    ...rest,
    end,
    raw: raw?.text,
    cost: raw?.usage?.cost,
    first: end?.timing?.firstVisibleMs,
    think: raw?.usage?.completion_tokens_details?.reasoning_tokens,
    finish: raw?.finishReason,
  };
}
await Promise.all(
  Array.from({ length: 12 }, async () => {
    while (todo.length && spent < maxCost) await one(todo.shift());
  })
);

const out = path.join(run, `replay-${Date.now()}`);
const done = rows.filter(Boolean);
fs.writeFileSync(`${out}.json`, JSON.stringify(done, null, 1));
const flat = (text, max) => String(text).replace(/\n+/g, " / ").slice(0, max);
const sheet = done.map((r, i) => {
  const card = r.end?.type === "card_done";
  return [
    `## ${i} ${r.name} ${r.t}s ${r.kind} ${r.moment ? `[${r.moment.id}, ${r.moment.need}]` : ""} first ${r.first ?? "-"} ms, thought ${r.think}, ${r.finish}`,
    `ASKED ${r.focus.slice(-300)}`,
    r.moment && `WANT ${r.moment.facts.join("; ") || "-"} | NOT ${r.moment.not.join("; ") || "-"}`,
    card
      ? `NEW ${r.end.title}\n${r.end.body}`
      : `NEW ${r.end?.type}: ${r.end?.reason ?? r.end?.message}\nRAW ${flat(r.raw, 400)}`,
    `OLD ${flat(r.old.replace(/^FACTS:[^\n]*\n/, ""), 500)}`,
  ]
    .filter(Boolean)
    .join("\n");
});
fs.writeFileSync(`${out}.md`, `${sheet.join("\n\n")}\n`);
const first = done
  .map((r) => r.first)
  .filter(Boolean)
  .sort((a, b) => a - b);
console.log(
  `${done.length} done, spent $${spent.toFixed(4)}, first words median ${first[first.length >> 1]} ms, p90 ${first[Math.floor(first.length * 0.9)]} ms. Grade: ${path.relative(root, out)}.md`
);
