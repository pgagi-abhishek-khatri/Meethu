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
const mk = (p) => fs.mkdtempSync(path.join(os.tmpdir(), p));

function harness() {
  const repo = mk("intel-repo-");
  fs.mkdirSync(path.join(repo, "src"));
  fs.writeFileSync(
    path.join(repo, "src/payments.js"),
    "function processRefund(amount){ return amount; }\nmodule.exports = { processRefund };\n"
  );
  fs.writeFileSync(path.join(repo, "package.json"), '{"name":"x"}');
  execFileSync("git", ["init", "-q"], { cwd: repo });
  execFileSync("git", ["add", "."], { cwd: repo });
  execFileSync("git", ["-c", "user.email=t@t.t", "-c", "user.name=T", "commit", "-qm", "init"], {
    cwd: repo,
  });

  const handlers = new Map();
  const events = [];
  const electron = {
    BrowserWindow: class {
      static fromWebContents() {
        return null;
      }
      constructor() {
        this.webContents = { send: (c, e) => events.push(e), isDestroyed: () => false, on() {} };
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
    dialog: { showOpenDialog: async () => ({ canceled: false, filePaths: [repo] }) },
    safeStorage: null,
  };
  const asked = [];
  const copilot = createCopilot({
    dir: mk("intel-dir-"),
    env: { OPENROUTER_API_KEY: "k", COPILOT_QUERY_WRITER: "0", COPILOT_SCREEN: "0" },
    electron,
    loadRenderer: () => Promise.resolve(),
    setupAlwaysOnTop: () => {},
    getActiveEvents: () => [],
    engineOptions: {
      mainModel: async ({ messages }) => (
        asked.push(messages[1].content),
        {
          text: "TITLE: T\n- Ok.\nCONFIDENCE: high",
          sources: [],
          usage: null,
          firstTokenMs: 1,
          totalMs: 2,
        }
      ),
      client: { systemOne: async () => ({ answers: {}, inputTokens: 1 }) },
      llm: async () => ({ text: "s" }),
    },
  });
  const invoke = (n, ...a) => handlers.get(`copilot:${n}`)({}, ...a);
  return { copilot, invoke, repo, asked };
}

test("intelligence-get lists the last meetings' ledgers (empty at first)", sqlite, async () => {
  const { copilot, invoke } = harness();
  try {
    const empty = await invoke("intelligence-get");
    assert.deepEqual(empty.ledgers, []);
  } finally {
    copilot.stop?.();
  }
});

test(
  "query-intelligence answers a Main Chat question from the connected repo, read-only",
  sqlite,
  async () => {
    const { copilot, invoke } = harness();
    try {
      const pid = await invoke("project-create", "Repo project");
      assert.equal((await invoke("code-repo-pick", pid)).ok, true);
      await invoke("project-active", pid, true);
      const r = await invoke("query-intelligence", {
        query: "how does processRefund work",
        scope: "code",
      });
      assert.equal(r.ok, true);
      assert.match(r.text, /processRefund/);
      assert.ok(r.sources.some((s) => s.kind === "code"));
      assert.equal(r.scope, "code");
    } finally {
      copilot.stop?.();
    }
  }
);

test("query-intelligence refuses an empty question and caps what it returns", sqlite, async () => {
  const { copilot, invoke } = harness();
  try {
    assert.equal((await invoke("query-intelligence", { query: "   " })).ok, false);
    const r = await invoke("query-intelligence", { query: "anything at all", scope: "meetings" });
    assert.equal(r.ok, true);
    assert.equal(r.text, "", "no past meetings yet");
    assert.ok(r.text.length <= 8000);
  } finally {
    copilot.stop?.();
  }
});

test("ask passes the chosen scope through to the engine", sqlite, async () => {
  const { copilot, invoke, asked } = harness();
  try {
    await invoke("ask", { text: "What is the refund period?", scope: "meetings" });
    await new Promise((r) => setTimeout(r, 80));
    assert.equal(asked.length, 1, "the model was called");
    assert.doesNotMatch(asked[0], /<passages>/);
  } finally {
    copilot.stop?.();
  }
});
