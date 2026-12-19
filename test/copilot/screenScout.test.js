// Scenario tests for the screen scout: when it looks, how often, and what it hands to cards.
const test = require("node:test");
const assert = require("node:assert/strict");
const { createScreenScout, thumbDiff, CUE } = require("../../src/copilot/main/screenScout");
const { fakeClock } = require("./helpers");

// A fake display. `show(name)` puts a screen up; `nudge()` moves the pointer (one cell of the thumbnail).
function fakeDisplay() {
  const d = {
    name: "desktop",
    nudged: 0,
    captures: 0,
    fail: false,
    slowMs: 0,
    show(name) {
      this.name = name;
      this.nudged = 0;
    },
    nudge() {
      this.nudged++;
    },
    thumb(name, nudged) {
      let h = 7;
      for (const c of name) h = (h * 31 + c.charCodeAt(0)) % 251;
      const t = new Uint8Array(200).map((_, i) => (h * (i + 3)) % 256);
      if (nudged) t[0] = (t[0] + 128) % 256; // the pointer: one cell of 200
      return t;
    },
  };
  return d;
}

// D1 fakes: what the judge says about each screen, and the talk check's probability.
function setup({ verdicts = {}, look = 0.1, config = {} } = {}) {
  const clock = fakeClock();
  const display = fakeDisplay();
  const calls = { judge: [], ask: 0, help: [] };
  const events = [];
  const scout = createScreenScout({
    capture: async () => {
      display.captures++;
      if (display.slowMs) await new Promise((r) => clock.setTimer(r, display.slowMs));
      if (display.fail) throw new Error("denied");
      return {
        dataUrl: `data:image/jpeg;${display.nudged ? `rev${display.nudged};` : ""}base64,${display.name}`,
        thumb: display.thumb(display.name, display.nudged),
        cursor: { fx: 0.5, fy: 0.5 },
      };
    },
    askLook: async () => {
      calls.ask++;
      return typeof look === "function" ? look() : look;
    },
    judge: async (frame) => {
      const name = frame.dataUrl.split(",")[1];
      calls.judge.push(name);
      const v = verdicts[name] ?? { relevant: false, sensitive: false, pace: "stop", help: 0 };
      if (v === "fail") throw Object.assign(new Error("timeout"), { code: "timeout" });
      if (v === "hang") return new Promise(() => {});
      return v;
    },
    now: clock.now,
    setTimer: clock.setTimer,
    clearTimer: clock.clearTimer,
    onEvent: (e) => events.push(e),
    onHelp: (frame, v) => calls.help.push(frame.dataUrl),
    config,
  });
  scout.start();
  return { clock, display, calls, events, scout };
}
// Lets a promise that waits on the fake clock finish.
async function settle(p, clock, ms = 3100) {
  let v = "pending";
  p.then((x) => (v = x));
  await clock.advance(ms);
  return v;
}
const SLIDE = { relevant: true, sensitive: false, pace: "slow", help: 0 };
const DEMO = { relevant: true, sensitive: false, pace: "fast", help: 0 };
const OFF = { relevant: false, sensitive: false, pace: "stop", help: 0 };
const PRIVATE = { relevant: true, sensitive: true, pace: "slow", help: 0 };

test("a meeting that never points at the screen takes no screenshot, and the talk check is rate-limited", async () => {
  const { clock, display, calls, scout } = setup({ look: 0.1 });
  for (let i = 0; i < 30; i++) {
    scout.onTalk("We need to hire two more backend engineers before January, and the budget is tight.");
    await clock.advance(2000); // a line every 2 s for a minute
  }
  assert.equal(display.captures, 0, "no screenshot at all");
  assert.ok(calls.ask <= 4, `talk check asked ${calls.ask} times in 60 s (gap 20 s)`);
  assert.equal(scout.snapshot().mode, "idle");
  assert.equal(scout.current(), null);
});

test("short filler never triggers the talk check", async () => {
  const { clock, calls, scout } = setup();
  for (const t of ["Yeah.", "Okay.", "Sure."]) scout.onTalk(t);
  await clock.advance(100);
  assert.equal(calls.ask, 0);
});

test("talk the check rates an even chance or better takes one screenshot, which D1 judges", async () => {
  const { clock, display, calls, scout } = setup({ look: 0.64, verdicts: { dash: SLIDE } });
  display.show("dash");
  scout.onTalk("So the main problem is churn rising in March, especially for annual plans.");
  await clock.advance(10);
  assert.equal(calls.ask, 1);
  assert.equal(display.captures, 1);
  assert.deepEqual(calls.judge, ["dash"]);
  assert.equal(scout.snapshot().mode, "watch", "relevant and still: keep watching");
  assert.equal(scout.current().dataUrl, "data:image/jpeg;base64,dash");
});

test("a strong cue looks at once, without the talk check", async () => {
  const { clock, display, calls, scout } = setup({ verdicts: { figma: SLIDE } });
  display.show("figma");
  scout.onTalk("Okay let me share my screen. Can everyone see it?");
  await clock.advance(10);
  assert.equal(calls.ask, 0);
  assert.equal(display.captures, 1);
  assert.equal(scout.current().dataUrl, "data:image/jpeg;base64,figma");
});

test("watching a still slide: re-looks back off (15 s, 30 s, 60 s) and an unchanged screen costs no D1 call", async () => {
  const { clock, display, calls, scout } = setup({ verdicts: { slide1: SLIDE } });
  display.show("slide1");
  scout.onTalk("As you can see on this slide, the roadmap has three phases.");
  await clock.advance(10);
  const at = [];
  let n = display.captures;
  for (let t = 0; t < 180_000; t += 1000) {
    await clock.advance(1000);
    if (display.captures > n) {
      at.push(Math.round(t / 1000));
      n = display.captures;
    }
  }
  assert.deepEqual(calls.judge, ["slide1"], "judged once; every re-look found the same screen");
  assert.ok(at.length >= 3 && at.length <= 5, `re-looks at ${at}`);
  const gaps = at.slice(1).map((x, i) => x - at[i]);
  assert.ok(gaps.every((g, i) => i === 0 || g >= gaps[i - 1]), `gaps grow: ${gaps}`);
  assert.ok(Math.max(...gaps) <= 61, "never more than a minute apart while watching");
  assert.ok(scout.current(), "a re-confirmed still slide stays fresh for cards");
});

test("a new slide snaps the pace back and is judged; a cue ('next slide') looks at once", async () => {
  const { clock, display, calls, scout } = setup({ verdicts: { s1: SLIDE, s2: SLIDE } });
  display.show("s1");
  scout.onTalk("Let me share my screen.");
  await clock.advance(60_000); // backed off by now
  display.show("s2");
  scout.onTalk("Next slide please. Here we have the Q3 roadmap.");
  await clock.advance(10);
  assert.deepEqual(calls.judge, ["s1", "s2"]);
  assert.equal(scout.current().dataUrl, "data:image/jpeg;base64,s2");
});

test("a pointer move is the same screen: no new judgement", async () => {
  const { clock, display, calls, scout } = setup({ verdicts: { page: SLIDE } });
  display.show("page");
  scout.onTalk("Look at this page.");
  await clock.advance(10);
  display.nudge();
  scout.onTalk("Click on the settings tab.");
  await clock.advance(5000);
  assert.equal(display.captures, 2);
  assert.deepEqual(calls.judge, ["page"]);
});

test("a live demo bursts (every 3 s), judging only frames that changed, then settles into watching", async () => {
  const { clock, display, calls, scout } = setup({
    verdicts: { d0: DEMO, d1: DEMO, d2: DEMO, d3: SLIDE },
  });
  display.show("d0");
  scout.onTalk("I'll walk you through the demo. First I click on settings.");
  await clock.advance(10);
  assert.equal(scout.snapshot().mode, "burst");
  // The presenter moves on twice, then stays on one screen.
  await clock.advance(3000);
  display.show("d1");
  await clock.advance(3000);
  display.show("d2");
  await clock.advance(3000);
  display.show("d3");
  await clock.advance(3000);
  const before = display.captures;
  await clock.advance(20_000);
  assert.deepEqual(calls.judge, ["d0", "d1", "d2", "d3"], "each changed frame judged once");
  assert.equal(scout.snapshot().mode, "watch", "still screen: back to watching");
  assert.ok(display.captures - before <= 3, "no 3 s looks once the screen is still");
});

test("a burst never runs longer than burstMaxMs, even on a screen that keeps changing", async () => {
  const { clock, display, scout } = setup({ verdicts: new Proxy({}, { get: () => DEMO }) });
  let i = 0;
  display.show(`f${i}`);
  scout.onTalk("Let me show you, I'm scrolling down now.");
  await clock.advance(10);
  for (let t = 0; t < 30_000; t += 1000) {
    display.show(`f${++i}`);
    await clock.advance(1000);
  }
  // 20 s at 3 s apart is about 7 looks; then at most one or two watch looks.
  assert.ok(display.captures <= 10, `captures in 30 s: ${display.captures}`);
});

test("the screen moved to something unrelated: the old frame stops riding along and the scout goes idle", async () => {
  const { clock, display, scout } = setup({ verdicts: { slide: SLIDE, slack: OFF, mail: OFF } });
  display.show("slide");
  scout.onTalk("Let me share my screen.");
  await clock.advance(10);
  assert.ok(scout.current());
  display.show("slack");
  await clock.advance(15_000);
  assert.equal(scout.current(), null, "an unrelated screen hides the earlier slide");
  display.show("mail");
  await clock.advance(16_000);
  assert.equal(scout.snapshot().mode, "idle", "two misses: idle");
  const n = display.captures;
  await clock.advance(120_000);
  assert.equal(display.captures, n, "idle: no more screenshots without talk");
});

test("a private screen is never kept or handed on, also not to a card that asks for the screen", async () => {
  const { clock, display, calls, events, scout } = setup({ verdicts: { bank: PRIVATE } });
  display.show("bank");
  scout.onTalk("Can you see my screen?");
  await clock.advance(10);
  assert.equal(scout.current(), null);
  assert.equal(await settle(scout.need({ maxAgeMs: 60_000 }), clock), null);
  assert.ok(events.at(-1).sensitive);
  assert.deepEqual(calls.judge, ["bank"], "the same private screen is not judged again");
  assert.ok(display.captures <= 2);
});

test("a failed judgement hands nothing on, and the same screen is judged again next time", async () => {
  let fail = true;
  const { clock, display, calls, scout } = setup({
    verdicts: new Proxy({}, { get: () => (fail ? "fail" : SLIDE) }),
  });
  display.show("x");
  scout.onTalk("Let me share my screen.");
  await clock.advance(10);
  assert.equal(scout.current(), null);
  assert.equal(await settle(scout.need({ waitMs: 10 }), clock), null, "never sent unjudged");
  fail = false;
  scout.onTalk("As you can see here.");
  await clock.advance(5000);
  assert.ok(calls.judge.length >= 2);
  assert.ok(scout.current(), "judged fine the second time");
});

test("capture that keeps failing turns unavailable and backs off instead of retrying on every line", async () => {
  const { clock, display, events, scout } = setup();
  display.fail = true;
  for (let i = 0; i < 10; i++) {
    scout.onTalk("Can you see my screen?");
    await clock.advance(3000);
  }
  assert.equal(display.captures, 3, "stops after maxFailures");
  assert.equal(events.at(-1).status, "unavailable");
  display.fail = false;
  await clock.advance(30_000);
  scout.onTalk("Can you see my screen now?");
  await clock.advance(10);
  assert.equal(display.captures, 4, "tries again after the back-off");
});

test("a flood of cues never takes more than one shot per gap or maxShotsPerMin", async () => {
  const { clock, display, scout } = setup({ verdicts: new Proxy({}, { get: () => SLIDE }) });
  for (let i = 0; i < 120; i++) {
    display.show(`s${i}`);
    scout.onTalk("Look at this, right here, this button.");
    await clock.advance(500);
  }
  assert.ok(display.captures <= 12, `captures in 60 s: ${display.captures}`);
});

test("Wayland spacing: with minGapMs 5000 even a burst is 5 s apart", async () => {
  const { clock, display, scout } = setup({
    verdicts: new Proxy({}, { get: () => DEMO }),
    config: { minGapMs: 5000 },
  });
  let i = 0;
  display.show("w0");
  scout.onTalk("I'll walk you through the demo.");
  for (let t = 0; t < 20_000; t += 1000) {
    display.show(`w${++i}`);
    await clock.advance(1000);
  }
  assert.ok(display.captures <= 5, `captures in 20 s: ${display.captures}`);
});

test("need(): a fresh frame is reused; a stale one triggers a look; a slow capture never holds a card past waitMs", async () => {
  const { clock, display, scout } = setup({ verdicts: { a: SLIDE, b: SLIDE } });
  display.show("a");
  scout.onTalk("Let me share my screen.");
  await clock.advance(10);
  let n = display.captures;
  assert.equal((await scout.need()).dataUrl, "data:image/jpeg;base64,a");
  assert.equal(display.captures, n, "fresh: no new capture");
  await clock.advance(5000);
  display.show("b");
  const p = scout.need();
  await clock.advance(10);
  assert.equal((await p).dataUrl, "data:image/jpeg;base64,b");
  // Slow capture: need() gives up after waitMs with whatever safe frame there is.
  await clock.advance(5000);
  display.slowMs = 10_000;
  display.show("c");
  let done = null;
  scout.need({ waitMs: 3000 }).then((f) => (done = f ?? "none"));
  await clock.advance(3100);
  assert.ok(done, "the card was released after 3 s");
  assert.notEqual(done?.dataUrl, "data:image/jpeg;base64,c", "an unjudged frame is never returned");
});

test("need() takes the newest safe frame even when D1 thought it off-topic for the talk", async () => {
  const { clock, display, scout } = setup({ verdicts: { app: OFF } });
  display.show("app");
  const f = scout.need();
  await clock.advance(10);
  assert.equal((await f).dataUrl, "data:image/jpeg;base64,app");
  assert.equal(scout.current(), null, "but it does not ride along with other cards");
});

test("paused: no looks; resumed: the pace goes on", async () => {
  const { clock, display, scout } = setup({ verdicts: { s: SLIDE } });
  display.show("s");
  scout.onTalk("Let me share my screen.");
  await clock.advance(10);
  scout.pause(true);
  const n = display.captures;
  scout.onTalk("Next slide.");
  await clock.advance(120_000);
  assert.equal(display.captures, n);
  scout.pause(false);
  await clock.advance(61_000);
  assert.ok(display.captures > n);
});

test("stopped mid-capture: the late shot is dropped", async () => {
  const { clock, display, calls, scout } = setup({ verdicts: { s: SLIDE } });
  display.slowMs = 2000;
  display.show("s");
  scout.onTalk("Let me share my screen.");
  await clock.advance(10);
  scout.stop();
  await clock.advance(5000);
  assert.deepEqual(calls.judge, []);
  assert.equal(scout.current(), null);
});

test("help: a frame D1 thinks the USER needs help with is offered once, even when the talk never names it", async () => {
  const { clock, display, calls, scout } = setup({
    verdicts: { err: { relevant: false, sensitive: false, pace: "slow", help: 0.92 } },
  });
  display.show("err");
  scout.onTalk("Hmm, let me look at this page.");
  await clock.advance(16_000); // a re-look of the same screen does not offer it again
  assert.deepEqual(calls.help, ["data:image/jpeg;base64,err"]);
  assert.equal(scout.current().dataUrl, "data:image/jpeg;base64,err", "it rides along with cards too");
});

test("thumbnail diff and the cue words", () => {
  const a = new Uint8Array(100).fill(10);
  const b = Uint8Array.from(a);
  b[3] = 200;
  assert.equal(thumbDiff(a, a, 24), 0);
  assert.equal(thumbDiff(a, b, 24), 0.01);
  assert.equal(thumbDiff(a, null, 24), 1);
  for (const yes of [
    "let me share my screen",
    "can you see my screen?",
    "next slide please",
    "if you scroll down",
    "this button here",
    "in Figma the frame",
  ])
    assert.ok(CUE.test(yes), yes);
  for (const no of ["we need to hire", "what is the budget", "thanks everyone", "I can see why"])
    assert.ok(!CUE.test(no), no);
});

test("while a newer frame is being judged, cards keep the last good one", async () => {
  const { clock, display, scout } = setup({ verdicts: { a: SLIDE, b: "hang" } });
  display.show("a");
  scout.onTalk("Let me share my screen.");
  await clock.advance(10);
  display.show("b");
  scout.onTalk("Next slide please.");
  await clock.advance(3000);
  assert.equal(scout.snapshot().seq, 2, "b was captured");
  assert.equal(scout.current().dataUrl, "data:image/jpeg;base64,a");
  assert.equal((await settle(scout.need({ waitMs: 1000 }), clock)).dataUrl, "data:image/jpeg;base64,a");
});

test("a burst ends as soon as D1 calls the new frame still", async () => {
  const { clock, display, scout } = setup({ verdicts: { m0: DEMO, m1: SLIDE } });
  display.show("m0");
  scout.onTalk("I'll walk you through the demo.");
  await clock.advance(10);
  assert.equal(scout.snapshot().mode, "burst");
  display.show("m1");
  await clock.advance(3000);
  assert.equal(scout.snapshot().mode, "watch");
  const n = display.captures;
  await clock.advance(10_000);
  assert.equal(display.captures, n, "no 3 s looks once watching");
});

test("a screen that only barely changed still hands the card the NEWEST picture, not the old one", async () => {
  const { clock, display, scout } = setup({
    verdicts: { desk: { relevant: true, sensitive: false, pace: "slow", help: 0 } },
  });
  display.show("desk");
  const first = await settle(scout.need(), clock);
  assert.doesNotMatch(first.dataUrl, /rev/);
  display.nudge(); // a small edit: the 64x36 thumbnail calls it the same screen
  clock.advance(5000);
  const next = await settle(scout.need({ maxAgeMs: 1500 }), clock);
  assert.match(next.dataUrl, /rev1/, "the card got the pixels from the latest look");
});
