const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const os = require("os");
const path = require("path");
const { openStore } = require("../../src/copilot/main/store");
const { eraseCopilotData } = require("../../src/copilot/main/eraseData");

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), "copilot-forget-"));
const onDisk = (dir, word) =>
  fs.readdirSync(dir).some((f) => fs.readFileSync(path.join(dir, f)).includes(word));

test("a deleted meeting leaves none of its words in the database files", () => {
  const dir = tmp();
  const dbPath = path.join(dir, "copilot.db");
  const store = openStore({ dbPath });
  store.startSession("s1", "Zebrafinch review");
  store.setSessionNote("s1", 7);
  store.db
    ?.prepare(
      "INSERT INTO copilot_segments (session_id, seq, text) VALUES ('s1', 1, 'quokkaprice')"
    )
    .run();
  assert.deepEqual(store.sessionIdsForNote(7), ["s1"]);
  assert.ok(onDisk(dir, "Zebrafinch"));
  store.deleteSession("s1");
  assert.ok(!onDisk(dir, "Zebrafinch"), "the title is still in a file");
  assert.ok(!onDisk(dir, "quokkaprice"), "the transcript is still in a file");
  store.close();
  fs.rmSync(dir, { recursive: true });
});

test("delete everything removes the copilot's files and login, and nothing else", () => {
  const dir = tmp();
  for (const f of [
    "copilot.db",
    "copilot.db-wal",
    "copilot-key.bin",
    "pgagi-login.bin",
    "Preferences",
  ])
    fs.writeFileSync(path.join(dir, f), "x");
  fs.mkdirSync(path.join(dir, "copilot-files", "1"), { recursive: true });
  assert.deepEqual(eraseCopilotData(dir), []);
  assert.deepEqual(fs.readdirSync(dir), ["Preferences"]);
  fs.rmSync(dir, { recursive: true });
});
