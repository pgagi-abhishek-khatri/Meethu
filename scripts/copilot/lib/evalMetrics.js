// Pure scoring helpers for scripts/copilot/eval-before-after.js. No I/O, no model: unit-tested in
// test/copilot/evalMetrics.test.js.
const norm = (s) =>
  String(s ?? "")
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, " ")
    .trim();

const STOP = new Set(
  "the and for are but not you your what which when where why how does did this that these those with from into about per has have was were will can its our their there here than then also any all a an of in on at by to is it as be or if so we they them his her one two".split(" ")
);
const contentWords = (s) => norm(s).split(" ").filter((w) => w.length > 2 && !STOP.has(w));

// Share of passages whose normalised text is identical to an earlier one.
function duplicateRate(texts) {
  if (!texts.length) return 0;
  const seen = new Set();
  let dup = 0;
  for (const t of texts) {
    const k = norm(t);
    if (seen.has(k)) dup++;
    seen.add(k);
  }
  return dup / texts.length;
}

const hitAtK = (ranked, expected, k) => (ranked.slice(0, k).includes(expected) ? 1 : 0);
const reciprocalRank = (ranked, expected) => {
  const i = ranked.indexOf(expected);
  return i < 0 ? 0 : 1 / (i + 1);
};

function factCoverage(text, phrases) {
  if (!phrases.length) return 1;
  const hay = norm(text);
  return phrases.filter((p) => hay.includes(norm(p))).length / phrases.length;
}

// bullets: [{ text, tags: ["S1"] }]; passages: { S1: "passage text" }. A tagged bullet is "supported" when most of its
// content words appear in a passage it cites.
function groundingScore(bullets, passages) {
  let cited = 0;
  let supported = 0;
  for (const b of bullets) {
    if (!b.tags?.length) continue;
    cited++;
    const words = contentWords(b.text);
    const ok = b.tags.some((t) => {
      const hay = new Set(contentWords(passages[t] ?? ""));
      return words.length > 0 && words.filter((w) => hay.has(w)).length / words.length >= 0.6;
    });
    if (ok) supported++;
  }
  return {
    bullets: bullets.length,
    cited,
    supported,
    citedShare: bullets.length ? cited / bullets.length : 0,
    supportedShare: cited ? supported / cited : 0,
  };
}

// Share of the answer's content words that appear in the passages.
function overlapShare(answer, passages) {
  const words = contentWords(answer);
  if (!words.length) return 0;
  const hay = new Set(contentWords(passages));
  return words.filter((w) => hay.has(w)).length / words.length;
}

const HEDGES = /\b(generally|typically|in general|usually|commonly|it depends|many (?:companies|teams|systems))\b/i;
// A textbook answer: little of it comes from the passages, or it hedges in generalities.
const isGeneric = (answer, passages, { minOverlap = 0.35 } = {}) =>
  overlapShare(answer, passages) < minOverlap || HEDGES.test(answer);

function percentile(values, p) {
  if (!values.length) return 0;
  const a = [...values].sort((x, y) => x - y);
  return a[Math.min(a.length - 1, Math.floor(a.length * p))];
}

function delta(before, after) {
  const abs = after - before;
  return { abs, pct: before ? Math.round((abs / before) * 100) : null };
}

const table = (head, rows) =>
  [`| ${head.join(" | ")} |`, `| ${head.map(() => "---").join(" | ")} |`, ...rows.map((r) => `| ${r.join(" | ")} |`)].join("\n");

module.exports = { norm, contentWords, duplicateRate, hitAtK, reciprocalRank, factCoverage, groundingScore, overlapShare, isGeneric, percentile, delta, table };
