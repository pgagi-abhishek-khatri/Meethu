// Help: the user presses the button (engine.help). Fake clock, fake D1 that never acts, fake main model.
const test = require("node:test");
const assert = require("node:assert/strict");
const { createEngine } = require("../../src/copilot/main/engine");
const { fakeClock } = require("./helpers");

const N = (noul) => ({ type: "noul", noul });
// A decider that never acts: every card in these tests comes from Help.
// The follow-up check (needs_new_card / same_topic / makes_wrong) answers from `follow`, set per test.
let follow = { needs_new_card: 0, same_topic: 1, makes_wrong: 0 };
let act = 0.01; // raise it to let D1 make an unasked card
const quietD1 = {
  async systemOne({ questions }) {
    if (questions?.needs_new_card)
      return {
        answers: Object.fromEntries(Object.entries(follow).map(([k, v]) => [k, N(v)])),
        inputTokens: 5,
      };
    return {
      answers: {
        asked_of_assistant: N(0),
        act: N(act),
        chatter: N(act > 0.5 ? 0.05 : 0.9),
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

function setup({ withModel = true, settings = {}, gate = null } = {}) {
  follow = { needs_new_card: 0, same_topic: 1, makes_wrong: 0 };
  act = 0.01;
  const clock = fakeClock();
  const events = [];
  const calls = [];
  const main = async (opts) => {
    calls.push(opts);
    if (gate) await gate; // the card is still being written until the test lets it finish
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
  assert.equal(calls.at(-1).tier, "live");
  assert.equal(calls.at(-1).web, true);
  assert.match(userText(calls.at(-1)), /Help with:[\s\S]*redeem check works/);
  assert.ok(events.some((e) => e.type === "help" && e.state === "on"));
});

test("what the USER already said rides along so the card agrees with it", async () => {
  const { engine, calls } = setup();
  other(engine, "Is the Emirates ID checked at redeem, Abhishek?");
  user(engine, "No, that is just for the Emirates ID.");
  engine.help();
  await ticks();
  assert.match(userText(calls.at(-1)), /already said: "No, that is just for the Emirates ID/);
});

test("a new need makes a NEW card (the first stays), and Help ends after 45 s of quiet", async () => {
  const { engine, clock, events } = setup();
  other(engine, "How do suppliers upload their inventory, Abhishek?");
  engine.help();
  await ticks();
  const first = starts(events)[0];
  follow = { needs_new_card: 0.9, same_topic: 0.8, makes_wrong: 0 };
  await clock.advance(10_000);
  other(engine, "And where would a custom item go in that flow?");
  await clock.advance(3000);
  await ticks();
  const all = starts(events);
  assert.equal(all.length, 2);
  assert.equal(all[1].replaces, undefined, "a new card, not a replacement");
  assert.notEqual(all[1].id, first.id);
  await clock.advance(50_000);
  const off = events.find((e) => e.type === "help" && e.state === "off");
  assert.equal(off?.reason, "quiet");
  other(engine, "Why is this not allowed for custom items at all?");
  await clock.advance(5000);
  await ticks();
  assert.equal(starts(events).length, 2, "nothing after Help ended");
});

test("what the client just said makes the card wrong: it is redone in place", async () => {
  const { engine, clock, events } = setup();
  other(engine, "The launch is in March, can you confirm that, Abhishek?");
  engine.help();
  await ticks();
  const first = starts(events)[0];
  follow = { needs_new_card: 0.2, same_topic: 0.9, makes_wrong: 0.9 };
  await clock.advance(5000);
  other(engine, "Actually we moved the launch to May, is that a problem?");
  await clock.advance(3000);
  await ticks();
  const all = starts(events);
  assert.equal(all.length, 2);
  assert.equal(all[1].replaces, first.id);
});

test("the topic moved on: Help ends and makes no card", async () => {
  const { engine, clock, events } = setup();
  other(engine, "How do suppliers upload their inventory, Abhishek?");
  engine.help();
  await ticks();
  follow = { needs_new_card: 0.1, same_topic: 0.1, makes_wrong: 0 };
  await clock.advance(5000);
  other(engine, "Separately, what is your office address for the invoice, Abhishek?");
  await clock.advance(3000);
  await ticks();
  assert.equal(starts(events).length, 1);
  assert.equal(events.find((e) => e.type === "help" && e.state === "off")?.reason, "topic_changed");
});

test("the USER carrying on alone ends Help", async () => {
  const { engine, events } = setup();
  other(engine, "How do suppliers upload their inventory, Abhishek?");
  engine.help();
  await ticks();
  user(engine, "So the suppliers log in to the portal and pick the category first and then they upload");
  user(engine, "the file in the second step and we check the format before anything is saved here");
  // reading the card out (~30 words) is using Help, not leaving it
  assert.equal(events.find((e) => e.type === "help" && e.state === "off"), undefined);
  user(engine, "and after that the stock shows up in the buyer app within a minute, and if something is wrong the supplier gets an email with the row that failed");
  assert.equal(events.find((e) => e.type === "help" && e.state === "off")?.reason, "user_carries_on");
});

test("what the USER says while the Help card is still being written does not end Help", async () => {
  let release;
  const { engine, events } = setup({ gate: new Promise((r) => (release = r)) });
  other(engine, "How do suppliers upload their inventory, Abhishek?");
  engine.help();
  await ticks();
  for (let i = 0; i < 4; i++)
    user(engine, "Good question, so the way it works is that the suppliers log in and they pick the category and upload");
  assert.equal(events.find((e) => e.type === "help" && e.state === "off"), undefined);
  release();
  await ticks();
  assert.ok(events.some((e) => e.type === "card_done"));
});

test("Help pressed right after an unasked card on the same moment takes that card instead of writing it twice", async () => {
  const { engine, clock, events } = setup();
  act = 0.95;
  other(engine, "How do suppliers upload their inventory, Abhishek?");
  await clock.advance(3000);
  await ticks(20);
  act = 0.01;
  const unasked = events.filter((e) => e.type === "card_start");
  assert.equal(unasked.length, 1, "D1 made an unasked card");
  assert.ok(unasked[0].proactive);
  engine.help();
  await ticks();
  assert.equal(events.filter((e) => e.type === "card_start").length, 1, "no second card");
  const on = events.findLast((e) => e.type === "help");
  assert.equal(on?.state, "on", "Help still listens");
  assert.equal(on?.adopted, unasked[0].id, "the window is told which card is the Help card");
  // once the others say something new, a press writes a fresh Help card
  await clock.advance(40_000);
  other(engine, "And can they upload pictures as well?");
  engine.help();
  await ticks();
  assert.equal(starts(events).length, 1);
});

test("after the USER answers one follow-up, a later topic change still ends Help", async () => {
  const { engine, clock, events } = setup();
  other(engine, "How do suppliers upload their inventory, Abhishek?");
  engine.help();
  await ticks();
  await clock.advance(5000);
  other(engine, "And can they upload pictures too?");
  user(engine, "Yes, pictures go in the same upload step, up to ten per item.");
  await clock.advance(5000);
  await ticks();
  follow = { needs_new_card: 0.9, same_topic: 0.1, makes_wrong: 0 };
  other(engine, "Okay, different topic, who runs the rollout on your side?");
  await clock.advance(3000);
  await ticks();
  assert.equal(events.find((e) => e.type === "help" && e.state === "off")?.reason, "topic_changed");
});

test("Help makes at most 4 cards", async () => {
  const { engine, clock, events } = setup();
  other(engine, "How do suppliers upload their inventory, Abhishek?");
  engine.help();
  await ticks();
  follow = { needs_new_card: 0.9, same_topic: 0.9, makes_wrong: 0 };
  for (let i = 0; i < 6; i++) {
    await clock.advance(10_000);
    other(engine, `And what about question number ${i} for the flow, Abhishek?`);
    await clock.advance(3000);
    await ticks();
  }
  assert.equal(starts(events).length, 4);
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
