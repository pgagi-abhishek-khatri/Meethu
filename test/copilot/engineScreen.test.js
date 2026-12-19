// The screen in the engine: the scout runs beside the card decider; cards get its newest relevant screenshot.
const test = require("node:test");
const assert = require("node:assert/strict");
const { createEngine } = require("../../src/copilot/main/engine");
const { fakeClock } = require("./helpers");

const N = (noul) => ({ type: "noul", noul });
const KINDS = ["quick_answer", "explanation", "talking_points", "diagram", "document"];
const probs = (key) =>
  Object.fromEntries(KINDS.map((k) => [k, k === key ? 0.9 : 0.1 / (KINDS.length - 1)]));

// D1: the card decider (acts on questions, wants the screen for "this screen"), the scout's talk check
// (`look`), and the screenshot judge (`judge` per screen name).
function fakeD1({ look = 0.1, judge = {} } = {}) {
  const calls = { gate: [], look: 0, judge: [] };
  return {
    calls,
    async systemOne({ state, questions, images }) {
      if ("look" in questions) {
        calls.look++;
        return { answers: { look: N(look) }, inputTokens: 50 };
      }
      if ("relevant" in questions) {
        const name = images[0].split(",")[1];
        calls.judge.push(name);
        const v = judge[name] ?? { relevant: 0.9, sensitive: 0.05, pace: "slow", help: 0.1 };
        if (v === "fail") throw Object.assign(new Error("t"), { code: "timeout" });
        return {
          answers: {
            relevant: N(v.relevant),
            sensitive: N(v.sensitive),
            pace: { type: "choice", choice: v.pace },
            help: N(v.help ?? 0),
          },
          inputTokens: 1700,
        };
      }
      calls.gate.push({ questions });
      const text = state.new_text.join(" ");
      return {
        answers: {
          asked_of_assistant: N(0.05),
          act: N(text.includes("?") ? 0.9 : 0.02),
          chatter: N(0),
          complete: N(0.95),
          kind: { type: "choice", choice: "quick_answer", confidence: 0.9, probabilities: probs("quick_answer") },
          needs_web: N(0),
          ...("needs_screenshot" in questions
            ? { needs_screenshot: N(/screen|figma/i.test(text) ? 0.95 : 0.02) }
            : {}),
        },
        inputTokens: 100,
        ms: 10,
      };
    },
  };
}

function fakeScreen({ enabled = true } = {}) {
  return {
    enabled: () => enabled,
    name: "figma",
    captures: 0,
    slowMs: 0,
    clock: null,
    fail: false,
    async capture() {
      this.captures++;
      if (this.slowMs) await new Promise((r) => this.clock.setTimer(r, this.slowMs));
      if (this.fail) throw new Error("capture died");
      let h = 0;
      for (const c of this.name) h = (h * 31 + c.charCodeAt(0)) % 251;
      return {
        dataUrl: `data:image/jpeg;base64,${this.name}`,
        thumb: new Uint8Array(100).map((_, i) => (h * (i + 1)) % 256),
        cursor: { fx: 0.25, fy: 0.75 },
      };
    },
  };
}

function fakeMain() {
  const calls = [];
  const fn = async (opts) => {
    calls.push(opts);
    return { text: "TITLE: T\n- point.\nCONFIDENCE: low", sources: [], usage: null, firstTokenMs: 1, totalMs: 2 };
  };
  fn.calls = calls;
  return fn;
}

function setup({ screen, d1 = fakeD1() }) {
  const clock = fakeClock();
  if (screen) screen.clock = clock;
  const events = [];
  const main = fakeMain();
  const engine = createEngine({
    env: { COPILOT_QUIET: "normal" },
    panel: { send: (e) => events.push(e), open() {} },
    now: clock.now,
    setTimer: clock.setTimer,
    clearTimer: clock.clearTimer,
    client: d1,
    mainModel: main,
    screen,
    llm: async () => ({ text: "s" }),
  });
  return { clock, events, main, engine, d1 };
}
const say = (engine, text) =>
  engine.onFinal({ text, source: "system", timestamp: Date.now(), speaker: "system:1" });
const userText = (call) => {
  const c = call.messages[1].content;
  return typeof c === "string" ? c : c.find((x) => x.type === "text").text;
};
const imageOf = (call) =>
  Array.isArray(call.messages[1].content)
    ? call.messages[1].content.find((x) => x.type === "image_url")?.image_url.url
    : null;
const ticks = async (n = 4) => {
  for (let i = 0; i < n; i++) await new Promise((r) => setImmediate(r));
};

test("no screenshot is taken just because a meeting started, and none after it ended", async () => {
  const screen = fakeScreen();
  const { engine, clock, events } = setup({ screen });
  engine.begin();
  await clock.advance(60_000);
  assert.equal(screen.captures, 0);
  assert.ok(events.some((e) => e.type === "screen" && e.mode === "idle"), "the window learns the scout is on");
  engine.endSession();
  say(engine, "Let me share my screen.");
  await clock.advance(5000);
  assert.equal(screen.captures, 0);
});

test("D1 is only offered the screenshot question when the screen may be used", async () => {
  for (const [on, expected] of [[true, true], [false, false]]) {
    const d1 = fakeD1();
    const { engine, clock } = setup({ screen: fakeScreen({ enabled: on }), d1 });
    say(engine, "What do you think about this screen?");
    await clock.advance(1500);
    assert.equal("needs_screenshot" in d1.calls.gate[0].questions, expected);
  }
});

test("Figma review, USER silent: the share cue looks at once, D1 judges it, and the next card sees it with its age and pointer", async () => {
  const screen = fakeScreen();
  const d1 = fakeD1();
  const { engine, clock, main } = setup({ screen, d1 });
  say(engine, "Okay let me share my screen, this is the new checkout flow in Figma.");
  await clock.advance(10);
  assert.equal(screen.captures, 1);
  assert.deepEqual(d1.calls.judge, ["figma"]);
  await clock.advance(4000);
  say(engine, "What do you think of the payment step?");
  await clock.advance(1500);
  const call = main.calls.at(-1);
  assert.equal(imageOf(call), "data:image/jpeg;base64,figma");
  const text = userText(call);
  assert.match(text, /<screen>/);
  assert.match(text, /Screenshot taken \d+s ago/);
  assert.match(text, /25% from the left and 75% from the top/);
});

test("D1 says the moment needs the screen and nothing fresh is there: one screenshot, judged, attached", async () => {
  const screen = fakeScreen();
  const d1 = fakeD1();
  const { engine, clock, main } = setup({ screen, d1 });
  say(engine, "Can you comment on what we have on the screen?");
  await clock.advance(1500);
  assert.equal(main.calls.length, 1);
  assert.equal(imageOf(main.calls[0]), "data:image/jpeg;base64,figma");
  assert.ok(screen.captures <= 2);
  assert.deepEqual(d1.calls.judge, ["figma"], "one judgement for one screen");
});

test("a private or unjudged screenshot never reaches the answer model, and the card still goes ahead", async () => {
  for (const verdict of [{ relevant: 0.9, sensitive: 0.9, pace: "slow" }, "fail"]) {
    const screen = fakeScreen();
    const { engine, clock, main } = setup({ screen, d1: fakeD1({ judge: { figma: verdict } }) });
    say(engine, "Can you comment on this Figma screen?");
    await clock.advance(5000);
    assert.equal(main.calls.length, 1);
    assert.equal(imageOf(main.calls[0]), null);
    assert.doesNotMatch(userText(main.calls[0]), /<screen>/);
  }
});

test("a plain moment takes no screenshot and never waits on one", async () => {
  const screen = fakeScreen();
  const d1 = fakeD1();
  const { engine, clock, main } = setup({ screen, d1 });
  say(engine, "What was the revenue for the last quarter?");
  await clock.advance(1500);
  assert.equal(screen.captures, 0);
  assert.equal(main.calls.length, 1);
  assert.equal(typeof main.calls[0].messages[1].content, "string", "no image, no screen block");
});

test("cards run while the scout is still capturing: a slow screenshot does not hold a plain card", async () => {
  const screen = fakeScreen();
  screen.slowMs = 8000;
  const { engine, clock, main } = setup({ screen });
  say(engine, "Let me share my screen.");
  await clock.advance(2500); // that line is decided on its own (no card); the capture is still running
  say(engine, "What was the revenue for the last quarter?");
  await clock.advance(1500);
  assert.equal(screen.captures, 1);
  assert.equal(main.calls.length, 1, "the card did not wait for the 8 s capture");
});

test("a card about the screen waits at most a few seconds for a slow capture", async () => {
  const screen = fakeScreen();
  screen.slowMs = 20_000;
  const { engine, clock, main } = setup({ screen });
  say(engine, "Can you comment on this Figma screen?");
  await clock.advance(5000);
  assert.equal(main.calls.length, 1, "released after needWaitMs");
  assert.equal(imageOf(main.calls[0]), null);
});

test("the screen changed after the screenshot the card got: the answer is told a newer one is being checked", async () => {
  const screen = fakeScreen();
  const d1 = fakeD1();
  const { engine, clock, main } = setup({ screen, d1 });
  say(engine, "Let me share my screen.");
  await clock.advance(10);
  // The next look is slow to be judged: the new frame is captured, the card is made meanwhile.
  const judge = d1.systemOne.bind(d1);
  let release;
  d1.systemOne = async (req) => {
    if ("relevant" in req.questions && req.images[0].endsWith("orders")) await new Promise((r) => (release = r));
    return judge(req);
  };
  screen.name = "orders";
  say(engine, "Next slide please.");
  await clock.advance(3000);
  say(engine, "What do you think of the totals?");
  await clock.advance(1500);
  const call = main.calls.at(-1);
  assert.equal(imageOf(call), "data:image/jpeg;base64,figma", "the last judged frame");
  assert.match(userText(call), /newer screenshot is still being checked/);
  release?.();
});

test("a typed question about the screen takes a screenshot; one that is not takes none", async () => {
  const screen = fakeScreen();
  const { engine, main, clock } = setup({ screen });
  engine.ask({ text: "What am I looking at on my screen right now?" });
  await ticks();
  await clock.advance(10);
  await ticks();
  assert.equal(screen.captures, 1);
  assert.equal(imageOf(main.calls.at(-1)), "data:image/jpeg;base64,figma");
  engine.ask({ text: "Summarise the payment terms we agreed." });
  await ticks();
  assert.equal(screen.captures, 1);
});

test("quiet meeting about hiring: a handful of cheap talk checks, zero screenshots", async () => {
  const screen = fakeScreen();
  const d1 = fakeD1({ look: 0.08 });
  const { engine, clock } = setup({ screen, d1 });
  for (let i = 0; i < 20; i++) {
    say(engine, `We should hire two more backend engineers before January, item ${i}.`);
    await clock.advance(3000);
  }
  assert.equal(screen.captures, 0);
  assert.ok(d1.calls.look >= 1 && d1.calls.look <= 4, `talk checks: ${d1.calls.look}`);
});

test("talk with no cue words that D1 rates worth a look gets one", async () => {
  const screen = fakeScreen();
  const d1 = fakeD1({ look: 0.7 });
  const { engine, clock } = setup({ screen, d1 });
  say(engine, "So the main problem is churn rising in March, especially for annual plans.");
  await clock.advance(10);
  assert.equal(d1.calls.look, 1);
  assert.equal(screen.captures, 1);
});

test("silence on a screen that needs help: one card from the screen alone, and not again a moment later", async () => {
  const screen = fakeScreen();
  screen.name = "error";
  const d1 = fakeD1({ judge: { error: { relevant: 0.9, sensitive: 0.0, pace: "slow", help: 0.95 } } });
  const { engine, clock, main } = setup({ screen, d1 });
  say(engine, "Let me share my screen.");
  await clock.advance(10_000); // the cue's look fires help while someone just spoke: no card
  assert.equal(main.calls.length, 0);
  screen.name = "error2";
  d1.systemOne = ((orig) => async (req) => {
    if ("relevant" in req.questions)
      return { answers: { relevant: N(0.9), sensitive: N(0), pace: { type: "choice", choice: "slow" }, help: N(0.95) } };
    return orig(req);
  })(d1.systemOne.bind(d1));
  await clock.advance(20_000); // the watch re-look finds a new screen, nobody has spoken for 30 s
  assert.equal(main.calls.length, 1);
  assert.equal(imageOf(main.calls[0]), "data:image/jpeg;base64,error2");
  assert.match(userText(main.calls[0]), /Nobody is speaking/);
});

test("paused: the scout does not look", async () => {
  const screen = fakeScreen();
  const { engine, clock } = setup({ screen });
  engine.begin();
  engine.pause();
  say(engine, "Let me share my screen.");
  await clock.advance(30_000);
  assert.equal(screen.captures, 0);
});

test("a failed capture never fails the card", async () => {
  const screen = fakeScreen();
  screen.fail = true;
  const { engine, clock, main, events } = setup({ screen });
  say(engine, "Can you comment on this Figma screen?");
  await clock.advance(5000);
  assert.equal(main.calls.length, 1);
  assert.equal(imageOf(main.calls[0]), null);
  assert.ok(!events.some((e) => e.type === "card_error"));
});

test("without a screen dependency the engine behaves as before (plain string prompt)", async () => {
  const { engine, clock, main } = setup({ screen: null });
  say(engine, "What was the revenue for the last quarter?");
  await clock.advance(1500);
  assert.equal(typeof main.calls[0].messages[1].content, "string");
  assert.doesNotMatch(main.calls[0].messages[1].content, /<screen>/);
});
