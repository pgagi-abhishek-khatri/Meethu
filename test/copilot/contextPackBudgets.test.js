const test = require("node:test");
const assert = require("node:assert/strict");
const { buildAnswerMessages } = require("../../src/copilot/core/answer/contextPack");
const { ANSWER_BUDGET } = require("../../src/copilot/config/budgets");

const base = {
  deliverable: "explanation",
  focus: "OTHER-1: how do refunds work?",
  meeting: {},
  transcript: [],
};
const userOf = (extra) => buildAnswerMessages({ ...base, ...extra })[1].content;

test("a full document catalog does not cut the repo card (R1)", () => {
  const catalog = `DOCCATALOG ${"d".repeat(ANSWER_BUDGET.catalog)}`;
  const repoCard = `# repo router card\n${"x".repeat(3000)}\n## Key Facts\nKEYFACTS_TAIL ## Vocabulary VOCAB_TAIL`;
  const u = userOf({ catalog, repoCard });
  assert.match(u, /DOCCATALOG/);
  assert.match(u, /KEYFACTS_TAIL/);
  assert.match(u, /VOCAB_TAIL/);
});

test("the repo card and the doc catalog are each held to their own budget", () => {
  const u = userOf({
    catalog: "c".repeat(ANSWER_BUDGET.catalog * 2),
    repoCard: "r".repeat(ANSWER_BUDGET.repoCard * 2),
  });
  assert.ok((u.match(/c/g) || []).length <= ANSWER_BUDGET.catalog + 200);
  assert.ok((u.match(/r/g) || []).length <= ANSWER_BUDGET.repoCard + 200);
});

test("the volatile git line is held to ANSWER_BUDGET.catalogVolatile, not a literal", () => {
  const u = userOf({ catalogVolatile: "v".repeat(ANSWER_BUDGET.catalogVolatile * 3) });
  assert.ok((u.match(/v/g) || []).length <= ANSWER_BUDGET.catalogVolatile + 50);
});
