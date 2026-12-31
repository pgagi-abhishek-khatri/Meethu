// Character budgets (about 4 per token) for each part of the main model's context pack.
// One place to tune; the builder cuts each part to its cap, oldest transcript first.
const ANSWER_BUDGET = {
  meeting: 300,
  summary: 2000,
  transcript: 3500, // newest lines kept
  thread: 2400, // earlier cards of this thread, newest kept
  focus: 800,
  attachment: 24000, // characters of a document attached to a typed question
  instructions: 1200,
  behavior: 900, // the learned behaviour guide
  plan: 1500,
  reference: 4000, // project files not indexed yet, inlined (first part of each)
  catalog: 6500, // what each indexed project file holds (the retriever keeps it to its own budget per mode)
  repoCard: 5200, // a connected repo's Tier 0 router card (~1.3k tokens; router_target is 1200), kept apart from the doc catalog so neither cuts the other
  catalogVolatile: 600, // git/dirty state that follows the static prefix
  meetingMemory: 3500, // past meetings: ledgers of the last 10 plus matching transcript windows; added only for a question about earlier meetings
  workspace: 6000, // PGAGI Workspace tickets and chat messages read live for one question
  ledger: 1400, // the live notes list (open asks, conflicts, commitments) a Help card may use
  passages: 40000, // documents (2800 fast, 7000 high effort) plus code and commit diffs the lookup plan read (rag/repoReader.js: ~16k fast, ~33k high effort)
};

// Output caps per tier. Cards are short on purpose (read in seconds mid-meeting), but the cap includes the model's
// thinking tokens, so it is wider than the answer: Sonnet at medium effort thinks first, then writes ~700 tokens.
// A bigger "high effort" card (Opus, longer answer) is a separate tier later; these stay small to stay fast.
const ANSWER_LIMITS = {
  fast: { maxTokens: 2400, reasoning: { effort: "medium" }, timeoutMs: 45000 },
  // The deep slot (a stronger model, a fuller answer) is not reachable from the panel now.
  deep: { maxTokens: 1200, reasoning: { effort: "low" }, timeoutMs: 60000 },
  // Help: the USER pressed the button and is waiting.
  help: { maxTokens: 2400, reasoning: { effort: "medium" }, timeoutMs: 45000 },
  // A live answer (deliverable "reply" or "help"): someone is waiting for the USER to speak.
  live: { maxTokens: 2400, reasoning: { effort: "medium" }, timeoutMs: 45000 },
  // End-of-meeting recap: 5 to 8 bullets and a quote, longer than a glance card. Thinking off (mainCall).
  recap: { maxTokens: 2000, reasoning: { effort: "low" }, timeoutMs: 45000 },
  reasoning: { maxTokens: 4000, reasoning: null, timeoutMs: 90000 }, // null = the model's own default effort; the cap includes thinking tokens
};

// No thinking, as each model accepts it. Haiku takes `enabled: false`; at effort "minimal" it still spent 200 to 650
// thinking tokens on a card (measured 2026-12-22). Sonnet and Opus 5.x refuse `enabled: false` with a 400
// ("Reasoning is mandatory") and take "minimal".
const noThinking = (model) =>
  /anthropic|claude/i.test(model ?? "") && !/haiku/i.test(model)
    ? { effort: "minimal" }
    : { enabled: false };

// A live answer is the exception: measured on 15 labelled questions (answer-bench.mjs, 2026-12-22), Haiku at "low" gave
// a good answer 90% of the time against 70% without thinking, for 0.2 s more before the first word; "medium" gave 90%
// too and took 2.8 s more.
// Thinking tokens count against max_tokens and delay the first word. Haiku, Qwen and other DeepSeek models must not
// think for a card: Haiku 5.5 at effort "low" spent all 700 tokens thinking on long prompts (2026-12 evals). The recap
// never thinks either. Sonnet and up use the tier's effort (medium).
const reasoningFor = (model, tier) => {
  // The default card model thinks on every tier but the recap; DEEPSEEK_NOTE keeps the thinking short.
  if (isFlash(model) && tier !== "recap") return { effort: "high" };
  if (tier === "live" && /haiku/i.test(model ?? "")) return { effort: "low" };
  if (/deepseek|qwen|haiku/i.test(model ?? "")) return noThinking(model);
  if (tier === "recap")
    return /anthropic|claude/i.test(model ?? "")
      ? noThinking(model)
      : ANSWER_LIMITS.recap.reasoning;
  return (ANSWER_LIMITS[tier] ?? ANSWER_LIMITS.fast).reasoning;
};
// DeepSeek V4.1 Flash at "high" without this note spent all 2400 tokens thinking on 2 of 15 questions (answer-bench,
// 2026-12-24); with it, none, and thinking stayed under 920.
const isFlash = (model) => /deepseek-v4\.1-flash-1214/i.test(model ?? "");
const DEEPSEEK_NOTE =
  "Think briefly: the answer on the card is very short and someone is waiting to speak. Check the exact facts, numbers and dates that answer the question, then reply. Precision matters more than long reasoning.";
// The cheapest endpoint that is fast enough right now (OpenRouter's rolling 5-minute figures), output under $0.50/M. A
// fixed provider went stale within a day: Relace raised its output price from $0.10 to $0.40/M on 2026-12-24.
// Every request asks for providers that neither keep nor train on what is sent. Measured 2026-12-27: chat, embeddings and
// decisions all have such providers, at the same speed.
const PRIVATE = { data_collection: "deny" };
const FLASH_PROVIDER = {
  ...PRIVATE,
  sort: "price",
  preferred_min_throughput: { p50: 100 },
  preferred_max_latency: { p90: 2 },
  max_price: { completion: 0.5 },
};
// The routing part alone, for the background calls (lookup plan, summary, notes): they never think.
const routing = (model) => ({ provider: isFlash(model) ? FLASH_PROVIDER : PRIVATE });
// The lookup plan holds up the card and writes ~200 tokens, so the wait before its first word decides: 1.8 s against 2.6 s
// on the cheapest endpoint, same price cap (8 plans each, 2026-12-26). The same goes for a live card without thinking:
// title after 1.4 s, at worst 1.8, against 1.6 and 2.9 (10 calls each, one at a time). It did not help a card that thinks.
const planRouting = (model) => ({
  provider: isFlash(model)
    ? { ...PRIVATE, sort: "latency", max_price: FLASH_PROVIDER.max_price }
    : PRIVATE,
});
const modelExtras = (model, messages) =>
  isFlash(model)
    ? {
        ...routing(model),
        messages: messages.map((m) =>
          m.role === "system" ? { ...m, content: `${m.content}\n${DEEPSEEK_NOTE}` } : m
        ),
      }
    : { ...routing(model), messages };
// A live answer thinks only on a small prompt. On a few documents (under 18k characters) thinking takes about 2.6 s and is
// worth it: without it 4 of 32 replayed answers were wrong. On a real project (23k and up) it takes 6 s, so the asker has
// moved on, and without it none of 39 replayed answers was wrong (2026-12-26).
const BIG_PROMPT_CHARS = 22000;
const thinksLive = (model, tier, chars = 0) =>
  !(isFlash(model) && tier === "live" && chars >= BIG_PROMPT_CHARS);
// Someone is waiting: when the live call has shown nothing by then, a second one without thinking starts beside it and the
// first to write wins. It covers a long think (8 of 142 replayed questions thought until the token cap and left no card)
// and a slow provider (without thinking the first word takes about 1 s, so 1.5 s is already slow).
const backupAfterMs = (model, tier, chars = 0) =>
  isFlash(model) && tier === "live" ? (thinksLive(model, tier, chars) ? 2000 : 1500) : null;
module.exports = {
  PRIVATE,
  ANSWER_BUDGET,
  ANSWER_LIMITS,
  reasoningFor,
  noThinking,
  modelExtras,
  routing,
  planRouting,
  backupAfterMs,
  thinksLive,
};
