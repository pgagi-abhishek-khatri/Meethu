const test = require("node:test");
const assert = require("node:assert/strict");
const { createModeDetector, parse } = require("../../src/copilot/core/meetingType/detector");

const lines = (n) => Array.from({ length: n }, (_, i) => `OTHER-1: line ${i}`);
const fake = (...answers) => {
  let i = 0;
  const calls = { n: 0 };
  return {
    calls,
    async systemOne() {
      calls.n++;
      const a = answers[Math.min(i++, answers.length - 1)];
      return { answers: { meeting_type: { type: "choice", choice: a.mode, probabilities: { [a.mode]: a.confidence } } } };
    },
  };
};
const cfg = { minGapMs: 0, everyFinals: 1, minFinals: 3 };

test("parse accepts only known types and sane confidence", () => {
  const a = (choice, p) => ({ type: "choice", choice, probabilities: { [choice]: p } });
  assert.equal(parse(a("pitch", 0.9)).mode, "pitch");
  assert.equal(parse(a("auto", 0.9)), null);
  assert.equal(parse(a("nope", 0.9)), null);
  assert.equal(parse(a("pitch", 3)), null);
  assert.equal(parse(undefined), null);
});

test("waits for enough lines, then reads", async () => {
  const d = createModeDetector({ client: fake({ mode: "pitch", confidence: 0.95 }), cfg });
  assert.equal(await d.detect({ lines: lines(2), finals: 2 }), null);
  assert.equal((await d.detect({ lines: lines(3), finals: 3 })).mode, "pitch");
});

test("a lone unsure reading does not switch; the same one twice does", async () => {
  const d = createModeDetector({ client: fake({ mode: "attack", confidence: 0.7 }), cfg });
  assert.equal((await d.detect({ lines: lines(3), finals: 3 })).changed, false);
  assert.equal(d.mode, "general");
  assert.equal((await d.detect({ lines: lines(4), finals: 4 })).changed, true);
  assert.equal(d.mode, "attack");
});

test("a very sure reading switches at once; a different unsure one resets the vote", async () => {
  const d = createModeDetector({
    client: fake({ mode: "pitch", confidence: 0.6 }, { mode: "demo", confidence: 0.6 }, { mode: "pitch", confidence: 0.6 }, { mode: "negotiation", confidence: 0.95 }),
    cfg,
  });
  for (const n of [3, 4, 5]) assert.equal((await d.detect({ lines: lines(n), finals: n })).changed, false);
  assert.equal((await d.detect({ lines: lines(6), finals: 6 })).mode, "negotiation");
});

test("rate limit, failures and junk keep the current type", async () => {
  const d = createModeDetector({ client: fake({ mode: "pitch", confidence: 0.95 }), cfg: { minGapMs: 60000, everyFinals: 1, minFinals: 3 } });
  await d.detect({ lines: lines(3), finals: 3 });
  assert.equal(await d.detect({ lines: lines(4), finals: 4 }), null); // too soon
  const bad = createModeDetector({ client: { systemOne: async () => { throw new Error("x"); } }, cfg });
  assert.equal(await bad.detect({ lines: lines(3), finals: 3 }), null);
  assert.equal(bad.mode, "general");
});

test("default cadence is rare: one read, then silence until 15 more lines and 90 s", async () => {
  let t = 0;
  const c = fake({ mode: "pitch", confidence: 0.95 });
  const d = createModeDetector({ client: c, now: () => t });
  assert.equal(await d.detect({ lines: lines(5), finals: 5 }), null);
  await d.detect({ lines: lines(6), finals: 6 });
  t += 120000;
  assert.equal(await d.detect({ lines: lines(10), finals: 10 }), null); // too few new lines
  t = 30000;
  assert.equal(await d.detect({ lines: lines(30), finals: 30 }), null); // too soon
  t = 200000;
  await d.detect({ lines: lines(30), finals: 30 });
  assert.equal(c.calls.n, 2);
});
