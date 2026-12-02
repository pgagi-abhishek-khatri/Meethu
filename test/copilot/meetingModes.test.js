const test = require("node:test");
const assert = require("node:assert/strict");
const { MODES, DEFAULT_MODE, isMode, modeGuide } = require("../../src/copilot/prompts/meetingModes");
const { buildAnswerMessages } = require("../../src/copilot/core/answer/contextPack");
const { ANSWER_BUDGET } = require("../../src/copilot/config/budgets");
const { createSettings } = require("../../src/copilot/main/settings");

const base = { deliverable: "quick_answer", focus: "OTHER-1: hi", meeting: { title: "Sync" }, transcript: [] };
const userOf = (extra) => buildAnswerMessages({ ...base, ...extra })[1].content;

test("every meeting type has a unique id, label, short line and a guide that fits its budget", () => {
  const ids = new Set(MODES.map((m) => m.id));
  assert.equal(ids.size, MODES.length);
  assert.ok(isMode(DEFAULT_MODE));
  for (const m of MODES) {
    assert.ok(m.label && m.short, m.id);
    assert.ok(m.id === "auto" || m.guide, m.id);
    assert.ok(m.guide.length <= ANSWER_BUDGET.meetingType, `${m.id} guide over budget`);
  }
});

test("the picked meeting type rides in the answer prompt; unknown or empty adds nothing", () => {
  assert.match(userOf({ meetingMode: "defense" }), /<meeting_type>[\s\S]*defence[\s\S]*NOT an expert/);
  assert.match(userOf({ meetingMode: "attack" }), /<meeting_type>[\s\S]*challenge/);
  assert.doesNotMatch(userOf({ meetingMode: "nope" }), /meeting_type/);
  assert.doesNotMatch(userOf({}), /meeting_type/);
  assert.equal(modeGuide("nope"), "");
});

test("settings accept only a known meeting type", () => {
  const fs = require("node:fs");
  const os = require("node:os");
  const path = require("node:path");
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "cp-mode-"));
  const s = createSettings({ dir });
  assert.equal(s.view().meetingMode, DEFAULT_MODE);
  assert.equal(s.update({ meetingMode: "pitch" }).meetingMode, "pitch");
  assert.equal(s.update({ meetingMode: "bogus" }).meetingMode, "pitch");
});

test("speaker roles the USER marked ride in the prompt; none adds nothing", () => {
  const t = userOf({ speakerRoles: { "OTHER-1": "client", "OTHER-2": "team" } });
  assert.match(t, /<speakers>[\s\S]*OTHER-1 = the client's side[\s\S]*OTHER-2 = the USER's own team/);
  assert.doesNotMatch(userOf({ speakerRoles: {} }), /<speakers>/);
  assert.doesNotMatch(userOf({}), /<speakers>/);
});
