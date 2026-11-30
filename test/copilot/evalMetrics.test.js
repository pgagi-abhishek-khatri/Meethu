const test = require("node:test");
const assert = require("node:assert/strict");
const m = require("../../scripts/copilot/lib/evalMetrics");

test("duplicateRate counts passages whose text repeats another's", () => {
  assert.equal(
    m.duplicateRate(["Set the API key.", "set the  api key!", "Something else entirely."]),
    1 / 3
  );
  assert.equal(m.duplicateRate([]), 0);
  assert.equal(m.duplicateRate(["a b c", "d e f"]), 0);
});

test("hitAtK and reciprocal rank read the first place an expected file appears", () => {
  const ranked = ["a.md", "b.md", "c.md"];
  assert.equal(m.hitAtK(ranked, "b.md", 1), 0);
  assert.equal(m.hitAtK(ranked, "b.md", 2), 1);
  assert.equal(m.reciprocalRank(ranked, "c.md"), 1 / 3);
  assert.equal(m.reciprocalRank(ranked, "z.md"), 0);
});

test("factCoverage: share of expected phrases found in the retrieved text, case and spacing aside", () => {
  assert.equal(
    m.factCoverage("Refunds are paid within 14 days.", ["within 14 DAYS", "99 dollars"]),
    0.5
  );
  assert.equal(m.factCoverage("x", []), 1);
});

test("groundingScore: tagged bullets whose cited passage really holds their key words", () => {
  const passages = {
    S1: "Refunds are paid within 14 days of the cancellation.",
    S2: "The Gold plan costs 99 dollars per seat.",
  };
  const bullets = [
    { text: "Refunds are paid within 14 days.", tags: ["S1"] },
    { text: "Gold costs 99 dollars.", tags: ["S1"] },
    { text: "Gold costs 99 dollars per seat.", tags: ["S2"] },
    { text: "An uncited claim.", tags: [] },
  ];
  const g = m.groundingScore(bullets, passages);
  assert.equal(g.cited, 3);
  assert.equal(g.supported, 2);
  assert.equal(g.bullets, 4);
  assert.equal(g.citedShare, 0.75);
  assert.equal(g.supportedShare, 2 / 3);
  assert.equal(m.groundingScore([], {}).citedShare, 0);
});

test("overlapShare: how much of an answer's content words come from the passages; low means it answered from memory", () => {
  const passages = "Refunds are paid within 14 days. The Gold plan costs 99 dollars per seat.";
  assert.ok(m.overlapShare("Refunds are paid within 14 days on the Gold plan.", passages) > 0.7);
  assert.ok(
    m.overlapShare(
      "Retrieval augmented generation combines a retriever with a language model.",
      passages
    ) < 0.2
  );
});

test("isGeneric flags textbook answers: little overlap with the passages, or hedged generalities", () => {
  const passages = "Refunds are paid within 14 days. The Gold plan costs 99 dollars per seat.";
  assert.equal(m.isGeneric("Refunds are paid within 14 days.", passages), false);
  assert.equal(
    m.isGeneric("RAG is a technique that combines retrieval with generation.", passages),
    true
  );
  assert.equal(
    m.isGeneric("Generally, refunds are paid within 14 days, but typically it depends.", passages),
    true
  );
});

test("percentile, delta and the markdown table", () => {
  assert.equal(m.percentile([1, 2, 3, 4, 100], 0.5), 3);
  assert.equal(m.percentile([], 0.5), 0);
  assert.deepEqual(m.delta(100, 60), { abs: -40, pct: -40 });
  assert.deepEqual(m.delta(0, 5), { abs: 5, pct: null });
  const t = m.table(["Metric", "Before", "After", "Change"], [["Tokens", 100, 60, "-40%"]]);
  assert.match(t, /\| Metric \| Before \| After \| Change \|/);
  assert.match(t, /\| Tokens \| 100 \| 60 \| -40% \|/);
});
