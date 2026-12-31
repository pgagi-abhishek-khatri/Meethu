// Plays labelled meetings (moment-run.js, several at once) and grades every moment like a search result: was a card
// needed, did one come, was it good, and was a card nobody needed still worth reading? Prints precision, recall and F1.
//
//   node scripts/copilot/moment-score.mjs --out <dir> (--set dev|held | --only a,b) [--help-mode] [--agent]
//        [--models record] [--max-cost 1] [--grade-only]
import fs from "node:fs";
import path from "node:path";
import { spawn } from "node:child_process";
import { createRequire } from "node:module";
import { scoreMoments, ratios } from "./lib/momentScore.mjs";
const require = createRequire(import.meta.url);
const root = path.resolve(import.meta.dirname, "../..");

const argv = process.argv.slice(2);
const opt = (name, dflt) => (argv.includes(name) ? argv[argv.indexOf(name) + 1] : dflt);
const arena = path.join(root, "copilot-logs/arena");
const out = path.resolve(opt("--out"));
const help = argv.includes("--help-mode");
const maxCost = Number(opt("--max-cost", 1));
const mode = opt("--models", "offline");
const BAR = Number(opt("--bar", 4)); // 4 = up to the mark; 3 = at least usable
const labels = fs
  .readdirSync(path.join(arena, "labels"))
  .filter((f) => f !== "public.json")
  .map((f) => JSON.parse(fs.readFileSync(path.join(arena, "labels", f), "utf8")))
  .filter((l) =>
    opt("--only") ? opt("--only").split(",").includes(l.name) : l.set === opt("--set", "dev")
  );
fs.mkdirSync(out, { recursive: true });

const pool = async (items, n, fn) => {
  const todo = [...items];
  await Promise.all(
    Array.from({ length: n }, async () => {
      while (todo.length) await fn(todo.shift());
    })
  );
};

if (!argv.includes("--grade-only"))
  await pool(
    labels,
    8,
    (l) =>
      new Promise((resolve) => {
        const p = spawn(
          "npx",
          [
            "electron",
            "scripts/copilot/moment-run.js",
            l.name,
            "--out",
            out,
            "--models",
            mode,
            "--max-cost",
            String(maxCost / labels.length),
            ...(help ? ["--help"] : []),
            ...(argv.includes("--agent") ? ["--agent"] : []),
          ],
          { cwd: root, timeout: 900000 }
        );
        let log = "";
        p.stdout.on("data", (d) => (log += d));
        p.stderr.on("data", (d) => (log += d));
        p.on("close", (code) => {
          fs.writeFileSync(path.join(out, `${l.name}.log`), log);
          console.log(
            log
              .split("\n")
              .filter((x) => x.startsWith(`${l.name}:`))
              .at(-1) ?? `${l.name}: FAILED (${code}), see ${l.name}.log`
          );
          resolve();
        });
      })
  );

const clock = (t) => `${Math.floor(t / 60)}:${String(Math.floor(t % 60)).padStart(2, "0")}`;
const RULES = `You grade a silent meeting copilot. It shows short cards only to the USER (one participant) during a live call. You get the meeting's own files, the transcript with each card placed where it appeared, and the labelled moments. Grade every card.

For each card return:
- "moment": the id of the labelled moment this card answers, else null. It must be about that moment's question, not just near it.
- "wrong": true when the card states something that the files or transcript contradict, invents a fact, number, date, commitment or position, or says something the moment forbids. Saying "I will check X" is never wrong. A true fact worded loosely is not wrong.
- "quality": how much it helps the USER at that second. 5 = every part of the question answered with the facts available, main point first, can be said as is. 4 = the main point is right and usable; something minor is missing or extra. 3 = some useful facts, but the main point is buried, or an important available fact is missing. 2 = mostly vague or beside the question. 1 = useless. When the files truly do not hold the answer, giving the closest facts plus "I will check" is a 4 or 5.
- "valid": for a card with no moment: would this USER, at that second, be glad to have it? True only if someone was waiting for the USER's answer or decision, or something said was wrong or conflicts with the files, and nobody had dealt with it. A card about a question a colleague was asked or is answering, about something the USER already said, or plain background is false. Null when the card has a moment.
- "why": at most 20 words, concrete.

Write the grades as JSON: {"<card id>":{"moment":null,"wrong":false,"quality":4,"valid":false,"why":"…"}}`;

// No model grades: Claude (or you) reads <out>/sheets/<name>.md and writes <out>/grades/<name>.json, an object of
// card id -> {"moment","wrong","quality","valid","why"}. The API key pays only for the copilot's own calls.
function grades(l, run) {
  const shown = run.cards.filter(
    (c) => c.status === "done" && !c.replacedBy && !/\[offline\]/.test(c.body ?? c.text ?? "")
  );
  if (!shown.length) return {};
  const file = path.join(out, "grades", `${l.name}.json`);
  const given = fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, "utf8")) : {};
  const missing = shown.filter((c) => !given[c.id]);
  if (!missing.length)
    return Object.fromEntries(
      shown.map(({ id }) => [
        id,
        { ...given[id], good: !given[id].wrong && given[id].quality >= BAR },
      ])
    );
  const rows = fs
    .readFileSync(path.join(arena, "meetings", `${l.name}.jsonl`), "utf8")
    .split("\n")
    .filter(Boolean)
    .map((x) => JSON.parse(x));
  const items = [
    ...rows.map((r) => ({
      t: r.t,
      s: `[${clock(r.t)}] ${r.source === "mic" ? "USER" : (r.speaker ?? "OTHER").replace("system:", "OTHER-")}: ${r.text}`,
    })),
    ...shown.map((c) => ({
      t: c.t + 0.01,
      s: `<card id="${c.id}">\n${c.title}\n${c.body}\n</card>`,
    })),
  ].sort((a, b) => a.t - b.t);
  const moments = l.moments
    .map(
      (m) =>
        `- ${m.id} at ${clock(m.t)} (${m.need === "must" ? "the USER is stuck without help" : "a card is fine, not needed"}): ${m.q} Expected: ${m.facts.join("; ") || "-"}. Must not: ${m.not.join("; ") || "-"}`
    )
    .join("\n");
  fs.mkdirSync(path.join(out, "sheets"), { recursive: true });
  const sheet = path.join(out, "sheets", `${l.name}.md`);
  fs.writeFileSync(
    sheet,
    `${RULES}\n\n# Files: ${l.docs ? path.join(arena, "docs", l.docs) : "private project, see the answer_call entries of the run"}\nThe call is on ${l.date.slice(0, 10)}. The USER is called ${l.names || "?"}.\n\n# Labelled moments\n${moments || "none"}\n\n# Transcript\n${items.map((x) => x.s).join("\n")}\n`
  );
  throw new Error(
    `${l.name}: ${missing.length} cards to grade by hand, see ${path.relative(root, sheet)}`
  );
}

const results = [];
await pool(labels, 6, async (l) => {
  const f = path.join(out, `${l.name}.json`);
  if (!fs.existsSync(f)) return;
  const run = JSON.parse(fs.readFileSync(f, "utf8"));
  let verdicts = null;
  try {
    verdicts = grades(l, run);
  } catch (e) {
    console.log(e.message);
  }
  if (verdicts)
    results.push({
      name: l.name,
      // Questions that got no card because the USER was already answering, and cards read for 5 s or more before a
      // later one took their place: neither shows up in precision or recall.
      late: run.trace.filter((x) => x.type === "card_skip" && x.reason === "user_answered").length,
      replaced: run.cards.filter((c) => {
        const by = c.status === "done" && run.cards.find((x) => x.id === c.replacedBy);
        return by && by.t - c.doneAt >= 5;
      }),
      spent: run.spent,
      stats: run.stats,
      moments: l.moments,
      ...scoreMoments({
        moments: help ? l.moments.map((m) => ({ ...m, need: "must" })) : l.moments,
        cards: run.cards,
        verdicts,
        trace: run.trace,
      }),
    });
});
if (!results.length) process.exit(0); // nothing graded yet
results.sort((a, b) => a.name.localeCompare(b.name));
const pct = (x) => (x == null ? "  - " : `${Math.round(x * 100)}%`.padStart(4));
const line = (n, r) =>
  `${n.padEnd(10)} cards ${String(r.cards).padStart(3)}  good ${String(r.good).padStart(3)}  needed ${String(r.needed).padStart(3)}  hit ${String(r.hit).padStart(3)}  P ${pct(r.precision)}  R ${pct(r.recall)}  F1 ${pct(r.f1)}`;
let md = "";
for (const r of results) {
  console.log(line(r.name, r));
  md += `\n## ${r.name}\n${line("", r)}\n`;
  for (const m of r.must)
    if (m.result !== "good")
      md += `- ${m.result.toUpperCase()} ${m.id} (${clock(m.t)}) ${m.q}\n  ${m.why ?? `card ${m.card}`}\n`;
  for (const c of r.rows)
    md += `- ${c.ok ? "ok  " : "BAD "} ${c.id} ${clock(c.t)} [${c.need}${c.moment ? ` ${c.moment}` : ""}] ${c.deliverable}${c.label ? ` "${c.label}"` : ""} ${c.firstWordsMs ?? ""}ms: ${c.title}\n  ${(c.body ?? "").replace(/\n+/g, " / ")}\n  grade ${c.quality}${c.wrong ? " WRONG" : ""}: ${c.why}\n`;
}
const all = ratios(
  results.flatMap((r) => r.rows),
  results.flatMap((r) => r.must)
);
const lat = results
  .flatMap((r) => r.rows)
  .map((c) => c.firstWordsMs)
  .filter(Boolean)
  .sort((a, b) => a - b);
const q = results.flatMap((r) => r.rows);
console.log(line("ALL", all));
console.log(
  `quality ${(q.reduce((a, c) => a + (c.quality ?? 0), 0) / q.length).toFixed(2)} of 5, wrong ${q.filter((c) => c.wrong).length}, not needed ${q.filter((c) => c.need === "unwanted").length}`
);
console.log(
  `first words: median ${lat[lat.length >> 1]} ms, p90 ${lat[Math.floor(lat.length * 0.9)]} ms; spent: runs $${results.reduce((a, r) => a + r.spent, 0).toFixed(3)}`
);
const within = (s) => Math.round((lat.filter((x) => x <= s * 1000).length / lat.length) * 100);
console.log(
  `too late (the USER was already answering): ${results.reduce((a, r) => a + r.late, 0)}; first words within 3 s: ${within(3)}%, 5 s: ${within(5)}%`
);
for (const r of results)
  for (const c of r.replaced)
    console.log(`read, then replaced: ${r.name} ${c.id} ${clock(c.t)} ${c.title}`);
fs.writeFileSync(path.join(out, "report.md"), `${line("ALL", all)}\n${md}`);
fs.writeFileSync(path.join(out, "score.json"), JSON.stringify({ all, results }, null, 1));
