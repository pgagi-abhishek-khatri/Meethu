const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { openStore } = require("../../src/copilot/main/store");
const { createMeetingMemory } = require("../../src/copilot/main/meetingMemory");

let canOpen = true;
try {
  const D = require("better-sqlite3");
  new D(":memory:").close();
} catch {
  canOpen = false;
}
const sqlite = { skip: canOpen ? false : "better-sqlite3 is not built for this runtime" };

function meetingStore() {
  let t = 1_700_000_000_000;
  const store = openStore({
    dbPath: path.join(fs.mkdtempSync(path.join(os.tmpdir(), "mm-")), "c.db"),
    now: () => (t += 60_000),
  });
  const run = (id, title, lines, summary = "") => {
    store.startSession(id, title);
    lines.forEach(([speaker, text], i) =>
      store.addSegment(id, {
        id: i + 1,
        source: speaker === "USER" ? "mic" : "system",
        speaker,
        text,
        at: t + i,
      })
    );
    store.endSession(id, summary);
  };
  return { store, run };
}

test(
  "a follow-up meeting recalls what an earlier one decided, from a two-line meeting",
  sqlite,
  async () => {
    const { store, run } = meetingStore();
    run("m1", "Acme kickoff", [
      ["OTHER-1", "We need single sign on with Google for every seat."],
      ["USER", "We decided to go with the annual plan at 99 dollars per seat."],
    ]);
    const mem = createMeetingMemory({ store });
    const ledger = await mem.record("m1");
    assert.ok(ledger.decisions.some((d) => /annual plan/.test(d.text)));
    run("m2", "Acme follow-up", [["OTHER-1", "Hello again, shall we start?"]]);
    const block = mem.recall({
      query: "what did we decide last time about the plan",
      excludeSessionId: "m2",
    });
    assert.match(block, /Acme kickoff/);
    assert.match(block, /annual plan/);
    assert.match(block, /single sign on/i);
    store.close();
  }
);

test(
  "the meeting being held is not recalled, and no past meetings gives an empty block",
  sqlite,
  async () => {
    const { store, run } = meetingStore();
    run("m1", "Only meeting", [["USER", "We decided to use the starter plan for the pilot."]]);
    const mem = createMeetingMemory({ store });
    await mem.record("m1");
    assert.equal(mem.recall({ query: "what did we decide earlier", excludeSessionId: "m1" }), "");
    assert.equal(createMeetingMemory({ store: meetingStore().store }).recall({ query: "x" }), "");
    store.close();
  }
);

test("recording is idempotent and ignores a meeting with no transcript", sqlite, async () => {
  const { store, run } = meetingStore();
  run("m1", "Kickoff", [["USER", "We decided to go with the annual plan for everyone."]]);
  run("empty", "Empty", []);
  const mem = createMeetingMemory({ store });
  await mem.record("m1");
  await mem.record("m1");
  assert.equal(await mem.record("empty"), null);
  assert.equal(store.memory.recent({}).length, 1);
  store.close();
});

test(
  "the block stays inside the meeting-memory budget even with ten long ledgers",
  sqlite,
  async () => {
    const { store, run } = meetingStore();
    for (let i = 0; i < 12; i++)
      run(
        `m${i}`,
        `Meeting ${i}`,
        [
          [
            "USER",
            `We decided to adopt option ${i} for the rollout of the whole program next quarter.`,
          ],
        ],
        "long ".repeat(200)
      );
    const mem = createMeetingMemory({ store, budget: 1500 });
    for (let i = 0; i < 12; i++) await mem.record(`m${i}`);
    const block = mem.recall({ query: "what did we decide last time" });
    assert.ok(block.length <= 1500);
    assert.match(block, /Meeting 11/);
    assert.doesNotMatch(block, /Meeting 0\b/);
    store.close();
  }
);

test("backfill gives memory to meetings recorded before this feature existed", sqlite, async () => {
  const { store, run } = meetingStore();
  run("old1", "Earlier call", [["USER", "We decided to go with the annual plan for the pilot."]]);
  run("old2", "Another call", [["OTHER-1", "We need single sign on for every seat in the team."]]);
  const mem = createMeetingMemory({ store });
  assert.equal(await mem.backfill(), 2);
  assert.equal(await mem.backfill(), 0, "nothing left to do");
  assert.match(mem.recall({ query: "what did we decide earlier" }), /annual plan/);
  store.close();
});

test("backfill never calls the model; a meeting that just ended may", sqlite, async () => {
  const { store, run } = meetingStore();
  let calls = 0;
  const llm = async () => (calls++, { text: "not json" });
  run("old", "Earlier call", [
    [
      "USER",
      "We decided to go with the annual plan for the pilot, and it will start next month for everyone on the team.",
    ],
  ]);
  const mem = createMeetingMemory({ store, getLlm: () => llm });
  await mem.backfill();
  assert.equal(calls, 0);
  run("new", "Just ended", [
    [
      "USER",
      "We decided to go with the monthly plan for the pilot, and it will start next month for everyone on the team. The finance group asked us to send an invoice every month and to keep the contract terms the same as before, and they want a review after three months.",
    ],
  ]);
  await mem.record("new");
  assert.equal(calls, 1);
  store.close();
});
