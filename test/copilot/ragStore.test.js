const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { openStore } = require("../../src/copilot/main/store");
const { createIngestor } = require("../../src/copilot/rag/ingest");
const { createRetriever } = require("../../src/copilot/rag/retrieve");
const { normalize } = require("../../src/copilot/rag/vectors");

// better-sqlite3 is built for Electron here: ELECTRON_RUN_AS_NODE=1 npx electron --test test/copilot/ragStore.test.js
let canOpen = true;
try {
  const D = require("better-sqlite3");
  new D(":memory:").close();
} catch {
  canOpen = false;
}
const sqlite = { skip: canOpen ? false : "better-sqlite3 is not built for this runtime" };
const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), "copilot-rag-"));

// A toy embedding: a vector over a few topic words, so "similar" is checkable without a network.
const TOPICS = ["price", "refund", "onboarding", "holiday"];
const vecOf = (text) =>
  normalize(Float32Array.from(TOPICS.map((t) => (new RegExp(t, "i").test(text) ? 1 : 0.02))));
const fakeClients =
  (calls = []) =>
  () => ({
    embed: {
      dims: 4,
      embedDocs: async (docs) => (
        calls.push(docs.length),
        { vectors: docs.map((d) => vecOf(d.text)), tokens: docs.length * 10, cost: 0.001 }
      ),
      embedQueries: async (qs) => ({ vectors: qs.map(vecOf), tokens: 1, cost: 0 }),
      embedMedia: async () => ({ vector: vecOf("onboarding"), tokens: 5, cost: 0 }),
    },
    analyze: {
      summarize: async ({ name }) => ({ summary: `Summary of ${name}`, tokens: 7, cost: 0.002 }),
      readImage: async () => ({ text: "A price table image", tokens: 3, cost: 0 }),
      // the file profile (profileBuilder): one fact with a number the file holds, one it does not
      ask: async () => ({
        text: JSON.stringify({
          brief: "Oyaara plans and refunds.",
          abstract: "Prices and the refund rule.",
          topics: [{ name: "Refunds", pages: "", covers: "14-day refunds" }],
          facts: [{ text: "Refunds within 14 days" }, { text: "Gold costs 99 dollars" }],
          terms: ["Oyaara"],
        }),
        tokens: 5,
        cost: 0.001,
        finish: "stop",
      }),
    },
  });

function setup() {
  const dir = tmp();
  const store = openStore({ dbPath: path.join(dir, "c.db") });
  const pid = store.projects.create("Oyaara");
  const write = (name, text) => {
    const p = path.join(dir, name);
    fs.writeFileSync(p, text);
    return store.projects.addFileRow(pid, p, name);
  };
  return { dir, store, pid, write };
}

test(
  "a text file becomes chunks, a summary and a ready status; search finds it by meaning and by keyword",
  sqlite,
  async () => {
    const { store, pid, write } = setup();
    const calls = [];
    const logs = [];
    const ing = createIngestor({
      rag: store.rag,
      clients: fakeClients(calls),
      media: { available: () => false },
      log: (r) => logs.push(r),
    });
    const f = write(
      "plans.md",
      `# Price\n\nBasic costs twenty dollars a month. ${"Extra seats cost five dollars. ".repeat(40)}\n\n# Refund\n\nRefunds within 14 days, no questions. Oyaara guarantees it.`
    );
    await ing.ingest(f);
    const row = store.rag.file(f.id);
    assert.equal(row.status, "ready");
    assert.equal(row.summary, "Oyaara plans and refunds. Prices and the refund rule."); // from the profile, no separate summarize call
    assert.ok(row.chunk_count >= 2);
    assert.equal(row.tokens > 0, true);
    assert.deepEqual(
      logs.map((l) => l.stage),
      ["read", "prepared", "profile_done", "embedded", "done"]
    );
    // the profile is saved beside the summary; the fact whose number the file lacks is dropped
    const profile = JSON.parse(row.profile);
    assert.equal(row.profile_v, 2);
    assert.deepEqual(
      profile.facts.map((x) => x.text),
      ["Refunds within 14 days"]
    );

    assert.equal(store.rag.hasIndex(pid), true);
    const hits = store.rag.vector(pid, vecOf("refund please"), 3);
    assert.match(store.rag.chunk(hits[0].id).text, /Refunds within 14 days/);
    const kw = store.rag.keyword(pid, "oyaara guarantee", 5);
    assert.equal(kw.length, 1);

    const r = createRetriever({ rag: store.rag, clients: fakeClients() });
    // the default catalog mode is "profile": the file's brief, not its one-line summary
    assert.match(r.catalog([pid]), /- plans\.md: Oyaara plans and refunds\./);
    const summaryMode = createRetriever({
      rag: store.rag,
      clients: fakeClients(),
      catalogMode: "summary",
    });
    assert.match(
      summaryMode.catalog([pid]),
      /plans\.md: Oyaara plans and refunds\. Prices and the refund rule\./
    );
    const out = await r.retrieve({ query: "what is the refund policy", projectIds: [pid] });
    assert.match(out.text, /\[plans\.md · Refund\]/);
    assert.match(out.text, /14 days/);
    store.close();
  }
);

test(
  "indexing the same words again re-embeds nothing (vector cache), and removing a file removes its chunks",
  sqlite,
  async () => {
    const { store, pid, write } = setup();
    const calls = [];
    const ing = createIngestor({
      rag: store.rag,
      clients: fakeClients(calls),
      media: { available: () => false },
    });
    const f = write("a.md", "# Price\n\nBasic costs twenty dollars.");
    await ing.ingest(f);
    assert.deepEqual(calls, [1]);
    await ing.ingest(f); // unchanged bytes: nothing is read or embedded again
    assert.deepEqual(calls, [1]);
    await ing.ingest({ ...f, force: true }); // a forced re-read still re-embeds nothing, the vectors are cached
    assert.deepEqual(calls, [1, 0]);
    assert.equal(store.rag.chunkCount(pid), 1);
    store.projects.removeFile(f.id);
    assert.equal(store.rag.chunkCount(pid), 0);
    assert.equal(store.rag.hasIndex(pid), false);
    store.close();
  }
);

test(
  "a missing key, a too-big or unsupported file, and an empty file fail with a reason, not a crash",
  sqlite,
  async () => {
    const { store, write, dir } = setup();
    const noKey = createIngestor({
      rag: store.rag,
      clients: () => null,
      media: { available: () => false },
    });
    const f = write("a.md", "hello world, this is a note");
    await noKey.ingest(f);
    assert.equal(store.rag.file(f.id).status, "error");
    assert.match(store.rag.file(f.id).error, /OpenRouter key/);

    const ing = createIngestor({
      rag: store.rag,
      clients: fakeClients(),
      media: { available: () => false },
    });
    const exe = write("tool.exe", "MZ");
    await ing.ingest(exe);
    assert.match(store.rag.file(exe.id).error, /not supported/);
    const empty = write("empty.txt", "");
    await ing.ingest(empty);
    assert.match(store.rag.file(empty.id).error, /empty/i);
    const gone = store.projects.addFileRow(1, path.join(dir, "nope.md"), "nope.md");
    await ing.ingest(gone);
    assert.match(store.rag.file(gone.id).error, /not found/i);
    store.close();
  }
);

test(
  "an image is read, embedded together with its description, and unfinished files are listed for a restart",
  sqlite,
  async () => {
    const { store, pid, dir } = setup();
    const png = path.join(dir, "price.png");
    fs.writeFileSync(png, Buffer.from("89504e470d0a1a0a", "hex"));
    const f = store.projects.addFileRow(pid, png, "price.png");
    assert.equal(store.rag.unfinished().length, 1); // never indexed
    const ing = createIngestor({
      rag: store.rag,
      clients: fakeClients(),
      media: { available: () => false },
    });
    await ing.ingest(f);
    const row = store.rag.file(f.id);
    assert.equal(row.status, "ready");
    assert.equal(store.rag.unfinished().length, 0);
    const c = store.rag.chunk(store.rag.vector(pid, vecOf("onboarding"), 1)[0].id);
    assert.equal(c.embed, "media");
    assert.equal(c.text, "A price table image");
    store.close();
  }
);

test("the project list carries each file's status for the page", sqlite, async () => {
  const { store, pid, write } = setup();
  const f = write("a.md", "# Price\n\nBasic costs twenty dollars.");
  const before = store.projects.list()[0].files[0];
  assert.equal(before.status, "queued");
  await createIngestor({
    rag: store.rag,
    clients: fakeClients(),
    media: { available: () => false },
  }).ingest(f);
  const after = store.projects.list().find((p) => p.id === pid).files[0];
  assert.equal(after.status, "ready");
  assert.equal(after.chunks, 1);
  assert.equal(after.summary, "Oyaara plans and refunds. Prices and the refund rule.");
  store.close();
});

test(
  "search sees a file indexed after the first search (the vector cache is refreshed), and a file removed mid-index leaves nothing",
  sqlite,
  async () => {
    const { store, pid, write } = setup();
    const ing = createIngestor({
      rag: store.rag,
      clients: fakeClients(),
      media: { available: () => false },
    });
    await ing.ingest(write("a.md", "# Price\n\nBasic costs twenty dollars."));
    assert.equal(store.rag.vector(pid, vecOf("refund"), 5).length, 1);
    await ing.ingest(write("b.md", "# Refund\n\nRefunds within 14 days."));
    assert.equal(
      store.rag.vector(pid, vecOf("refund"), 5).length,
      2,
      "the second file is searchable"
    );
    const c = write("c.md", "# Holiday\n\nOffice closed in December.");
    const p = ing.ingest(c);
    store.projects.removeFile(c.id); // removed while queued/reading
    await p;
    assert.equal(store.rag.chunkCount(pid), 2);
    store.close();
  }
);

const { createRagStore } = require("../../src/copilot/rag/ragStore");

function ragWithVersionedFile() {
  const Database = require("better-sqlite3");
  const db = new Database(":memory:");
  const rag = createRagStore(db);
  rag.insertTemporalChunk({
    file_id: 1,
    project_id: 10,
    ord: 0,
    text: "zebrafish legacy-superseded pricing",
    feature_id: "feat:pricing",
    version: "1.0.0",
    lifecycle_status: "superseded",
    valid_from: 1700000000000,
    valid_to: 1700000001000,
  });
  rag.insertTemporalChunk({
    file_id: 1,
    project_id: 10,
    ord: 1,
    text: "narwhal current pricing",
    feature_id: "feat:pricing",
    version: "2.0.0",
    lifecycle_status: "active",
    valid_from: 1700000001000,
  });
  return rag;
}

test("replaceChunks keeps superseded/versioned chunks of the file", sqlite, () => {
  const rag = ragWithVersionedFile();
  rag.replaceChunks(1, 10, [{ text: "plain legacy chunk" }], 0);
  rag.replaceChunks(1, 10, [{ text: "plain legacy chunk again" }], 0);
  assert.equal(rag.chunkCount(10), 3, "two versioned rows plus one legacy row");
  assert.equal(rag.keyword(10, "zebrafish", 5, { includeInactive: true }).length, 1);
  assert.equal(rag.keyword(10, "narwhal", 5, { includeInactive: true }).length, 1);
  assert.equal(rag.keyword(10, "again", 5, { includeInactive: true }).length, 1);
  assert.equal(rag.keyword(10, "plain", 5, { includeInactive: true }).length, 1);
});

test("removeFile deletes all chunks and FTS rows (count is 0)", sqlite, () => {
  const rag = ragWithVersionedFile();
  rag.replaceChunks(1, 10, [{ text: "plain legacy chunk" }], 0);
  rag.removeFile(1, 10);
  assert.equal(rag.chunkCount(10), 0);
  for (const w of ["zebrafish", "narwhal", "plain"])
    assert.equal(rag.keyword(10, w, 5, { includeInactive: true }).length, 0, w);
});

test(
  "the file name and heading are searchable by keyword, while the stored passage stays clean",
  sqlite,
  async () => {
    const { store, pid, write } = setup();
    const ing = createIngestor({
      rag: store.rag,
      clients: fakeClients(),
      media: { available: () => false },
    });
    const f = write(
      "onboarding-handbook.md",
      "# Safety Rules\n\nWear a helmet on site. Report any near miss to the foreman the same day."
    );
    await ing.ingest(f);
    const byName = store.rag.keyword(pid, "onboarding handbook", 5);
    assert.equal(byName.length, 1, "the file name finds it");
    const byHeading = store.rag.keyword(pid, "safety rules", 5);
    assert.equal(byHeading.length, 1, "the heading finds it");
    const chunk = store.rag.chunk(byName[0].id ?? byName[0]);
    assert.doesNotMatch(chunk.text, /onboarding-handbook/);
    store.close();
  }
);

test("two identical sections in one file are shown once", sqlite, async () => {
  const { store, pid, write } = setup();
  const ing = createIngestor({
    rag: store.rag,
    clients: fakeClients(),
    media: { available: () => false },
  });
  const block =
    "# Configuration Checklist\n\nSet the API key and the region before the first run, then restart the worker.";
  const f = write(
    "setup.md",
    `${block}\n\n# Other\n\nSomething else entirely about invoices and billing cycles that is long enough to keep.\n\n${block}`
  );
  await ing.ingest(f);
  const r = createRetriever({ rag: store.rag, clients: fakeClients() });
  const out = await r.retrieve({
    query: "configuration checklist api key region",
    projectIds: [pid],
  });
  const shown = (out.text.match(/Set the API key and the region/g) || []).length;
  assert.equal(shown, 1);
  store.close();
});
