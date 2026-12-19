const test = require("node:test");
const assert = require("node:assert/strict");
const { EventEmitter } = require("node:events");
const { createPortalScreenCast } = require("../../src/copilot/main/portalScreenCast");

// Fake session bus: every portal call is answered with a Response signal on its request path.
function setup({ answers, saved = null, gstExit = 0 }) {
  const connection = new EventEmitter();
  const calls = [];
  const bus = {
    name: ":1.9",
    connection,
    addMatch: (_m, cb) => cb(null),
    removeMatch() {},
    invoke(msg, cb) {
      calls.push(msg);
      cb(null);
      const reply = answers[msg.member];
      if (!reply) return;
      const opts = msg.body[msg.body.length - 1];
      const tok = opts.find(([k]) => k === "handle_token")[1][1];
      setImmediate(() =>
        connection.emit("message", {
          path: `/org/freedesktop/portal/desktop/request/1_9/${tok}`,
          member: "Response",
          body: reply,
        })
      );
    },
  };
  const files = { token: saved };
  const fs = {
    readFileSync: () => {
      if (!files.token) throw new Error("none");
      return files.token;
    },
    writeFileSync: (_p, d) => (files.token = d),
    rm: () => {},
  };
  const spawned = [];
  const spawn = (cmd, args) => {
    spawned.push([cmd, args]);
    const c = new EventEmitter();
    c.kill = () => {};
    setImmediate(() => c.emit("exit", gstExit));
    return c;
  };
  let n = 0;
  const cast = createPortalScreenCast({
    loadDbus: () => ({ sessionBus: () => bus }),
    fs,
    spawn,
    tokenFile: "t.json",
    tmpDir: "/tmp",
    newToken: () => `t${++n}`,
  });
  return { cast, calls, files, spawned };
}

const ok = {
  CreateSession: [0, [["session_handle", ["s", ["/sess/1"]]]]],
  SelectSources: [0, []],
  Start: [0, [["streams", ["a(ua{sv})", [[[42, []]]]]], ["restore_token", ["s", ["next"]]]]],
};

test("a meeting never shows the dialog: with no saved grant there is no frame and no portal call", async () => {
  const { cast, calls } = setup({ answers: ok });
  await assert.rejects(cast.frameFile(), { code: "not_setup" });
  assert.equal(calls.length, 0);
});

test("Set up asks for a persistent grant and saves the returned token; a frame then comes from the node", async () => {
  const { cast, calls, files, spawned } = setup({ answers: ok });
  assert.deepEqual(await cast.setup(), { ok: true });
  assert.equal(cast.hasGrant(), true);
  const file = await cast.frameFile();
  assert.match(file, /copilot-frame-\d+\.jpg$/);
  const sel = calls.find((c) => c.member === "SelectSources");
  assert.deepEqual(sel.body[1].find(([k]) => k === "persist_mode")[1], ["u", 2]);
  assert.ok(!sel.body[1].some(([k]) => k === "restore_token"));
  assert.equal(JSON.parse(files.token).restoreToken, "next");
  assert.ok(spawned[0][1].includes("path=42"));
});

test("hands the saved token back so no dialog is needed", async () => {
  const { cast, calls } = setup({ answers: ok, saved: JSON.stringify({ restoreToken: "old" }) });
  await cast.frameFile();
  const sel = calls.find((c) => c.member === "SelectSources");
  assert.deepEqual(sel.body[1].find(([k]) => k === "restore_token")[1], ["s", "old"]);
});

test("a declined share is remembered until the next meeting or Set up, and there is no fallback", async () => {
  const { cast, calls } = setup({ answers: { ...ok, Start: [1, []] } });
  const r = await cast.setup();
  assert.equal(r.ok, false);
  assert.equal(cast.declined(), true);
  cast.reset();
  assert.equal(cast.declined(), false);
});

test("a failed frame drops the stream so the next look reopens it", async () => {
  const { cast, calls } = setup({
    answers: ok,
    gstExit: 1,
    saved: JSON.stringify({ restoreToken: "old" }),
  });
  await assert.rejects(cast.frameFile(), { code: "failed" });
  assert.ok(calls.some((c) => c.member === "Close"));
});
