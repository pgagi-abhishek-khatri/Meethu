// Focus eval: replays saved meetings through the real engine (fake clock, real models) and scores it against
// hand-made labels (docs/copilot/FOCUS_PLAN.md Part 4). Costs real tokens.
//   node scripts/copilot/focus-eval.mjs --mode guard|ondemand|live --labels <dir> --out <run.json>
//     [--taps labels|none|"m1:43,87"] [--cover "m1:85"] [--project NAME] [--judge] meeting.jsonl ...
// --project needs Electron's Node (better-sqlite3):  ELECTRON_RUN_AS_NODE=1 npx electron scripts/copilot/focus-eval.mjs ...
import { createRequire } from "node:module";
import path from "node:path";
import fs from "node:fs";
import { fileURLToPath } from "node:url";
import {
  scoreUnasked,
  helpTiming,
  summariseHelp,
  unjudgedCards,
  scoreLedger,
  scoreInterrupts,
} from "./lib/focusScore.mjs";

const require = createRequire(import.meta.url);
const root = path.join(path.dirname(fileURLToPath(import.meta.url)), "../..");
require("dotenv").config({ path: path.join(root, ".env"), quiet: true });
const { createEngine } = require(path.join(root, "src/copilot/main/engine"));
const { fakeClock } = require(path.join(root, "test/copilot/helpers"));
const { createLiquidClient } = require(path.join(root, "src/copilot/core/decision/liquidClient"));
const { getDecisionEnv } = require(path.join(root, "src/copilot/core/decision/config"));
const { getCopilotAiConfig } = require(path.join(root, "src/copilot/config/aiDefaults"));
const { createMainModel } = require(path.join(root, "src/copilot/main/mainCall"));

// ---------------------------------------------------------------- args
const argv = process.argv.slice(2);
const opt = (name, def = null) => {
  const i = argv.indexOf(`--${name}`);
  return i < 0 ? def : argv[i + 1];
};
const flag = (name) => argv.includes(`--${name}`);
const valueFlags = new Set([
  "mode",
  "labels",
  "out",
  "taps",
  "cover",
  "project",
  "store",
  "judge-model",
]);
const files = argv.filter((a, i) => !a.startsWith("--") && !valueFlags.has(argv[i - 1]?.slice(2)));
const MODE = opt("mode", "live");
const LABELS = opt("labels", "copilot-logs/focus-eval/labels");
const OUT = opt("out", "copilot-logs/focus-eval/runs/run.json");
const TAPS = opt("taps", "none");
const COVER = opt("cover", "");
const PROJECT = opt("project");
const JUDGE = flag("judge");
const JUDGE_MODEL = opt("judge-model", process.env.JUDGE_MODEL || "anthropic/claude-opus-5.5");
if (!files.length) {
  console.error("usage: focus-eval.mjs --mode ... --out run.json meeting.jsonl ...");
  process.exit(2);
}

// ---------------------------------------------------------------- project (real store copy)
let rag = null;
const ragCalls = [];
let projectInfo = null;
if (PROJECT) {
  const { openStore } = require(path.join(root, "src/copilot/main/store"));
  const { createEmbedClient } = require(path.join(root, "src/copilot/rag/embedClient"));
  const { createRetriever } = require(path.join(root, "src/copilot/rag/retrieve"));
  const { createRagLog } = require(path.join(root, "src/copilot/rag/ragLog"));
  const src = opt("store", path.join(process.env.HOME, ".config/Meethu-development/copilot.db"));
  const dir = path.join(root, "copilot-logs/focus-eval/store");
  fs.mkdirSync(dir, { recursive: true });
  fs.copyFileSync(src, path.join(dir, "copilot.db"));
  const store = openStore({ dbPath: path.join(dir, "copilot.db") });
  const p = store.projects.list().find((x) => x.name.toLowerCase() === PROJECT.toLowerCase());
  if (!p) throw new Error(`no project named ${PROJECT}`);
  projectInfo = { id: p.id, name: p.name };
  const embed = createEmbedClient({ apiKey: process.env.OPENROUTER_API_KEY });
  const r = createRetriever({
    rag: store.rag,
    clients: () => ({ embed }),
    log: createRagLog({ dir, now: Date.now }),
  });
  const pid = p.id;
  rag = {
    hasIndex: () => r.hasIndex([pid]),
    catalog: () => r.catalog([pid]),
    catalogLines: () => r.catalogLines?.([pid]),
    writerCatalog: () => r.writerCatalog?.([pid]),
    prefetch: (q) => r.prefetch(q, [pid]),
    retrieve: async (o) => {
      const res = await r.retrieve({ ...o, projectIds: [pid] });
      ragCalls.push({ query: o.query, why: o.why, ms: res.ms, used: res.used, passages: res.text });
      return res;
    },
  };
}

// ---------------------------------------------------------------- judge
async function chat(model, messages, maxTokens = 1500) {
  const res = await fetch("https://openrouter.ai/api/v1/chat/completions", {
    method: "POST",
    headers: {
      Authorization: `Bearer ${process.env.OPENROUTER_API_KEY}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({ model, messages, max_tokens: maxTokens, temperature: 0 }),
  });
  const j = await res.json();
  if (!res.ok)
    throw new Error(`judge ${res.status}: ${JSON.stringify(j.error ?? j).slice(0, 200)}`);
  return j.choices?.[0]?.message?.content ?? "";
}
const jsonOf = (text) => {
  const m = /\{[\s\S]*\}|\[[\s\S]*\]/.exec(text);
  try {
    return m ? JSON.parse(m[0]) : null;
  } catch {
    return null;
  }
};
const RUBRIC = `Score 1-5. 5: answers what was just put to the USER, in words they could say now; correct against the transcript and project files; at most 5 lines; the Ask line (if any) is worth asking. 4: right answer, minor issue (a bit long, weak Ask). 3: on topic but generic ("common practice") or misses the actual question. 2: about something else, or restates what the other side just said. 1: wrong, or contradicts what the USER said next or the project files.`;

async function judgeHelp({ label, card, lines, after }) {
  const prompt = `You grade a live-meeting copilot card. ${RUBRIC}\n\nTranscript before the card (USER = the person being helped):\n${lines.join("\n")}\n\nWhat was said right after:\n${after.join("\n")}\n\nIdeal card for this moment: ${label?.ideal ?? "(none given)"}\nMust not: ${(label?.must_not ?? []).join("; ") || "-"}\n\nCard shown:\n${card.title ?? ""}\n${card.body ?? ""}\n\nReply with JSON only: {"score":1-5,"why":"one sentence"}`;
  // A judge that thinks first can spend a small budget before writing the JSON: room to spare, one retry.
  let raw = "";
  for (let i = 0; i < 2; i++) {
    raw = await chat(JUDGE_MODEL, [{ role: "user", content: prompt }], 1500).catch((e) => String(e?.message));
    const j = jsonOf(raw);
    const score = Number(j?.score);
    if (score >= 1 && score <= 5) return { score, why: j.why ?? "" };
  }
  return { score: null, why: `unparsed: ${String(raw).slice(0, 120)}` };
}

async function judgeLedger({ labels, items, transcript }) {
  const prompt = `A copilot kept this running list of notes from a meeting. A human wrote the answer key. Match semantically, one-to-one.\n\nTranscript:\n${transcript}\n\nAnswer key:\n${labels.ledger.map((l) => `${l.id} [${l.kind}] ${l.text}`).join("\n")}\n\nCopilot items:\n${items.map((i) => `${i.id} [${i.kind}] ${i.text}`).join("\n")}\n\nReply with JSON only: {"matches":[{"label":"L1","item":"<item id>"}],"validity":{"<item id>":true|false}}. validity = whether the item is real and correct per the transcript (an item that merely isn't in the key can still be valid).`;
  const j = jsonOf(await chat(JUDGE_MODEL, [{ role: "user", content: prompt }], 4000));
  return { matches: j?.matches ?? [], validity: j?.validity ?? {} };
}

// ---------------------------------------------------------------- replay one meeting
async function replay(file) {
  const name = path.basename(file, ".jsonl");
  const rows = fs
    .readFileSync(file, "utf8")
    .trim()
    .split("\n")
    .map((l) => JSON.parse(l))
    .filter((r) => r.type === "segment");
  const labelsFile = path.join(LABELS, `${name}.labels.json`);
  const labels = fs.existsSync(labelsFile)
    ? JSON.parse(fs.readFileSync(labelsFile, "utf8"))
    : { help: [], ledger: [], quiet: [] };
  const t0 = Date.parse(rows[0].at);
  const clock = fakeClock(t0);
  const e = getDecisionEnv(process.env);
  const base = createLiquidClient({
    apiKey: e.apiKey,
    url: e.url,
    model: e.model,
    timeoutMs: 30000,
  });
  const ai = getCopilotAiConfig(process.env);
  const real = createMainModel({ apiKey: ai.apiKey, model: ai.model });
  let inflight = 0;
  const track =
    (fn) =>
    async (...a) => {
      inflight++;
      try {
        return await fn(...a);
      } finally {
        inflight--;
      }
    };
  let d1Errors = 0;
  const client = {
    systemOne: track(async (r) => {
      try {
        return await base.systemOne(r);
      } catch (err) {
        d1Errors++;
        throw err;
      }
    }),
  };
  const modelCalls = [];
  let answerErrors = 0;
  const main = track(async (r) => {
    const user = r.messages?.[1]?.content ?? "";
    const rec = {
      tier: r.tier,
      web: !!r.web,
      passages: (
        /Passages from the USER's project files[^\n]*\n\n([\s\S]*?)(?:\n\nSummary of|\n\nRecent transcript|$)/.exec(
          user
        )?.[1] ?? ""
      ).slice(0, 600),
      userChars: user.length,
    };
    const t = Date.now();
    try {
      const res = await real(r);
      rec.ms = Date.now() - t;
      rec.tokens = res.usage?.total_tokens ?? null;
      modelCalls.push(rec);
      return res;
    } catch (err) {
      answerErrors++;
      rec.error = err.code ?? err.message;
      modelCalls.push(rec);
      throw err;
    }
  });

  const transcript = []; // fed rows with their 1-based ids
  const out = { decisions: [], cards: [], ledger: [], interrupts: [], events: {} };
  const cards = new Map();
  let lastSeg = 0;
  const lineOf = (s) => `[${s.id}] ${s.source === "mic" ? "USER" : "OTHER"}: ${s.text}`;
  const engine = createEngine({
    env: { ...process.env, COPILOT_MAIN: "1", COPILOT_LOG: "1" },
    logDir: path.join(path.dirname(OUT), "trace", `${path.basename(OUT, ".json")}-${name}`),
    panel: {
      send(ev) {
        out.events[ev.type] = (out.events[ev.type] ?? 0) + 1;
        const t = clock.now();
        if (ev.type === "decision")
          out.decisions.push({
            t: Math.round((t - t0) / 1000),
            seg: lastSeg,
            kind: ev.decision.kind,
            why: (ev.decision.reasons ?? []).slice(-2).join(" | "),
            act: ev.decision.raw?.act,
          });
        if (ev.type === "card_start")
          cards.set(ev.id, {
            id: ev.id,
            seg: lastSeg,
            t,
            proactive: !!ev.proactive,
            deliverable: ev.deliverable,
            auto: ev.auto,
            replaces: ev.replaces ?? null,
            focus: ev.focus,
            context: transcript.slice(-6).map(lineOf),
          });
        if (ev.type === "card_done")
          out.cards.push({
            ...cards.get(ev.id),
            title: ev.title,
            body: ev.body,
            files: ev.files,
            firstTokenMs: ev.timing?.firstTokenMs ?? ev.timing?.firstVisibleMs ?? null,
            totalMs: ev.timing?.totalMs ?? null,
          });
        if (ev.type === "card_error")
          out.cards.push({ ...cards.get(ev.id), error: ev.code, message: ev.message });
        if (ev.type === "ledger")
          out.ledger.push({ t: Math.round((t - t0) / 1000), seg: lastSeg, items: ev.items });
        if (ev.type === "interrupt")
          out.interrupts.push({ t: Math.round((t - t0) / 1000), ...ev, seg: typeof ev.ref === "number" ? ev.ref : lastSeg });
      },
    },
    now: clock.now,
    setTimer: clock.setTimer,
    clearTimer: clock.clearTimer,
    client,
    mainModel: main,
    rag,
    llm: null,
    getSettings: () => ({
      apiKey: process.env.OPENROUTER_API_KEY,
      quiet: process.env.PACE || "normal",
      mode: MODE,
      userNames: "Abhishek, Abhi, Abshak",
    }),
  });
  const settle = async () => {
    do await new Promise((r) => setTimeout(r, 15));
    while (inflight > 0);
    await clock.advance(0);
  };
  const advanceTo = async (target) => {
    while (clock.now() < target) {
      await clock.advance(Math.min(250, target - clock.now()));
      await settle();
    }
  };

  // taps: the user pressing Help right after segment N
  const tapAt = new Map(); // seg id -> { cover }
  const tapSpec =
    TAPS === "labels"
      ? labels.help.map((h) => `${name}:${h.at_seg}`)
      : TAPS === "none"
        ? []
        : TAPS.split(",");
  for (const spec of tapSpec) {
    const [m, n] = spec.includes(":") ? spec.split(":") : [name, spec];
    if (m === name) tapAt.set(Number(n), { cover: false });
  }
  for (const spec of COVER ? COVER.split(",") : []) {
    const [m, n] = spec.split(":");
    if (m === name) tapAt.set(Number(n), { cover: true });
  }
  const taps = [];

  let id = 0;
  let prevAt = t0;
  for (const r of rows) {
    // Finals carry the time speech ended; a live call shows a partial from when it began (~350 ms a word),
    // which is what lets Guard see the USER already answering.
    const at = Date.parse(r.at);
    const words = r.text.split(/\s+/).filter(Boolean).length;
    const start = Math.max(prevAt, at - Math.min(8000, words * 350));
    if (start < at) {
      await advanceTo(start);
      engine.onPartial({ source: r.source, text: r.text.split(/\s+/).slice(0, 4).join(" ") });
    }
    await advanceTo(at);
    prevAt = at;
    id++;
    const seg = { id, source: r.source, text: r.text, at: Date.parse(r.at) };
    transcript.push(seg);
    lastSeg = id;
    engine.onFinal({ text: r.text, source: r.source, speaker: r.speaker, timestamp: clock.now() });
    const tap = tapAt.get(id);
    if (tap) {
      if (typeof engine.help !== "function") {
        taps.push({ seg: id, error: "engine.help is not implemented yet" });
      } else {
        const before = out.cards.length;
        const rec = { seg: id, at: clock.now(), cover: tap.cover, before };
        taps.push(rec);
        engine.help({ cover: tap.cover });
        await settle();
      }
    }
  }
  await advanceTo(clock.now() + 20000);
  const stats = engine.stats();
  engine.endSession();
  await settle();

  // ---- scoring
  const minutes = (Date.parse(rows.at(-1).at) - t0) / 60000;
  const unasked = scoreUnasked({ cards: out.cards.filter((c) => !c.error), labels, minutes });
  const interrupts = scoreInterrupts({ interrupts: out.interrupts, labels, minutes });
  const helpCards = out.cards.filter((c) => c.deliverable === "help" && !c.error);
  const helpItems = [];
  for (const tap of taps.filter((t) => !t.error)) {
    const label = labels.help.find((h) => h.at_seg === tap.seg);
    const card = helpCards.find((c) => c.seg >= tap.seg && c.t >= tap.at);
    if (!card) {
      helpItems.push({ seg: tap.seg, label: label?.id, missing: true });
      continue;
    }
    const timing = helpTiming({ tap, card, label, segs: transcript });
    const item = { seg: tap.seg, label: label?.id, ...timing, title: card.title, body: card.body };
    if (JUDGE) {
      const after = transcript
        .filter((s) => s.id > tap.seg)
        .slice(0, 6)
        .map(lineOf);
      Object.assign(item, await judgeHelp({ label, card, lines: card.context, after }));
    }
    helpItems.push(item);
  }
  const finalLedger = out.ledger.at(-1)?.items ?? [];
  let ledger = null;
  if (finalLedger.length || labels.ledger.length) {
    ledger = { items: finalLedger.length };
    if (JUDGE && finalLedger.length && labels.ledger.length) {
      const j = await judgeLedger({
        labels,
        items: finalLedger,
        transcript: transcript.map(lineOf).join("\n"),
      });
      ledger = {
        ...scoreLedger({ labels, matches: j.matches, items: finalLedger, validity: j.validity }),
        ...j,
      };
    }
  }
  const tokens = modelCalls.reduce((a, c) => a + (c.tokens ?? 0), 0);
  return {
    name,
    mode: MODE,
    project: projectInfo?.name ?? null,
    segments: rows.length,
    minutes: +minutes.toFixed(1),
    unasked,
    unjudged: unjudgedCards(out.decisions), // T12
    help: { ...summariseHelp(helpItems), items: helpItems },
    ledger,
    failures: { d1: d1Errors, answer: answerErrors },
    d1Calls: stats.d1Calls,
    answerTokens: tokens, // T14
    tokensPer10min: minutes ? Math.round((tokens * 10) / minutes) : null,
    events: out.events,
    cards: out.cards,
    interrupts,
    ledgerSnapshots: out.ledger,
    modelCalls,
    ragCalls: ragCalls.splice(0),
  };
}

// ---------------------------------------------------------------- report
const results = [];
for (const f of files) {
  const r = await replay(f);
  results.push(r);
  console.log(
    `${r.name} [${r.mode}] segs ${r.segments} (${r.minutes} min): unasked ${r.unasked.unasked} (${r.unasked.per10min}/10min, precision ${r.unasked.precision}, in-quiet ${r.unasked.inQuiet}) ` +
      `unjudged ${r.unjudged} d1calls ${r.d1Calls} fails d1 ${r.failures.d1}/ans ${r.failures.answer} tokens/10min ${r.tokensPer10min}`
  );
  if (r.help.taps)
    console.log(
      `   help: taps ${r.help.taps} first-token p50/p90 ${r.help.firstTokenP50}/${r.help.firstTokenP90} ms, total p50/p90 ${r.help.totalP50}/${r.help.totalP90} ms, good ${r.help.good} (${r.help.scored}/${r.help.taps} scored), contradicts ${r.help.contradicts}, late ${r.help.late}`
    );
  if (r.mode === "guard")
    console.log(
      `   interrupts: ${r.interrupts.count} (${r.interrupts.per10min}/10min) precision ${r.interrupts.precision} recall(${r.interrupts.recallOf}) ${r.interrupts.recall} ` +
        r.interrupts.rows.map((x) => `@${x.seg}${x.hit ? "+" + x.label : "-" + (x.label ?? x.why)}`).join(" ")
    );
  if (r.ledger?.recall != null)
    console.log(
      `   ledger: items ${r.ledger.items} recall ${r.ledger.recall} precision ${r.ledger.precision} missing ${r.ledger.missing}`
    );
}
fs.mkdirSync(path.dirname(OUT), { recursive: true });
fs.writeFileSync(OUT, JSON.stringify(results, null, 1));

// readable report: every card with the lines before it
const md = [];
for (const r of results) {
  md.push(`# ${r.name} (${r.mode}${r.project ? `, ${r.project}` : ""})\n`);
  md.push(
    `unasked ${r.unasked.unasked}, precision ${r.unasked.precision}, help ${JSON.stringify({ ...r.help, items: undefined })}\n`
  );
  for (const c of r.cards) {
    md.push(
      `## ${c.deliverable ?? "?"}${c.proactive ? " (unasked)" : ""} @seg ${c.seg} ${c.error ? "ERROR " + c.error : ""}`
    );
    md.push((c.context ?? []).map((l) => `    ${l}`).join("\n"));
    md.push(`**${c.title ?? ""}**\n${c.body ?? ""}\n`);
  }
  for (const h of r.help.items ?? [])
    md.push(
      `### help ${h.label ?? h.seg}: score ${h.score ?? "-"} ${h.why ?? ""}\n${h.body ?? "(no card)"}\n`
    );
}
fs.writeFileSync(OUT.replace(/\.json$/, ".md"), md.join("\n"));
console.log(`wrote ${OUT} and .md`);
