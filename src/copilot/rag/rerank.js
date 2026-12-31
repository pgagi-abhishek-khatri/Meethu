// Re-orders and thins the chunks the search kept, before they are given to the model: near-identical chunks collapse to
// one, no section crowds out the other matches, and a chunk holding the very words asked is lifted above one that only
// sounds close. Pure and Electron-free; the caller supplies { id, file, where, text, rank, cos } per chunk.
const W_RANK = 0.4; // the fused vector + keyword order the search already produced
const W_COS = 0.25; // meaning
const W_COVERAGE = 0.35; // share of the question's words the chunk actually contains
const DUPLICATE_JACCARD = 0.85;
const PER_SECTION = 2;

const SMALL = new Set(
  "the and for are but not you your what which when where why how does did this that these those with from into about per has have was were will can its our their there here than then also any all".split(
    " "
  )
);

const words = (text) =>
  String(text ?? "")
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, " ")
    .split(" ")
    .filter(Boolean);

const queryTerms = (query) => [
  ...new Set(words(query).filter((w) => w.length >= 3 && !SMALL.has(w))),
];

function jaccard(a, b) {
  if (!a.size || !b.size) return 0;
  let both = 0;
  for (const w of a) if (b.has(w)) both++;
  return both / (a.size + b.size - both);
}

function rerankAndDedupe(candidates, { query = "", perSection = PER_SECTION } = {}) {
  const list = Array.isArray(candidates) ? candidates : [];
  if (list.length < 2) return [...list];
  const terms = queryTerms(query);
  const scored = list.map((c, index) => {
    const bag = new Set(words(c.text));
    const coverage = terms.length ? terms.filter((t) => bag.has(t)).length / terms.length : 0;
    const rankScore = 1 / (1 + 0.35 * (Number.isFinite(c.rank) ? c.rank : index));
    // A cosine is in [0, 1]; clamped so an unnormalised score from some embedder cannot drown the other signals.
    const cosine = Math.min(1, Math.max(0, c.cos ?? 0));
    const score = W_RANK * rankScore + W_COS * cosine + W_COVERAGE * coverage;
    return { c, index, bag, score };
  });
  scored.sort((x, y) => y.score - x.score || x.index - y.index);

  const kept = [];
  const overflow = [];
  const perKey = new Map();
  for (const s of scored) {
    if (kept.some((k) => jaccard(k.bag, s.bag) >= DUPLICATE_JACCARD)) continue; // a copy of something already chosen
    const key = `${s.c.file ?? ""}|${s.c.where ?? ""}`;
    if ((perKey.get(key) ?? 0) >= perSection) {
      overflow.push(s);
      continue;
    }
    perKey.set(key, (perKey.get(key) ?? 0) + 1);
    kept.push(s);
  }
  // Chunks held back for diversity still follow the rest, so a small budget is never left unused.
  return [...kept, ...overflow].map((s) => s.c);
}

module.exports = { rerankAndDedupe };
