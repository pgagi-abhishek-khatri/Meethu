const test = require("node:test");
const assert = require("node:assert/strict");
const { createAnswerRunner } = require("../../src/copilot/main/answerRunner");

const runCard = async (replyText, prepare) => {
  const events = [];
  const model = async ({ onDelta }) => (
    onDelta(replyText),
    { text: replyText, sources: [], usage: null, firstTokenMs: 1, totalMs: 2 }
  );
  const runner = createAnswerRunner({ model, emit: (e) => events.push(e) });
  const card = await runner.run({
    id: "j1",
    deliverable: "quick_answer",
    tier: "fast",
    web: false,
    proactive: false,
    focus: "f",
    context: {},
    prepare,
  }).done;
  return { card, events };
};

const PASSAGES =
  "[plans.md · p.1 · built]\nRefunds within 14 days, no questions asked at all for any plan.\n\n[other.md · Refund]\nGold costs 99 dollars per seat each month.";

test("the finished card says which passages S1, S2 stood for, and which bullet used which", async () => {
  const reply =
    "TITLE: Refunds\nCONFIDENCE: high\n- Refunds within **14 days**. [S1]\n- Gold costs **$99**. [S2]";
  const { card, events } = await runCard(reply, async () => ({
    passages: PASSAGES,
    files: ["plans.md", "other.md"],
  }));
  assert.deepEqual(card.passageRefs, { S1: "plans.md · p.1 · built", S2: "other.md · Refund" });
  assert.deepEqual(card.bulletSources, [["S1"], ["S2"]]);
  assert.equal(card.body.includes("[S1]"), false, "tags never reach the text");
  assert.deepEqual(events.at(-1).passageRefs, card.passageRefs, "and the event carries them");
});

test("grounding from prepare rides on the card, and a NEED line becomes card.need", async () => {
  const grounding = {
    route: "rag",
    lanes: { docs: true, meetings: false, code: false, okf: false },
    files: ["plans.md"],
    sufficiency: "thin",
    crag: { retried: true, adopted: false },
  };
  const reply =
    "TITLE: Limits\nCONFIDENCE: low\n- The card does not cover the limit.\nNEED: deep(upload limit per file)";
  const { card } = await runCard(reply, async () => ({ passages: PASSAGES, grounding }));
  assert.deepEqual(card.grounding, grounding);
  assert.deepEqual(card.need, { kind: "deep", reason: "upload limit per file" });
});

test("a card with no search, no tags and no NEED line carries none of these fields", async () => {
  const { card } = await runCard("TITLE: Hi\nCONFIDENCE: high\n- Plain answer.", null);
  for (const k of ["grounding", "passageRefs", "bulletSources", "need"])
    assert.equal(k in card, false, k);
});
