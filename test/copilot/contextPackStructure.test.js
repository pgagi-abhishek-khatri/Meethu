const test = require("node:test");
const assert = require("node:assert/strict");
const { buildAnswerMessages } = require("../../src/copilot/core/answer/contextPack");
const { ANSWER_BUDGET } = require("../../src/copilot/config/budgets");

const base = {
  deliverable: "quick_answer",
  focus: "OTHER-1: what is the refund rule?",
  meeting: { title: "Sync" },
  transcript: [],
};
const build = (extra = {}) => buildAnswerMessages({ ...base, ...extra });
const userOf = (extra) => build(extra)[1].content;

const PASSAGES =
  "[plans.md · p.1 · built]\nRefunds within 14 days.\n\n[other.md · Refund]\nGold costs 99 dollars.\n\n[PRECEDENCE REMINDER: trust the built spec.]";

test("passage headers get stable ids S1, S2 in order; reminders are not passages", () => {
  const u = userOf({ passages: PASSAGES });
  assert.match(u, /\[S1 · plans\.md · p\.1 · built\]/);
  assert.match(u, /\[S2 · other\.md · Refund\]/);
  assert.doesNotMatch(u, /\[S3/);
  assert.match(u, /\[PRECEDENCE REMINDER/);
  assert.equal(
    userOf({ passages: PASSAGES }),
    userOf({ passages: PASSAGES }),
    "same input, same ids"
  );
});

test("the system prompt asks for tags and NEED only when passages were numbered", () => {
  assert.match(build({ passages: PASSAGES })[0].content, /NEED: deep\(/);
  assert.doesNotMatch(build({ passages: "no headers here, just text" })[0].content, /NEED:/);
  assert.doesNotMatch(build({})[0].content, /NEED:/);
});

test("each block sits in a stable XML tag", () => {
  const u = userOf({
    catalog: "doc catalog",
    repoCard: "repo card",
    passages: PASSAGES,
    summary: "so far",
    transcript: [{ id: 1, source: "mic", text: "hello there", at: Date.now() }],
    now: Date.now(),
  });
  for (const t of ["catalog", "repo_card", "passages", "summary", "transcript", "question"]) {
    assert.match(u, new RegExp(`<${t}>[\\s\\S]*</${t}>`), `missing <${t}>`);
  }
});

test("a block that is too long is cut at a sentence end and marked, never mid-sentence", () => {
  const sentence = "The refund rule says the amount never exceeds the original charge. ";
  const long = sentence.repeat(Math.ceil((ANSWER_BUDGET.catalog * 2) / sentence.length));
  const u = userOf({ catalog: long });
  const body = /<catalog>\n([\s\S]*?)\n<\/catalog>/.exec(u)[1];
  assert.ok(body.length <= ANSWER_BUDGET.catalog);
  assert.match(body, /\.\s\[…\]$/);
});

test("a block within budget is left as it is, with no marker", () => {
  const u = userOf({ catalog: "Short catalog line." });
  assert.match(u, /<catalog>\nShort catalog line\.\n<\/catalog>/);
});

test("catalog and repo card come before the user's instructions and behavior", () => {
  const u = userOf({
    catalog: "CATALOG",
    repoCard: "REPOCARD",
    instructions: "INSTR",
    behavior: "BEHAV",
  });
  const at = (s) => u.indexOf(s);
  assert.ok(
    at("CATALOG") < at("REPOCARD") && at("REPOCARD") < at("INSTR") && at("INSTR") < at("BEHAV")
  );
});

test("changing the behavior guide leaves everything before it byte-identical (cache prefix)", () => {
  const a = userOf({ catalog: "CATALOG", repoCard: "REPOCARD", behavior: "guide one" });
  const b = userOf({ catalog: "CATALOG", repoCard: "REPOCARD", behavior: "guide two, longer" });
  const prefixEnd = a.indexOf("How the USER wants");
  assert.ok(prefixEnd > a.indexOf("REPOCARD"));
  assert.equal(a.slice(0, prefixEnd), b.slice(0, prefixEnd));
});

test("past-meeting memory sits in its own tag after the passages and before the meeting so far", () => {
  const u = userOf({
    passages: PASSAGES,
    meetingMemory: 'Past meetings (newest first)\n- 2026-11-24 "Kickoff": Go with the annual plan',
    summary: "so far",
  });
  assert.match(u, /<past_meetings>\nPast meetings[\s\S]*annual plan\n<\/past_meetings>/);
  assert.ok(u.indexOf("<passages>") < u.indexOf("<past_meetings>"));
  assert.ok(u.indexOf("<past_meetings>") < u.indexOf("<summary>"));
  assert.doesNotMatch(userOf({ passages: PASSAGES }), /past_meetings/);
});

test("past-meeting memory is held to its own budget", () => {
  const u = userOf({
    meetingMemory: "Past meetings. " + "x".repeat(ANSWER_BUDGET.meetingMemory * 2),
  });
  const body = /<past_meetings>\n([\s\S]*?)\n<\/past_meetings>/.exec(u)[1];
  assert.ok(body.length <= ANSWER_BUDGET.meetingMemory);
});
