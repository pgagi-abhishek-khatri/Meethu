const test = require("node:test");
const assert = require("node:assert/strict");
const { buildSystemPrompt } = require("../../src/copilot/prompts/main");
const { parseAnswer } = require("../../src/copilot/core/answer/parseAnswer");

const bulletLimits = (p) =>
  [...p.matchAll(/<point, at most (\d+) words>/g)].map((m) => Number(m[1]));

test("one bullet word limit per mode, and the format template carries it", () => {
  const limit = (o) => new Set(bulletLimits(buildSystemPrompt(o)));
  assert.deepEqual([...limit({ deliverable: "quick_answer" })], [18]);
  assert.deepEqual([...limit({ deliverable: "explanation" })], [22]);
  assert.deepEqual([...limit({ deliverable: "plan" })], [24]);
  assert.deepEqual([...limit({ deliverable: "talking_points" })], [10]);
  assert.deepEqual([...limit({ deliverable: "closing" })], [18]);
  assert.deepEqual([...limit({ deliverable: "summary" })], [12]);
  assert.deepEqual([...limit({ deliverable: "quick_answer", deep: true })], [20]);
});

test("the deep prompt has no leftover shorter limit", () => {
  const p = buildSystemPrompt({ deliverable: "quick_answer", deep: true });
  assert.doesNotMatch(p, /at most 14 words/);
  assert.doesNotMatch(p, /at most 45 words/);
  assert.match(p, /at most 20 words/);
});

test("web-on deep drops the short-answer sentence instead of patching it with a regex", () => {
  const deep = buildSystemPrompt({ deliverable: "quick_answer", deep: true, web: true });
  assert.doesNotMatch(deep, /2 to 4 very short bullets/);
  assert.match(buildSystemPrompt({ web: true }), /2 to 4 very short bullets/);
});

test("source tags and the NEED line are only asked for when passages carry ids", () => {
  const off = buildSystemPrompt({});
  assert.doesNotMatch(off, /\[S1\]|NEED:/);
  const on = buildSystemPrompt({ cited: true });
  assert.match(on, /\[S1\]/);
  assert.match(on, /NEED: deep\(/);
});

test("NEED alone (a repo card, no numbered passages) asks for the line but not for tags", () => {
  const p = buildSystemPrompt({ needDeep: true });
  assert.match(p, /NEED: deep\(/);
  assert.doesNotMatch(p, /\[S1\]/);
});

test("parseAnswer: [S#] tags leave the body and come back per bullet", () => {
  const a = parseAnswer(
    "TITLE: Refunds\nCONFIDENCE: high\n- Refunds within **14 days**. [S2]\n- Gold costs **$99**. [S1][S3]\n- No tag here."
  );
  assert.equal(a.body, "- Refunds within **14 days**.\n- Gold costs **$99**.\n- No tag here.");
  assert.deepEqual(a.bulletSources, [["S2"], ["S1", "S3"], []]);
});

test("parseAnswer: a NEED: deep(...) line is parsed and hidden from the body", () => {
  const a = parseAnswer(
    "TITLE: Limits\nCONFIDENCE: low\n- The card does not cover the limit.\nNEED: deep(refund amount validation in payments.ts)"
  );
  assert.deepEqual(a.need, { kind: "deep", reason: "refund amount validation in payments.ts" });
  assert.equal(a.body, "- The card does not cover the limit.");
});

test("parseAnswer: a NEED line still streaming never shows in the body", () => {
  assert.equal(parseAnswer("TITLE: T\nCONFIDENCE: low\n- Body.\nNEED: dee").body, "- Body.");
  assert.equal(parseAnswer("TITLE: T\nCONFIDENCE: low\n- Body.\nNE").body, "- Body.");
});

test("parseAnswer: no tags and no NEED line gives empty sources and no need", () => {
  const a = parseAnswer("TITLE: T\nCONFIDENCE: high\n- One.");
  assert.equal(a.need ?? null, null);
  assert.equal(a.bulletSources, undefined);
});
