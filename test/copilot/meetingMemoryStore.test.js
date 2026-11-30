const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { openStore } = require("../../src/copilot/main/store");

// better-sqlite3 is built for Electron here: ELECTRON_RUN_AS_NODE=1 npx electron --test test/copilot/meetingMemoryStore.test.js
let canOpen = true;
try {
  const D = require("better-sqlite3");
  new D(":memory:").close();
} catch {
  canOpen = false;
}
const sqlite = { skip: canOpen ? false : "better-sqlite3 is not built for this runtime" };

function setup() {
  let t = 1_000_000;
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "memstore-"));
  const store = openStore({ dbPath: path.join(dir, "c.db"), now: () => (t += 1000) });
  const meeting = (title, projectId = null) => {
    const id = `s-${title}`;
    store.startSession(id, title);
    if (projectId != null) store.setSessionProject(id, projectId);
    store.endSession(id, "");
    return id;
  };
  return { store, meeting };
}
const ledger = (extra = {}) => ({
  summary: "Agreed on annual billing.",
  decisions: [{ text: "Go with the annual plan" }],
  commitments: [],
  requirements: [],
  openIssues: [],
  topics: ["Billing"],
  ...extra,
});

test("a ledger is saved per meeting and read back newest first", sqlite, () => {
  const { store, meeting } = setup();
  const a = meeting("Kickoff");
  const b = meeting("Sync");
  store.memory.save(a, ledger({ summary: "A" }), {});
  store.memory.save(b, ledger({ summary: "B" }), {});
  const r = store.memory.recent({ limit: 10 });
  assert.deepEqual(
    r.map((x) => x.title),
    ["Sync", "Kickoff"]
  );
  assert.equal(r[0].decisions[0].text, "Go with the annual plan");
  assert.equal(r[1].summary, "A");
  store.memory.save(a, ledger({ summary: "A2" }), {});
  assert.equal(
    store.memory.recent({}).find((x) => x.title === "Kickoff").summary,
    "A2",
    "saving again replaces"
  );
  store.close();
});

test(
  "only the last 10 meetings with memory come back, and the open meeting can be excluded",
  sqlite,
  () => {
    const { store, meeting } = setup();
    const ids = Array.from({ length: 12 }, (_, i) => meeting(`M${i}`));
    ids.forEach((id) => store.memory.save(id, ledger(), {}));
    const r = store.memory.recent({ limit: 10 });
    assert.equal(r.length, 10);
    assert.equal(r[0].title, "M11");
    assert.equal(r.at(-1).title, "M2");
    assert.ok(
      !store.memory.recent({ limit: 10, excludeSessionId: ids[11] }).some((x) => x.title === "M11")
    );
    store.close();
  }
);

test("the project's own meetings come first; others fill the rest and are marked", sqlite, () => {
  const { store, meeting } = setup();
  const p = store.projects.create("Acme");
  const mine = meeting("Mine", p);
  const other = meeting("Other");
  store.memory.save(mine, ledger(), { projectId: p });
  store.memory.save(other, ledger(), {});
  const r = store.memory.recent({ limit: 10, projectId: p });
  assert.deepEqual(
    r.map((x) => [x.title, x.sameProject]),
    [
      ["Mine", true],
      ["Other", false],
    ]
  );
  assert.deepEqual(
    store.memory.recent({ limit: 1, projectId: p }).map((x) => x.title),
    ["Mine"]
  );
  store.close();
});

test(
  "transcript windows are searchable by keyword, only within the meetings asked about",
  sqlite,
  () => {
    const { store, meeting } = setup();
    const a = meeting("Kickoff");
    const b = meeting("Sync");
    store.memory.indexChunks(a, null, [
      {
        ord: 0,
        speaker: "USER",
        text: "USER: We decided to go with the annual plan for billing.",
        startAt: 1,
        endAt: 2,
      },
    ]);
    store.memory.indexChunks(b, null, [
      {
        ord: 0,
        speaker: "OTHER-1",
        text: "OTHER-1: Annual billing needs an invoice every January.",
        startAt: 3,
        endAt: 4,
      },
    ]);
    const hits = store.memory.search({
      query: "what did we decide about annual billing",
      sessionIds: [a, b],
      limit: 4,
    });
    assert.equal(hits.length, 2);
    assert.ok(hits.every((h) => h.title && h.text));
    assert.deepEqual(
      store.memory
        .search({ query: "annual billing", sessionIds: [a], limit: 4 })
        .map((h) => h.title),
      ["Kickoff"]
    );
    assert.deepEqual(store.memory.search({ query: "", sessionIds: [a] }), []);
    assert.deepEqual(store.memory.search({ query: "annual", sessionIds: [] }), []);
    store.memory.indexChunks(a, null, []);
    assert.equal(
      store.memory.search({ query: "annual billing", sessionIds: [a] }).length,
      0,
      "re-indexing replaces"
    );
    store.close();
  }
);

test("deleting a meeting forgets its memory", sqlite, () => {
  const { store, meeting } = setup();
  const a = meeting("Kickoff");
  store.memory.save(a, ledger(), {});
  store.memory.indexChunks(a, null, [
    { ord: 0, speaker: "USER", text: "USER: annual billing", startAt: 1, endAt: 2 },
  ]);
  store.deleteSession(a);
  assert.equal(store.memory.recent({}).length, 0);
  assert.equal(store.memory.search({ query: "annual billing", sessionIds: [a] }).length, 0);
  store.close();
});

test("missing(): ended meetings with a transcript but no ledger, newest first", sqlite, () => {
  const { store, meeting } = setup();
  const a = meeting("Old");
  const b = meeting("New");
  const noText = meeting("Silent");
  store.addSegment(a, {
    id: 1,
    source: "mic",
    speaker: "USER",
    text: "hello there everyone",
    at: 1,
  });
  store.addSegment(b, {
    id: 1,
    source: "mic",
    speaker: "USER",
    text: "second meeting words",
    at: 1,
  });
  assert.deepEqual(store.memory.missing(10), [b, a]);
  store.memory.save(b, ledger(), {});
  assert.deepEqual(store.memory.missing(10), [a]);
  assert.ok(!store.memory.missing(10).includes(noText));
  store.close();
});
