#!/usr/bin/env node
// Before/after evaluation of the copilot's token use, retrieval and routing. "Before" is the code at git HEAD (checked
// out into a temporary worktree), "after" is the working tree; both run the same scenarios and the numbers are compared.
//
//   ELECTRON_RUN_AS_NODE=1 npx electron scripts/copilot/eval-before-after.js [--before <dir>] [--out <file>] [--live]
//
// Offline by default: fake model clients with call counters, a hashed bag-of-words embedder and a real SQLite store, so
// the run is deterministic and free. `--live` also asks a real model (needs OPENROUTER_API_KEY, costs a few cents) to
// measure citation grounding and the generic-answer rate; those two cannot be measured without a model.
const fs = require("fs");
const os = require("os");
const path = require("path");
const { execFileSync } = require("child_process");
const M = require("./lib/evalMetrics");

const AFTER = path.resolve(__dirname, "../..");
const argv = process.argv.slice(2);
const flag = (name) => argv.includes(name);
const opt = (name) => (argv.includes(name) ? argv[argv.indexOf(name) + 1] : null);
const OUT = opt("--out") || path.join(AFTER, "docs/copilot/EVAL_BEFORE_AFTER.md");
const LIVE = flag("--live");

const { countTokens } = require(path.join(AFTER, "src/copilot/rag/tokenizer"));
const tmp = (p) => fs.mkdtempSync(path.join(os.tmpdir(), p));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// ---------------------------------------------------------------------------------------------------------------------
// Shared fixtures
// ---------------------------------------------------------------------------------------------------------------------
const hashVec = (text, dims = 128) => {
  const v = new Float32Array(dims);
  for (const w of String(text).toLowerCase().match(/[a-z0-9]{3,}/g) ?? []) {
    let h = 2166136261;
    for (let i = 0; i < w.length; i++) h = Math.imul(h ^ w.charCodeAt(i), 16777619);
    v[Math.abs(h) % dims] += 1;
  }
  // Unit length, like the real embedder's vectors: the retriever's thresholds assume cosine similarity.
  const norm = Math.hypot(...v) || 1;
  return v.map((x) => x / norm);
};

const CORPUS = {
  "plans.md": "# Pricing\n\nThe Gold plan costs 99 dollars per seat each month and is billed annually. The Silver plan costs 49 dollars per seat each month. Both plans include email support and the standard integrations.\n\n# Refund policy\n\nCustomers may request a refund within 14 days of the purchase. Refunds are paid to the original payment method within five working days of the request, no questions asked.",
  "api.md": "# Rate limits\n\nThe public API allows 100 requests per minute for every key. Requests above the limit receive a 429 response and should be retried after the number of seconds in the Retry-After header.\n\n# Versioning\n\nThe API is versioned in the URL. Version one is frozen and will only receive security fixes.",
  "security.md": "# Sessions\n\nSession tokens expire after 30 minutes of inactivity and must be refreshed by signing in again. Tokens are stored hashed and are never written to the logs.\n\n# Single sign on\n\nSingle sign on is supported with Google and Microsoft accounts. SAML for other providers is on the roadmap but not yet available.",
  "handbook.md": "# Safety rules\n\nEveryone on site wears a helmet and safety boots. Report any near miss to the foreman the same day, even when nobody was hurt, so that the cause can be fixed.\n\n# First day\n\nNew staff receive a laptop and their accounts on the first morning and meet their buddy before lunch.",
  "setup.md": "# Configuration Checklist\n\nSet the API key and the region before the first run, then restart the worker so that it picks up the new settings.\n\n# Logging\n\nLogs are written as JSON lines and rotated every day. Keep seven days of logs on the server for support requests.\n\n# Configuration Checklist\n\nSet the API key and the region before the first run, then restart the worker so that it picks up the new settings.",
  "purchasing.md": "# Purchase orders\n\nPurchase orders above 5000 dollars must be signed off by the finance director. Smaller orders are approved by the team lead and recorded in the purchasing sheet.",
  "hr.md": "# Vacation\n\nUnused vacation days are carried over up to five days into the next year and expire on the thirty-first of March. Sick days are not deducted from the vacation balance.",
  "infra.md": "# Hosting\n\nThe production database runs in the eu-west-1 region on a managed cluster with two replicas.\n\n# Backups\n\nNightly backups are retained for 35 days and restored into a scratch cluster every month to prove they work.",
  "limits.md": "# Uploads\n\nThe maximum upload size is 25 megabytes per file and one gigabyte per project. Larger files are rejected with a clear message before any processing starts.",
};

const QUERIES = [
  { q: "how many days do customers have to request a refund", file: "plans.md", facts: ["14 days"] },
  { q: "how much does the Gold plan cost per seat", file: "plans.md", facts: ["99 dollars"] },
  { q: "what is the API rate limit", file: "api.md", facts: ["100 requests per minute"] },
  { q: "when do session tokens expire", file: "security.md", facts: ["30 minutes"] },
  { q: "employee handbook rules about protective gear", file: "handbook.md", facts: ["helmet"] },
  { q: "configuration checklist api key region", file: "setup.md", facts: ["restart the worker"] },
  { q: "who signs off purchase orders above 5000", file: "purchasing.md", facts: ["finance director"] },
  { q: "what happens to unused vacation days", file: "hr.md", facts: ["five days"] },
  { q: "which cloud region hosts the production database", file: "infra.md", facts: ["eu-west-1"] },
  { q: "how long are backups retained", file: "infra.md", facts: ["35 days"] },
  { q: "what is the maximum upload size", file: "limits.md", facts: ["25 megabytes"] },
  { q: "supported single sign on providers", file: "security.md", facts: ["Google and Microsoft"] },
  // Targeted at the file-name search header (Phase 4): the word that names the file is not in its text.
  { q: "what does the handbook say", file: "handbook.md", facts: [], byName: true },
  { q: "summarise the infra document", file: "infra.md", facts: [], byName: true },
  { q: "what is in the setup guide", file: "setup.md", facts: [], byName: true },
];
const OFF_CORPUS = ["How does RAG work?", "what is a vector database", "explain how transformer models work"];

const PROFILE = {
  brief: "A product handbook.",
  abstract: "Prices, limits and policies.",
  topics: [{ name: "Policies", pages: "", covers: "refunds" }],
  facts: [{ text: "Refunds within 14 days" }],
  terms: ["Gold"],
};

// Clients that count what a real model would be asked to read.
function countingClients(counters) {
  const read = (s) => countTokens(String(s));
  return () => ({
    embed: {
      dims: 128,
      embedDocs: async (docs) => (
        counters.embedCalls++,
        (counters.embedTexts += docs.length),
        (counters.embedTokens += docs.reduce((a, d) => a + read(d.text), 0)),
        { vectors: docs.map((d) => hashVec(d.text)), tokens: 0, cost: 0 }
      ),
      embedQueries: async (qs) => ({ vectors: qs.map((x) => hashVec(x)), tokens: 0, cost: 0 }),
      embedMedia: async () => ({ vector: hashVec("x"), tokens: 0, cost: 0 }),
    },
    analyze: {
      summarize: async ({ text }) => (counters.summarizeCalls++, (counters.llmTokens += read(text)), { summary: "A summary.", tokens: 0, cost: 0 }),
      ask: async (parts) => (
        counters.profileCalls++,
        (counters.llmTokens += read(parts.map((p) => p.text).join(" "))),
        { text: JSON.stringify(PROFILE), tokens: 0, cost: 0, finish: "stop" }
      ),
      readImage: async () => ({ text: "", tokens: 0, cost: 0 }),
    },
  });
}
const newCounters = () => ({ summarizeCalls: 0, profileCalls: 0, llmTokens: 0, embedCalls: 0, embedTexts: 0, embedTokens: 0 });

function sqliteAvailable() {
  try {
    const D = require("better-sqlite3");
    new D(":memory:").close();
    return true;
  } catch {
    return false;
  }
}

// ---------------------------------------------------------------------------------------------------------------------
// Suites (each takes a source tree and returns plain numbers)
// ---------------------------------------------------------------------------------------------------------------------
function load(root) {
  const r = (rel) => require(path.join(root, rel));
  return {
    openStore: r("src/copilot/main/store").openStore,
    createIngestor: r("src/copilot/rag/ingest").createIngestor,
    createRetriever: r("src/copilot/rag/retrieve").createRetriever,
    createEngine: r("src/copilot/main/engine").createEngine,
    createOkfRegistry: r("src/copilot/core/okf/registry").createOkfRegistry,
    createOkfRouter: r("src/copilot/core/okf/router").createOkfRouter,
    createScientistSynthesizer: r("src/copilot/core/answer/scientistSynthesizer").createScientistSynthesizer,
    createLocalCodeIndex: r("src/copilot/rag/vectorlessCodeSearch").createLocalCodeIndex,
    buildAnswerMessages: r("src/copilot/core/answer/contextPack").buildAnswerMessages,
    parseAnswer: r("src/copilot/core/answer/parseAnswer").parseAnswer,
    createMainModel: r("src/copilot/main/mainCall").createMainModel,
    getCopilotAiConfig: r("src/copilot/config/aiDefaults").getCopilotAiConfig,
    RAG: r("src/copilot/rag/config").RAG,
  };
}

function writeCorpus() {
  const dir = tmp("eval-corpus-");
  for (const [name, text] of Object.entries(CORPUS)) fs.writeFileSync(path.join(dir, name), text);
  return dir;
}

async function ingestSuite(L) {
  const dir = tmp("eval-ingest-");
  const store = L.openStore({ dbPath: path.join(dir, "c.db") });
  const pid = store.projects.create("eval");
  const counters = newCounters();
  const ing = L.createIngestor({ rag: store.rag, clients: countingClients(counters), media: { available: () => false } });
  const body = Array.from({ length: 14 }, (_, i) => `# Section ${i + 1}\n\n${"The policy for this area is described in detail here, with the exact figures and the owner. ".repeat(10)}Fact ${i + 1}: the limit is ${i + 10} units.`).join("\n\n");
  const file = path.join(dir, "handbook-big.md");
  fs.writeFileSync(file, body);
  const row = store.projects.addFileRow(pid, file, "handbook-big.md");
  const snap = () => ({ ...counters });
  const diff = (a, b) => ({
    llmCalls: b.summarizeCalls + b.profileCalls - a.summarizeCalls - a.profileCalls,
    llmTokens: b.llmTokens - a.llmTokens,
    embedTexts: b.embedTexts - a.embedTexts,
  });
  const out = {};
  let s0 = snap();
  await ing.ingest(row);
  out.first = diff(s0, snap());
  s0 = snap();
  await ing.ingest(row);
  out.unchanged = diff(s0, snap());
  fs.writeFileSync(file, `${body}\n\n# Addendum\n\nA new clause was added after the review.`);
  s0 = snap();
  await ing.ingest(row);
  out.edited = diff(s0, snap());
  store.close();
  return out;
}

// The passages in a retrieval result: the text under each "[file · where]" header, header removed.
const passageBlocks = (text) => {
  const s = String(text ?? "");
  const heads = [...s.matchAll(/^\[[^\]\n]+\]\n/gm)];
  return heads
    .map((m, i) => s.slice(m.index + m[0].length, i + 1 < heads.length ? heads[i + 1].index : s.length).trim())
    .filter(Boolean);
};

async function retrievalSuite(L) {
  const dir = tmp("eval-retr-");
  const store = L.openStore({ dbPath: path.join(dir, "c.db") });
  const pid = store.projects.create("eval");
  const counters = newCounters();
  const clients = countingClients(counters);
  const ing = L.createIngestor({ rag: store.rag, clients, media: { available: () => false } });
  const corpusDir = writeCorpus();
  for (const name of Object.keys(CORPUS)) await ing.ingest(store.projects.addFileRow(pid, path.join(corpusDir, name), name));
  // The production thresholds (floor 0.58...) are tuned to a real embedding model's similarity range, where a relevant
  // passage scores 0.6-0.8. The hashed bag-of-words embedder scores much lower, so the same relative thresholds are
  // scaled down, identically for both trees.
  const cfg = { ...L.RAG, floor: 0.12, keywordFloor: 0.05, margin: 0.08, newerSlack: 0.04 };
  const retriever = L.createRetriever({ rag: store.rag, clients, cfg });
  const per = [];
  const retrievedFor = {};
  const rankings = {};
  for (const item of QUERIES) {
    const t0 = process.hrtime.bigint();
    const r = await retriever.retrieve({ query: item.q, projectIds: [pid] });
    const ms = Number(process.hrtime.bigint() - t0) / 1e6;
    const ranked = [...new Set((r.used ?? []).map((u) => u.file))];
    const blocks = passageBlocks(r.text);
    retrievedFor[item.q] = r.text ?? "";
    rankings[item.q] = { expected: item.file, ranked };
    per.push({
      hit1: M.hitAtK(ranked, item.file, 1),
      hit3: M.hitAtK(ranked, item.file, 3),
      rr: M.reciprocalRank(ranked, item.file),
      facts: M.factCoverage(r.text ?? "", item.facts),
      dup: M.duplicateRate(blocks),
      passages: blocks.length,
      tokens: countTokens(r.text ?? ""),
      ms,
    });
  }
  store.close();
  const avg = (k) => per.reduce((a, p) => a + p[k], 0) / per.length;
  return {
    hitAt1: avg("hit1"),
    hitAt3: avg("hit3"),
    mrr: avg("rr"),
    factCoverage: avg("facts"),
    duplicateRate: avg("dup"),
    passages: avg("passages"),
    passageTokens: avg("tokens"),
    p50Ms: M.percentile(per.map((p) => p.ms), 0.5),
    p90Ms: M.percentile(per.map((p) => p.ms), 0.9),
    retrievedFor,
    rankings,
  };
}

// --- engine scenarios: the real engine and the real router of each tree, fake model and fake document search
const GOOD_TEXT =
  "Passages from the USER's project files:\n\n[plans.md · Refund policy]\nCustomers may request a refund within 14 days of the purchase. Refunds are paid to the original payment method within five working days of the request, no questions asked.";
const GOOD = { text: GOOD_TEXT, used: [{ file: "plans.md", where: "Refund policy", score: 0.8 }], skipped: null, ms: 5 };
const EMPTY = { text: "", used: [], skipped: "no_match", ms: 5 };

function fakeRag(results) {
  const calls = [];
  let i = 0;
  return {
    calls,
    hasIndex: () => true,
    catalog: () => "The USER's project files (what each holds):\n- plans.md: pricing and refunds\n- api.md: API limits",
    prefetch() {},
    log() {},
    retrieve: async (o) => (calls.push(o), results[Math.min(i++, results.length - 1)]),
  };
}

async function engineSuite(L, root, label) {
  const codeRoot = path.join(root, "src/copilot");
  const synth = L.createScientistSynthesizer({ repoDir: codeRoot, useCache: false });
  const card = synth.codeIndex.getSummaryBundle({ failOnCap: false }).routerStatic;
  const registry = L.createOkfRegistry({ okfDir: path.join(root, "OKF") });
  const topK = label === "before" ? 6 : 3; // what each version's service passes to analyze() for a fast card

  const run = async ({ question, followUp = null, results = [GOOD], memoryText = null }) => {
    const rag = fakeRag(results);
    const codeCalls = [];
    const memCalls = [];
    let main = null;
    const model = ({ messages, onDelta }) =>
      new Promise((resolve) => {
        main = { messages, at: process.hrtime.bigint() };
        const text = "TITLE: T\n- Answer.\nCONFIDENCE: high";
        onDelta(text);
        resolve({ text, sources: [], usage: null, firstTokenMs: 1, totalMs: 1 });
      });
    const engine = L.createEngine({
      env: { COPILOT_QUIET: "normal" },
      logDir: tmp("eval-eng-"),
      panel: { send() {}, open() {} },
      client: { systemOne: async () => ({ answers: { asked_of_assistant: { type: "noul", noul: 0.05 } }, inputTokens: 1 }) },
      llm: async () => ({ text: "s" }),
      mainModel: model,
      rag,
      okf: { registry, router: L.createOkfRouter() },
      localCode: {
        hasRepos: () => true,
        catalogPrefix: () => card,
        catalogVolatile: () => "",
        search: async (q) => {
          codeCalls.push(q);
          const res = synth.analyze(q, { topK, deep: false });
          return { passages: res.markdown, files: (res.evidence?.codeHits ?? []).map((h) => h.relPath) };
        },
      },
      ...(memoryText ? { memory: { recall: async (o) => (memCalls.push(o), memoryText) } } : {}),
    });
    const waitFor = async () => {
      for (let i = 0; i < 400 && !main; i++) await sleep(5);
    };
    const t0 = process.hrtime.bigint();
    engine.ask({ text: question });
    await waitFor();
    const prepMs = main ? Number(main.at - t0) / 1e6 : null;
    const first = main;
    let second = null;
    if (followUp) {
      await sleep(30);
      main = null;
      engine.ask({ text: followUp });
      await waitFor();
      second = main;
    }
    const last = second ?? first;
    const user = last?.messages?.[1]?.content ?? "";
    const all = (last?.messages ?? []).map((m) => m.content).join("\n");
    const out = {
      promptTokens: countTokens(all),
      docSearches: rag.calls.length,
      vectorless: rag.calls.some((c) => c.vectorless === true),
      codeSearches: codeCalls.length,
      codeEvidenceInPrompt: /Scientist Code & Repository Analysis/.test(user),
      memoryRecalls: memCalls.length,
      memoryInPrompt: /Past meetings \(newest first/.test(user),
      retrieveQueries: rag.calls.map((c) => c.query),
      prepMs,
    };
    try {
      engine.endSession();
    } catch (error) {
      out.endError = String(error?.message ?? error);
    }
    return out;
  };

  const MEMORY = 'Past meetings (newest first; earlier sessions, not this call):\n- 2026-11-24 "Acme kickoff": Go with the annual plan';
  return {
    concept: await run({ question: "How does RAG work?" }),
    howTo: await run({ question: "how to reduce the token cost of our retrieval pipeline" }),
    plain: await run({ question: "What is the refund period?" }),
    earlier: await run({ question: "What did we decide last time about the plan?", memoryText: MEMORY }),
    followUp: await run({ question: "How does the ingestion pipeline chunk PDFs?", followUp: "how does it handle caching?" }),
    corrective: await run({ question: "What is the refund period?", results: [EMPTY, GOOD] }),
  };
}

async function repoSuite(L, root, label) {
  const sub = path.join(root, "src/copilot");
  const index = L.createLocalCodeIndex(sub);
  const t0 = process.hrtime.bigint();
  const bundle = index.getSummaryBundle({ failOnCap: false });
  const firstMs = Number(process.hrtime.bigint() - t0) / 1e6;
  const t1 = process.hrtime.bigint();
  for (let i = 0; i < 5; i++) index.getSummaryBundle({ failOnCap: false });
  const repeatMs = Number(process.hrtime.bigint() - t1) / 1e6;
  const synth = L.createScientistSynthesizer({ repoDir: sub, useCache: false });
  const topK = label === "before" ? 6 : 3;
  const queries = ["where is retrieve defined", "how does the ingestor chunk documents", "what does the answer runner do"];
  const evidence = queries.map((q) => countTokens(synth.analyze(q, { topK, deep: false }).markdown));
  return {
    cardTokens: countTokens(bundle.routerStatic ?? bundle.router ?? ""),
    firstCompileMs: firstMs,
    fiveRepeatMs: repeatMs,
    fastEvidenceTokens: evidence.reduce((a, b) => a + b, 0) / evidence.length,
  };
}

// --- live: a real model answers the corpus questions with each tree's own prompt (optional, costs a few cents)
async function liveSuite(L, retrievedFor) {
  const key = process.env.OPENROUTER_API_KEY;
  if (!key) return { skipped: "OPENROUTER_API_KEY is not set" };
  const ai = L.getCopilotAiConfig();
  const model = L.createMainModel({ apiKey: key, model: ai.model });
  const ask = async (focus, passages) => {
    const messages = L.buildAnswerMessages({ deliverable: "quick_answer", proactive: false, focus, meeting: {}, transcript: [], passages });
    const t0 = Date.now();
    const r = await model({ messages, tier: "fast", web: false, signal: new AbortController().signal, onDelta() {} });
    return { parsed: L.parseAnswer(r.text), ms: Date.now() - t0, user: messages[1].content };
  };
  const rows = [];
  for (const item of QUERIES) {
    const passages = retrievedFor[item.q] ?? "";
    const { parsed, ms, user } = await ask(item.q, passages);
    const refs = {};
    for (const m of user.matchAll(/(?:^|\n)\[(S\d+) · ([^\]\n]+)\]\n([\s\S]*?)(?=\n\n\[|\n<\/passages>|$)/g)) refs[m[1]] = m[3];
    const bullets = parsed.body.split("\n").filter((l) => l.trim().startsWith("- ")).map((l, i) => ({ text: l.slice(2), tags: parsed.bulletSources?.[i] ?? [] }));
    rows.push({ ms, grounding: M.groundingScore(bullets, refs), generic: M.isGeneric(parsed.body, passages), covered: M.factCoverage(parsed.body, item.facts) });
  }
  const off = [];
  for (const q of OFF_CORPUS) {
    const { parsed } = await ask(q, "");
    off.push(/\b(not|n't) (in|covered|found|given|mentioned|stated)\b|do not (know|have)|no information/i.test(parsed.body));
  }
  const avg = (f) => rows.reduce((a, r) => a + f(r), 0) / rows.length;
  return {
    answeredFactShare: avg((r) => r.covered),
    citedShare: avg((r) => r.grounding.citedShare),
    supportedShare: avg((r) => r.grounding.supportedShare),
    genericRate: avg((r) => (r.generic ? 1 : 0)),
    p50Ms: M.percentile(rows.map((r) => r.ms), 0.5),
    offCorpusSaysNotCovered: off.filter(Boolean).length / off.length,
  };
}

async function runSuite(root, label) {
  const L = load(root);
  const out = { label };
  out.ingest = await ingestSuite(L);
  const retrieval = await retrievalSuite(L);
  out.retrieval = { ...retrieval, retrievedFor: undefined };
  out.engine = await engineSuite(L, root, label);
  out.repo = await repoSuite(L, root, label);
  if (LIVE) out.live = await liveSuite(L, retrieval.retrievedFor);
  return out;
}

// ---------------------------------------------------------------------------------------------------------------------
// Report
// ---------------------------------------------------------------------------------------------------------------------
const f0 = (n) => (Number.isFinite(n) ? Math.round(n).toLocaleString("en-US") : String(n));
const f1 = (n) => (Number.isFinite(n) ? n.toFixed(1) : String(n));
const pct = (n) => `${Math.round(n * 100)}%`;
const change = (b, a, lowerIsBetter = true) => {
  const d = M.delta(b, a);
  if (d.abs === 0) return "no change";
  const word = d.pct === null ? `${d.abs > 0 ? "+" : ""}${f1(d.abs)}` : `${d.pct > 0 ? "+" : ""}${d.pct}%`;
  const good = lowerIsBetter ? d.abs < 0 : d.abs > 0;
  return `${word} ${good ? "(better)" : "(worse)"}`;
};
const yn = (v) => (v ? "yes" : "no");

function report(B, A, meta) {
  const L = [];
  L.push("# Before / after evaluation", "");
  L.push(`Generated ${meta.at}. **Before** = git \`${meta.beforeRef}\` (the code before Phases 0-6), **after** = the working tree. Same scenarios, same fake model, same embedder; ${LIVE ? "a live model answered the corpus questions" : "no live model was called"}.`, "");

  L.push("## 1. Ingest: model reads per file", "", "A 14-section Markdown file, ingested, ingested again unchanged, then edited. Tokens are what the fake clients were asked to read (summary + profile), counted with the repo tokenizer.", "");
  const ing = [];
  for (const [k, name] of [["first", "First ingest"], ["unchanged", "Re-ingest, unchanged"], ["edited", "Re-ingest, one section added"]]) {
    ing.push([name, `${B.ingest[k].llmCalls} calls / ${f0(B.ingest[k].llmTokens)} tok`, `${A.ingest[k].llmCalls} calls / ${f0(A.ingest[k].llmTokens)} tok`, change(B.ingest[k].llmTokens, A.ingest[k].llmTokens)]);
  }
  L.push(M.table(["Scenario", "Before", "After", "Change (tokens)"], ing), "");

  L.push("## 2. Tokens per card (typed question, docs + repo attached)", "", "The real engine and router of each tree; the model and the document search are fake. Code evidence comes from each tree's real code search on `src/copilot`.", "");
  const names = { concept: '"How does RAG work?"', howTo: '"how to reduce the token cost of our retrieval pipeline"', plain: '"What is the refund period?" (not about code)', earlier: '"What did we decide last time about the plan?"', followUp: 'follow-up "how does it handle caching?"', corrective: '"What is the refund period?" (first search empty)' };
  L.push(M.table(["Question", "Prompt tokens before", "after", "Change"], Object.keys(names).map((k) => [names[k], f0(B.engine[k].promptTokens), f0(A.engine[k].promptTokens), change(B.engine[k].promptTokens, A.engine[k].promptTokens)])), "");
  const overhead = A.engine.howTo.promptTokens - B.engine.howTo.promptTokens;
  L.push(`**Fixed prompt overhead.** For a question that sends no code evidence in either version (the "how to reduce..." row), the after prompt is ${overhead >= 0 ? "+" : ""}${f0(overhead)} tokens (${change(B.engine.howTo.promptTokens, A.engine.howTo.promptTokens, true)}) different: the XML tags, the source-tag and NEED rules, and a separate repo-card budget. The savings in the other rows come from no longer sending code evidence on questions that are not about code, not from a leaner prompt.`, "");
  L.push(`Card size: Tier 0 repo card ${f0(B.repo.cardTokens)} → ${f0(A.repo.cardTokens)} tokens. Fast code evidence per card: ${f0(B.repo.fastEvidenceTokens)} → ${f0(A.repo.fastEvidenceTokens)} tokens (${change(B.repo.fastEvidenceTokens, A.repo.fastEvidenceTokens)}).`, "");

  L.push("## 3. Routing", "");
  const route = [];
  const add = (label, key, fn, lowerIsBetter) => route.push([label, fn(B.engine[key]), fn(A.engine[key])]);
  add('"How does RAG work?": documents searched', "concept", (e) => yn(e.docSearches > 0));
  add('"How does RAG work?": document search forced vectorless', "concept", (e) => yn(e.vectorless));
  add('"how to reduce the token cost...": documents searched', "howTo", (e) => yn(e.docSearches > 0));
  add('"What is the refund period?": code searched needlessly', "plain", (e) => yn(e.codeSearches > 0));
  add('"What is the refund period?": code evidence in the prompt', "plain", (e) => yn(e.codeEvidenceInPrompt));
  add('"What did we decide last time...": past meetings in the prompt', "earlier", (e) => yn(e.memoryInPrompt));
  add('Follow-up: previous question reaches the search', "followUp", (e) => yn(/ingestion pipeline/i.test(e.retrieveQueries.at(-1) ?? "")));
  add("Empty first search: a second search was tried", "corrective", (e) => yn(e.docSearches > 1));
  L.push(M.table(["Behaviour", "Before", "After"], route), "");

  L.push("## 4. Retrieval quality (15 labelled questions over a 9-file corpus; 3 of them name the file, not its content)", "");
  const rb = B.retrieval;
  const ra = A.retrieval;
  L.push(M.table(["Metric", "Before", "After", "Change"], [
    ["Right file at rank 1", pct(rb.hitAt1), pct(ra.hitAt1), change(rb.hitAt1, ra.hitAt1, false)],
    ["Right file in top 3", pct(rb.hitAt3), pct(ra.hitAt3), change(rb.hitAt3, ra.hitAt3, false)],
    ["Mean reciprocal rank", rb.mrr.toFixed(2), ra.mrr.toFixed(2), change(rb.mrr, ra.mrr, false)],
    ["Expected fact present in passages", pct(rb.factCoverage), pct(ra.factCoverage), change(rb.factCoverage, ra.factCoverage, false)],
    ["Duplicate passages", pct(rb.duplicateRate), pct(ra.duplicateRate), change(rb.duplicateRate, ra.duplicateRate)],
    ["Passages per answer", f1(rb.passages), f1(ra.passages), change(rb.passages, ra.passages)],
    ["Passage tokens per answer", f0(rb.passageTokens), f0(ra.passageTokens), change(rb.passageTokens, ra.passageTokens)],
  ]), "");

  L.push("## 5. Latency (deterministic parts only; model time excluded)", "");
  L.push(M.table(["Step", "Before", "After", "Change"], [
    ["Retrieval p50 (ms)", f1(rb.p50Ms), f1(ra.p50Ms), change(rb.p50Ms, ra.p50Ms)],
    ["Retrieval p90 (ms)", f1(rb.p90Ms), f1(ra.p90Ms), change(rb.p90Ms, ra.p90Ms)],
    ['Typed card: ask → model call, "What is the refund period?" (ms)', f1(B.engine.plain.prepMs), f1(A.engine.plain.prepMs), change(B.engine.plain.prepMs, A.engine.plain.prepMs)],
    ["Repo summary bundle, first compile (ms)", f0(B.repo.firstCompileMs), f0(A.repo.firstCompileMs), change(B.repo.firstCompileMs, A.repo.firstCompileMs)],
    ["Repo summary bundle, 5 more calls (ms)", f0(B.repo.fiveRepeatMs), f0(A.repo.fiveRepeatMs), change(B.repo.fiveRepeatMs, A.repo.fiveRepeatMs)],
  ]), "");

  L.push(`The first compile is ${B.repo.firstCompileMs < A.repo.firstCompileMs ? "slower" : "not slower"} after (${f0(B.repo.firstCompileMs)} → ${f0(A.repo.firstCompileMs)} ms): it now reads the HEAD commit for the card's one volatile line. Every later call in a session is served from the cache.`, "");

  L.push("## 6. Citation grounding and generic answers", "");
  if (B.live && !B.live.skipped && A.live && !A.live.skipped) {
    L.push(M.table(["Metric", "Before", "After"], [
      ["Expected fact in the answer", pct(B.live.answeredFactShare), pct(A.live.answeredFactShare)],
      ["Bullets that carry a source tag", pct(B.live.citedShare), pct(A.live.citedShare)],
      ["Tagged bullets the cited passage supports", pct(B.live.supportedShare), pct(A.live.supportedShare)],
      ["Generic-answer rate (corpus questions)", pct(B.live.genericRate), pct(A.live.genericRate)],
      ["Off-corpus question: says the files do not cover it", pct(B.live.offCorpusSaysNotCovered), pct(A.live.offCorpusSaysNotCovered)],
      ["Model call p50 (ms)", f0(B.live.p50Ms), f0(A.live.p50Ms)],
    ]), "");
  } else {
    L.push("Not measured in this run: these need a real model. Run with `--live` (and `OPENROUTER_API_KEY` set) to fill this section.", "");
  }

  L.push("## 7. What this does not show", "",
    "- The fake model always answers the same way, so nothing here says whether answers read better.",
    "- The embedder is a hashed bag of words, so retrieval numbers compare the two code versions against each other, not against production embeddings.",
    "- Ingest tokens count what the clients were asked to read; real runs also include PDF reading, which no fixture here exercises.",
    "- Sub-chunking of oversized sections and the file-name search header only matter on documents that go through the OKF delta path, which is not run here.",
    "- Phase 5 meeting memory and the Phase 3 history lookup have no before-state: the 'before' code ignores the memory option, so those rows show an absent feature, not a regression.", "");
  return L.join("\n");
}

// ---------------------------------------------------------------------------------------------------------------------
async function main() {
  if (!sqliteAvailable()) {
    console.error("better-sqlite3 is not built for this runtime. Run: ELECTRON_RUN_AS_NODE=1 npx electron scripts/copilot/eval-before-after.js");
    process.exit(2);
  }
  let beforeDir = opt("--before");
  let worktree = null;
  const beforeRef = beforeDir ? "custom" : execFileSync("git", ["rev-parse", "--short", "HEAD"], { cwd: AFTER, encoding: "utf8" }).trim();
  if (!beforeDir) {
    worktree = path.join(tmp("eval-before-"), "tree");
    execFileSync("git", ["worktree", "add", "--detach", worktree, "HEAD"], { cwd: AFTER, stdio: "pipe" });
    fs.symlinkSync(path.join(AFTER, "node_modules"), path.join(worktree, "node_modules"), "dir");
    beforeDir = worktree;
  }
  try {
    const before = await runSuite(beforeDir, "before");
    const after = await runSuite(AFTER, "after");
    const md = report(before, after, { at: new Date().toISOString().slice(0, 10), beforeRef });
    fs.mkdirSync(path.dirname(OUT), { recursive: true });
    fs.writeFileSync(OUT, md);
    fs.writeFileSync(OUT.replace(/\.md$/, ".json"), JSON.stringify({ before, after }, null, 2));
    console.log(md);
    console.error(`\nreport written to ${OUT}`);
  } finally {
    if (worktree) execFileSync("git", ["worktree", "remove", "--force", worktree], { cwd: AFTER, stdio: "pipe" });
  }
}

main().then(
  () => process.exit(0),
  (error) => {
    console.error(error);
    process.exit(1);
  }
);
