const test = require("node:test");
const assert = require("node:assert/strict");
const { buildTier0RouterCard } = require("../../src/copilot/rag/tier0Router");
const { countTokens } = require("../../src/copilot/rag/tokenizer");

const features = Array.from({ length: 90 }, (_, i) => ({
  fid: `F${String(i + 1).padStart(2, "0")}`,
  name: `Feature number ${i + 1}`,
  status: "built",
  ownerCompIds: ["c1"],
  description: `Handles the ${i + 1}th workflow of the product including validation, persistence and notification of the users involved`,
  files: [{ commitCount: i % 7 }],
  slug: `feature-${i}`,
}));

const build = (targetTokens) =>
  buildTier0RouterCard({
    repoName: "big-repo",
    components: [{ id: "c1", name: "api", primaryStack: "node" }],
    compIdMap: new Map([["c1", "C1"]]),
    features,
    accountedTotal: 3000,
    totalDiscovered: 3000,
    keyFacts: [
      { text: "Refunds cannot exceed the original charge amount in any case", fid: "F03" },
    ],
    vocabulary: ["refund", "charge", "tenant", "invoice"],
    targetTokens,
    failOnCap: false,
  });

test("the card honours router_target instead of only the hard cap", () => {
  const card = build(1200);
  assert.ok(
    countTokens(card.markdown) <= 1200 * 1.1,
    `card is ${countTokens(card.markdown)} tokens`
  );
});

test("key facts survive a feature-heavy repo", () => {
  assert.match(build(1200).markdown, /## Key Facts/);
});

test("the card does not promise tools the answer model does not have", () => {
  const md = build(1200).markdown;
  assert.doesNotMatch(md, /Escalate via tools/);
  assert.match(md, /NEED: deep\(/);
});
