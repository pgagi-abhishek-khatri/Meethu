// Unasked cards: the guard asks D1 only about question-like lines ("asked of you"), beside the card decider. Both
// only make badges: nothing here opens the window.
const test = require("node:test");
const assert = require("node:assert/strict");
const { createEngine } = require("../../src/copilot/main/engine");
const { fakeClock } = require("./helpers");

const N = (noul) => ({ type: "noul", noul });

function setup({
  addressed = 0.95,
  answered = 0.05,
  waiting = null,
  llm = async () => ({ text: "s" }),
  act = 0.2,
  extra = {},
} = {}) {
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
          act: N(act),
          ...(waiting == null ? {} : { waiting: N(waiting) }),
          chatter: N(0),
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
  const mainCalls = [];
  const main = async (o) => (
    mainCalls.push(o),
    {
      text: "TITLE: T\n> **Fact**: say it.\nCONFIDENCE: medium",
      sources: [],
      usage: null,
      firstTokenMs: 1,
      totalMs: 2,
    }
  );
  const engine = createEngine({
    env: { COPILOT_QUIET: "normal" },
    panel: { send: (e) => events.push(e), open() {} },
    now: clock.now,
    setTimer: clock.setTimer,
    clearTimer: clock.clearTimer,
    client: d1,
    mainModel: main,
    llm,
    getSettings: () => ({ userNames: "Abhishek" }),
    ...extra,
  });
  return { clock, events, d1, engine, mainCalls };
}
const other = (e, text) =>
  e.onFinal({ text, source: "system", timestamp: Date.now(), speaker: "system:1" });
const user = (e, text) => e.onFinal({ text, source: "mic", timestamp: Date.now(), speaker: "mic" });
const ticks = async (n = 6) => {
  for (let i = 0; i < n; i++) await new Promise((r) => setImmediate(r));
};
const cards = (events) => events.filter((e) => e.type === "card_start");

test("guard: lines that are not questions never reach D1", async () => {
  const { engine, clock, d1, events } = setup();
  other(engine, "Yeah, okay, sounds good to me.");
  other(engine, "The catalogue is where the whole system is going to work.");
  await clock.advance(10_000);
  assert.equal(d1.calls.filter((c) => c.includes("addressed")).length, 0);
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

test("guard: a reply that only says the USER is not sure leaves the question open", async () => {
  const { engine, clock, events } = setup();
  other(engine, "Is the Emirates ID checked at redeem, Abhishek?");
  await clock.advance(1500);
  user(engine, "Actually we are not very sure, we would need to look at that part.");
  await clock.advance(6000);
  await ticks();
  assert.equal(cards(events).length, 1);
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

test("guard: a second interrupt right after the first is held (spacing only), a later one is allowed", async () => {
  const { engine, clock, events } = setup();
  other(engine, "Can you explain how the upload rules work, Abhishek?");
  await clock.advance(7000);
  await ticks();
  assert.equal(cards(events).length, 1);
  await clock.advance(15_000);
  other(engine, "Can you explain the pricing for suppliers, Abhishek?");
  await clock.advance(8000);
  await ticks();
  assert.equal(cards(events).length, 1, "inside the 45 s gap");
  assert.ok(events.some((e) => e.type === "interrupt_held"));
  const held = events.filter((e) => e.type === "ledger").at(-1)?.items ?? [];
  assert.ok(
    held.some((i) => i.kind === "ask" && /pricing/.test(i.text)),
    "a held question waits on the Notes list"
  );
  await clock.advance(60_000);
  other(engine, "Can you also confirm the delivery date, Abhishek?");
  await clock.advance(8000);
  await ticks();
  assert.equal(cards(events).length, 2, "after the gap it may interrupt again");
});

test("the card decider runs beside the guard on the same lines", async () => {
  const { engine, clock, d1 } = setup();
  other(engine, "Can you explain how the upload rules work, Abhishek?");
  await clock.advance(3000);
  assert.ok(d1.calls.some((c) => c.includes("act")));
  assert.ok(d1.calls.some((c) => c.includes("addressed")));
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
  assert.match(
    buildGuardQuestions("Abhishek, Abhi").addressed.instructions,
    /called Abhishek, Abhi/
  );
  assert.doesNotMatch(buildGuardQuestions("").addressed.instructions, /called/);
});

test("guard: waits while the question is still being put, and never searches the web", async () => {
  const { engine, clock, events, mainCalls } = setup();
  engine.begin?.();
  other(engine, "Abhishek, what is the status of the payment work, because?");
  engine.onPartial({ text: "I also wanted to know", source: "system", speaker: "system:1" });
  await clock.advance(8000);
  await ticks();
  assert.equal(cards(events).length, 0, "still talking");
  engine.onPartial({ text: "", source: "system", speaker: "system:1" });
  await clock.advance(2000);
  await ticks();
  assert.equal(cards(events).length, 1);
  assert.ok(!mainCalls[0].web, "nobody asked for it, so it must be fast");
});

test("guard: a conflict stays on the Notes list and never interrupts", async () => {
  const conflict = {
    items: [
      {
        kind: "conflict",
        text: "Catalogue said to be in March but needed in January",
        quote: "the catalogue has to be there in January",
        severity: "high",
      },
    ],
  };
  const llm = async ({ messages }) =>
    /private ledger/.test(messages[0].content) ? { text: JSON.stringify(conflict) } : { text: "s" };
  const { engine, clock, events } = setup({ llm });
  for (let i = 0; i < 9; i++)
    other(
      engine,
      i === 4 ? "Well the catalogue has to be there in January." : `Line ${i} about scope.`
    );
  await clock.advance(70_000);
  await ticks(12);
  assert.ok(
    events.some((e) => e.type === "ledger"),
    "it is on the list"
  );
  assert.equal(events.filter((e) => e.type === "interrupt").length, 0);
});

test("a question whose decider call failed is judged once more, and only once", async () => {
  for (const failures of [1, 9]) {
    const { engine, clock, d1 } = setup({ addressed: 0 });
    const real = d1.systemOne;
    let decided = 0;
    d1.systemOne = async (req) => {
      if (!("act" in req.questions)) return real(req);
      decided++;
      if (decided <= failures) throw Object.assign(new Error("timed out"), { code: "timeout" });
      return real(req);
    };
    other(engine, "Do you have any questions for us?");
    await clock.advance(20_000);
    await ticks();
    assert.equal(decided, 2, `${failures} failures`);
  }
});

test("guard: a lead-in is not the question: the card waits for the rest and is about all of it", async () => {
  const { engine, clock, events, mainCalls } = setup();
  other(engine, "Uh, Abhishek, I just wanted to, you know, understand actually.");
  await clock.advance(5000);
  other(engine, "About that supplier build that you had given, the earlier—");
  await clock.advance(4000);
  await ticks();
  assert.equal(cards(events).length, 0, "still mid-sentence");
  other(engine, "Can I open that one on my laptop?");
  await clock.advance(7000);
  await ticks();
  assert.equal(cards(events).length, 1);
  const prompt = JSON.stringify(mainCalls[0].messages[1].content);
  assert.match(prompt, /open that one on my laptop\?\\"/);
});

// A question whose card is ready only after the USER began to speak.
async function answeredWhileWriting(speak) {
  const clock = fakeClock();
  const events = [];
  let write;
  const waiting = new Promise((r) => (write = r));
  const engine = createEngine({
    env: { COPILOT_QUIET: "normal" },
    panel: { send: (e) => events.push(e), open() {} },
    now: clock.now,
    setTimer: clock.setTimer,
    clearTimer: clock.clearTimer,
    client: {
      async systemOne({ questions }) {
        const a = { act: 0.95, waiting: 0.95, answerable: 0.95, complete: 0.95 };
        return {
          answers: Object.fromEntries(
            Object.keys(questions).map((k) => [
              k,
              k === "kind"
                ? {
                    type: "choice",
                    choice: "quick_answer",
                    confidence: 0.9,
                    probabilities: { quick_answer: 1 },
                  }
                : N(a[k] ?? 0),
            ])
          ),
          inputTokens: 1,
        };
      },
    },
    mainModel: async (o) => {
      await waiting;
      const text =
        "FACTS: laptop = no\nTITLE: Not on a laptop\n> **No**: it only runs on a phone.\nCONFIDENCE: high";
      o.onDelta?.(text);
      return { text, sources: [], usage: null, firstTokenMs: 1, totalMs: 2 };
    },
    llm: async () => ({ text: "s" }),
    getSettings: () => ({ userNames: "Abhishek" }),
  });
  other(engine, "Can I open the same APK on my laptop, Abhishek?");
  await clock.advance(2000);
  await ticks();
  await speak(engine, clock);
  write();
  await ticks(12);
  return events.some((e) => e.type === "card_done");
}

test("a card ready while the USER is a few seconds into the answer still shows", async () => {
  assert.equal(
    await answeredWhileWriting(async (e, clock) => {
      e.onPartial({ source: "mic", text: "Um, technically yes, but it is" });
      await clock.advance(1000);
    }),
    true
  );
  assert.equal(
    await answeredWhileWriting(async (e) =>
      user(e, "Technically yes, but you might have to take an—")
    ),
    true,
    "the line was cut off, the USER goes on"
  );
});

test("a card ready after the USER finished, or long into the answer, is dropped", async () => {
  assert.equal(
    await answeredWhileWriting(async (e) => user(e, "No, that one only runs on a phone.")),
    false
  );
  assert.equal(
    await answeredWhileWriting(async (e, clock) => {
      e.onPartial({ source: "mic", text: "So the way this works is" });
      await clock.advance(13_000);
      e.onPartial({ source: "mic", text: "So the way this works is that the app needs a phone" });
    }),
    false
  );
});

test("guard: no interrupt when the card decider says nobody waits for the USER", async () => {
  for (const [waiting, n] of [
    [0.25, 0],
    [0.7, 1],
  ]) {
    const { engine, clock, events } = setup({ waiting });
    other(engine, "Is it fine for you over there?");
    await clock.advance(12_000);
    await ticks();
    assert.equal(cards(events).length, n, `waiting ${waiting}`);
  }
});

test("guard: no interrupt when somebody else on the call answered", async () => {
  for (const [reply, n] of [
    ["हाँ, हाँ।", 0],
    ["One more thing, what does it cost?", 1],
  ]) {
    const { engine, clock, events } = setup();
    other(engine, "Is this the link you meant for us?");
    engine.onFinal({ text: reply, source: "system", timestamp: Date.now(), speaker: "system:3" });
    await clock.advance(12_000);
    await ticks();
    assert.equal(cards(events).length, n, reply);
  }
});

test("guard: no interrupt when the card decider sees nothing to help with", async () => {
  for (const [act, n] of [
    [0.04, 0],
    [0.14, 1],
  ]) {
    const { engine, clock, events } = setup({ waiting: 0.7, act });
    other(engine, "Is it fine for you over there?");
    await clock.advance(12_000);
    await ticks();
    assert.equal(cards(events).length, n, `act ${act}`);
  }
});

test("guard: the lookup is planned during the wait, and the card uses that plan", async () => {
  const plans = [];
  const { engine, clock, events } = setup({
    extra: {
      localCode: { hasRepos: () => true, brief: async () => [], search: async () => null },
      investigator: { plan: async () => (plans.push({ at: clock.now() }), null) },
    },
  });
  const t0 = clock.now();
  other(engine, "Can you explain how the upload rules work, Abhishek?");
  await clock.advance(5500);
  await ticks();
  const early = plans.length;
  assert.equal(cards(events).length, 0);
  assert.ok(plans.at(-1).at - t0 >= 3000, "planned near the end of the wait");
  await clock.advance(1500);
  await ticks(20);
  assert.equal(cards(events).length, 1);
  assert.equal(plans.length, early, "no second plan");
});
