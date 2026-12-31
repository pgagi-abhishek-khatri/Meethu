// Turns a follow-up ("how does it handle caching?", "what about the Pro tier?", "why?") into a question that stands on
// its own, so the document and code searches see the entity the previous turn was about. Deterministic: no model call.
// Electron-free. `threadTurns` is the thread's finished answers, oldest first: { question?, title?, body? }.
const MAX_QUERY_CHARS = 320;
const MAX_PREVIOUS_CHARS = 200;

const REFERENCE =
  /\b(?:it|its|it's|that|this|they|them|their|those|these|there|the\s+(?:other|same)\s+one|same)\b/i;
const OPENER = /^\s*(?:(?:and|also|but|so)\b|(?:what|how)\s+about\b|why\b|then\b)/i;
const STRIP_SPEAKER = /^\s*(?:USER|OTHER-?\d*|NEARBY-?\d*)\s*:\s*/i;

const words = (s) => String(s).trim().split(/\s+/).filter(Boolean);

function isFollowUp(query) {
  const q = String(query).replace(STRIP_SPEAKER, "").trim();
  const n = words(q).length;
  if (!n) return false;
  if (n <= 2) return true; // "why?", "and costs?"
  if (n > 10) return false; // long enough to carry its own subject
  return REFERENCE.test(q) || OPENER.test(q);
}

function contextualizeQuery({ query, threadTurns = [] } = {}) {
  const original = String(query ?? "");
  const prev = [...(threadTurns || [])].reverse().find((t) => t && (t.question || t.title));
  if (!prev || !isFollowUp(original)) return { query: original, rewritten: false };
  const basis = String(prev.question || prev.title)
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, MAX_PREVIOUS_CHARS);
  const own = original.replace(STRIP_SPEAKER, "").replace(/\s+/g, " ").trim();
  return { query: `${basis} ${own}`.slice(0, MAX_QUERY_CHARS), rewritten: true, basis };
}

module.exports = { contextualizeQuery, isFollowUp };
