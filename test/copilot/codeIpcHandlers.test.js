// Phase 6.3: what the code-* handlers return for a registered repository (permissions are in serviceIpcSecurity).
// ELECTRON_RUN_AS_NODE=1 npx electron --test test/copilot/codeIpcHandlers.test.js
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { execFileSync } = require("node:child_process");
const { createCopilot } = require("../../src/copilot/main/service");

let canOpen = true;
try {
  const D = require("better-sqlite3");
  new D(":memory:").close();
} catch {
  canOpen = false;
}
const sqlite = { skip: canOpen ? false : "better-sqlite3 is not built for this runtime" };

function setup({ picked, savePath }) {
  const handlers = new Map();
  const electron = {
    BrowserWindow: class {
      static fromWebContents() {
        return null;
      }
      constructor() {
        this.webContents = { send() {}, isDestroyed: () => false, on() {} };
      }
      setMenuBarVisibility() {}
      once() {}
      on() {}
      isDestroyed() {
        return false;
      }
      isVisible() {
        return true;
      }
      showInactive() {}
      show() {}
      hide() {}
      getBounds() {
        return { x: 0, y: 0, width: 400, height: 600 };
      }
      isMinimized() {
        return false;
      }
    },
    screen: {
      getPrimaryDisplay: () => ({ workArea: { x: 0, y: 0, width: 1920, height: 1080 } }),
      getDisplayMatching: () => ({ workArea: { x: 0, y: 0, width: 1920, height: 1080 } }),
    },
    ipcMain: { handle: (n, fn) => handlers.set(n, fn), on() {} },
    dialog: {
      showOpenDialog: async () => ({ canceled: false, filePaths: [picked] }),
      showSaveDialog: async () => ({ canceled: !savePath, filePath: savePath }),
    },
    safeStorage: null,
  };
  createCopilot({
    dir: fs.mkdtempSync(path.join(os.tmpdir(), "copilot-ipc-")),
    env: { OPENROUTER_API_KEY: "k", COPILOT_QUERY_WRITER: "0", COPILOT_SCREEN: "0" },
    electron,
    loadRenderer: () => Promise.resolve(),
    setupAlwaysOnTop: () => {},
    getActiveEvents: () => [],
    engineOptions: {
      mainModel: () => new Promise(() => {}),
      client: { systemOne: async () => ({ answers: {}, inputTokens: 1 }) },
      llm: async () => ({ text: "s" }),
    },
  });
  return (name, ...a) => handlers.get(`copilot:${name}`)({}, ...a);
}

const git = (cwd, ...a) =>
  execFileSync("git", ["-c", "user.email=t@t", "-c", "user.name=t", ...a], {
    cwd,
    stdio: "ignore",
  });
function repo() {
  const r = fs.mkdtempSync(path.join(os.tmpdir(), "ipc-repo-"));
  fs.mkdirSync(path.join(r, "src"));
  fs.writeFileSync(path.join(r, "src/pay.js"), "export function chargeCard(id) { return id }\n");
  git(r, "init", "-q", "-b", "main");
  git(r, "add", ".");
  git(r, "commit", "-qm", "init");
  git(r, "checkout", "-qb", "feature");
  fs.writeFileSync(
    path.join(r, "src/pay.js"),
    "export function chargeCard(id) { return id }\nexport function refund(id) { return -id }\n"
  );
  git(r, "commit", "-qam", "add refund");
  git(r, "checkout", "-q", "main");
  return r;
}

test("the list shows a picked repo with its stats and branch", sqlite, async () => {
  const r = repo();
  const invoke = setup({ picked: r });
  assert.deepEqual(await invoke("code-repos-list"), []);
  const picked = await invoke("code-repo-pick");
  assert.equal(picked.ok, true);
  const list = await invoke("code-repos-list");
  assert.equal(list.length, 1);
  assert.equal(list[0].name, path.basename(r));
  assert.equal(list[0].stats.codeModules, 1);
  assert.equal(list[0].activeBranch, "main");
});

test("picking the same folder twice does not duplicate it", sqlite, async () => {
  const r = repo();
  const invoke = setup({ picked: r });
  await invoke("code-repo-pick");
  await invoke("code-repo-pick");
  assert.equal((await invoke("code-repos-list")).length, 1);
});

test("code-analyze answers a symbol question and clamps topK", sqlite, async () => {
  const r = repo();
  const invoke = setup({ picked: r });
  await invoke("code-repo-pick");
  const res = await invoke("code-analyze", r, "where is the definition of chargeCard", 9999);
  assert.equal(res.ok, true);
  assert.ok(res.evidence.codeHits.length <= 15, "topK is capped");
  assert.ok(res.evidence.codeHits.some((h) => h.relPath === "src/pay.js"));
});

test("code-branches lists branches and the current one", sqlite, async () => {
  const r = repo();
  const invoke = setup({ picked: r });
  await invoke("code-repo-pick");
  const res = await invoke("code-branches", r);
  assert.equal(res.current, "main");
  assert.deepEqual(res.branches.map((b) => b.name).sort(), ["feature", "main"]);
});

test(
  "code-diff between real refs returns the change; a bad ref returns an error",
  sqlite,
  async () => {
    const r = repo();
    const invoke = setup({ picked: r });
    await invoke("code-repo-pick");
    const ok = await invoke("code-diff", r, "main", "feature");
    assert.equal(ok.ok, true);
    assert.match(ok.diff, /refund/);
    const bad = await invoke("code-diff", r, "no-such-branch", "feature");
    assert.ok(bad.error || bad.diff === "");
  }
);

test(
  "code-context returns a markdown file and code-context-download writes it",
  sqlite,
  async () => {
    const r = repo();
    const out = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "ipc-out-")), "ctx.md");
    const invoke = setup({ picked: r, savePath: out });
    await invoke("code-repo-pick");
    const ctx = await invoke("code-context", r);
    assert.equal(ctx.ok, true);
    assert.match(ctx.fileName, /-context\.md$/);
    assert.match(ctx.markdown, /pay\.js/);
    const saved = await invoke("code-context-download", r);
    assert.equal(saved.ok, true);
    assert.match(fs.readFileSync(out, "utf8"), /pay\.js/);
  }
);

test("cancelling the save dialog writes nothing", sqlite, async () => {
  const r = repo();
  const invoke = setup({ picked: r, savePath: null });
  await invoke("code-repo-pick");
  const res = await invoke("code-context-download", r);
  assert.equal(res.ok, false);
  assert.equal(res.canceled, true);
});

test(
  "picking an unnormalized path and refreshing does not duplicate the repo",
  sqlite,
  async () => {
    const r = repo();
    const unnormalized = r + path.sep + ".";
    const invoke = setup({ picked: unnormalized });
    const picked = await invoke("code-repo-pick");
    assert.equal(picked.ok, true);
    assert.equal(picked.repo.path, path.resolve(r));
    const refreshed = await invoke("code-repo-refresh", r);
    assert.equal(refreshed.ok, true);
    const list = await invoke("code-repos-list");
    assert.equal(list.length, 1);
    assert.equal(list[0].path, path.resolve(r));
  }
);

test(
  "end-to-end: picked repo flows through code-context and live ask() prompt",
  sqlite,
  async () => {
    const r = repo();
    const handlers = new Map();
    const promptCalls = [];
    const electron = {
      BrowserWindow: class {
        static fromWebContents() {
          return null;
        }
        constructor() {
          this.webContents = { send() {}, isDestroyed: () => false, on() {} };
        }
        setMenuBarVisibility() {}
        setResizable() {}
        setMinimumSize() {}
        setBounds() {}
        setOpacity() {}
        setPosition() {}
        getPosition() {
          return [0, 0];
        }
        focus() {}
        close() {}
        once() {}
        on() {}
        isDestroyed() {
          return false;
        }
        isVisible() {
          return true;
        }
        showInactive() {}
        show() {}
        hide() {}
        getBounds() {
          return { x: 0, y: 0, width: 400, height: 600 };
        }
        isMinimized() {
          return false;
        }
      },
      screen: {
        getCursorScreenPoint: () => ({ x: 10, y: 10 }),
        getPrimaryDisplay: () => ({ workArea: { x: 0, y: 0, width: 1920, height: 1080 } }),
        getDisplayMatching: () => ({ workArea: { x: 0, y: 0, width: 1920, height: 1080 } }),
      },
      ipcMain: { handle: (n, fn) => handlers.set(n, fn), on() {} },
      dialog: {
        showOpenDialog: async () => ({ canceled: false, filePaths: [r] }),
      },
      safeStorage: null,
    };
    const copilot = createCopilot({
      dir: fs.mkdtempSync(path.join(os.tmpdir(), "copilot-e2e-")),
      env: { OPENROUTER_API_KEY: "k", COPILOT_QUERY_WRITER: "0", COPILOT_SCREEN: "0" },
      electron,
      loadRenderer: () => Promise.resolve(),
      setupAlwaysOnTop: () => {},
      getActiveEvents: () => [],
      engineOptions: {
        mainModel: async ({ messages }) => {
          promptCalls.push(messages?.[1]?.content || "");
          return {
            text: "TITLE: Charge\nUses chargeCard.\nCONFIDENCE: high",
            sources: [],
            usage: null,
            firstTokenMs: 1,
            totalMs: 2,
          };
        },
        client: { systemOne: async () => ({ answers: {}, inputTokens: 1 }) },
        llm: async () => ({ text: "s" }),
      },
    });
    try {
      const invoke = (name, ...a) => handlers.get(`copilot:${name}`)({}, ...a);

      // a repo is only used by a meeting whose project owns it (no project: no repo, never another product's)
      const pid = await invoke("project-create", "Pay");
      const picked = await invoke("code-repo-pick", pid);
      assert.equal(picked.ok, true);
      await invoke("project-active", pid, true);

      const ctx = await invoke("code-context", r);
      assert.equal(ctx.ok, true);
      assert.match(ctx.markdown, /chargeCard/);

      const jobId = await invoke("ask", { text: "where is chargeCard implemented?" });
      assert.ok(jobId);
      await new Promise((resolve) => setTimeout(resolve, 100));
      assert.equal(promptCalls.length, 1);
      assert.match(promptCalls[0], /chargeCard/);
      assert.match(promptCalls[0], /src\/pay\.js/);
    } finally {
      copilot.close();
    }
  }
);

test(
  "project-scoped repos isolate attach, refresh, and delete across projects",
  sqlite,
  async () => {
    const rA = repo();
    const rB = fs.mkdtempSync(path.join(os.tmpdir(), "ipc-repo-b-"));
    fs.mkdirSync(path.join(rB, "src"));
    fs.writeFileSync(
      path.join(rB, "src/inv.js"),
      "export function issueInvoice(id) { return id }\n"
    );
    git(rB, "init", "-q", "-b", "main");
    git(rB, "add", ".");
    git(rB, "commit", "-qm", "init");

    let nextPick = rA;
    const handlers = new Map();
    const electron = {
      BrowserWindow: class {
        static fromWebContents() {
          return null;
        }
        constructor() {
          this.webContents = { send() {}, isDestroyed: () => false, on() {} };
        }
        setMenuBarVisibility() {}
        setResizable() {}
        setMinimumSize() {}
        setBounds() {}
        setOpacity() {}
        setPosition() {}
        getPosition() {
          return [0, 0];
        }
        focus() {}
        close() {}
        once() {}
        on() {}
        isDestroyed() {
          return false;
        }
        isVisible() {
          return false;
        }
        showInactive() {}
        show() {}
        hide() {}
        getBounds() {
          return { x: 0, y: 0, width: 400, height: 600 };
        }
        isMinimized() {
          return false;
        }
      },
      screen: {
        getCursorScreenPoint: () => ({ x: 0, y: 0 }),
        getPrimaryDisplay: () => ({ workArea: { x: 0, y: 0, width: 1920, height: 1080 } }),
        getDisplayMatching: () => ({ workArea: { x: 0, y: 0, width: 1920, height: 1080 } }),
      },
      ipcMain: { handle: (n, fn) => handlers.set(n, fn), on() {} },
      dialog: { showOpenDialog: async () => ({ canceled: false, filePaths: [nextPick] }) },
      safeStorage: null,
    };
    const copilot = createCopilot({
      dir: fs.mkdtempSync(path.join(os.tmpdir(), "copilot-proj-")),
      env: { OPENROUTER_API_KEY: "k", COPILOT_QUERY_WRITER: "0", COPILOT_SCREEN: "0" },
      electron,
      loadRenderer: () => Promise.resolve(),
      setupAlwaysOnTop: () => {},
      getActiveEvents: () => [],
      engineOptions: {
        mainModel: () => new Promise(() => {}),
        client: { systemOne: async () => ({ answers: {}, inputTokens: 1 }) },
        llm: async () => ({ text: "s" }),
      },
    });
    try {
      const invoke = (name, ...a) => handlers.get(`copilot:${name}`)({}, ...a);
      const p1 = await invoke("project-create", "Alpha");
      const p2 = await invoke("project-create", "Beta");

      // Attach Repo A to Project 1 and Repo B to Project 2.
      nextPick = rA;
      const pickA1 = await invoke("code-repo-pick", p1);
      assert.equal(pickA1.ok, true);
      assert.equal(pickA1.repo.projectId, p1);

      nextPick = rB;
      const pickB2 = await invoke("code-repo-pick", p2);
      assert.equal(pickB2.ok, true);
      assert.equal(pickB2.repo.projectId, p2);

      assert.deepEqual(
        (await invoke("code-repos-list", p1)).map((r) => r.path),
        [path.resolve(rA)]
      );
      assert.deepEqual(
        (await invoke("code-repos-list", p2)).map((r) => r.path),
        [path.resolve(rB)]
      );
      assert.deepEqual(await invoke("code-repos-list"), []);

      // Also attach Repo A to Project 2; deleting from Project 1 must leave Project 2 and shared cache intact.
      nextPick = rA;
      const pickA2 = await invoke("code-repo-pick", p2);
      assert.equal(pickA2.ok, true);
      assert.notEqual(pickA2.repo.id, pickA1.repo.id);
      assert.equal((await invoke("code-repos-list", p2)).length, 2);

      // Wrong-project refresh or remove is rejected.
      assert.equal((await invoke("code-repo-refresh", rB, p1)).ok, false);
      assert.equal(await invoke("code-repo-remove", pickB2.repo.id, p1), false);
      assert.equal((await invoke("code-repos-list", p2)).length, 2);

      // Delete Repo A from Project 1 -> Project 2 still has Repo A and can query it.
      assert.equal(await invoke("code-repo-remove", pickA1.repo.id, p1), true);
      assert.deepEqual(await invoke("code-repos-list", p1), []);
      assert.equal((await invoke("code-repos-list", p2)).length, 2);
      assert.equal((await invoke("code-modules", rA)).ok, true);

      // Removing Project 2 cleans up its repos and evicts caches when no references remain.
      await invoke("project-remove", p2);
      assert.equal((await invoke("code-modules", rA)).ok, false);
      assert.equal((await invoke("code-modules", rB)).ok, false);
    } finally {
      copilot.close();
    }
  }
);

test("localCode scopes live ask() prompts to active or pinned project repos", sqlite, async () => {
  const rA = repo();
  const rB = fs.mkdtempSync(path.join(os.tmpdir(), "ipc-repo-scope-"));
  fs.mkdirSync(path.join(rB, "src"));
  fs.writeFileSync(
    path.join(rB, "src/ledger.js"),
    "export function settleLedger(id) { return id }\n"
  );
  git(rB, "init", "-q", "-b", "main");
  git(rB, "add", ".");
  git(rB, "commit", "-qm", "init");

  let nextPick = rA;
  const promptCalls = [];
  const handlers = new Map();
  const electron = {
    BrowserWindow: class {
      static fromWebContents() {
        return null;
      }
      constructor() {
        this.webContents = { send() {}, isDestroyed: () => false, on() {} };
      }
      setMenuBarVisibility() {}
      setResizable() {}
      setMinimumSize() {}
      setBounds() {}
      setOpacity() {}
      setPosition() {}
      getPosition() {
        return [0, 0];
      }
      focus() {}
      close() {}
      once() {}
      on() {}
      isDestroyed() {
        return false;
      }
      isVisible() {
        return false;
      }
      showInactive() {}
      show() {}
      hide() {}
      getBounds() {
        return { x: 0, y: 0, width: 400, height: 600 };
      }
      isMinimized() {
        return false;
      }
    },
    screen: {
      getCursorScreenPoint: () => ({ x: 0, y: 0 }),
      getPrimaryDisplay: () => ({ workArea: { x: 0, y: 0, width: 1920, height: 1080 } }),
      getDisplayMatching: () => ({ workArea: { x: 0, y: 0, width: 1920, height: 1080 } }),
    },
    ipcMain: { handle: (n, fn) => handlers.set(n, fn), on() {} },
    dialog: { showOpenDialog: async () => ({ canceled: false, filePaths: [nextPick] }) },
    safeStorage: null,
  };
  const copilot = createCopilot({
    dir: fs.mkdtempSync(path.join(os.tmpdir(), "copilot-scope-")),
    env: { OPENROUTER_API_KEY: "k", COPILOT_QUERY_WRITER: "0", COPILOT_SCREEN: "0" },
    electron,
    loadRenderer: () => Promise.resolve(),
    setupAlwaysOnTop: () => {},
    getActiveEvents: () => [],
    engineOptions: {
      mainModel: async ({ messages }) => {
        promptCalls.push(messages?.[1]?.content || "");
        return {
          text: "TITLE: Ok\nDone.\nCONFIDENCE: high",
          sources: [],
          usage: null,
          firstTokenMs: 1,
          totalMs: 2,
        };
      },
      client: { systemOne: async () => ({ answers: {}, inputTokens: 1 }) },
      llm: async () => ({ text: "s" }),
    },
  });
  try {
    const invoke = (name, ...a) => handlers.get(`copilot:${name}`)({}, ...a);
    const p1 = await invoke("project-create", "P1");
    const p2 = await invoke("project-create", "P2");
    await invoke("project-active", p2, false);

    nextPick = rA;
    await invoke("code-repo-pick", p1);
    nextPick = rB;
    await invoke("code-repo-pick", p2);
    await invoke("project-active", p1, true); // one project per meeting: tick P1 (unticking P2 cleared every tick)

    // Only P1 is active: ask() sees Repo A (src/pay.js), not Repo B (src/ledger.js).
    // One ask may make several model calls (a lookup plan, then the answer): check them all.
    await invoke("ask", { text: "where is chargeCard or settleLedger implemented?" });
    await new Promise((resolve) => setTimeout(resolve, 100));
    const first = promptCalls.splice(0).join("\n");
    assert.match(first, /src\/pay\.js/);
    assert.doesNotMatch(first, /src\/ledger\.js/);

    // Pin meeting to P2 while P1 is also active: ask() sees ONLY Repo B (src/ledger.js).
    await invoke("project-active", p2, true);
    copilot.begin();
    await invoke("session-project", p2, false);
    await invoke("ask", { text: "where is chargeCard or settleLedger implemented?" });
    await new Promise((resolve) => setTimeout(resolve, 100));
    const second = promptCalls.splice(0).join("\n");
    assert.match(second, /src\/ledger\.js/);
    assert.doesNotMatch(second, /src\/pay\.js/);
  } finally {
    copilot.close();
  }
});
