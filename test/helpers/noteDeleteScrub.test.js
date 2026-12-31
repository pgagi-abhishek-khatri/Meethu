const test = require("node:test");
const assert = require("node:assert/strict");
const { createDb } = require("./harness/db");

test("a deleted note that no server holds keeps none of its words", (t) => {
  const db = createDb(t);
  if (!db) return;
  const { note } = db.saveNote("Zebrafinch review", "quokka price", "meeting");
  db.updateNote(note.id, { transcript: "we agreed on it" });

  assert.equal(db.deleteNote(note.id).success, true);

  const row = db.db.prepare("SELECT * FROM notes WHERE id = ?").get(note.id);
  assert.ok(row.deleted_at);
  assert.deepEqual([row.title, row.content, row.transcript], ["", "", null]);
});
