// Replays only the labelled questions of a finished moment-run with the current live prompt, several ways and several
// times each, and writes a sheet to grade by hand (never a paid judge). Cents instead of whole meetings. Without --pay it
// only prints how many calls it would make and what they would cost.
//
//   node scripts/copilot/answer-bench.mjs --run <dir> [--efforts none,low,medium] [--n 2] [--model <id>] [--need must,ok]
//        [--provider relace/prime] [--note "extra line for the system prompt"]
//        [--moments client1/tracking,yeti/y4] [--max-cost 0.05] [--pay]
import fs from "node:fs";
import path from "node:path";
import { createRequire } from "node:module";
const require = createRequire(import.meta.url);
const root = path.resolve(import.meta.dirname, "../..");
require("dotenv").config({ path: path.join(root, ".env"), quiet: true });
const { buildSystemPrompt } = require("../../src/copilot/prompts/main.js");

const argv = process.argv.slice(2);
const opt = (n, d) => (argv.includes(n) ? argv[argv.indexOf(n) + 1] : d);
const run = path.resolve(opt("--run"));
const arena = path.join(root, "copilot-logs/arena");
const efforts = opt("--efforts", "none,low").split(",");
const N = Number(opt("--n", 2));
const model = opt("--model", "anthropic/claude-haiku-5.5");
const needs = opt("--need", "must,ok").split(",");
const only = opt("--moments")?.split(",");
const maxCost = Number(opt("--max-cost", 0.05));
const provider = opt("--provider");
const note = opt("--note", "");
let spent = 0;

const post = (body) =>
  fetch("https://openrouter.ai/api/v1/chat/completions", {
    method: "POST",
    headers: {
      Authorization: `Bearer ${process.env.OPENROUTER_API_KEY}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({ usage: { include: true }, ...body }),
    signal: AbortSignal.timeout(60_000),
  });

async function answer(messages, effort) {
  const t0 = Date.now();
  const res = await post({
    model,
    stream: true,
    max_tokens: 2400,
    messages,
    reasoning: effort === "none" ? { enabled: false } : { effort },
    ...(provider ? { provider: { only: [provider] } } : {}),
  });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  let text = "",
    first = null,
    buf = "",
    think = 0,
    served = "",
    cost = 0;
  const dec = new TextDecoder();
  for await (const chunk of res.body) {
    buf += dec.decode(chunk, { stream: true });
    const lines = buf.split("\n");
    buf = lines.pop();
    for (const l of lines) {
      if (!l.startsWith("data: {")) continue;
      const d = JSON.parse(l.slice(6));
      served = d.provider ?? served;
      text += d.choices?.[0]?.delta?.content ?? "";
      if (first == null && /TITLE:[^\n]*\n/.test(text)) first = Date.now() - t0;
      if (d.usage) {
        cost = d.usage.cost ?? 0;
        spent += cost;
        think = d.usage.completion_tokens_details?.reasoning_tokens ?? 0;
      }
    }
  }
  return {
    effort,
    first,
    ms: Date.now() - t0,
    think,
    served,
    cost,
    note: !!note,
    raw: text,
  };
}

const items = [];
for (const f of fs.readdirSync(path.join(arena, "labels")).filter((f) => f !== "public.json")) {
  const l = JSON.parse(fs.readFileSync(path.join(arena, "labels", f), "utf8"));
  const file = path.join(run, `${l.name}.json`);
  if (!fs.existsSync(file)) continue;
  const calls = JSON.parse(fs.readFileSync(file, "utf8")).trace.filter(
    (t) =>
      t.type === "answer_call" &&
      /^You are a silent copilot/.test(t.messages[0].content) &&
      typeof t.messages[1].content === "string"
  );
  for (const m of l.moments.filter(
    (m) => m.q && (only ? only.includes(`${l.name}/${m.id}`) : needs.includes(m.need))
  )) {
    const call = calls.filter((c) => c.t >= m.t - 1 && c.t <= m.to + 5).at(0);
    if (call)
      items.push({
        l,
        m,
        call,
        help: /pressed Help/.test(call.messages[0].content),
        user: call.messages[1].content.replace(
          /\nReply now[^\n]*$/,
          "\nReply now, starting with FACTS:."
        ),
      });
    else console.log(`${l.name} ${m.id}: no live question call in this run`);
  }
}

// Haiku's list price; thinking and answer together stay near 700 tokens.
const estimate =
  items.reduce((a, i) => a + (i.user.length + 7000) / 4 / 1e7 + 700 * 5e-7, 0) * efforts.length * N;
console.log(
  `${items.length} moments, ${items.length * efforts.length * N} calls to ${model}, about $${estimate.toFixed(3)} at Haiku's price`
);
if (!argv.includes("--pay")) {
  console.log("Dry run: nothing was sent. Add --pay to run it.");
  process.exit(0);
}
const rows = [];
const todo = items.flatMap((it) =>
  efforts.flatMap((e) => Array.from({ length: N }, () => ({ it, e })))
);
// A few at a time: hundreds of calls at once make every first word look seconds late.
await Promise.all(
  Array.from({ length: Number(opt("--parallel", 3)) }, async () => {
    while (todo.length && spent < maxCost) {
      const { it, e } = todo.shift();
      const system = buildSystemPrompt({
        deliverable: it.help ? "help" : "reply",
        cited: /\[S1 ·/.test(it.user),
      });
      const got = await answer(
        [
          { role: "system", content: note ? `${system}\n${note}` : system },
          { role: "user", content: it.user },
        ],
        e
      ).catch((err) => ({ effort: e, error: err.message }));
      rows.push({
        name: it.l.name,
        id: it.m.id,
        q: it.m.q,
        facts: it.m.facts,
        not: it.m.not,
        before: it.call.text,
        ...got,
      });
      if (/ 402/.test(got.error ?? "")) todo.length = 0; // out of credit: every further call would fail too
    }
  })
);
const key = (r) => `${r.name} ${r.id}`;
rows.sort((a, b) => key(a).localeCompare(key(b)));
const out = path.join(run, `bench-${Date.now()}`);
fs.writeFileSync(`${out}.json`, JSON.stringify(rows, null, 1));
fs.writeFileSync(
  `${out}.md`,
  rows
    .map(
      (r) =>
        `## ${key(r)} (${r.effort}, first ${r.first} ms)\n${r.q}\nExpected: ${r.facts.join("; ") || "-"}\nMust not: ${r.not.join("; ") || "-"}\n\n${r.error ? `FAILED ${r.error}` : r.raw}\n\nBefore: ${r.before.replace(/\n+/g, " / ")}\n`
    )
    .join("\n")
);
const first = rows
  .map((r) => r.first)
  .filter(Boolean)
  .sort((a, b) => a - b);
console.log(
  `${rows.length} answers, first words median ${first[first.length >> 1]} ms, spent $${spent.toFixed(4)}. Read and grade: ${path.relative(root, out)}.md`
);
