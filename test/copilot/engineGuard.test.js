// Modes: ondemand judges nothing, guard asks D1 only about question-like lines and interrupts rarely, live is the old engine.
const test = require("node:test");
const assert = require("node:assert/strict");
const { createEngine } = require("../../src/copilot/main/engine");
const { fakeClock } = require("./helpers");

const N = (noul) => ({ type: "noul", noul });

function setup({ mode = "guard", addressed = 0.95, answered = 0.05, llm = async () => ({ text: "s" }) } = {}) {
  const clock = fakeClock();
  const events = [];
  const d1 = {
    calls: [],
    async systemOne({ questions }) {
      d1.calls.push(Object.keys(questions));
      if ("addressed" in questions)
        return {
          answers: { addressed: N(addressed), answered: N(answered), stuck: N(0.1) },
          inputTokens: 20,
        };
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
  const main = async () => ({
    text: "TITLE: T\n> **Fact**: say it.\nCONFIDENCE: medium",
    sources: [],
    usage: null,
    firstTokenMs: 1,
    totalMs: 2,
  });
  const engine = createEngine({
    env: { COPILOT_QUIET: "normal" },
    panel: { send: (e) => events.push(e), open() {} },
    now: clock.now,
    setTimer: clock.setTimer,
    clearTimer: clock.clearTimer,
    client: d1,
    mainModel: main,
    llm,
    getSettings: () => ({ mode, userNames: "Abhishek" }),
  });
  return { clock, events, d1, engine };
}
const other = (e, text) =>
  e.onFinal({ text, source: "system", timestamp: Date.now(), speaker: "system:1" });
const user = (e, text) => e.onFinal({ text, source: "mic", timestamp: Date.now(), speaker: "mic" });
const ticks = async (n = 6) => {
  for (let i = 0; i < n; i++) await new Promise((r) => setImmediate(r));
};
const cards = (events) => events.filter((e) => e.type === "card_start");

test("on demand: no decider call at all, however many questions go by", async () => {
  const { engine, clock, d1, events } = setup({ mode: "ondemand" });
  other(engine, "Can you walk us through the redeem flow, Abhishek?");
  await clock.advance(5000);
  other(engine, "And what happens when a supplier has no trade licence?");
  await clock.advance(10_000);
  assert.equal(d1.calls.length, 0);
  assert.equal(cards(events).length, 0);
});

test("guard: lines that are not questions never reach D1", async () => {
  const { engine, clock, d1, events } = setup();
  other(engine, "Yeah, okay, sounds good to me.");
  other(engine, "The catalogue is where the whole system is going to work.");
  await clock.advance(10_000);
  assert.equal(d1.calls.length, 0);
  assert.equal(cards(events).length, 0);
});

test("guard: a question to the USER that nobody answers becomes one interrupt card after the wait", async () => {
  const { engine, clock, d1, events } = setup();
  other(engine, "Can you explain how the upload rules work, Abhishek?");
  await clock.advance(1500);
  assert.equal(d1.calls.filter((c) => c.includes("addressed")).length, 1);
  assert.equal(cards(events).length, 0, "not before the USER had a chance to answer");
  await clock.advance(3000);
  await ticks();
  assert.equal(cards(events).length, 0, "still inside the 6 s wait");
  await clock.advance(2000);
  await ticks();
  assert.equal(cards(events).length, 1);
  assert.equal(cards(events)[0].label, "Asked of you");
  assert.ok(events.some((e) => e.type === "interrupt"));
});

test("guard: the USER answers within the wait, so nothing appears", async () => {
  const { engine, clock, events } = setup();
  other(engine, "Is the Emirates ID checked at redeem, Abhishek?");
  await clock.advance(1500);
  user(engine, "No, that is only for the Emirates ID, trade licence comes before bidding.");
  await clock.advance(5000);
  await ticks();
  assert.equal(cards(events).length, 0);
});

test("guard: D1 says it is not for the USER, or already answered: nothing", async () => {
  for (const o of [{ addressed: 0.3 }, { answered: 0.9 }]) {
    const { engine, clock, events } = setup(o);
    other(engine, "Why are we asking for MHID at all in this flow?");
    await clock.advance(8000);
    await ticks();
    assert.equal(cards(events).length, 0, JSON.stringify(o));
  }
});

test("guard: a second interrupt two minutes later is held by the budget", async () => {
  const { engine, clock, events } = setup();
  other(engine, "Can you explain how the upload rules work, Abhishek?");
  await clock.advance(7000);
  await ticks();
  assert.equal(cards(events).length, 1);
  await clock.advance(120_000);
  other(engine, "Can you explain the pricing for suppliers, Abhishek?");
  await clock.advance(8000);
  await ticks();
  assert.equal(cards(events).length, 1, "inside the 4-minute gap");
  assert.ok(events.some((e) => e.type === "interrupt_held"));
  const held = events.filter((e) => e.type === "ledger").at(-1)?.items ?? [];
  assert.ok(held.some((i) => i.kind === "ask" && /pricing/.test(i.text)), "a held question waits on the Notes list");
  await clock.advance(130_000);
  other(engine, "Can you also confirm the delivery date, Abhishek?");
  await clock.advance(8000);
  await ticks();
  assert.equal(cards(events).length, 2, "after the gap it may interrupt again");
});

test("live keeps the old engine: its own decider question set is asked", async () => {
  const { engine, clock, d1 } = setup({ mode: "live" });
  other(engine, "Can you explain how the upload rules work, Abhishek?");
  await clock.advance(3000);
  assert.ok(d1.calls.some((c) => c.includes("act")));
  assert.equal(
    d1.calls.some((c) => c.includes("addressed")),
    false
  );
});

test("guard: a high-severity conflict on the Notes list interrupts once", async () => {
  const conflict = {
    items: [{ kind: "conflict", text: "Catalogue said to be later but needed now", quote: "the whole system runs on the catalogue", severity: "high" }],
  };
  const llm = async ({ messages }) =>
    /private ledger/.test(messages[0].content) ? { text: JSON.stringify(conflict) } : { text: "s" };
  const { engine, clock, events } = setup({ llm });
  for (let i = 0; i < 9; i++) other(engine, i === 4 ? "Well the whole system runs on the catalogue." : `Line ${i} about scope.`);
  await clock.advance(70_000);
  await ticks(12);
  for (let i = 0; i < 9; i++) other(engine, `More talk ${i}.`);
  await clock.advance(70_000);
  await ticks(12);
  const ints = events.filter((e) => e.type === "interrupt");
  assert.equal(ints.length, 1);
  assert.equal(ints[0].kind, "conflict");
});

test("guard: a bare call of the user's name is judged, not dropped as a fragment", async () => {
  const { engine, clock, d1 } = setup();
  other(engine, "Avishak.");
  await clock.advance(10_000);
  await ticks();
  assert.ok(d1.calls.some((q) => q.includes("addressed")));
});

test("guard: the addressed question tells D1 the user's names", async () => {
  const { buildGuardQuestions } = require("../../src/copilot/core/decision/questions");
  assert.match(buildGuardQuestions("Abhishek, Abhi").addressed.instructions, /called Abhishek, Abhi/);
  assert.doesNotMatch(buildGuardQuestions("").addressed.instructions, /called/);
});
