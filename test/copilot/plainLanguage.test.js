const test = require("node:test");
const assert = require("node:assert/strict");
const {
  buildSystemPrompt,
  NEWCOMER_RULE,
  BULLET_WORDS,
} = require("../../src/copilot/prompts/main");
const { parseAnswer } = require("../../src/copilot/core/answer/parseAnswer");

const bulletLimits = (p) =>
  [...p.matchAll(/<point, at most (\d+) words>/g)].map((m) => Number(m[1]));

test("the recap prompt carries the newcomer rule and its own bullet limit", () => {
  const p = buildSystemPrompt({ deliverable: "recap", proactive: false });
  assert.ok(p.includes(NEWCOMER_RULE));
  assert.deepEqual([...new Set(bulletLimits(p))], [BULLET_WORDS.recap]);
  assert.ok(BULLET_WORDS.recap > BULLET_WORDS.summary);
});

test("the recap keeps the locked reply format, so the parser needs no change", () => {
  const p = buildSystemPrompt({ deliverable: "recap", proactive: false });
  assert.match(p, /TITLE: <at most 6 words>/);
  assert.match(p, /CONFIDENCE: <high\|medium\|low>/);
  assert.match(p, /Bullets only/);
});

test("live modes do not get the newcomer rule (their cost and length stay as they were)", () => {
  for (const deliverable of ["quick_answer", "explanation", "talking_points", "summary", "closing"]) {
    assert.ok(
      !buildSystemPrompt({ deliverable }).includes(NEWCOMER_RULE),
      `${deliverable} must not carry the rule`
    );
  }
});

test("the rule says explain on first use, not avoid", () => {
  assert.match(NEWCOMER_RULE, /first time/i);
  assert.match(NEWCOMER_RULE, /brackets|parentheses/i);
  assert.match(NEWCOMER_RULE, /why/i);
});

test("a recap with definitions in round brackets still parses into clean bullets", () => {
  const a = parseAnswer(
    "TITLE: Staff meeting recap\nCONFIDENCE: medium\n- Decision: add optional new-hire and thank-you sections, so teammates see each other's wins.\n- Open: how to handle FIPS (a U.S. government encryption standard) security findings that have no fix yet."
  );
  assert.equal(a.title, "Staff meeting recap");
  assert.match(a.body, /FIPS \(a U\.S\. government encryption standard\)/);
  assert.equal(a.body.split("\n").length, 2);
});

test("the recap does not carry live-card rules that contradict it", () => {
  const live = buildSystemPrompt({ deliverable: "quick_answer", proactive: false });
  const recap = buildSystemPrompt({ deliverable: "recap", proactive: false });
  assert.match(live, /Never restate or summarize what the speakers just said/);
  assert.doesNotMatch(recap, /Never restate or summarize/);
  assert.doesNotMatch(recap, /one short, crisp line/);
  assert.match(recap, /why it matters/i);
});
