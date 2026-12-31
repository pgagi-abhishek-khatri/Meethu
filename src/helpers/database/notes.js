const {
  NOTE_TEXT_FIELDS,
  SUMMARY_CLEARED_METADATA,
  SUMMARY_METADATA,
} = require("../noteFieldSync");
const { randomUUID } = require("crypto");
const noteUndo = require("../noteUndo");
const debugLogger = require("../debugLogger");
const { buildNoteSearchQuery } = require("../noteSearch");
const { typedTextOperation } = require("./shared");

module.exports = {
  saveNote(
    title,
    content,
    noteType = "personal",
    sourceFile = null,
    audioDuration = null,
    folderId = null,
    spaceId = null,
    transcript = null
  ) {
    try {
      if (!this.db) {
        throw new Error("Database not initialized");
      }
      if (folderId) {
        // D2: a note's space always follows its folder's space.
        const folder = this._getFolderInAccountScope(folderId);
        if (!folder) throw new Error("Folder not found in the active account scope");
        spaceId = folder.space_id;
      } else {
        if (spaceId == null) spaceId = this.getPrivateSpaceId();
        if (!this.getSpace(spaceId)) throw new Error("Space not found in the active account scope");
        const defaultFolderName = noteType === "meeting" ? "Meetings" : "Personal";
        const folderScope = this._accountScopeCondition("folders");
        const defaultFolder = this.db
          .prepare(
            `SELECT id FROM folders
             WHERE name = ? AND is_default = 1 AND space_id = ? AND ${folderScope.sql}`
          )
          .get(defaultFolderName, spaceId, ...folderScope.params);
        folderId = defaultFolder?.id || null;
      }
      const clientNoteId = randomUUID();
      const accountId = this._accountIdForSpace(spaceId);
      const stmt = this.db.prepare(
        "INSERT INTO notes (title, content, content_sync_operation, note_type, source_file, audio_duration_seconds, folder_id, space_id, client_note_id, account_id, transcript) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)"
      );
      const result = stmt.run(
        title,
        content,
        typedTextOperation(content),
        noteType,
        sourceFile,
        audioDuration,
        folderId,
        spaceId,
        clientNoteId,
        accountId,
        transcript
      );

      const fetchStmt = this.db.prepare("SELECT * FROM notes WHERE id = ?");
      const note = fetchStmt.get(result.lastInsertRowid);

      return { success: true, note };
    } catch (error) {
      debugLogger.error("Error saving note", { error: error.message }, "notes");
      throw error;
    }
  },

  /**
   * Bulk-insert externally imported notes (e.g. a Granola CSV export).
   * Unlike saveNote, rows carry their own client_note_id and original
   * created_at/updated_at; the UNIQUE client_note_id index makes re-imports
   * idempotent (duplicates are skipped, never overwritten).
   */
  importNotes(rows, { noteType = "meeting", folderName = "Imported" } = {}) {
    try {
      if (!this.db) throw new Error("Database not initialized");
      const spaceId = this.getPrivateSpaceId();
      const accountId = this._accountIdForSpace(spaceId);

      let folderId = null;
      try {
        const folderScope = this._accountScopeCondition("folders");
        const existing = this.db
          .prepare(
            `SELECT id FROM folders
             WHERE name = ? AND space_id = ? AND deleted_at IS NULL AND ${folderScope.sql}`
          )
          .get(folderName, spaceId, ...folderScope.params);
        folderId = existing?.id ?? this.createFolder(folderName, spaceId)?.folder?.id ?? null;
      } catch (folderError) {
        debugLogger.error(
          "Import folder resolution failed; importing without a folder",
          { error: folderError.message },
          "notes"
        );
      }

      const insert = this.db.prepare(`
        INSERT INTO notes (client_note_id, title, content, content_sync_operation, note_type, source_file,
          folder_id, space_id, account_id, transcript, participants, sync_status, created_at, updated_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'pending',
          COALESCE(?, datetime('now')), COALESCE(?, datetime('now')))
        ON CONFLICT(client_note_id) DO NOTHING
      `);

      let imported = 0;
      let skipped = 0;
      const noteIds = [];
      const errors = [];
      this.db.transaction(() => {
        for (const row of rows) {
          try {
            const result = insert.run(
              row.clientNoteId,
              row.title,
              row.content,
              typedTextOperation(row.content),
              noteType,
              row.sourceFile,
              folderId,
              spaceId,
              accountId,
              row.transcript,
              row.participants,
              row.createdAt,
              row.createdAt
            );
            if (result.changes === 1) {
              imported++;
              noteIds.push(Number(result.lastInsertRowid));
            } else {
              skipped++;
            }
          } catch (rowError) {
            errors.push({ clientNoteId: row.clientNoteId, error: rowError.message });
          }
        }
      })();

      return { success: true, imported, skipped, folderId, noteIds, errors };
    } catch (error) {
      debugLogger.error("Error importing notes", { error: error.message }, "notes");
      throw error;
    }
  },

  getNote(id) {
    try {
      if (!this.db) {
        throw new Error("Database not initialized");
      }
      const accountScope = this._accountScopeCondition("notes");
      const stmt = this.db.prepare(`SELECT * FROM notes WHERE id = ? AND ${accountScope.sql}`);
      return stmt.get(id, ...accountScope.params) || null;
    } catch (error) {
      debugLogger.error("Error getting note", { error: error.message }, "notes");
      throw error;
    }
  },

  getNotes(noteType = null, limit = 100, folderId = null, spaceId = null) {
    try {
      if (!this.db) {
        throw new Error("Database not initialized");
      }
      const conditions = ["deleted_at IS NULL"];
      const params = [];
      const accountScope = this._accountScopeCondition("notes");
      conditions.push(accountScope.sql);
      params.push(...accountScope.params);
      if (noteType) {
        conditions.push("note_type = ?");
        params.push(noteType);
      }
      if (folderId != null) {
        conditions.push("folder_id = ?");
        params.push(folderId);
      } else if (spaceId != null) {
        // spaceId without folderId lists a space's root: folderless notes only.
        conditions.push("folder_id IS NULL");
      }
      if (spaceId != null) {
        conditions.push("space_id = ?");
        params.push(spaceId);
      }
      const where = `WHERE ${conditions.join(" AND ")}`;
      const stmt = this.db.prepare(`SELECT * FROM notes ${where} ORDER BY updated_at DESC LIMIT ?`);
      params.push(limit);
      return stmt.all(...params);
    } catch (error) {
      debugLogger.error("Error getting notes", { error: error.message }, "notes");
      throw error;
    }
  },

  // What a list of notes shows: every column but the transcript, which is most of a long meeting's size.
  _noteListColumns() {
    this.noteListColumns ??= this.db
      .pragma("table_info(notes)")
      .map((c) => c.name)
      .filter((name) => name !== "transcript")
      .join(", ");
    return this.noteListColumns;
  },

  // Unlike getNotes(null, limit, null, spaceId) — which is root-only — this
  // lists every note in the space, foldered or not (space overview list), without transcripts.
  getNotesForSpace(spaceId, limit = 50) {
    try {
      if (!this.db) throw new Error("Database not initialized");
      const accountScope = this._accountScopeCondition("notes");
      return this.db
        .prepare(
          `SELECT ${this._noteListColumns()} FROM notes
           WHERE space_id = ? AND deleted_at IS NULL AND ${accountScope.sql}
           ORDER BY updated_at DESC LIMIT ?`
        )
        .all(spaceId, ...accountScope.params, limit);
    } catch (error) {
      debugLogger.error("Error getting notes for space", { error: error.message }, "notes");
      throw error;
    }
  },

  getNoteIdsInFolder(folderId) {
    return this.getNoteIdsInScope(null, folderId);
  },

  // Authoritative scope membership for semantic-search candidates. Qdrant
  // payload writes are asynchronous/best-effort, so its filters are only an
  // optimization and must not decide which space or folder a hit belongs to.
  getNoteIdsInScope(spaceId = null, folderId = null, candidateIds = null) {
    try {
      if (!this.db) throw new Error("Database not initialized");
      if (candidateIds && candidateIds.length === 0) return [];
      const conditions = ["deleted_at IS NULL"];
      const params = [];
      const accountScope = this._accountScopeCondition("notes");
      conditions.push(accountScope.sql);
      params.push(...accountScope.params);
      if (candidateIds) {
        conditions.push(`id IN (${candidateIds.map(() => "?").join(", ")})`);
        params.push(...candidateIds);
      }
      if (spaceId != null) {
        conditions.push("space_id = ?");
        params.push(spaceId);
      }
      if (folderId != null) {
        conditions.push("folder_id = ?");
        params.push(folderId);
      }
      return this.db
        .prepare(`SELECT id FROM notes WHERE ${conditions.join(" AND ")}`)
        .all(...params)
        .map((row) => row.id);
    } catch (error) {
      debugLogger.error("Error getting scoped note ids", { error: error.message }, "notes");
      throw error;
    }
  },

  getNoteUndos() {
    return this.noteUndoReady ? noteUndo.getNoteUndos(this) : [];
  },

  claimNoteUndo(token) {
    return this.noteUndoReady && noteUndo.claimNoteUndo(this, token);
  },

  undoNoteUpdate(token) {
    if (!this.noteUndoReady) return { success: false, error: "note_changed" };
    return noteUndo.undoNoteUpdate(this, token);
  },

  discardNoteUndo(id, token) {
    if (this.noteUndoReady) noteUndo.discardNoteUndo(this, id, token);
  },

  updateNote(id, updates, options) {
    if (options?.undoable && this.noteUndoReady) {
      return noteUndo.updateNoteWithUndo(this, id, updates, options.expected, options.turn);
    }
    try {
      if (!this.db) throw new Error("Database not initialized");
      const previous = this.getNote(id);
      if (!previous) return { success: false, error: "Note not found" };
      updates = { ...updates };
      // An unlink is stored as "" so it syncs: the cloud keeps a NULL as "unchanged".
      if (updates.calendar_event_id === null && previous.calendar_event_id != null) {
        updates.calendar_event_id = "";
      }
      const clears = updates.clear_fields ?? [];
      if (!Array.isArray(clears) || clears.some((field) => !NOTE_TEXT_FIELDS.includes(field))) {
        return { success: false, error: "Invalid note clear fields" };
      }
      for (const field of NOTE_TEXT_FIELDS) {
        delete updates[`${field}_sync_operation`];
        delete updates[`${field}_edit_generation`];
        if (clears.includes(field)) {
          if (
            updates[field] != null &&
            (typeof updates[field] !== "string" || updates[field].trim())
          ) {
            return { success: false, error: "A clear cannot include nonempty text" };
          }
          updates[field] = field === "content" ? "" : null;
          updates[`${field}_sync_operation`] = "clear";
          if (field === "enhanced_content") {
            for (const key of SUMMARY_CLEARED_METADATA) updates[key] = null;
          }
        } else if (
          typeof updates[field] === "string" &&
          updates[field].trim() &&
          updates[field] !== previous[field]
        ) {
          updates[`${field}_sync_operation`] = "set";
        } else if (updates[field] !== undefined && !updates[field]?.trim()) {
          // Preserve the existing local save contract, but never turn an
          // untrusted blank into a sync operation.
          updates[`${field}_sync_operation`] =
            !previous[field]?.trim() && previous[`${field}_sync_operation`] === "clear"
              ? "clear"
              : null;
        }
      }
      if (
        !clears.includes("enhanced_content") &&
        (updates.enhanced_content === undefined || updates.enhanced_content?.trim()) &&
        (updates.enhanced_content ?? previous.enhanced_content)?.trim() &&
        SUMMARY_METADATA.some((key) => updates[key] !== undefined && updates[key] !== previous[key])
      ) {
        updates.enhanced_content_sync_operation = "set";
      }
      delete updates.clear_fields;
      delete updates.account_id;
      delete updates.cloud_revision;
      delete updates.cloud_create_rejected;
      delete updates.cloud_create_pending;
      if (
        updates.cloud_id === null ||
        (updates.client_note_id && updates.client_note_id !== previous.client_note_id)
      ) {
        updates.cloud_revision = null;
        updates.cloud_create_rejected = 0;
        updates.cloud_create_pending = null;
      }
      if (updates.folder_id != null) {
        // D2: a note's space always follows its folder's space.
        const folder = this._getFolderInAccountScope(updates.folder_id);
        if (folder) updates = { ...updates, space_id: folder.space_id };
        else return { success: false, error: "Folder not found" };
      }
      if (updates.space_id !== undefined) {
        if (!this.getSpace(updates.space_id)) {
          return { success: false, error: "Space not found" };
        }
        updates.account_id = this._accountIdForSpace(updates.space_id);
        // D6: a cloud-backed note leaving a team must keep pushing until the
        // scope retraction lands, even when cloud backup is off (left_team
        // keeps it in the team-only pending queue). Identity forks null the
        // cloud_id — nothing to retract, so they never set the flag.
        const current = this.db
          .prepare(
            "SELECT n.space_id, n.cloud_id, s.kind AS space_kind FROM notes n LEFT JOIN spaces s ON s.id = n.space_id WHERE n.id = ?"
          )
          .get(id);
        if (current && current.space_id !== updates.space_id) {
          const newKind = this.db
            .prepare("SELECT kind FROM spaces WHERE id = ?")
            .get(updates.space_id)?.kind;
          const keepsCloudId =
            updates.cloud_id === undefined ? current.cloud_id != null : updates.cloud_id != null;
          if (current.space_kind === "team" && newKind === "private" && keepsCloudId) {
            updates = { ...updates, left_team: 1 };
          } else if (newKind === "team") {
            updates = { ...updates, left_team: 0 };
          }
        }
      }
      const allowedFields = [
        "content_sync_operation",
        "enhanced_content_sync_operation",
        "cloud_revision",
        "cloud_create_rejected",
        "cloud_create_pending",
        "title",
        "content",
        "enhanced_content",
        "enhancement_prompt",
        "enhancement_template_id",
        "enhanced_at_content_hash",
        "folder_id",
        "space_id",
        "transcript",
        "calendar_event_id",
        "participants",
        "diarization_enabled",
        "expected_speaker_count",
        "sync_status",
        "deleted_at",
        "client_note_id",
        "cloud_id",
        "cloud_updated_at",
        "owner_user_id",
        "updated_by_user_id",
        "left_team",
        "account_id",
      ];
      const fields = [];
      const values = [];
      for (const [key, value] of Object.entries(updates)) {
        if (allowedFields.includes(key) && value !== undefined) {
          fields.push(`${key} = ?`);
          values.push(value);
        }
      }
      if (fields.length === 0) return { success: false };
      // Undo can return to the submitted text within the same SQLite second.
      // Keep that newer intent distinct from the in-flight request snapshot.
      for (const field of NOTE_TEXT_FIELDS) {
        const keys = [
          field,
          `${field}_sync_operation`,
          ...(field === "enhanced_content" ? SUMMARY_METADATA : []),
        ];
        if (
          clears.includes(field) ||
          keys.some((key) => updates[key] !== undefined && updates[key] !== previous[key])
        ) {
          fields.push(`${field}_edit_generation = ${field}_edit_generation + 1`);
        }
      }
      // Re-queue for cloud sync on any local edit, so post-sync field changes aren't
      // left local-only and overwritten by a later pull.
      if (!("sync_status" in updates)) {
        fields.push("sync_status = 'pending'");
      }
      fields.push("updated_at = CURRENT_TIMESTAMP");
      values.push(id);
      const accountScope = this._accountScopeCondition("notes");
      const stmt = this.db.prepare(
        `UPDATE notes SET ${fields.join(", ")} WHERE id = ? AND ${accountScope.sql}`
      );
      const result = stmt.run(...values, ...accountScope.params);
      if (result.changes === 0) return { success: false, error: "Note not found" };
      const fetchStmt = this.db.prepare("SELECT * FROM notes WHERE id = ?");
      const note = fetchStmt.get(id);
      return { success: true, note };
    } catch (error) {
      debugLogger.error("Error updating note", { error: error.message }, "notes");
      throw error;
    }
  },

  deleteNote(id) {
    try {
      if (!this.db) {
        throw new Error("Database not initialized");
      }
      const accountScope = this._accountScopeCondition("notes");
      const stmt = this.db.prepare(
        `UPDATE notes
         SET deleted_at = datetime('now'), sync_status = 'pending', updated_at = datetime('now')
         WHERE id = ? AND deleted_at IS NULL AND ${accountScope.sql}`
      );
      const result = stmt.run(id, ...accountScope.params);
      // A note no server has a copy of keeps only its tombstone: the words go now.
      if (result.changes > 0) {
        this.db
          .prepare(
            `UPDATE notes SET title = '', content = '', enhanced_content = NULL, transcript = NULL,
               participants = NULL
             WHERE id = ? AND cloud_id IS NULL`
          )
          .run(id);
      }
      return { success: result.changes > 0, id };
    } catch (error) {
      debugLogger.error("Error deleting note", { error: error.message }, "notes");
      throw error;
    }
  },

  searchNotes(query, limit = 50, spaceId = null, folderId = null) {
    try {
      if (!this.db) throw new Error("Database not initialized");
      const ftsQuery = buildNoteSearchQuery(query);
      if (!ftsQuery) return [];
      const accountScope = this._accountScopeCondition("n");
      const params = [ftsQuery, ...accountScope.params];
      let scopeFilter = "";
      if (spaceId != null) {
        scopeFilter += " AND n.space_id = ?";
        params.push(spaceId);
      }
      if (folderId != null) {
        scopeFilter += " AND n.folder_id = ?";
        params.push(folderId);
      }
      params.push(limit);
      return this.db
        .prepare(
          `
        SELECT n.*
        FROM notes n
        JOIN notes_fts ON notes_fts.rowid = n.id
        WHERE notes_fts MATCH ? AND n.deleted_at IS NULL AND ${accountScope.sql}${scopeFilter}
        ORDER BY notes_fts.rank
        LIMIT ?
      `
        )
        .all(...params);
    } catch (error) {
      debugLogger.error("Error searching notes", { error: error.message }, "database");
      throw error;
    }
  },

  // Join & transcribe resumes this note. Google gives every invitee's copy of an
  // event the same id, so a teammate's synced note for the meeting must never
  // match, or both apps record into one note. Ownership follows ownsNote() in
  // spacePermissions.ts, plus Personal rows synced before owners were recorded.
  getOwnNoteByCalendarEventId(eventId, { throwOnError = false } = {}) {
    // An unlinked note stores "", which must never match.
    if (!eventId) return null;
    try {
      if (!this.db) throw new Error("Database not initialized");
      const accountScope = this._accountScopeCondition("notes");
      return (
        this.db
          .prepare(
            `SELECT notes.* FROM notes
             JOIN spaces ON spaces.id = notes.space_id
             WHERE notes.calendar_event_id = ? AND notes.deleted_at IS NULL
               AND ${accountScope.sql}
               AND (notes.cloud_id IS NULL OR notes.owner_user_id = ?
                 OR (notes.owner_user_id IS NULL AND spaces.kind = 'private'))
             ORDER BY datetime(notes.created_at) DESC, notes.id DESC
             LIMIT 1`
          )
          .get(eventId, ...accountScope.params, this.activeAccountId) || null
      );
    } catch (error) {
      debugLogger.error(
        "Error getting note by calendar event id",
        { error: error.message },
        "notes"
      );
      if (throwOnError) throw error;
      return null;
    }
  },

  createMeetingNoteForNotification({ title, folderId, spaceId, eventId, participants }) {
    return this.db.transaction(() => {
      const existing = eventId
        ? this.getOwnNoteByCalendarEventId(eventId, { throwOnError: true })
        : null;
      if (existing) return { created: false, note: existing };
      const { note } = this.saveNote(title, "", "meeting", null, null, folderId, spaceId);
      if (!note) throw new Error("Meeting note not saved");
      if (!eventId) return { created: true, note };
      const result = this.updateNote(note.id, {
        calendar_event_id: eventId,
        ...(participants ? { participants } : {}),
      });
      if (!result.success || !result.note) throw new Error("Meeting metadata not saved");
      return { created: true, note: result.note };
    })();
  },

  updateNoteCloudId(id, cloudId) {
    try {
      if (!this.db) throw new Error("Database not initialized");
      if (!this.getNote(id)) return null;
      this.db.prepare("UPDATE notes SET cloud_id = ? WHERE id = ?").run(cloudId, id);
      return this.db.prepare("SELECT * FROM notes WHERE id = ?").get(id);
    } catch (error) {
      debugLogger.error("Error updating note cloud_id", { error: error.message }, "database");
      throw error;
    }
  },

  // Share bookkeeping, not a content edit — must not bump updated_at (which
  // would reorder note lists and churn sync last-write-wins comparisons).
  updateNoteShareState(id, { is_shared, share_token }) {
    try {
      if (!this.db) throw new Error("Database not initialized");
      if (!this.getNote(id)) return null;
      if (share_token !== undefined) {
        this.db
          .prepare("UPDATE notes SET is_shared = ?, share_token = ? WHERE id = ?")
          .run(is_shared, share_token, id);
      } else {
        this.db.prepare("UPDATE notes SET is_shared = ? WHERE id = ?").run(is_shared, id);
      }
      return this.db.prepare("SELECT * FROM notes WHERE id = ?").get(id);
    } catch (error) {
      debugLogger.error("Error updating note share state", { error: error.message }, "database");
      throw error;
    }
  },
};
