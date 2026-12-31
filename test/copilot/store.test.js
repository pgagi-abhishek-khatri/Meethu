const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { openStore } = require("../../src/copilot/main/store");
const { createSettings } = require("../../src/copilot/main/settings");
const { readReference } = require("../../src/copilot/main/reference");

// better-sqlite3 is built for Electron here; under plain node these are skipped.
// Run them with: ELECTRON_RUN_AS_NODE=1 npx electron --test test/copilot/store.test.js
let canOpen = true;
try {
  const D = require("better-sqlite3");
  new D(":memory:").close();
} catch {
  canOpen = false;
}
const sqlite = { skip: canOpen ? false : "better-sqlite3 is not built for this runtime" };
const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), "copilot-store-"));

test("a meeting round-trips: segments, threads, cards and feedback", sqlite, () => {
  let t = 1000;
  const store = openStore({ dbPath: path.join(tmp(), "c.db"), now: () => (t += 10) });
  store.startSession("s1", "Live meeting");
  store.addSegment("s1", { id: 1, source: "system", text: "What is ARR?", at: 5 });
  store.saveThread("s1", { id: "t1", title: "Pricing" });
  store.saveCard("s1", {
    id: "j1",
    threadId: "main",
    deliverable: "quick_answer",
    focus: "q",
    status: "running",
  });
  store.saveCard("s1", {
    id: "j1",
    threadId: "main",
    title: "ARR",
    body: "Annual recurring revenue",
    confidence: "high",
    sources: [{ url: "https://x.y" }],
    status: "done",
    createdAt: 1010,
  });
  store.setFeedback("s1", "j1", "up");
  store.saveCard("s1", {
    id: "j1",
    threadId: "main",
    title: "ARR",
    body: "Annual recurring revenue",
    sources: [{ url: "https://x.y" }],
    status: "done",
    createdAt: 1010,
  }); // a re-save keeps the feedback
  store.endSession("s1", "Short summary");
  const got = store.getSession("s1");
  assert.equal(got.session.summary, "Short summary");
  assert.equal(got.segments[0].text, "What is ARR?");
  assert.deepEqual(
    got.threads.map((x) => x.id),
    ["main", "t1"]
  );
  assert.equal(got.cards[0].feedback, "up");
  assert.deepEqual(got.cards[0].sources, [{ url: "https://x.y" }]);
  assert.equal(store.listSessions()[0].cards, 1);
  store.deleteSession("s1");
  assert.equal(store.getSession("s1"), null);
});

test("projects: files, active flag, and retention pruning", sqlite, () => {
  let t = 1000;
  const store = openStore({ dbPath: path.join(tmp(), "c.db"), now: () => t });
  const id = store.projects.create("Acme");
  store.projects.addFile(id, "/a/notes.md", "notes.md");
  assert.equal(store.projects.activeFiles().length, 1);
  store.projects.setActive(id, false);
  assert.equal(store.projects.activeFiles().length, 0);
  assert.equal(store.projects.list()[0].files[0].name, "notes.md");
  store.projects.remove(id);
  assert.equal(store.projects.list().length, 0);
  store.startSession("old", "x");
  t += 100 * 86400000;
  store.startSession("new", "x");
  assert.equal(store.prune(90), 1);
  assert.deepEqual(
    store.listSessions().map((s) => s.id),
    ["new"]
  );
});

test("settings: the key stays out of the view, a saved key beats .env, bad values are clamped", () => {
  const dir = tmp();
  const s = createSettings({ dir, env: { OPENROUTER_API_KEY: "env-key" } });
  assert.equal(s.engine().apiKey, "env-key");
  assert.equal(s.view().keyFromEnv, true);
  s.update({
    apiKey: "sk-or-saved-key",
    maxParallel: 99,
    plan: "Goal",
  });
  assert.equal(s.engine().apiKey, "sk-or-saved-key");
  assert.equal(JSON.stringify(s.view()).includes("sk-or-saved-key"), false);
  assert.equal(s.view().quiet, undefined);
  assert.equal(s.view().maxParallel, 6);
  assert.equal(
    createSettings({ dir, env: {} }).engine().apiKey,
    "sk-or-saved-key",
    "survives a restart"
  );
  assert.equal(createSettings({ dir, env: {} }).view().plan, "Goal");
  s.update({ apiKey: "" });
  assert.equal(s.engine().apiKey, "env-key");
});

test("reference: text files are inlined within one budget, others are left out", () => {
  const files = [
    { path: "/a/one.md", name: "one.md" },
    { path: "/a/two.txt", name: "two.txt" },
    { path: "/a/deck.pdf", name: "deck.pdf" },
  ];
  const out = readReference(files, {
    budget: 40,
    read: (p) => (p.endsWith("one.md") ? "A".repeat(100) : "short"),
  });
  assert.match(out, /FILE one.md\nA{20} \[cut\]/);
  assert.match(out, /FILE two.txt\nshort/);
  assert.doesNotMatch(out, /deck/);
  assert.equal(readReference([{ path: "/x.pdf", name: "x.pdf" }]), "");
});

test(
  "codeRepos: migrates legacy schema, scopes by projectId, deduplicates, and cleans up on project removal",
  sqlite,
  () => {
    const Database = require("better-sqlite3");
    const dbPath = path.join(tmp(), "legacy.db");
    const legacyDb = new Database(dbPath);
    legacyDb.exec(`
      CREATE TABLE copilot_code_repos (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        path TEXT NOT NULL UNIQUE,
        name TEXT NOT NULL,
        last_indexed_at INTEGER,
        stats_json TEXT
      );
      INSERT INTO copilot_code_repos (id, path, name, last_indexed_at, stats_json)
      VALUES (7, '/repos/shared', 'shared-legacy', 100, '{"codeModules":2}');
    `);
    legacyDb.close();

    let t = 500;
    const store = openStore({ dbPath, now: () => (t += 10) });
    try {
      const legacyList = store.codeRepos.list(null);
      assert.equal(legacyList.length, 1);
      assert.equal(legacyList[0].id, 7);
      assert.equal(legacyList[0].projectId, null);
      assert.equal(legacyList[0].name, "shared-legacy");

      // Re-upserting the global row keeps its id stable instead of replacing it.
      const globalUpdated = store.codeRepos.upsert(
        "/repos/shared",
        "shared-v2",
        { codeModules: 3 },
        null
      );
      assert.equal(globalUpdated.id, 7);
      assert.equal(globalUpdated.projectId, null);
      assert.equal(globalUpdated.name, "shared-v2");

      const p1 = store.projects.create("Project 1");
      const p2 = store.projects.create("Project 2");

      // Attaching the same path to two projects creates distinct project-scoped rows.
      const r1 = store.codeRepos.upsert("/repos/shared", "shared", { codeModules: 4 }, p1);
      const r2 = store.codeRepos.upsert("/repos/shared", "shared", { codeModules: 4 }, p2);
      const r3 = store.codeRepos.upsert("/repos/only-p2", "only-p2", { codeModules: 1 }, p2);
      assert.notEqual(r1.id, r2.id);
      assert.notEqual(r1.id, 7);
      assert.equal(r1.projectId, p1);
      assert.equal(r2.projectId, p2);

      // Re-upserting within Project 1 preserves r1.id and does not overwrite r2.
      const r1Updated = store.codeRepos.upsert(
        "/repos/shared",
        "shared-renamed",
        { codeModules: 5 },
        p1
      );
      assert.equal(r1Updated.id, r1.id);
      assert.equal(store.codeRepos.list(p2).find((r) => r.id === r2.id).name, "shared");

      assert.equal(store.codeRepos.list(p1).length, 1);
      assert.equal(store.codeRepos.list(p2).length, 2);
      assert.equal(store.codeRepos.list(null).length, 1);
      assert.equal(store.codeRepos.listAll().length, 4);
      assert.equal(store.codeRepos.list().length, 4);

      assert.deepEqual(store.codeRepos.listForProjects([]), []);
      assert.deepEqual(store.codeRepos.listForProjects(null), []);
      const combined = store.codeRepos.listForProjects([p1, p2]);
      assert.equal(combined.length, 2, "deduplicates /repos/shared across active projects");

      // Scoped remove cannot delete another project's or global row.
      assert.equal(store.codeRepos.remove(r2.id, p1).changes, 0);
      assert.equal(store.codeRepos.remove(7, p1).changes, 0);
      assert.equal(store.codeRepos.remove(r3.id, p2).changes, 1);
      assert.equal(store.codeRepos.list(p2).length, 1);

      // Removing Project 1 cleans up only Project 1's rows inside the transaction.
      store.projects.remove(p1);
      assert.equal(store.codeRepos.list(p1).length, 0);
      assert.equal(store.codeRepos.list(p2).length, 1);
      assert.equal(store.codeRepos.list(null).length, 1);
    } finally {
      store.close();
    }
  }
);

test("the database file is readable by its owner only", { skip: process.platform === "win32" }, () => {
  const fs = require("node:fs");
  const path = require("node:path");
  const dir = fs.mkdtempSync(path.join(require("node:os").tmpdir(), "copilot-mode-"));
  const dbPath = path.join(dir, "copilot.db");
  require("../../src/copilot/main/store").openStore({ dbPath });
  assert.equal(fs.statSync(dbPath).mode & 0o777, 0o600);
  fs.rmSync(dir, { recursive: true, force: true });
});
