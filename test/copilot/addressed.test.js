const test = require("node:test");
const assert = require("node:assert/strict");
const {
  mentionsName,
  isAddressed,
  isCandidate,
} = require("../../src/copilot/core/transcript/addressed");

const NAMES = "Abhishek, Abhi, Abshak";
// real lines from the 2026-12-09 meeting (labels m1)
const L = {
  1: "Because then why are we asking for MHID, then?",
  43: "We are doing it at the time of when they are coming to redeem the points, right, Abhishek?",
  53: "Can you show that screen?",
  57: "Can you show the screen? This screen, this screen, this screen. First screen, first screen, first screen.",
  87: "Okay, where is the option to upload the inventory?",
  111: "Okay, MEP, these are 1,000 items. So why we should not allow them for custom.",
  183: "So why do we need the list of the material?",
  199: "But won't the name of the material, let's say, cement.",
  chatter: "Yeah, okay, sounds good.",
  statement: "The catalogue is where the whole system is going to work.",
};

test("names match with one edit per five letters, so a misheard name still counts", () => {
  assert.equal(mentionsName("right, Abshak?", NAMES), true);
  assert.equal(mentionsName("Abhishek, continue", NAMES), true);
  assert.equal(mentionsName("Ahmed is at the supplier", NAMES), false);
  assert.equal(mentionsName("anything", ""), false);
  assert.equal(mentionsName("Avishak.", NAMES), true); // b/v swap and a dropped h
  assert.equal(mentionsName("Vishal and Ashok", NAMES), false);
});

test("strict: named or 'you' in a question", () => {
  for (const n of [43, 53, 57]) assert.equal(isAddressed(L[n], NAMES), true, `line ${n}`);
  for (const n of ["chatter", "statement"]) assert.equal(isAddressed(L[n], NAMES), false, n);
});

test("candidate: any question or challenge; statements and chatter never", () => {
  for (const n of [1, 43, 87, 111, 183, 199])
    assert.equal(isCandidate(L[n], NAMES), true, `line ${n}`);
  // asking the USER to do something on screen is not a question to help with
  for (const n of [53, 57]) assert.equal(isCandidate(L[n], NAMES), false, `line ${n}`);
  assert.equal(isCandidate("Okay, can you show me how the bid flow works?", NAMES), true);
  for (const n of ["chatter", "statement"]) assert.equal(isCandidate(L[n], NAMES), false, n);
});
