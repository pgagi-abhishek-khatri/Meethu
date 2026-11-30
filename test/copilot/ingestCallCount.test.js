const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { openStore } = require("../../src/copilot/main/store");
const { createIngestor } = require("../../src/copilot/rag/ingest");
const { normalize } = require("../../src/copilot/rag/vectors");

// better-sqlite3 is built for Electron here: ELECTRON_RUN_AS_NODE=1 npx electron --test test/copilot/ingestCallCount.test.js
let canOpen = true;
try {
  const D = require("better-sqlite3");
  new D(":memory:").close();
} catch {
  canOpen = false;
}
const sqlite = { skip: canOpen ? false : "better-sqlite3 is not built for this runtime" };

const vec = (t) =>
  normalize(Float32Array.from([/refund/i.test(t) ? 1 : 0.02, /price/i.test(t) ? 1 : 0.02]));
const PROFILE = {
  brief: "Oyaara plans.",
  abstract: "Prices and the refund rule.",
  topics: [{ name: "Refunds", pages: "", covers: "14-day refunds" }],
  facts: [{ text: "Refunds within 14 days" }],
  terms: ["Oyaara"],
};

function harness({ profileFails = false } = {}) {
  const calls = { summarize: 0, ask: 0, embed: 0 };
  const clients = () => ({
    embed: {
      dims: 2,
      embedDocs: async (docs) => (
        calls.embed++,
        { vectors: docs.map((d) => vec(d.text)), tokens: 1, cost: 0 }
      ),
      embedQueries: async (qs) => ({ vectors: qs.map(vec), tokens: 1, cost: 0 }),
    },
    analyze: {
      summarize: async () => (
        calls.summarize++,
        { summary: "Separate summary", tokens: 5, cost: 0 }
      ),
      ask: async () => {
        calls.ask++;
        if (profileFails) throw new Error("model down");
        return { text: JSON.stringify(PROFILE), tokens: 5, cost: 0, finish: "stop" };
      },
    },
  });
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ingest-calls-"));
  const store = openStore({ dbPath: path.join(dir, "c.db") });
  const pid = store.projects.create("P");
  const logs = [];
  const ing = createIngestor({
    rag: store.rag,
    clients,
    media: { available: () => false },
    log: (r) => logs.push(r),
  });
  const write = (name, text) => {
    const p = path.join(dir, name);
    fs.writeFileSync(p, text);
    return store.projects.addFileRow(pid, p, name);
  };
  return { calls, store, ing, write, logs, dir };
}

const DOC = `# Refund\n\nRefunds within 14 days, no questions. ${"The price stays the same for every plan. ".repeat(30)}`;

test(
  "with a profile, the separate summarize call is skipped and the summary comes from the profile",
  sqlite,
  async () => {
    const h = harness();
    const f = h.write("plans.md", DOC);
    await h.ing.ingest(f);
    assert.equal(h.calls.summarize, 0);
    assert.equal(h.calls.ask, 1);
    assert.match(h.store.rag.file(f.id).summary, /Oyaara plans\. Prices and the refund rule\./);
    h.store.close();
  }
);

test("when the profile fails, the summary falls back to a summarize call", sqlite, async () => {
  const h = harness({ profileFails: true });
  const f = h.write("plans.md", DOC);
  await h.ing.ingest(f);
  assert.equal(h.calls.summarize, 1);
  assert.equal(h.store.rag.file(f.id).summary, "Separate summary");
  assert.equal(h.store.rag.file(f.id).status, "ready");
  h.store.close();
});

test("re-ingesting an unchanged file makes no model calls", sqlite, async () => {
  const h = harness();
  const f = h.write("plans.md", DOC);
  await h.ing.ingest(f);
  const before = { ...h.calls };
  await h.ing.ingest(f);
  assert.deepEqual(h.calls, before);
  assert.equal(h.store.rag.file(f.id).status, "ready");
  assert.ok(h.logs.some((l) => l.stage === "unchanged"));
  h.store.close();
});

test("an edited file is processed again, and force re-reads an unchanged one", sqlite, async () => {
  const h = harness();
  const f = h.write("plans.md", DOC);
  await h.ing.ingest(f);
  fs.writeFileSync(f.path, `${DOC}\n\nA new clause about refunds after 30 days.`);
  const before = h.calls.ask;
  await h.ing.ingest(f);
  assert.ok(h.calls.ask > before);
  const again = h.calls.ask;
  await h.ing.ingest({ ...f, force: true });
  assert.ok(h.calls.ask > again);
  h.store.close();
});
