// Help: the user presses the button (engine.help). Fake clock, fake D1 that never acts, fake main model.
const test = require("node:test");
const assert = require("node:assert/strict");
const { createEngine } = require("../../src/copilot/main/engine");
const { fakeClock } = require("./helpers");

const N = (noul) => ({ type: "noul", noul });
// A decider that never acts: every card in these tests comes from Help.
const quietD1 = {
  async systemOne() {
    return {
      answers: {
        asked_of_assistant: N(0),
        act: N(0.01),
        chatter: N(0.9),
        complete: N(0.95),
        kind: {
          type: "choice",
          choice: "quick_answer",
          confidence: 0.5,
          probabilities: { quick_answer: 1 },
        },
      },
      inputTokens: 10,
    };
  },
};

function setup({ withModel = true, settings = {} } = {}) {
  const clock = fakeClock();
  const events = [];
  const calls = [];
  const main = async (opts) => {
    calls.push(opts);
    return {
      text: "TITLE: Answer\n> **Fact**: say this.\nCONFIDENCE: medium",
      sources: [],
      usage: null,
      firstTokenMs: 1,
      totalMs: 2,
    };
  };
  const engine = createEngine({
    env: { COPILOT_QUIET: "normal" },
    panel: { send: (e) => events.push(e), open() {} },
    now: clock.now,
    setTimer: clock.setTimer,
    clearTimer: clock.clearTimer,
    client: quietD1,
    ...(withModel ? { mainModel: main } : {}),
    llm: async () => ({ text: "s" }),
    getSettings: () => ({ userNames: "Abhishek", ...settings }),
  });
  return { clock, events, calls, engine };
}
const other = (e, text) =>
  e.onFinal({ text, source: "system", timestamp: Date.now(), speaker: "system:1" });
const user = (e, text) => e.onFinal({ text, source: "mic", timestamp: Date.now(), speaker: "mic" });
const ticks = async (n = 6) => {
  for (let i = 0; i < n; i++) await new Promise((r) => setImmediate(r));
};
const userText = (call) => {
  const c = call.messages[1].content;
  return typeof c === "string" ? c : c.find((x) => x.type === "text").text;
};
const starts = (events) =>
  events.filter((e) => e.type === "card_start" && e.deliverable === "help");

test("a press focuses on the question put to the USER 20 s ago, with the help model settings", async () => {
  const { engine, clock, calls, events } = setup();
  other(engine, "Can you explain how the redeem check works, Abhishek?");
  await clock.advance(20_000);
  other(engine, "Okay, thanks for the context everyone.");
  assert.equal(engine.help(), true);
  await ticks();
  assert.equal(starts(events).length, 1);
  assert.equal(calls.at(-1).tier, "help");
  assert.equal(calls.at(-1).web, false);
  assert.match(userText(calls.at(-1)), /Help with:[\s\S]*redeem check works/);
  assert.ok(events.some((e) => e.type === "help" && e.state === "on" && !e.cover));
});

test("what the USER already said rides along so the card agrees with it", async () => {
  const { engine, calls } = setup();
  other(engine, "Is the Emirates ID checked at redeem, Abhishek?");
  user(engine, "No, that is just for the Emirates ID.");
  engine.help();
  await ticks();
  assert.match(userText(calls.at(-1)), /already said: "No, that is just for the Emirates ID/);
});

test("a new question inside the window updates the same card, then stops after 60 s", async () => {
  const { engine, clock, events } = setup();
  other(engine, "How do suppliers upload their inventory, Abhishek?");
  engine.help();
  await ticks();
  const first = starts(events)[0];
  await clock.advance(10_000);
  other(engine, "And where would a custom item go in that flow?");
  await clock.advance(3000);
  await ticks();
  const all = starts(events);
  assert.equal(all.length, 2);
  assert.equal(all[1].replaces, first.id, "the update takes the first card's place");
  await clock.advance(60_000);
  assert.ok(events.some((e) => e.type === "help" && e.state === "off"));
  other(engine, "Why is this not allowed for custom items at all?");
  await clock.advance(5000);
  await ticks();
  assert.equal(starts(events).length, 2, "nothing after the window closed");
});

test("a USER answer inside the window does not trigger an update", async () => {
  const { engine, clock, events } = setup();
  other(engine, "Where do suppliers upload their inventory, Abhishek?");
  engine.help();
  await ticks();
  other(engine, "And where would a custom item go in that flow?");
  user(engine, "That goes into the second screen where they pick categories, then upload.");
  await clock.advance(5000);
  await ticks();
  assert.equal(starts(events).length, 1);
});

test("cover me: a new card for each question at least 20 s apart, a second press ends it", async () => {
  const { engine, clock, events } = setup();
  other(engine, "Okay, let's get started with the demo."); // the meeting is on
  engine.help({ cover: true });
  await ticks();
  assert.ok(events.some((e) => e.type === "help" && e.state === "on" && e.cover));
  const base = starts(events).length;
  assert.equal(base, 0, "nothing asked yet: armed, no card");
  await clock.advance(5000);
  other(engine, "Can you tell me where the upload happens, Abhishek?");
  await clock.advance(3000);
  await ticks();
  assert.equal(starts(events).length, base + 1);
  await clock.advance(27_000);
  other(engine, "What about the price for each supplier, Abhishek?");
  await clock.advance(3000);
  await ticks();
  assert.equal(starts(events).length, base + 2);
  await clock.advance(10_000);
  other(engine, "And who approves the custom items, Abhishek?");
  await clock.advance(3000);
  await ticks();
  assert.equal(starts(events).length, base + 2, "under 20 s since the last cover card");
  assert.equal(engine.help({ cover: true }), true);
  assert.ok(events.some((e) => e.type === "help" && e.state === "off"));
});

test("no key and no model: help() returns false and emits nothing", async () => {
  const { engine, events } = setup({ withModel: false });
  assert.equal(engine.help(), false);
  assert.equal(
    events.some((e) => e.type === "help" || e.type === "card_start"),
    false
  );
});

test("no meeting on: help() does nothing (the hotkey toggles the window instead)", async () => {
  const { engine, events } = setup();
  assert.equal(engine.help(), false);
  assert.equal(events.filter((e) => e.type === "session").length, 0);
});

test("a double press turns the same card into cover me, never a second card", async () => {
  const { engine, clock, events } = setup();
  other(engine, "Where do suppliers upload their inventory, Abhishek?");
  engine.help();
  await clock.advance(400);
  engine.help({ cover: true });
  await ticks();
  assert.equal(starts(events).length, 1);
  assert.ok(events.some((e) => e.type === "help" && e.cover));
});

test("a Help card about one chosen thing is not replaced by the talk that follows", async () => {
  const { engine, clock, events } = setup();
  other(engine, "Let's look at the timeline.");
  engine.help({ focus: "Conflict: phase 1 date said to be March, later April" });
  await ticks();
  other(engine, "What about the pricing for suppliers?");
  await clock.advance(5000);
  await ticks();
  assert.equal(starts(events).length, 1);
});
