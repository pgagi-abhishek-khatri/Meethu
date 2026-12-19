// Character budgets (about 4 per token) for each part of the main model's context pack.
// One place to tune; the builder cuts each part to its cap, oldest transcript first.
const ANSWER_BUDGET = {
  meeting: 300,
  summary: 2000,
  transcript: 3500, // newest lines kept
  thread: 2400, // earlier cards of this thread, newest kept
  focus: 800,
  instructions: 1200,
  behavior: 900, // the learned behaviour guide
  meetingType: 1200, // the guide of the meeting type the USER picked
  plan: 1500,
  reference: 4000, // project files not indexed yet, inlined (first part of each)
  catalog: 6500, // what each indexed project file holds (the retriever keeps it to its own budget per mode)
  repoCard: 5200, // a connected repo's Tier 0 router card (~1.3k tokens; router_target is 1200), kept apart from the doc catalog so neither cuts the other
  catalogVolatile: 600, // git/dirty state that follows the static prefix
  meetingMemory: 3500, // past meetings: ledgers of the last 10 plus matching transcript windows; added only for a question about earlier meetings
  ledger: 1400, // the live notes list (open asks, conflicts, commitments) a Help card may use
  passages: 40000, // documents (2800 fast, 7000 high effort) plus code and commit diffs the lookup plan read (rag/repoReader.js: ~16k fast, ~33k high effort)
};

// Output caps per tier. The fast tier is short on purpose: a card is read in seconds mid-meeting.
const ANSWER_LIMITS = {
  // Room for an explanation or a plan (up to ~8 bullets); a plain fact still stops after a line or two.
  fast: { maxTokens: 700, reasoning: { effort: "low" }, timeoutMs: 30000 },
  // The "Go deeper" re-run: a stronger model with web search, still short (bullets), a little thinking allowed.
  deep: { maxTokens: 1200, reasoning: { effort: "low" }, timeoutMs: 60000 },
  // Help: the USER pressed the button and is waiting. Sonnet-class model, no web, short card, a little thinking.
  help: { maxTokens: 700, reasoning: { effort: "low" }, timeoutMs: 30000 },
  // End-of-meeting recap: 5 to 8 bullets and a quote, longer than a glance card. Thinking off like fast (mainCall).
  recap: { maxTokens: 2000, reasoning: { effort: "low" }, timeoutMs: 45000 },
  reasoning: { maxTokens: 4000, reasoning: null, timeoutMs: 90000 }, // null = the model's own default effort; the cap includes thinking tokens
};

// Thinking tokens count against max_tokens and delay the first word. DeepSeek can think less (or not at all);
// for the fast tier it must not think: 450 tokens were eaten by reasoning (cards cut off) and low effort still took ~10 s.
// Claude Haiku 5.5 at effort "low" still spent all 700 tokens thinking on long prompts (every end recap came back
// empty, 2026-12 evals); with thinking off it answers in ~480. Other models keep the low effort.
const fastReasoningFor = (model) =>
  /deepseek|qwen|anthropic|claude/i.test(model ?? "") ? { enabled: false } : ANSWER_LIMITS.fast.reasoning;

module.exports = { ANSWER_BUDGET, ANSWER_LIMITS, fastReasoningFor };
