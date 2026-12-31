const path = require("path");
const { createRagStore } = require("../rag/ragStore");

// The copilot's own SQLite file (userData/copilot.db): meetings, their transcript, threads and cards,
// and the user's project folders. Separate from the notes database on purpose, so the copilot never
// touches existing tables or migrations. Synchronous (better-sqlite3); every call is small.
const SCHEMA = `
CREATE TABLE IF NOT EXISTS copilot_sessions (
  id TEXT PRIMARY KEY, started_at INTEGER NOT NULL, ended_at INTEGER, title TEXT, summary TEXT
);
CREATE TABLE IF NOT EXISTS copilot_segments (
  session_id TEXT NOT NULL, seq INTEGER NOT NULL, source TEXT, speaker TEXT, text TEXT NOT NULL, at INTEGER,
  PRIMARY KEY (session_id, seq)
);
CREATE TABLE IF NOT EXISTS copilot_threads (
  session_id TEXT NOT NULL, thread_id TEXT NOT NULL, title TEXT NOT NULL, closed INTEGER DEFAULT 0,
  PRIMARY KEY (session_id, thread_id)
);
CREATE TABLE IF NOT EXISTS copilot_cards (
  session_id TEXT NOT NULL, job_id TEXT NOT NULL, thread_id TEXT NOT NULL, label TEXT, deliverable TEXT,
  proactive INTEGER, focus TEXT, title TEXT, body TEXT, confidence TEXT, sources_json TEXT, status TEXT,
  timing_json TEXT, created_at INTEGER, feedback TEXT,
  PRIMARY KEY (session_id, job_id)
);
CREATE TABLE IF NOT EXISTS copilot_suggestions (
  id INTEGER PRIMARY KEY AUTOINCREMENT, session_id TEXT NOT NULL, at INTEGER NOT NULL, text TEXT
);
CREATE TABLE IF NOT EXISTS copilot_projects (
  id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT NOT NULL, active INTEGER NOT NULL DEFAULT 0, created_at INTEGER
);
CREATE TABLE IF NOT EXISTS copilot_project_rules (
  id INTEGER PRIMARY KEY AUTOINCREMENT, project_id INTEGER NOT NULL, kind TEXT NOT NULL, pattern TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS copilot_project_files (
  id INTEGER PRIMARY KEY AUTOINCREMENT, project_id INTEGER NOT NULL, path TEXT NOT NULL, name TEXT NOT NULL, added_at INTEGER
);
CREATE TABLE IF NOT EXISTS copilot_meeting_memory (
  session_id TEXT PRIMARY KEY, project_id INTEGER, updated_at INTEGER, summary TEXT,
  decisions_json TEXT, commitments_json TEXT, requirements_json TEXT, open_issues_json TEXT, topics_json TEXT
);
CREATE TABLE IF NOT EXISTS copilot_meeting_chunks (
  id INTEGER PRIMARY KEY AUTOINCREMENT, session_id TEXT NOT NULL, project_id INTEGER, ord INTEGER NOT NULL,
  speaker TEXT, text TEXT NOT NULL, start_at INTEGER, end_at INTEGER
);
CREATE INDEX IF NOT EXISTS copilot_meeting_chunks_session ON copilot_meeting_chunks(session_id);
CREATE VIRTUAL TABLE IF NOT EXISTS copilot_meeting_chunks_fts USING fts5(text, tokenize = 'unicode61 remove_diacritics 2');
CREATE TABLE IF NOT EXISTS copilot_code_repos (
  id INTEGER PRIMARY KEY AUTOINCREMENT, project_id INTEGER, path TEXT NOT NULL, name TEXT NOT NULL, last_indexed_at INTEGER, stats_json TEXT,
  UNIQUE(project_id, path)
);
`;

function openStore({ dbPath, Database = require("better-sqlite3"), now = Date.now }) {
  const db = new Database(dbPath);
  // Owner-only; SQLite gives the -wal and -shm files the same mode. (":memory:" has no file.)
  if (dbPath !== ":memory:") require("fs").chmodSync(dbPath, 0o600);
  try {
    db.pragma("journal_mode = WAL");
    db.pragma("secure_delete = ON"); // a deleted meeting is overwritten, not just unlinked
  } catch {}
  db.exec(SCHEMA);
  // Without it the search index keeps the words of deleted meetings.
  db.exec(
    "INSERT INTO copilot_meeting_chunks_fts(copilot_meeting_chunks_fts, rank) VALUES('secure-delete', 1)"
  );
  // Columns added after the first release: older files get them in place.
  const addColumn = (table, column, type) => {
    const has = db
      .prepare(`PRAGMA table_info(${table})`)
      .all()
      .some((c) => c.name === column);
    if (!has) db.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${type}`);
  };
  addColumn("copilot_sessions", "project_id", "INTEGER");
  addColumn("copilot_sessions", "note_id", "INTEGER"); // the Notes-section note this meeting was recorded in
  addColumn("copilot_projects", "instructions", "TEXT");
  addColumn("copilot_projects", "plan", "TEXT");
  const repoCols = db.prepare("PRAGMA table_info(copilot_code_repos)").all();
  const hasRepoProjectId = repoCols.some((c) => c.name === "project_id");
  const hasLegacyPathUnique = db
    .prepare("PRAGMA index_list(copilot_code_repos)")
    .all()
    .some((idx) => {
      if (!idx.unique || idx.partial) return false;
      const cols = db.prepare(`PRAGMA index_info("${String(idx.name).replace(/"/g, '""')}")`).all();
      return cols.length === 1 && cols[0].name === "path";
    });
  if (!hasRepoProjectId || hasLegacyPathUnique) {
    db.transaction(() => {
      db.exec(`
        CREATE TABLE copilot_code_repos_new (
          id INTEGER PRIMARY KEY AUTOINCREMENT, project_id INTEGER, path TEXT NOT NULL, name TEXT NOT NULL, last_indexed_at INTEGER, stats_json TEXT,
          UNIQUE(project_id, path)
        );
        INSERT INTO copilot_code_repos_new (id, project_id, path, name, last_indexed_at, stats_json)
        SELECT id, ${hasRepoProjectId ? "project_id" : "NULL"}, path, name, last_indexed_at, stats_json FROM copilot_code_repos;
        DROP TABLE copilot_code_repos;
        ALTER TABLE copilot_code_repos_new RENAME TO copilot_code_repos;
      `);
    })();
  }
  db.exec(
    "CREATE UNIQUE INDEX IF NOT EXISTS idx_code_repos_global_path ON copilot_code_repos(path) WHERE project_id IS NULL"
  );
  const rag = createRagStore(db, { addColumn, now });

  const q = {
    startSession: db.prepare(
      "INSERT INTO copilot_sessions (id, started_at, title) VALUES (?, ?, ?)"
    ),
    endSession: db.prepare("UPDATE copilot_sessions SET ended_at = ?, summary = ? WHERE id = ?"),
    setSummary: db.prepare("UPDATE copilot_sessions SET summary = ? WHERE id = ?"),
    addSegment: db.prepare("INSERT OR REPLACE INTO copilot_segments VALUES (?, ?, ?, ?, ?, ?)"),
    saveThread: db.prepare(
      "INSERT OR REPLACE INTO copilot_threads (session_id, thread_id, title, closed) VALUES (?, ?, ?, ?)"
    ),
    saveCard: db.prepare(
      `INSERT OR REPLACE INTO copilot_cards (session_id, job_id, thread_id, label, deliverable, proactive, focus, title, body,
        confidence, sources_json, status, timing_json, created_at, feedback)
       VALUES (@session_id, @job_id, @thread_id, @label, @deliverable, @proactive, @focus, @title, @body, @confidence,
        @sources_json, @status, @timing_json, @created_at, COALESCE((SELECT feedback FROM copilot_cards WHERE session_id = @session_id AND job_id = @job_id), NULL))`
    ),
    feedback: db.prepare(
      "UPDATE copilot_cards SET feedback = ? WHERE session_id = ? AND job_id = ?"
    ),
    setSessionProject: db.prepare("UPDATE copilot_sessions SET project_id = ? WHERE id = ?"),
    setSessionTitle: db.prepare("UPDATE copilot_sessions SET title = ? WHERE id = ?"),
    setSessionNote: db.prepare("UPDATE copilot_sessions SET note_id = ? WHERE id = ?"),
    sessionIdForNote: db.prepare(
      "SELECT id FROM copilot_sessions WHERE note_id = ? ORDER BY started_at DESC LIMIT 1"
    ),
    projectRow: db.prepare(
      "SELECT id, name, instructions, plan FROM copilot_projects WHERE id = ?"
    ),
    updateProject: db.prepare(
      "UPDATE copilot_projects SET name = ?, instructions = ?, plan = ? WHERE id = ?"
    ),
    rules: db.prepare(
      "SELECT id, project_id, kind, pattern FROM copilot_project_rules ORDER BY id"
    ),
    addRule: db.prepare(
      "INSERT INTO copilot_project_rules (project_id, kind, pattern) VALUES (?, ?, ?)"
    ),
    removeRule: db.prepare("DELETE FROM copilot_project_rules WHERE id = ?"),
    removeProjectRules: db.prepare("DELETE FROM copilot_project_rules WHERE project_id = ?"),
    projectFiles: db.prepare(
      "SELECT id, project_id, path, name, status FROM copilot_project_files WHERE project_id = ? ORDER BY id"
    ),
    sessions: db.prepare(
      `SELECT s.id, s.started_at, s.ended_at, s.title, s.summary, s.project_id,
        (SELECT COUNT(*) FROM copilot_cards c WHERE c.session_id = s.id AND c.status = 'done') AS cards
       FROM copilot_sessions s ORDER BY s.started_at DESC LIMIT ?`
    ),
    session: db.prepare("SELECT * FROM copilot_sessions WHERE id = ?"),
    addSuggestion: db.prepare(
      "INSERT INTO copilot_suggestions (session_id, at, text) VALUES (?, ?, '')"
    ),
    setSuggestionText: db.prepare("UPDATE copilot_suggestions SET text = ? WHERE id = ?"),
    suggestions: db.prepare(
      "SELECT id, at, text FROM copilot_suggestions WHERE session_id = ? ORDER BY at, id"
    ),
    sessionCount: db.prepare("SELECT COUNT(*) AS n FROM copilot_sessions"),
    segments: db.prepare(
      "SELECT seq, source, speaker, text, at FROM copilot_segments WHERE session_id = ? ORDER BY seq"
    ),
    threads: db.prepare(
      "SELECT thread_id AS id, title FROM copilot_threads WHERE session_id = ? AND closed = 0"
    ),
    cards: db.prepare(
      "SELECT * FROM copilot_cards WHERE session_id = ? ORDER BY created_at, rowid"
    ),
    deleteSession: [
      "DELETE FROM copilot_cards WHERE session_id = ?",
      "DELETE FROM copilot_threads WHERE session_id = ?",
      "DELETE FROM copilot_segments WHERE session_id = ?",
      "DELETE FROM copilot_suggestions WHERE session_id = ?",
      "DELETE FROM copilot_sessions WHERE id = ?",
    ].map((sql) => db.prepare(sql)),
    projects: db.prepare(
      "SELECT id, name, active, instructions, plan FROM copilot_projects ORDER BY id"
    ),
    files: db.prepare("SELECT * FROM copilot_project_files ORDER BY id"),
    addProject: db.prepare(
      "INSERT INTO copilot_projects (name, active, created_at) VALUES (?, 1, ?)"
    ),
    renameProject: db.prepare("UPDATE copilot_projects SET name = ? WHERE id = ?"),
    activeProject: db.prepare("UPDATE copilot_projects SET active = ? WHERE id = ?"),
    removeProject: db.prepare("DELETE FROM copilot_projects WHERE id = ?"),
    removeProjectFiles: db.prepare("DELETE FROM copilot_project_files WHERE project_id = ?"),
    addFile: db.prepare(
      "INSERT INTO copilot_project_files (project_id, path, name, added_at) VALUES (?, ?, ?, ?)"
    ),
    removeFile: db.prepare("DELETE FROM copilot_project_files WHERE id = ?"),
    activeFiles: db.prepare(
      `SELECT f.id, f.project_id, f.path, f.name, f.status FROM copilot_project_files f JOIN copilot_projects p ON p.id = f.project_id
       WHERE p.active = 1 ORDER BY f.id`
    ),
    codeReposAll: db.prepare(
      "SELECT id, project_id, path, name, last_indexed_at, stats_json FROM copilot_code_repos ORDER BY id DESC"
    ),
    codeReposGlobal: db.prepare(
      "SELECT id, project_id, path, name, last_indexed_at, stats_json FROM copilot_code_repos WHERE project_id IS NULL ORDER BY id DESC"
    ),
    codeReposByProject: db.prepare(
      "SELECT id, project_id, path, name, last_indexed_at, stats_json FROM copilot_code_repos WHERE project_id = ? ORDER BY id DESC"
    ),
    upsertGlobalCodeRepo: db.prepare(
      `INSERT INTO copilot_code_repos (project_id, path, name, last_indexed_at, stats_json)
       VALUES (NULL, ?, ?, ?, ?)
       ON CONFLICT(path) WHERE project_id IS NULL DO UPDATE SET
         name = excluded.name,
         last_indexed_at = excluded.last_indexed_at,
         stats_json = excluded.stats_json`
    ),
    upsertProjectCodeRepo: db.prepare(
      `INSERT INTO copilot_code_repos (project_id, path, name, last_indexed_at, stats_json)
       VALUES (?, ?, ?, ?, ?)
       ON CONFLICT(project_id, path) DO UPDATE SET
         name = excluded.name,
         last_indexed_at = excluded.last_indexed_at,
         stats_json = excluded.stats_json`
    ),
    removeCodeRepo: db.prepare("DELETE FROM copilot_code_repos WHERE id = ?"),
    removeGlobalCodeRepo: db.prepare(
      "DELETE FROM copilot_code_repos WHERE id = ? AND project_id IS NULL"
    ),
    removeProjectCodeRepo: db.prepare(
      "DELETE FROM copilot_code_repos WHERE id = ? AND project_id = ?"
    ),
    projectCodeRepoPaths: db.prepare("SELECT path FROM copilot_code_repos WHERE project_id = ?"),
    removeProjectCodeRepos: db.prepare("DELETE FROM copilot_code_repos WHERE project_id = ?"),
  };

  const parse = (json, fallback) => {
    try {
      return json ? JSON.parse(json) : fallback;
    } catch {
      return fallback;
    }
  };

  const mapCodeRepo = (r) => ({
    id: r.id,
    projectId: r.project_id ?? null,
    path: r.path,
    name: r.name,
    lastIndexedAt: r.last_indexed_at ?? null,
    stats: parse(r.stats_json, null),
  });

  const removeCodeReposByProject = (projectId) => {
    const pid = Number(projectId);
    if (!Number.isFinite(pid)) return [];
    const paths = q.projectCodeRepoPaths.all(pid).map((r) => r.path);
    q.removeProjectCodeRepos.run(pid);
    return paths;
  };

  // What earlier meetings left behind (core/memory/meetingIntelligence.js): a structured ledger per meeting and
  // speaker-attributed transcript windows with a keyword index. Lives here, in copilot.db, never in the notes database.
  const FTS_STOP = new Set(
    "the and for are but not you your what which when where why how does did this that with from about have has was were will can last time previous earlier meeting call".split(
      " "
    )
  );
  const ftsMatch = (text) => {
    const terms = [
      ...new Set(
        (
          String(text ?? "")
            .toLowerCase()
            .match(/[\p{L}\p{N}]{3,}/gu) ?? []
        ).filter((w) => !FTS_STOP.has(w))
      ),
    ].slice(0, 12);
    return terms.map((t) => `"${t}"`).join(" OR ");
  };
  const ledgerRow = (r, sameProject) => ({
    sessionId: r.session_id,
    title: r.title ?? "Meeting",
    startedAt: r.started_at,
    projectId: r.project_id ?? null,
    sameProject,
    summary: r.summary ?? "",
    decisions: parse(r.decisions_json, []),
    commitments: parse(r.commitments_json, []),
    requirements: parse(r.requirements_json, []),
    openIssues: parse(r.open_issues_json, []),
    topics: parse(r.topics_json, []),
  });
  const MEMORY_SELECT = `SELECT m.*, s.title, s.started_at FROM copilot_meeting_memory m JOIN copilot_sessions s ON s.id = m.session_id`;
  const memory = {
    save(sessionId, ledger, { projectId = null } = {}) {
      db.prepare(
        `INSERT OR REPLACE INTO copilot_meeting_memory
         (session_id, project_id, updated_at, summary, decisions_json, commitments_json, requirements_json, open_issues_json, topics_json)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`
      ).run(
        sessionId,
        projectId,
        now(),
        String(ledger.summary ?? ""),
        JSON.stringify(ledger.decisions ?? []),
        JSON.stringify(ledger.commitments ?? []),
        JSON.stringify(ledger.requirements ?? []),
        JSON.stringify(ledger.openIssues ?? []),
        JSON.stringify(ledger.topics ?? [])
      );
    },
    // The newest `limit` meetings that have a ledger. With a project, its own meetings come first and the others fill
    // the rest, marked sameProject: false so a caller can say which is which.
    recent({ limit = 10, projectId = null, excludeSessionId = null } = {}) {
      const skip = excludeSessionId ?? "";
      const rows = db
        .prepare(`${MEMORY_SELECT} WHERE m.session_id != ? ORDER BY s.started_at DESC LIMIT ?`)
        .all(skip, Math.max(1, limit * 3));
      const same = (r) => projectId != null && r.project_id === projectId;
      const ordered =
        projectId == null ? rows : [...rows.filter(same), ...rows.filter((r) => !same(r))];
      return ordered.slice(0, limit).map((r) => ledgerRow(r, projectId == null ? true : same(r)));
    },
    indexChunks(sessionId, projectId, chunks) {
      db.transaction(() => {
        memory.dropChunks(sessionId);
        const ins = db.prepare(
          "INSERT INTO copilot_meeting_chunks (session_id, project_id, ord, speaker, text, start_at, end_at) VALUES (?, ?, ?, ?, ?, ?, ?)"
        );
        const fts = db.prepare(
          "INSERT INTO copilot_meeting_chunks_fts (rowid, text) VALUES (?, ?)"
        );
        for (const c of chunks ?? []) {
          const id = Number(
            ins.run(
              sessionId,
              projectId ?? null,
              c.ord,
              c.speaker ?? null,
              c.text,
              c.startAt ?? null,
              c.endAt ?? null
            ).lastInsertRowid
          );
          fts.run(id, c.text);
        }
      })();
    },
    dropChunks(sessionId) {
      const ids = db
        .prepare("SELECT id FROM copilot_meeting_chunks WHERE session_id = ?")
        .all(sessionId);
      const del = db.prepare("DELETE FROM copilot_meeting_chunks_fts WHERE rowid = ?");
      ids.forEach(({ id }) => del.run(id));
      db.prepare("DELETE FROM copilot_meeting_chunks WHERE session_id = ?").run(sessionId);
    },
    // Keyword search over transcript windows, only inside the meetings given (the last 10 the caller chose).
    search({ query, sessionIds = [], limit = 4 } = {}) {
      const match = ftsMatch(query);
      if (!match || !sessionIds.length) return [];
      return db
        .prepare(
          `SELECT c.session_id AS sessionId, c.text, c.speaker, s.title, s.started_at AS startedAt
           FROM copilot_meeting_chunks_fts f
           JOIN copilot_meeting_chunks c ON c.id = f.rowid
           JOIN copilot_sessions s ON s.id = c.session_id
           WHERE copilot_meeting_chunks_fts MATCH ? AND c.session_id IN (SELECT value FROM json_each(?))
           ORDER BY rank LIMIT ?`
        )
        .all(match, JSON.stringify(sessionIds), limit);
    },
    // Ended meetings that have a transcript but no ledger yet (recorded before memory existed, or a save that failed).
    missing(limit = 10) {
      return db
        .prepare(
          `SELECT s.id FROM copilot_sessions s
           WHERE s.ended_at IS NOT NULL
             AND NOT EXISTS (SELECT 1 FROM copilot_meeting_memory m WHERE m.session_id = s.id)
             AND EXISTS (SELECT 1 FROM copilot_segments g WHERE g.session_id = s.id)
           ORDER BY s.started_at DESC LIMIT ?`
        )
        .all(limit)
        .map((r) => r.id);
    },
    forget(sessionId) {
      memory.dropChunks(sessionId);
      db.prepare("DELETE FROM copilot_meeting_memory WHERE session_id = ?").run(sessionId);
    },
  };

  return {
    memory,
    startSession: (id, title) => q.startSession.run(id, now(), title ?? null),
    endSession: (id, summary) => q.endSession.run(now(), summary ?? null, id),
    setSummary: (id, summary) => q.setSummary.run(summary, id),
    setSessionNote: (id, noteId) => q.setSessionNote.run(noteId ?? null, id),
    sessionIdsForNote: (noteId) =>
      db
        .prepare("SELECT id FROM copilot_sessions WHERE note_id = ?")
        .all(noteId)
        .map((r) => r.id),
    sessionIdForNote: (noteId) => q.sessionIdForNote.get(noteId)?.id ?? null,
    setSessionProject: (id, projectId) => q.setSessionProject.run(projectId ?? null, id),
    setSessionTitle: (id, title) => q.setSessionTitle.run(String(title).slice(0, 120), id),
    addSegment: (sessionId, seg) =>
      q.addSegment.run(
        sessionId,
        seg.id,
        seg.source ?? null,
        seg.speaker ?? null,
        seg.text,
        seg.at ?? null
      ),
    saveThread: (sessionId, thread, closed = false) =>
      q.saveThread.run(sessionId, thread.id, thread.title, closed ? 1 : 0),
    // status: running | done | error | skipped | cancelled. A card is saved when it starts and again when it ends.
    saveCard: (sessionId, c) =>
      q.saveCard.run({
        session_id: sessionId,
        job_id: c.id,
        thread_id: c.threadId ?? "main",
        label: c.label ?? null,
        deliverable: c.deliverable ?? null,
        proactive: c.proactive ? 1 : 0,
        focus: c.focus ?? null,
        title: c.title ?? null,
        body: c.body ?? null,
        confidence: c.confidence ?? null,
        sources_json: c.sources ? JSON.stringify(c.sources) : null,
        status: c.status,
        timing_json: c.timing ? JSON.stringify(c.timing) : null,
        created_at: c.createdAt ?? now(),
      }),
    // Dev-phase "record suggestion": the row is made (time only) when the button is pressed, its text is
    // filled in once the speech is transcribed. Analysis joins it to segments and cards by time.
    addSuggestion: (sessionId) => Number(q.addSuggestion.run(sessionId, now()).lastInsertRowid),
    setSuggestionText: (id, text) => q.setSuggestionText.run(String(text ?? ""), id),
    listSuggestions: (sessionId) => q.suggestions.all(sessionId),
    setFeedback: (sessionId, jobId, feedback) => q.feedback.run(feedback ?? null, sessionId, jobId),
    listSessions: (limit = 50) => q.sessions.all(limit),
    countSessions: () => q.sessionCount.get().n, // the list stops at its limit; the page shows the real total
    getSession(id) {
      const session = q.session.get(id);
      if (!session) return null;
      return {
        session,
        segments: q.segments.all(id),
        threads: [{ id: "main", title: "Main" }, ...q.threads.all(id)],
        cards: q.cards.all(id).map((c) => ({
          id: c.job_id,
          threadId: c.thread_id,
          label: c.label,
          deliverable: c.deliverable,
          proactive: !!c.proactive,
          focus: c.focus,
          title: c.title,
          body: c.body,
          confidence: c.confidence,
          sources: parse(c.sources_json, []),
          status: c.status,
          timing: parse(c.timing_json, null),
          feedback: c.feedback,
          createdAt: c.created_at,
        })),
      };
    },
    deleteSession(id) {
      db.transaction(() => {
        memory.forget(id);
        q.deleteSession.forEach((st) => st.run(id));
      })();
      db.pragma("wal_checkpoint(TRUNCATE)"); // the words are also in the write-ahead file until it is emptied
    },
    // Meetings that never ended (the app closed mid-meeting) are closed at start-up, at their last line, so the
    // meeting list shows a real length and memory backfill (ended meetings only) picks them up.
    closeOpenSessions: () =>
      db
        .prepare(
          `UPDATE copilot_sessions SET ended_at = COALESCE(
             (SELECT MAX(at) FROM copilot_segments g WHERE g.session_id = copilot_sessions.id), started_at)
           WHERE ended_at IS NULL`
        )
        .run(),
    // Retention: forget meetings older than `days` (0 = keep forever).
    prune(days, forget = (id) => this.deleteSession(id)) {
      if (!days) return 0;
      const old = db
        .prepare("SELECT id FROM copilot_sessions WHERE started_at < ?")
        .all(now() - days * 86400000);
      old.forEach((r) => forget(r.id));
      return old.length;
    },
    projects: {
      get: (id) => q.projectRow.get(id) ?? null,
      // name, instructions (how to talk in this project), plan (standing notes: goals, pricing, who is who)
      update(id, { name, instructions, plan }) {
        const cur = q.projectRow.get(id);
        if (!cur) return;
        q.updateProject.run(
          String(name ?? cur.name).trim() || cur.name,
          String(instructions ?? cur.instructions ?? "").slice(0, 8000),
          String(plan ?? cur.plan ?? "").slice(0, 8000),
          id
        );
      },
      files: (id) => q.projectFiles.all(id),
      rules: () => q.rules.all(),
      addRule(projectId, kind, pattern) {
        const p = String(pattern ?? "")
          .trim()
          .slice(0, 200);
        if (!p || !["title", "domain", "meet_url"].includes(kind)) return 0;
        const dup = q.rules
          .all()
          .find(
            (r) =>
              r.project_id === projectId &&
              r.kind === kind &&
              r.pattern.toLowerCase() === p.toLowerCase()
          );
        return dup ? dup.id : Number(q.addRule.run(projectId, kind, p).lastInsertRowid);
      },
      removeRule: (id) => q.removeRule.run(id),
      list() {
        const files = q.files.all();
        const rules = q.rules.all();
        return q.projects.all().map((p) => ({
          id: p.id,
          name: p.name,
          active: !!p.active,
          instructions: p.instructions ?? "",
          plan: p.plan ?? "",
          rules: rules
            .filter((r) => r.project_id === p.id)
            .map((r) => ({ id: r.id, kind: r.kind, pattern: r.pattern })),
          files: files
            .filter((f) => f.project_id === p.id)
            .map((f) => ({
              id: f.id,
              path: f.path,
              name: f.name,
              kind: f.kind ?? null,
              status: f.status ?? "queued",
              stage: f.stage ?? null,
              error: f.error ?? null,
              note: f.note ?? null,
              summary: f.summary ?? null,
              bytes: f.bytes ?? null,
              chunks: f.chunk_count ?? 0,
              cost: f.cost ?? 0,
            })),
        }));
      },
      create: (name) =>
        Number(q.addProject.run(String(name).trim() || "Project", now()).lastInsertRowid),
      rename: (id, name) => q.renameProject.run(String(name).trim() || "Project", id),
      setActive: (id, active) => q.activeProject.run(active ? 1 : 0, id),
      remove: (id) =>
        db.transaction(
          () => (
            db
              .prepare("SELECT id FROM copilot_project_files WHERE project_id = ?")
              .all(id)
              .forEach((f) => rag.removeFile(f.id, id)),
            q.removeProjectFiles.run(id),
            q.removeProjectRules.run(id),
            removeCodeReposByProject(id),
            q.removeProject.run(id)
          )
        )(),
      addFile: (projectId, filePath, name) =>
        Number(q.addFile.run(projectId, filePath, name, now()).lastInsertRowid),
      removeFile(id) {
        const f = rag.file(id);
        if (f) rag.removeFile(id, f.project_id);
        q.removeFile.run(id);
      },
      activeFiles: () => q.activeFiles.all(),
      activeIds: () =>
        db
          .prepare("SELECT id FROM copilot_projects WHERE active = 1")
          .all()
          .map((r) => r.id),
      addFileRow(projectId, filePath, name) {
        const id = Number(q.addFile.run(projectId, filePath, name, now()).lastInsertRowid);
        return { id, project_id: projectId, path: filePath, name };
      },
    },
    codeRepos: {
      list(projectId) {
        if (projectId === undefined) return q.codeReposAll.all().map(mapCodeRepo);
        if (projectId === null) return q.codeReposGlobal.all().map(mapCodeRepo);
        const pid = Number(projectId);
        if (!Number.isFinite(pid)) return [];
        return q.codeReposByProject.all(pid).map(mapCodeRepo);
      },
      listAll: () => q.codeReposAll.all().map(mapCodeRepo),
      listForProjects(projectIds) {
        if (!Array.isArray(projectIds) || !projectIds.length) return [];
        const ids = [...new Set(projectIds.map(Number).filter(Number.isFinite))];
        if (!ids.length) return [];
        const seen = new Set();
        const out = [];
        for (const pid of ids) {
          for (const r of q.codeReposByProject.all(pid)) {
            const key = path.resolve(r.path);
            if (seen.has(key)) continue;
            seen.add(key);
            out.push(mapCodeRepo(r));
          }
        }
        return out;
      },
      upsert(repoPath, name, stats = null, projectId = null) {
        const cleanPath = String(repoPath || "").trim();
        const cleanName = String(name || "").trim() || "Repository";
        if (!cleanPath) return null;
        const pid = projectId == null ? null : Number(projectId);
        if (pid != null && !Number.isFinite(pid)) return null;
        const statsJson = stats ? JSON.stringify(stats) : null;
        const ts = now();
        if (pid == null) {
          q.upsertGlobalCodeRepo.run(cleanPath, cleanName, ts, statsJson);
          return this.list(null).find((r) => r.path === cleanPath) || null;
        }
        q.upsertProjectCodeRepo.run(pid, cleanPath, cleanName, ts, statsJson);
        return this.list(pid).find((r) => r.path === cleanPath) || null;
      },
      remove(id, projectId = undefined) {
        const rid = Number(id);
        if (!Number.isFinite(rid)) return { changes: 0 };
        if (projectId === undefined) return q.removeCodeRepo.run(rid);
        if (projectId === null) return q.removeGlobalCodeRepo.run(rid);
        const pid = Number(projectId);
        if (!Number.isFinite(pid)) return { changes: 0 };
        return q.removeProjectCodeRepo.run(rid, pid);
      },
      removeByProject: (projectId) => removeCodeReposByProject(projectId),
    },
    db,
    rag,
    close: () => db.close(),
  };
}

module.exports = { openStore };
