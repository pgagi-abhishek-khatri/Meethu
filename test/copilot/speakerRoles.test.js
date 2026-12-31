const test = require("node:test");
const assert = require("node:assert/strict");
const { createRoleDetector, keyOf } = require("../../src/copilot/core/speakerRoles/detector");

// A fake D1 that answers every asked speaker from a script: { label: [side, confidence] }.
const fakeD1 = (answer) => {
  const calls = [];
  return {
    calls,
    systemOne: async ({ state, questions }) => {
      calls.push({ state, asked: Object.keys(questions) });
      const a = typeof answer === "function" ? answer(calls.length) : answer;
      return {
        answers: Object.fromEntries(
          Object.entries(a).map(([l, [side, p]]) => [
            keyOf(l),
            { type: "choice", choice: side, probabilities: { [side]: p } },
          ])
        ),
      };
    },
  };
};
const meeting = (n) =>
  Array.from({ length: n }, (_, i) => ({
    label: ["USER", "OTHER-1", "OTHER-2"][i % 3],
    text: "we talked about the rollout plan and the price for this quarter",
  }));

test("nothing is read before the meeting has enough lines", async () => {
  const d1 = fakeD1({ "OTHER-1": ["client", 0.9] });
  const d = createRoleDetector({ client: d1, now: () => 0 });
  assert.equal(await d.detect({ lines: meeting(5) }), null);
  assert.equal(d1.calls.length, 0);
  assert.deepEqual(d.roles(), {});
});

test("first reading sets USER as team and the sure speakers; a settled meeting is re-read only rarely", async () => {
  let t = 0;
  const d1 = fakeD1({ "OTHER-1": ["client", 0.95], "OTHER-2": ["team", 0.9] });
  const d = createRoleDetector({ client: d1, now: () => t });
  const first = await d.detect({ lines: meeting(9) });
  assert.deepEqual(
    first.map((c) => `${c.label}=${c.side}`),
    ["USER=team", "OTHER-1=client", "OTHER-2=team"]
  );
  // settled: no new reading at the normal pace
  t = 60000;
  assert.equal(await d.detect({ lines: meeting(30) }), null);
  assert.equal(d1.calls.length, 1);
});

test("a weak reading assigns nothing; a settled side flips only after two sure readings in a row", async () => {
  let t = 0;
  let script = { "OTHER-1": ["client", 0.5] };
  const d1 = fakeD1(() => ({ ...script, "OTHER-2": ["team", 0.95] }));
  const cfg = { minGapMs: 0, everyFinals: 1, recheckFinals: 1, recheckGapMs: 0 };
  const d = createRoleDetector({ client: d1, now: () => t, cfg });
  let lines = meeting(9);
  await d.detect({ lines });
  assert.equal(d.roles()["OTHER-1"], undefined);
  script = { "OTHER-1": ["client", 0.9] };
  lines = meeting(10);
  await d.detect({ lines });
  assert.equal(d.roles()["OTHER-1"], "client");
  script = { "OTHER-1": ["team", 0.9] };
  const one = await d.detect({ lines: meeting(11) });
  assert.equal(d.roles()["OTHER-1"], "client", "one contrary reading never flips");
  assert.deepEqual(one, []);
  await d.detect({ lines: meeting(12) });
  assert.equal(d.roles()["OTHER-1"], "team");
});

test("a side the USER picked is locked: never asked about, never changed", async () => {
  const d1 = fakeD1({ "OTHER-1": ["team", 0.99], "OTHER-2": ["team", 0.99] });
  const d = createRoleDetector({ client: d1, now: () => 0 });
  d.lock("OTHER-1");
  const changes = await d.detect({ lines: meeting(9), known: { "OTHER-1": "client" } });
  assert.ok(!d1.calls[0].asked.includes(keyOf("OTHER-1")));
  assert.deepEqual(d1.calls[0].state.known_sides, { "OTHER-1": "client", USER: "team" });
  assert.ok(!changes.some((c) => c.label === "OTHER-1"));
  assert.equal(d.roles()["OTHER-1"], undefined);
});

test("a failing D1 changes nothing and never throws", async () => {
  const d = createRoleDetector({
    client: { systemOne: async () => Promise.reject(new Error("down")) },
    now: () => 0,
  });
  const changes = await d.detect({ lines: meeting(9) });
  assert.deepEqual(
    changes.map((c) => c.label),
    ["USER"]
  );
  assert.deepEqual(d.roles(), { USER: "team" });
});

test("roles are still re-read in a long meeting, when the line list has stopped growing", async () => {
  const d1 = fakeD1({ "OTHER-1": ["client", 0.95], "OTHER-2": ["team", 0.9] });
  const cfg = { minGapMs: 0, everyFinals: 10, recheckFinals: 10, recheckGapMs: 0 };
  const d = createRoleDetector({ client: d1, now: () => 0, cfg });
  await d.detect({ lines: meeting(30), count: 300 });
  await d.detect({ lines: meeting(30), count: 305 });
  assert.equal(d1.calls.length, 1);
  await d.detect({ lines: meeting(30), count: 310 });
  assert.equal(d1.calls.length, 2);
});
