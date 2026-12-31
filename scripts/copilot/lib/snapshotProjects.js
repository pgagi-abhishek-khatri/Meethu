const os = require("os");
const path = require("path");

// The app's indexed projects, without its meetings: a consistent copy (SQLite backup), then every meeting table emptied.
async function snapshotProjects(profile, projectDb) {
  const Database = require("better-sqlite3");
  const src = path.resolve(
    projectDb || path.join(os.homedir(), ".config/Meethu-development/copilot.db")
  );
  const from = new Database(src, { readonly: true, fileMustExist: true });
  const dest = path.join(profile, "copilot.db");
  await from.backup(dest);
  from.close();
  const db = new Database(dest);
  const tables = new Set(
    db
      .prepare("select name from sqlite_master where type = 'table'")
      .all()
      .map((r) => r.name)
  );
  for (const t of [
    "copilot_cards",
    "copilot_threads",
    "copilot_segments",
    "copilot_suggestions",
    "copilot_meeting_chunks_fts",
    "copilot_meeting_chunks",
    "copilot_meeting_memory",
    "copilot_sessions",
  ])
    if (tables.has(t)) db.prepare(`delete from ${t}`).run();
  db.exec("vacuum");
  db.close();
}

module.exports = { snapshotProjects };
