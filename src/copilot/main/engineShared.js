// Constants and pure helpers of the copilot engine (engine.js and its engine*.js modules).
const { speakerLabel } = require("../core/decision/buildState");
const { isHoldingReply, isUnsure } = require("../core/transcript/turnShape");

const MAIN = "main";
const MAX_TRANSCRIPT = 300;
// Per-meeting memory caps: a 2-hour meeting must not grow the heap without bound.
const MAX_SPECS = 60; // job specs kept for "rerun with high effort"
const MAX_ASKED = 150; // lines already turned into cards or offered
const MAX_THREAD_ANSWERS = 24; // finished cards a thread remembers (the model sees only the last few)
const MAX_TIMINGS = 200;
const MAX_CARD_MEMORY = 6; // cards kept for the duplicate guard (the decider is shown only the last 2)
const LIVE = new Set(["reply", "help", "check"]); // cards for this very second (prompts/main.js liveAnswerPrompt, STATEMENT_CHECK)
const ANSWERS = new Set(["quick_answer", "explanation", "talking_points"]); // the card kinds a live question can get
const MAX_SKIPPED = 12; // skipped moments kept for the user to tap
const SKIPPED_TTL_MS = 30 * 60 * 1000;
const MODEL_TRANSCRIPT = 120; // newest segments handed to the answer model (it reads a few hundred characters of them)
const PARTIAL_EMIT_MS = 300; // the window repaints at most this often while someone talks
const norm = (s) =>
  String(s)
    .toLowerCase()
    .replace(/[^\p{L}\p{M}\p{N} ]+/gu, " ") // every script, or all Hindi lines become ""
    .replace(/\s+/g, " ")
    .trim();
// Words that mean the call is about to end (closing card). Said early in a call they are greetings, so a
// card also needs enough talk behind it.
const CLOSING_CUE =
  /\b(let'?s (wrap|round) (this |it )?up|wrap(ping)? (this |it )?up|any (other|more|last|final) questions|anything else (from|for) (you|me|anyone)|that'?s (all|it) (from|for) (me|my side|today)|thanks?,? (so much )?(everyone|all|guys|for (your time|joining|coming|today))|(running|out of) (out of )?time|we can (end|stop|close|finish) (here|there|it)|talk (to you )?(soon|later|tomorrow|next)|have a (great|good|nice|lovely) (day|one|evening|weekend|rest)|see you (all )?(soon|next|tomorrow|later)|good ?bye)\b/i;
const CLOSING_MIN_SEGMENTS = 12;
const CLOSING_GAP_MS = 5 * 60 * 1000;
const CLOSING_BEFORE_END_MS = 3 * 60 * 1000;
const DEFAULT_CLOSING =
  "The meeting is ending. Give me 3 to 5 short lines I can say out loud to close it: thank them, one line on what we agreed, who does what next, and ask if anything is missing.";
const AUTO_SCORE = 0.69; // keep in step with RAG.autoScore
const THIN_CAVEAT = "State what is not in the files.";
const SKIP_REASON = /below_bar|cooldown|already_handled|user_speaking|not_answerable/;
// The decider could not judge it (failed call, below its gate, no card kind sure enough): a real question is still worth a tap.
const UNJUDGED = /decision_unavailable|below_gate|deliverable: none/;
const pctile = (xs, p) =>
  xs.length
    ? [...xs].sort((a, b) => a - b)[Math.min(xs.length - 1, Math.floor(xs.length * p))]
    : null;

const refsFromUsed = (used = []) => {
  const seen = new Set();
  const out = [];
  for (const u of used) {
    if (!u?.file) continue;
    const key = `${u.fileId ?? u.file}:${u.page ?? u.where ?? ""}`;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push({
      name: u.file,
      ...(u.fileId != null ? { fileId: u.fileId } : {}),
      ...(u.page != null ? { page: u.page } : {}),
      ...(u.where ? { where: u.where } : {}),
      ...(u.snippet ? { snippet: u.snippet } : {}),
    });
  }
  return out;
};
const fromRag = (r) => ({
  ...(r.failed ? { searchFailed: true, caveat: SEARCH_FAILED_CAVEAT } : {}),
  passages: r.text,
  files: [...new Set(r.used.map((u) => u.file))],
  fileRefs: refsFromUsed(r.used),
});
// Code speaks for itself only where lines of it were really read. A word that matched some file is no answer when the
// documents had none.
const codeAnswers = (code) => Boolean(code?.passages && (code.read?.length || code.commits));
// "none" on a factual card D1 or the USER asked from the files: ask the USER's missing-information questions
// instead of inventing an answer. Never with web on (the search may find it) or on a high-effort rerun.
// "thin": keep the card, but have it say what the files do not cover.
// The search broke (network, key, rate limit): the answer goes ahead, but never as if the files had been read.
const SEARCH_FAILED_CAVEAT =
  "A search of the USER's files FAILED for this question, so what is shown from them may be missing or incomplete. Do not say the files or code do not mention something; if the answer depends on them, say they could not be searched just now.";

const FACTUAL = new Set(["quick_answer", "explanation"]);
function withSufficiency(result, spec, verdict) {
  // A live card never talks about the files: the USER cannot say that to anyone.
  if (LIVE.has(spec.deliverable)) return result;
  if (verdict === "none" && spec.project) return { ...result, caveat: THIN_CAVEAT };
  if (verdict === "thin" && result.passages && FACTUAL.has(spec.deliverable))
    return { ...result, caveat: THIN_CAVEAT };
  return result;
}
// "on my screen", "this slide", "what do you see" ... a typed question that is about the screen.
const SCREEN_CUE =
  /\b(screen|screen\s?shots?|slide|figma|design|mockup|page|tab|window|dashboard|chart|graph|ui|ux|button|menu|cursor|see|seeing|showing|shown|look(?:ing)? at|this one|over here)\b/i;
const secs = (ms) => `${Math.max(0, Math.round(ms / 1000))}s`;
// Keeps a Set from growing for the whole meeting: oldest entries go first.
const capSet = (set, max) => {
  while (set.size > max) set.delete(set.values().next().value);
};

// The USER has started answering a line: more than a few words that are not "let me check" (the guard's old rule, now
// shared with every card made for a question).
const YES_NO =
  /^\W*(?:(?:yes|yeah|yep|no|nope|correct|exactly|right)\b|(?:हाँ|हां|जी|नहीं)(?![\p{L}\p{M}]))/iu; // a plain "Yes." answers a yes/no question
const isAnswer = (text) =>
  YES_NO.test(String(text ?? "")) ||
  (!isHoldingReply(text) && !isUnsure(text) && String(text ?? "").split(/\s+/).length > 4);
const lineOf = (g) => `${speakerLabel(g)}: ${g.text}`;

module.exports = {
  MAX_TRANSCRIPT,
  MAX_SPECS,
  MAX_ASKED,
  MAX_THREAD_ANSWERS,
  MAX_TIMINGS,
  MAX_CARD_MEMORY,
  LIVE,
  ANSWERS,
  MAX_SKIPPED,
  SKIPPED_TTL_MS,
  MODEL_TRANSCRIPT,
  PARTIAL_EMIT_MS,
  norm,
  CLOSING_CUE,
  CLOSING_MIN_SEGMENTS,
  CLOSING_GAP_MS,
  CLOSING_BEFORE_END_MS,
  DEFAULT_CLOSING,
  AUTO_SCORE,
  THIN_CAVEAT,
  SKIP_REASON,
  UNJUDGED,
  pctile,
  MAIN,
  refsFromUsed,
  fromRag,
  codeAnswers,
  SEARCH_FAILED_CAVEAT,
  FACTUAL,
  withSufficiency,
  SCREEN_CUE,
  secs,
  capSet,
  YES_NO,
  isAnswer,
  lineOf,
};
