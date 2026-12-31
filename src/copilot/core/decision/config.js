// Decision-model settings. Every number here is an UNVALIDATED default: D1's
// probabilities are calibrated for Liquid's training data, not for our meetings,
// so thresholds must be tuned on replayed meetings (Phase 15 eval) before trust.
const DEFAULT_DECISION_CONFIG = {
  // Policy on D1's answers (all unvalidated defaults: tune on replayed meetings, scripts/copilot/replay-fast.mjs)
  actThreshold: { quiet: 0.7, normal: 0.6, chatty: 0.25 }, // act x (1 - chatter) must reach this. Unasked cards only raise the dot's number, but each one still has to be worth a look
  answerableMin: 0.5, // below this (and no gap) the moment is not something a short factual answer resolves: wait
  alreadyAnsweredThreshold: 0.7, // "a card already answered the same need" at this probability skips
  gapMin: 0.6, // key information missing at this probability (with answerable < answerableMin) asks gap questions
  explicitThreshold: 0.8, // "the USER asked the copilot" (judged by D1 on the USER's own words) bypasses quiet level, cooldown, already-handled
  alreadyHandledThreshold: 0.85, // "covered by a card or running analysis" at this probability skips
  replaceMin: 0.6, // "changes a running analysis" at this probability redoes it
  textCompleteThreshold: 0.5,
  maxWaitForCompleteMs: 2500, // never defer longer than this for an unfinished sentence
  recheckAfterMs: 800,
  recheckBarFactor: 0.6, // an unfinished sentence is rechecked if it already scores this share of the bar
  cooldownMs: 60000, // min gap between unasked cards: spacing only, never a count (a question from the others skips it: engine.runDecision)
  // Guard mode (docs/copilot/FOCUS_PLAN.md Phase 5): an interrupt needs a question put to the USER that nobody
  // has started answering, and stays inside a budget.
  guard: {
    // D1: the newest line is for the USER personally. In 37 saved runs 15 of the 18 lines scored 0.5-0.7 were real
    // questions to the USER; at 0.8 they were lost whenever the card decider also passed.
    addressedMin: 0.55,
    answeredMax: 0.4, // D1: the USER (or a teammate) has already started answering
    waitMs: 6000, // after the question, give the USER this long to answer before a card appears
    actMin: 0.1, // the card decider sees nothing to help with: all 4 recorded interrupts under it were useless, useful ones had 0.14 or more
    lateMs: 12000, // a card ready this soon after the USER began answering still shows while they are speaking (8 s dropped 4 good ones in recorded calls)
    interruptGapMs: 45000, // at least this long between interrupts: spacing only; how many is up to the meeting
    maxInterruptsPerHour: 1000, // no real cap
  },
  // Just under waitingMin but clearly worth a card: 7 of the 8 such lines in the recorded calls were real questions to the
  // USER's side ("Then what is it that we are going to give to them?" scored 0.49 and 0.85 in two replays).
  surelyWorth: 0.8,
  waitingMinWorth: 0.45,
  waitingMin: 0.5, // D1: somebody is waiting for the USER. Labelled calls: 0.8-1.0 for questions to the USER, 0.0-0.3 for the others' own talk
  surelyWaiting: 0.9, // D1 is this sure somebody waits for the USER ...
  actWhenAsked: 0.08, // ... so this `act` is enough. Real questions scored 0.09-0.56, "How are you?" 0.00-0.04 (22 meetings)
  actWhenLikelyAsked: 0.25, // waiting between waitingMin and surelyWaiting: "Microsoft login, is that this one?" scored 0.29, small talk 0.00-0.08
  checkGapMs: 15000, // min gap between silent checks of a statement against the project files
  questionJoinMs: 30000, // a question that goes on (same speaker, nobody answered yet) redoes its card within this
  holdWhileUserSpeaking: true,
  holdMaxMs: 2000, // never hold others' words longer than this while the user speaks (they would starve)
  weakCardBelow: 0.7, // proactive card with less confidence than this ...
  weakCardMemoryMs: 30000, // ... stops counting as "already handled" after this
  cardMemoryMs: 120000, // a card older than this no longer counts as "already handled"
  duplicateOverlap: 0.6, // content-word Jaccard at/above this vs a recent card or asked question = same need (duplicateGuard.js)
  duplicateWindowMs: 300000, // only cards shown within this window count as duplicates
  choiceMinConfidence: 0.5, // below this a pick-one answer falls back to its most likely option
  // A search D1 asked for (needs_project) must find at least minHits passages this close (cosine; the unasked-look
  // floor) or a factual card becomes gap questions instead (core/answer/sufficiency.js, engine startAnswer).
  // Passages shorter than thinChars only partly answer: the card says what the files do not cover.
  sufficiency: { minScore: 0.69, minHits: 1, thinChars: 200 },
  // How the project files get searched. "single": D1's one call also answers needs_project. "twoCall": D1 judges
  // the card alone; when a card runs, a second D1 call asks whether the files are needed while the query writer
  // already writes its queries (if not needed, the queries go to the answer model as they are).
  ragTrigger: "single",
  needThreshold: { web: 0.4, project: 0.5, pastMeetings: 0.5, screenshot: 0.6 },
  proactiveRichMin: 0.9, // diagram/document may be produced unasked only above this
  offerMin: 0.5, // between offerMin and proactiveRichMin: show an "offer" button instead
  // Transcript the main model should read per tier / deliverable (0 = whole meeting; summary covers it).
  contextSeconds: { fast: 120, live: 600, reasoning: 300, summary: 0 },

  // State budgets (characters; about 4 per token): the last ~20 lines verbatim plus the whole rolling summary.
  budget: { newText: 700, context: 1800, summary: 1200 },
  maxContextTurns: 15, // the last 15 messages verbatim; the summary covers what is older
  maxNewTurns: 5,

  // Transport
  // OpenRouter serves Liquid's D1 at /systemone (same typed request and answers as
  // Liquid's own API, which is https://api.liquid.ai/decisions/v1/systemone).
  url: "https://openrouter.ai/api/v1/systemone",
  model: "perplexity/pplx-decider-v1.2", // v1.1-27b was withdrawn from OpenRouter (404); liquid/d1 also works
  // Text calls take 0.5 to 1.3 s, screenshots 1 to 1.5 s. At 1500 a real call lost 14 of its 189 judgements (2026-12-23),
  // and the lines in a lost one are never judged again. A slower call falls back (interpret.js fallbackDecision).
  timeoutMs: 2500,
};

// Key: COPILOT_DECISION_KEY, else OPENROUTER_API_KEY (the same key as the AI layer).
// COPILOT_DECISION_MODEL / COPILOT_DECISION_URL point it at another D1 (for example
// Liquid's own API: https://api.liquid.ai/decisions/v1/systemone with model "d1").
function getDecisionEnv(env = process.env) {
  return {
    apiKey: (env.COPILOT_DECISION_KEY || env.OPENROUTER_API_KEY || "").trim(),
    model: (env.COPILOT_DECISION_MODEL || "").trim() || DEFAULT_DECISION_CONFIG.model,
    url: (env.COPILOT_DECISION_URL || "").trim() || DEFAULT_DECISION_CONFIG.url,
  };
}

module.exports = { DEFAULT_DECISION_CONFIG, getDecisionEnv };
