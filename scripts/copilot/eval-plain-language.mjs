// Live check that the end-of-meeting outputs read well for someone who was not there.
//   node scripts/copilot/eval-plain-language.mjs [--variant after|before|both] [--out <dir>] [transcript.txt]
// Default transcript: test/copilot/fixtures/gitlab-sec-2022-09-14.txt (a tactiq export, one speaker).
// Path (as in the engine): rolling summary over the whole meeting -> the recap sees only that summary -> the ledger
// summary reads the transcript. "before" rebuilds the earlier prompts so the two can be compared on the same input.
// Needs OPENROUTER_API_KEY in .env. Costs a few cents. Writes <out>/plain-language-<variant>.json and prints a rubric.
import { createRequire } from "node:module";
import path from "node:path";
import fs from "node:fs";
import { fileURLToPath } from "node:url";

const require = createRequire(import.meta.url);
const root = path.join(path.dirname(fileURLToPath(import.meta.url)), "../..");
require("dotenv").config({ path: path.join(root, ".env"), quiet: true });
const { buildSystemPrompt, BULLET_WORDS } = require(path.join(root, "src/copilot/prompts/main"));
const { parseAnswer } = require(path.join(root, "src/copilot/core/answer/parseAnswer"));
const { buildSummaryMessages, createOpenRouterLlm, DEFAULT_SUMMARY_MODEL } = require(
  path.join(root, "src/copilot/core/summary/rollingSummary")
);
const { extractLedger } = require(path.join(root, "src/copilot/core/memory/meetingIntelligence"));
const { fastReasoningFor } = require(path.join(root, "src/copilot/config/budgets"));
const { getCopilotAiConfig } = require(path.join(root, "src/copilot/config/aiDefaults"));

const args = process.argv.slice(2);
const arg = (n, d) => (args.includes(n) ? args[args.indexOf(n) + 1] : d);
const variant = arg("--variant", "both");
const outDir = arg("--out", path.join(root, "copilot-logs/plain-language"));
const file =
  args.find((a) => a.endsWith(".txt")) ??
  path.join(root, "test/copilot/fixtures/gitlab-sec-2022-09-14.txt");
const ai = getCopilotAiConfig();
if (!ai.apiKey) throw new Error("No OPENROUTER_API_KEY in .env");

// ---- the earlier wording, kept here only so "before" can be reproduced
const OLD_END =
  "Wrap up this meeting for me: decisions, open questions and next steps, as short bullets.";
const NEW_END =
  "Wrap up this meeting for someone who missed it: what was decided and why it matters, what is still open, and who does what next.";
const NEW_SENTENCE =
  " Write in plain everyday words rather than the speakers' shorthand where the meaning is clear.";

// ---- transcript: "HH:MM:SS.mmm text" lines, merged four at a time into one utterance
const lines = fs
  .readFileSync(file, "utf8")
  .split("\n")
  .map((l) => /^\d\d:\d\d:\d\d\.\d+\s+(.*)$/.exec(l)?.[1]?.trim())
  .filter(Boolean);
const segments = [];
for (let i = 0; i < lines.length; i += 4)
  segments.push({ speaker: "OTHER-1", text: lines.slice(i, i + 4).join(" "), at: i * 1000 });
const transcript = segments.map((s) => s.text).join(" ");

const chat = async (model, messages, maxTokens) => {
  const res = await fetch(`${ai.baseUrl}/chat/completions`, {
    method: "POST",
    headers: { Authorization: `Bearer ${ai.apiKey}`, "Content-Type": "application/json" },
    body: JSON.stringify({
      model,
      messages,
      max_tokens: maxTokens,
      temperature: 0.3,
      ...(fastReasoningFor(model) ? { reasoning: fastReasoningFor(model) } : {}), // as the fast tier sends it
    }),
    signal: AbortSignal.timeout(90_000),
  });
  if (!res.ok) throw new Error(`${model} ${res.status}`);
  const j = await res.json();
  return { text: j.choices?.[0]?.message?.content ?? "", tokens: j.usage?.total_tokens ?? 0 };
};

async function run(which) {
  const after = which === "after";
  let tokens = 0;
  // rolling summary, chunk by chunk, as the engine folds in aged lines (24 lines per call)
  const summaryLlm = createOpenRouterLlm({ apiKey: ai.apiKey, baseUrl: ai.baseUrl, model: DEFAULT_SUMMARY_MODEL });
  let summary = "";
  for (let i = 0; i < segments.length; i += 24) {
    const msgs = buildSummaryMessages(
      summary,
      segments.slice(i, i + 24).map((s) => `${s.speaker}: ${s.text}`),
      300
    );
    if (!after) msgs[0].content = msgs[0].content.replace(NEW_SENTENCE, "");
    const r = await summaryLlm({ messages: msgs });
    summary = String(r.text).replace(/\s+/g, " ").trim() || summary;
    tokens += r.tokens ?? 0;
  }
  // recap: system prompt as built for the mode, focus text, and the summary block the context pack adds
  const system = buildSystemPrompt({ deliverable: after ? "recap" : "summary", proactive: false });
  const user = `${after ? NEW_END : OLD_END}\n\n<summary>\nSummary of the meeting so far:\n${summary}\n</summary>`;
  const recap = await chat(ai.model, [{ role: "system", content: system }, { role: "user", content: user }], 900);
  tokens += recap.tokens;
  // ledger: the real extractLedger; "before" swaps the new rule for the earlier two-sentence prompt
  const llm = async ({ messages }) => {
    if (!after) {
      messages[0].content = messages[0].content
        .replace(/\n?Write for a reader who was not in the meeting[\s\S]*$/, "")
        .replace("<2 to 3 plain sentences: what the meeting was about and what came out of it>", "<2 sentences>");
    }
    const r = await summaryLlm({ messages }); // the app writes the ledger with the summary model
    tokens += r.tokens ?? 0;
    return r;
  };
  const ledger = await extractLedger({ title: "Staff meeting", segments, cards: [], llm });
  return { variant: which, summary, recap: recap.text, ledger, tokens };
}

// ---- rubric
const TERMS = [
  ["EM", /\bEMs?\b/],
  ["MR rate", /\bMR rate\b|\bmerge request/i],
  ["SoD", /\bSoD\b|segregation of duties/i],
  ["FIPS", /\bFIPS\b/],
  ["FedRAMP", /\bfed ?ramp\b/i],
  ["CVE", /\bCVEs?\b/],
  ["Reviewer Roulette", /reviewer roulette/i],
];
const norm = (s) => String(s).toLowerCase().replace(/[^\p{L}\p{N} ]+/gu, " ").replace(/\s+/g, " ").trim();

function longestRun(text, source) {
  const a = norm(text).split(" ");
  const src = ` ${norm(source)} `;
  let best = 0;
  for (let i = 0; i < a.length; i++)
    for (let n = best + 1; i + n <= a.length && src.includes(` ${a.slice(i, i + n).join(" ")} `); n++) best = n;
  return best;
}

function score(r) {
  const card = parseAnswer(r.recap);
  const bullets = card.body.split("\n").filter((l) => l.startsWith("- "));
  const text = `${bullets.join("\n")}\n${r.ledger.summary}\n${[...r.ledger.decisions, ...r.ledger.openIssues].map((x) => x.text).join("\n")}`;
  const undefinedTerms = [];
  for (const [name, re] of TERMS) {
    const m = re.exec(text);
    if (!m) continue;
    const after = text.slice(m.index, m.index + m[0].length + 90);
    const before = text.slice(Math.max(0, m.index - 90), m.index + m[0].length + 90);
    // defined = a bracket right after, or the term sits inside a bracket / follows its own spelled-out form
    if (!/[(\[]/.test(after) && !/[(\[][^)\]]*$/.test(before.slice(0, 90))) undefinedTerms.push(name);
  }
  const wordCounts = bullets.map((b) => b.replace(/^- /, "").split(/\s+/).length);
  const overLimit = wordCounts.filter((n) => n > BULLET_WORDS.recap + 4).length;
  const fragment = Math.max(longestRun(r.ledger.summary, transcript), ...bullets.map((b) => longestRun(b, transcript)));
  const sourceDigits = new Set(transcript.match(/\d+/g) ?? []);
  const unseenNumbers = [...new Set(text.match(/\d+/g) ?? [])].filter((d) => !sourceDigits.has(d));
  return {
    "1 terms defined on first use": { pass: undefinedTerms.length === 0, note: undefinedTerms.join(", ") || "all defined or absent" },
    "3 no raw transcript fragment": { pass: fragment < 10, note: `longest copied run ${fragment} words` },
    "4 no unseen numbers (verify by hand)": { pass: unseenNumbers.length === 0, note: unseenNumbers.join(", ") || "none" },
    "5 bullet count and length": {
      pass: bullets.length >= 5 && bullets.length <= 8 && overLimit === 0,
      note: `${bullets.length} bullets, words ${wordCounts.join("/")}`,
    },
    "2 says why it matters": { pass: null, note: "read the recap below" },
  };
}

fs.mkdirSync(outDir, { recursive: true });
for (const which of variant === "both" ? ["before", "after"] : [variant]) {
  const r = await run(which);
  const s = score(r);
  fs.writeFileSync(path.join(outDir, `plain-language-${which}.json`), JSON.stringify({ ...r, score: s }, null, 2));
  console.log(`\n===== ${which.toUpperCase()}  (${r.tokens} tokens) =====`);
  console.log(parseAnswer(r.recap).title, "\n" + parseAnswer(r.recap).body);
  console.log("\nLedger summary:", r.ledger.summary);
  for (const [k, v] of Object.entries(s)) console.log(`${v.pass === null ? "?" : v.pass ? "PASS" : "FAIL"}  ${k}: ${v.note}`);
}
