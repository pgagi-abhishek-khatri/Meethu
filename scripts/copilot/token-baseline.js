#!/usr/bin/env node
// Phase 0 token baseline: repo card size, per-answer prompt size and ingest cost, from the repo and copilot-logs/.
// Usage: node scripts/copilot/token-baseline.js [repoDir ...]   (default: the current repo)
const fs = require("fs");
const path = require("path");
const { createLocalCodeIndexAsync } = require("../../src/copilot/rag/vectorlessCodeSearch");
const { countTokens } = require("../../src/copilot/rag/tokenizer");
const gitLocalAdapter = require("../../src/helpers/connectors/gitLocalAdapter");

const root = path.resolve(__dirname, "../..");
const logs = path.join(root, "copilot-logs");
const jsonl = (f) =>
  fs.readFileSync(f, "utf8").split("\n").flatMap((l) => {
    try { return [JSON.parse(l)]; } catch { return []; }
  });
const pct = (a, p) => a.length ? [...a].sort((x, y) => x - y)[Math.min(a.length - 1, Math.floor(a.length * p))] : 0;

async function card(repoDir) {
  const idx = await createLocalCodeIndexAsync(repoDir, { maxFiles: 4000, gitAdapter: gitLocalAdapter });
  const b = idx.getSummaryBundle({ failOnCap: false });
  return { repo: path.basename(repoDir), files: idx.stats?.fileCount ?? null, tier0Tokens: countTokens(b.files["00_router.md"]), tier1Cards: (b.tier1Cards || []).length };
}

(async () => {
  const out = { cards: [], answerPrompts: {}, ingest: {} };
  for (const d of process.argv.slice(2).length ? process.argv.slice(2) : [root]) out.cards.push(await card(path.resolve(d)));

  const byTier = {};
  const dir = path.join(logs, "sessions");
  for (const f of fs.existsSync(dir) ? fs.readdirSync(dir) : []) {
    for (const r of jsonl(path.join(dir, f))) {
      if (r.type !== "answer_call" || !Array.isArray(r.messages)) continue;
      const t = countTokens(r.messages.map((m) => (typeof m.content === "string" ? m.content : JSON.stringify(m.content))).join("\n"));
      (byTier[r.tier || "?"] ||= []).push(t);
    }
  }
  for (const [tier, a] of Object.entries(byTier)) out.answerPrompts[tier] = { calls: a.length, p50: pct(a, 0.5), p90: pct(a, 0.9), max: Math.max(...a) };

  const rag = path.join(logs, "copilot-rag.jsonl");
  if (fs.existsSync(rag)) {
    for (const r of jsonl(rag)) {
      if (r.event !== "ingest" || !r.file) continue;
      const e = (out.ingest[r.file] ||= { stages: {} });
      e.stages[r.stage] = { tokens: r.tokens ?? null, cost: r.cost ?? null, ms: r.ms ?? null };
    }
  }
  console.log(JSON.stringify(out, null, 2));
})();
