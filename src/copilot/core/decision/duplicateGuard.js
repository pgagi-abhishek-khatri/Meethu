// Deterministic "did we already answer this?" check: no model call, so it can
// run before D1 and stay cheap. Digits are kept as content words so "$20 a
// month" and "$40 a month" never count as the same need.
const STOP_WORDS = new Set([
  "a",
  "an",
  "the",
  "is",
  "are",
  "was",
  "were",
  "be",
  "to",
  "of",
  "in",
  "on",
  "for",
  "and",
  "or",
  "it",
  "its",
  "this",
  "that",
  "we",
  "you",
  "i",
  "me",
  "my",
  "our",
  "your",
  "do",
  "does",
  "did",
  "can",
  "could",
  "would",
  "what",
  "whats",
  "how",
  "which",
  "who",
  "when",
  "where",
  "why",
  "so",
  "just",
  "about",
  "with",
  "at",
  "by",
  "much", // interrogative filler ("how much does X cost")
  // the same small words in Hinglish and Hindi
  ..."hai hain ho tha thi the ka ki ke ko se mein me par aur ye yeh wo woh is iska iski uska uski kya apka aapka hum".split(
    " "
  ),
  ..."है हैं हो था थी थे का की के को से में पर और ये यह वो वह इस इसका इसकी उसका उसकी क्या आप आपका हम".split(
    " "
  ),
]);

// WHAT a question asks for. "When is the launch?" and "who does the launch?" share every other word.
const ASKS = [
  ["amount", /(?<!\p{L})(?:how (?:much|many)|kitn[aei]|कितन[ाेी])(?![\p{L}\p{M}])/iu],
  ["when", /(?<!\p{L})(?:when|how (?:soon|long)|kab|कब)(?![\p{L}\p{M}])/iu],
  ["who", /(?<!\p{L})(?:who|kaun|kisne|कौन|किसने)(?![\p{L}\p{M}])/iu],
  ["where", /(?<!\p{L})(?:where|kahan|kidhar|कहाँ|कहां)(?![\p{L}\p{M}])/iu],
  ["why", /(?<!\p{L})(?:why|kyun?|kyon|क्यों|क्यूँ)(?![\p{L}\p{M}])/iu],
  ["how", /(?<!\p{L})(?:how|kaise|कैसे)(?![\p{L}\p{M}])/iu],
];
const asksFor = (text) => ASKS.find(([, re]) => re.test(String(text ?? "")))?.[0] ?? null;

// "cost" and "price" ask for the same thing, so they count as one word.
const PRICE_WORDS = new Set(["price", "prices", "pricing", "priced", "cost", "costs", "costing"]);

// "supplier" and "suppliers" are one word; the same crude stem for ing/ed/es/s (digits are left alone).
const stem = (w) =>
  /^\d/.test(w) || w.length < 5 ? w : w.replace(/(?:ing|ed|es|s)$/, "").replace(/(.)\1$/, "$1");

function contentWords(text) {
  const words = normalize(text)
    .split(" ")
    .filter((w) => w && !STOP_WORDS.has(w))
    .map((w) => (PRICE_WORDS.has(w) ? "price" : stem(w)));
  return new Set(words);
}

function normalize(text) {
  return String(text || "")
    .toLowerCase()
    .replace(/['’]/g, "")
    .split(/[^\p{L}\p{M}\p{N}]+/u)
    .filter(Boolean)
    .join(" ");
}

function jaccard(a, b) {
  if (!a.size || !b.size) return 0;
  let shared = 0;
  for (const w of a) if (b.has(w)) shared += 1;
  return shared / (a.size + b.size - shared);
}

function isDuplicate({ text, cards = [], asked = new Set(), now, windowMs, minOverlap }) {
  const norm = normalize(text);
  if (!norm) return { duplicate: false, score: 0 };
  const words = contentWords(text);
  // Text made only of stop words has no word set to compare: fall back to an exact repeat.
  const ask = asksFor(text);
  const similarity = (other) => {
    if (normalize(other) === norm) return 1;
    const otherAsk = asksFor(other);
    if (ask && otherAsk && ask !== otherAsk) return 0;
    return words.size ? jaccard(words, contentWords(other)) : 0;
  };

  let best = { score: 0 };
  for (const c of cards) {
    if (now - c.shownAt > windowMs) continue;
    // The answer body is left out: its words would swell the union and hide a reworded repeat.
    const gist = c.gist || "";
    const title = c.title || "";
    const score = Math.max(
      gist ? similarity(gist) : 0,
      title ? similarity(title) : 0,
      gist && title ? similarity(`${gist} ${title}`) : 0
    );
    if (score > best.score) best = { score, matchedJobId: c.jobId };
  }
  for (const q of asked) {
    const score = similarity(q);
    if (score > best.score) best = { score };
  }

  if (best.score >= minOverlap) {
    return best.matchedJobId === undefined
      ? { duplicate: true, score: best.score }
      : { duplicate: true, matchedJobId: best.matchedJobId, score: best.score };
  }
  return { duplicate: false, score: best.score };
}

// Same subject, however worded: at least two shared content words and most of the SMALLER side shared.
// (Jaccard punishes a short follow-up against a long card; containment does not.)
function sameTopic(text, other, { minShared = 2, minContainment = 0.5 } = {}) {
  const a = contentWords(text);
  const b = contentWords(other);
  if (!a.size || !b.size) return false;
  let shared = 0;
  for (const w of a) if (b.has(w)) shared += 1;
  return shared >= minShared && shared / Math.min(a.size, b.size) >= minContainment;
}

// "Can you please check?", "Was that in the scope?", "and the pricing?": a short line that carries no subject of its
// own, so it continues the card on screen instead of starting a new one.
const CONTINUATION_WORDS = 9;
function isContinuation(text) {
  const t = String(text ?? "").trim();
  return !!t && t.split(/\s+/).length <= CONTINUATION_WORDS;
}

module.exports = { isDuplicate, contentWords, sameTopic, isContinuation };
