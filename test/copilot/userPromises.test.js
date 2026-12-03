const test = require("node:test");
const assert = require("node:assert/strict");
const { dropUserPromises } = require("../../src/copilot/core/answer/userPromises");

test("lines that invent work for the USER are dropped, honest ones stay", () => {
  const body = [
    "> **Doc**: I have read the full document.",
    "",
    "> **Next**: I will share my feedback by tomorrow.",
    "",
    "> **Date**: I will confirm the date today.",
    "",
    "> **Ask**: Can you send the credit numbers?",
  ].join("\n");
  const out = dropUserPromises(body);
  assert.doesNotMatch(out, /read the full|share my feedback/);
  assert.match(out, /confirm the date/);
  assert.match(out, /credit numbers/);
});

test("a body with nothing to drop is returned as is; all dropped gives empty", () => {
  const ok = "**Yes.** It works with Gmail.";
  assert.equal(dropUserPromises(ok), ok);
  for (const l of [
    "I can't see the shake on my end.",
    "Let me see what slowed it down.",
    "We are checking the issue.",
  ])
    assert.equal(dropUserPromises(`> **X**: ${l}`), "", l);
  assert.equal(dropUserPromises("> **Fix**: I can adjust the animation timing."), "");
});

test("narration about the shape or the call is dropped, quote lines stay", () => {
  const body = [
    "ASK, since OTHER-1 lists the plans without prices.",
    "- The other side is walking through the pricing section.",
    "- EXPLAIN shape is wrong here.",
    "> The USER should ask about prices?",
    "> What does the Base plan cost each month?",
  ].join("\n");
  const out = dropUserPromises(body);
  assert.equal(out.split("\n").length, 2);
  assert.match(out, /Base plan cost/);
});
