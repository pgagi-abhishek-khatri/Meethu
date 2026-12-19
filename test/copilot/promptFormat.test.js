const test = require("node:test");
const assert = require("node:assert/strict");
const { buildSystemPrompt } = require("../../src/copilot/prompts/main");
const { parseAnswer } = require("../../src/copilot/core/answer/parseAnswer");

const bulletLimits = (p) =>
  [...p.matchAll(/, at most (\d+) words/g)].map((m) => Number(m[1]));

test("one bullet word limit per mode, and the format template carries it", () => {
  const limit = (o) => new Set(bulletLimits(buildSystemPrompt(o)));
  assert.deepEqual([...limit({ deliverable: "quick_answer" })], [10]);
  assert.deepEqual([...limit({ deliverable: "explanation" })], [12]);
  assert.deepEqual([...limit({ deliverable: "plan" })], [14]);
  assert.deepEqual([...limit({ deliverable: "talking_points" })], [12]);
  assert.deepEqual([...limit({ deliverable: "closing" })], [12]);
  assert.deepEqual([...limit({ deliverable: "summary" })], [10]);
  assert.deepEqual([...limit({ deliverable: "quick_answer", deep: true })], [14]);
});

test("the deep prompt has no leftover shorter limit", () => {
  const p = buildSystemPrompt({ deliverable: "quick_answer", deep: true });
  assert.doesNotMatch(p, /at most 24 words/);
  assert.doesNotMatch(p, /at most 45 words/);
  assert.match(p, /at most 14 words/);
});

test("web-on deep drops the short-answer sentence instead of patching it with a regex", () => {
  const deep = buildSystemPrompt({ deliverable: "quick_answer", deep: true, web: true });
  assert.doesNotMatch(deep, /2 to 4 very short lines/);
  assert.match(buildSystemPrompt({ web: true }), /2 to 4 very short lines/);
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

test("each card kind starts from its own shape; only answer-type cards may switch", () => {
  const p = (deliverable) => buildSystemPrompt({ deliverable });
  assert.match(p("talking_points"), /Start from SAY/);
  assert.match(p("quick_answer"), /Start from ANSWER/);
  assert.match(p("explanation"), /Start from EXPLAIN/);
  for (const shape of ["SAY", "ASK", "COMPARE", "CORRECT"])
    assert.ok(p("explanation").includes(`Shape ${shape},`));
  assert.match(p("plan"), /Shape STEPS,/);
  assert.doesNotMatch(p("plan"), /pick the ONE shape/);
  assert.match(p("verify"), /Shape CORRECT,/);
  assert.match(p("recap"), /\*\*<Decision\|Open\|Next>:\*\*/);
  assert.doesNotMatch(p("diagram"), /Body shape/);
});

test("parseAnswer: tags come back per line in every shape, a table separator is not a line", () => {
  const a = parseAnswer(
    "TITLE: Two plans\nCONFIDENCE: high\n| | Basic | Pro |\n|---|---|---|\n| Price | $10 | $30 | [S1]\n\nPro fits a team of **ten**. [S2]"
  );
  assert.equal(a.body, "| | Basic | Pro |\n|---|---|---|\n| Price | $10 | $30 |\n\nPro fits a team of **ten**.");
  assert.deepEqual(a.bulletSources, [[], ["S1"], ["S2"]]);
  const say = parseAnswer("TITLE: Say\nCONFIDENCE: medium\n> We can start **Monday**. [S3]\n\n> Does that work?");
  assert.equal(say.body, "> We can start **Monday**.\n\n> Does that work?");
  assert.deepEqual(say.bulletSources, [["S3"], []]);
});

test("parseAnswer: a shape name echoed from the prompt never reaches the card", () => {
  assert.equal(parseAnswer("TITLE: Plan\nSTEPS.\nDoable.\n1. Go.").body, "Doable.\n1. Go.");
  assert.equal(parseAnswer("TITLE: Q\nASK: > Which reports?").body, "> Which reports?");
  assert.equal(parseAnswer("TITLE: Q\nAnswer is yes, say it.").body, "Answer is yes, say it.");
  assert.match(buildSystemPrompt({}), /never write them in the reply/);
});

test("glance cards: a paragraph is cut into short lines, other shapes are untouched", () => {
  const para =
    "TITLE: Updates\nCONFIDENCE: high\n> We shipped **three** updates this week and they all work well for everyone. Approvals now let you approve or reject each item with its own note. Transport forms show the full site name so pickup matches. Voice posting works for material and service. We are still fixing a count bug. A sixth sentence that must be dropped by the cap here today.";
  const a = parseAnswer(para, { glance: true });
  const lines = a.body.split("\n").filter(Boolean);
  assert.equal(lines.length, 5);
  assert.ok(lines.every((l) => l.startsWith("> ")));
  assert.equal(parseAnswer(para).body.split("\n").length, 1, "off by default");
  const steps = "TITLE: x\nCONFIDENCE: low\n1. Do the first long thing now and then continue to do it. And more.";
  assert.equal(parseAnswer(steps, { glance: true }).body, "1. Do the first long thing now and then continue to do it. And more.");
  const once = a.body;
  assert.equal(require("../../src/copilot/core/answer/parseAnswer").glanceSplit(once), once);
});

test("glance cards: a lone '.' or tag-only piece is never a point", () => {
  const { glanceSplit } = require("../../src/copilot/core/answer/parseAnswer");
  const body = "> **A**: first thing is done and shipped for all users today. [S1] Second thing is also done. [S2]\n\n> .";
  const lines = glanceSplit(body).split("\n").filter(Boolean);
  assert.deepEqual(lines.length, 2);
  assert.ok(lines.every((l) => /[a-z]/i.test(l)));
});
