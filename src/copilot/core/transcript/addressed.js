// Cheap, model-free checks on a line from another speaker: was it put to the USER? Used by Help ("cover me") and
// Guard mode's pre-filter (a line that fails every test never costs a decider call). Pure.
const { realQuestion } = require("./utterances");

// Plain Levenshtein, enough for a name: Soniox spells names freely ("Abshak" for Abhishek).
function distance(a, b) {
  const m = a.length;
  const n = b.length;
  let prev = Array.from({ length: n + 1 }, (_, j) => j);
  for (let i = 1; i <= m; i++) {
    const cur = [i];
    for (let j = 1; j <= n; j++)
      cur[j] = Math.min(prev[j] + 1, cur[j - 1] + 1, prev[j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1));
    prev = cur;
  }
  return prev[n];
}

const parseNames = (names) =>
  (Array.isArray(names) ? names : String(names ?? "").split(","))
    .map((n) => n.trim().toLowerCase())
    .filter((n) => n.length >= 3);

// Sound-alike fold for names: speech engines swap b/v and drop or add an h ("Avishak" for Abhishek).
const fold = (w) => w[0] + w.slice(1).replace(/h/g, "").replace(/v/g, "b");

// One edit allowed per 5 letters of the name (so "abhi" must match exactly, "abhishek" allows 1).
function mentionsName(text, names) {
  const list = parseNames(names);
  if (!list.length) return false;
  const words = String(text ?? "")
    .toLowerCase()
    .split(/[^\p{L}\p{N}]+/u)
    .filter(Boolean);
  return words.some((w) =>
    list.some(
      (n) =>
        w === n ||
        (w.length >= 5 && (distance(w, n) <= Math.floor(n.length / 5) || distance(fold(w), fold(n)) <= Math.floor(n.length / 5)))
    )
  );
}

const SECOND_PERSON = /\b(?:you|your|yours|can you|could you|do you|would you|will you|are you)\b/i;
const OPENER =
  /(?:^|[.!?]\s+)(?:(?:so|and|but|okay|ok)\s+)*(?:why|what|how|when|where|which|who|can|could|do|does|did|is|are|will|won't|would|should|shouldn't|isn't|aren't)\b/i;

const words = (t) =>
  String(t ?? "")
    .trim()
    .split(/\s+/)
    .filter(Boolean).length;
const questionLike = (text) =>
  realQuestion(text) || (OPENER.test(String(text ?? "")) && words(text) >= 4);

// Strict: it names the USER, or speaks to "you" in a question. No model needed.
const isAddressed = (text, names) =>
  mentionsName(text, names) || (SECOND_PERSON.test(String(text ?? "")) && questionLike(text));

// "Can you show that screen?" asks the USER to do something on screen, not to answer: no help card fits it.
const ACTION_REQUEST =
  /^\W*(?:\w+,?\s+){0,2}?(?:can|could|would|will) you (?:please |just )?(?:show|share|scroll|open|go (?:back|to)|click|zoom|move|switch|stop sharing|present|pull up)\b/i;
const ASKS_FOR_INFO = /\b(?:what|why|how|when|which|where|who)\b/i;
const actionRequest = (text) =>
  ACTION_REQUEST.test(String(text ?? "")) && !ASKS_FOR_INFO.test(String(text ?? ""));

// Broad: anything that is addressed or reads as a question or challenge. The decider decides the rest.
const isCandidate = (text, names) =>
  !actionRequest(text) && (isAddressed(text, names) || questionLike(text));

module.exports = { distance, mentionsName, isAddressed, isCandidate, questionLike, actionRequest };
