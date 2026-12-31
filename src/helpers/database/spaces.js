const { randomUUID } = require("crypto");
const debugLogger = require("../debugLogger");

module.exports = {
  deleteAccountData(accountId) {
    if (!this.db) throw new Error("Database not initialized");
    if (!accountId || accountId !== this.activeAccountId) {
      throw new Error("Account deletion must match the active account scope");
    }

    const deletedNoteIds = this.db
      .prepare(
        `SELECT notes.id
         FROM notes
         JOIN spaces ON spaces.id = notes.space_id
         WHERE notes.account_id = ? AND spaces.kind = 'private'
         ORDER BY notes.id`
      )
      .all(accountId)
      .map((row) => row.id);
    const deletedFolderIds = this.db
      .prepare(
        `SELECT folders.id
         FROM folders
         JOIN spaces ON spaces.id = folders.space_id
         WHERE folders.account_id = ? AND spaces.kind = 'private'
         ORDER BY folders.id`
      )
      .all(accountId)
      .map((row) => row.id);

    const notePlaceholders = deletedNoteIds.map(() => "?").join(", ");
    const folderPlaceholders = deletedFolderIds.map(() => "?").join(", ");
    const deleteRows = () => {
      const conversationConditions = [];
      const conversationParams = [];
      if (deletedNoteIds.length > 0) {
        conversationConditions.push(`note_id IN (${notePlaceholders})`);
        conversationParams.push(...deletedNoteIds);
      }
      if (deletedFolderIds.length > 0) {
        conversationConditions.push(`folder_id IN (${folderPlaceholders})`);
        conversationParams.push(...deletedFolderIds);
      }
      if (conversationConditions.length > 0) {
        const conversationIds = this.db
          .prepare(
            `SELECT id FROM agent_conversations WHERE ${conversationConditions.join(" OR ")}`
          )
          .all(...conversationParams)
          .map((row) => row.id);
        if (conversationIds.length > 0) {
          const conversationPlaceholders = conversationIds.map(() => "?").join(", ");
          this.db
            .prepare(
              `DELETE FROM agent_messages WHERE conversation_id IN (${conversationPlaceholders})`
            )
            .run(...conversationIds);
          this.db
            .prepare(`DELETE FROM agent_conversations WHERE id IN (${conversationPlaceholders})`)
            .run(...conversationIds);
        }
      }

      if (deletedNoteIds.length > 0) {
        this.db
          .prepare(`DELETE FROM speaker_mappings WHERE note_id IN (${notePlaceholders})`)
          .run(...deletedNoteIds);
        this.db
          .prepare(`DELETE FROM note_speaker_embeddings WHERE note_id IN (${notePlaceholders})`)
          .run(...deletedNoteIds);
        this.db
          .prepare(`DELETE FROM notes WHERE id IN (${notePlaceholders})`)
          .run(...deletedNoteIds);
      }
      if (deletedFolderIds.length > 0) {
        this.db
          .prepare(
            `DELETE FROM optimistic_folder_delete_rows WHERE folder_id IN (${folderPlaceholders})`
          )
          .run(...deletedFolderIds);
        this.db
          .prepare(`DELETE FROM folders WHERE id IN (${folderPlaceholders})`)
          .run(...deletedFolderIds);
      }
      this.db.prepare("DELETE FROM analytics_events WHERE account_id = ?").run(accountId);
      this.db.prepare("DELETE FROM analytics_clear_requests WHERE account_id = ?").run(accountId);
      this.db.prepare("DELETE FROM space_accounts WHERE account_id = ?").run(accountId);
    };

    if (typeof this.db.transaction === "function") {
      this.db.transaction(deleteRows)();
    } else {
      this.db.exec("BEGIN");
      try {
        deleteRows();
        this.db.exec("COMMIT");
      } catch (error) {
        this.db.exec("ROLLBACK");
        throw error;
      }
    }

    return { deletedNoteIds, deletedFolderIds };
  },

  getPrivateSpaceId() {
    try {
      if (!this.db) throw new Error("Database not initialized");
      return this.db.prepare("SELECT id FROM spaces WHERE kind = 'private'").get()?.id ?? null;
    } catch (error) {
      debugLogger.error("Error getting private space id", { error: error.message }, "spaces");
      throw error;
    }
  },

  // Parses the teams JSON mirror so renderer consumers only ever see an array.
  _spaceRow(row) {
    if (!row) return row;
    let teams = [];
    if (row.teams) {
      try {
        teams = JSON.parse(row.teams);
      } catch {
        teams = [];
      }
    }
    return { ...row, teams };
  },

  getSpaces() {
    try {
      if (!this.db) throw new Error("Database not initialized");
      return this.db
        .prepare(
          `SELECT * FROM spaces
           WHERE deleted_at IS NULL
             AND (kind = 'private' OR EXISTS (
               SELECT 1 FROM space_accounts
               WHERE space_accounts.space_id = spaces.id
                 AND space_accounts.account_id = ?
             ))
           ORDER BY CASE WHEN kind = 'private' THEN 0 ELSE 1 END, sort_order ASC, name ASC`
        )
        .all(this.activeAccountId)
        .map((row) => this._spaceRow(row));
    } catch (error) {
      debugLogger.error("Error getting spaces", { error: error.message }, "spaces");
      throw error;
    }
  },

  getSpace(id) {
    try {
      if (!this.db) throw new Error("Database not initialized");
      const row = this.db
        .prepare(
          `SELECT * FROM spaces
           WHERE id = ? AND deleted_at IS NULL
             AND (kind = 'private' OR EXISTS (
               SELECT 1 FROM space_accounts
               WHERE space_accounts.space_id = spaces.id
                 AND space_accounts.account_id = ?
             ))`
        )
        .get(id, this.activeAccountId);
      return row ? this._spaceRow(row) : null;
    } catch (error) {
      debugLogger.error("Error getting space", { error: error.message }, "spaces");
      throw error;
    }
  },

  updateSpace(id, { name, emoji } = {}) {
    try {
      if (!this.db) throw new Error("Database not initialized");
      const space = this.getSpace(id);
      if (!space) return { success: false, error: "Space not found" };
      const fields = [];
      const values = [];
      if (name !== undefined) {
        if (space.kind === "private") {
          return { success: false, error: "Cannot rename the private space" };
        }
        const trimmed = (name || "").trim();
        if (!trimmed) return { success: false, error: "Space name is required" };
        fields.push("name = ?");
        values.push(trimmed);
      }
      if (emoji !== undefined) {
        fields.push("emoji = ?");
        values.push(emoji);
      }
      if (fields.length === 0) return { success: false };
      fields.push("sync_status = 'pending'", "updated_at = datetime('now')");
      values.push(id);
      this.db.prepare(`UPDATE spaces SET ${fields.join(", ")} WHERE id = ?`).run(...values);
      const updated = this._spaceRow(this.db.prepare("SELECT * FROM spaces WHERE id = ?").get(id));
      return { success: true, space: updated };
    } catch (error) {
      debugLogger.error("Error updating space", { error: error.message }, "spaces");
      throw error;
    }
  },

  setSpaceSyncStatus(id, status) {
    try {
      if (!this.db) throw new Error("Database not initialized");
      if (!this.getSpace(id)) return { success: false, space: null };
      const result = this.db
        .prepare("UPDATE spaces SET sync_status = ? WHERE id = ? AND deleted_at IS NULL")
        .run(status, id);
      const success = result.changes > 0;
      return { success, space: success ? this.getSpace(id) : null };
    } catch (error) {
      debugLogger.error("Error setting space sync status", { error: error.message }, "spaces");
      throw error;
    }
  },

  getSpaceByCloudSpaceId(cloudSpaceId) {
    try {
      if (!this.db) throw new Error("Database not initialized");
      const row = this.db
        .prepare("SELECT * FROM spaces WHERE cloud_space_id = ?")
        .get(cloudSpaceId);
      return row ? this._spaceRow(row) : null;
    } catch (error) {
      debugLogger.error(
        "Error getting space by cloud space id",
        { error: error.message },
        "spaces"
      );
      throw error;
    }
  },

  upsertSpaceFromCloud(space) {
    try {
      if (!this.db) throw new Error("Database not initialized");
      if (!this.activeAccountId) {
        throw new Error("Cannot cache a cloud space without an active account scope");
      }
      const updatedAt = space.updated_at || space.created_at || new Date().toISOString();
      const teams = Array.isArray(space.teams) ? space.teams : [];
      const teamsJson = JSON.stringify(teams);
      let existing = this.db.prepare("SELECT * FROM spaces WHERE cloud_space_id = ?").get(space.id);
      if (!existing && teams.length === 1) {
        // Adopt a pre-spaces row: the server backfilled one space per legacy
        // team, so a single-team space claims the local row that mirrored that
        // team. Keeps local ids alive for chats and tree state.
        existing = this.db
          .prepare("SELECT * FROM spaces WHERE cloud_space_id IS NULL AND cloud_team_id = ?")
          .get(teams[0].id);
      }
      if (existing) {
        this.db
          .prepare(
            `UPDATE spaces SET cloud_space_id = ?, workspace_id = ?, name = ?, emoji = ?, my_role = ?,
               my_direct_role = ?, member_count = ?, teams = ?, deleted_at = NULL, updated_at = ?
             WHERE id = ?`
          )
          .run(
            space.id,
            space.workspace_id ?? null,
            space.name,
            space.emoji ?? null,
            space.my_role ?? null,
            space.my_direct_role ?? null,
            space.member_count ?? null,
            teamsJson,
            updatedAt,
            existing.id
          );
        this.db
          .prepare("INSERT OR IGNORE INTO space_accounts (space_id, account_id) VALUES (?, ?)")
          .run(existing.id, this.activeAccountId);
        return this._spaceRow(
          this.db.prepare("SELECT * FROM spaces WHERE id = ?").get(existing.id)
        );
      }
      const maxOrder = this.db.prepare("SELECT MAX(sort_order) as max_order FROM spaces").get();
      // New spaces insert as 'pending' (skeletons until the content backfill
      // completes); updates never touch sync_status, so an interrupted
      // backfill's 'pending' survives the next mirror pass and re-runs.
      const result = this.db
        .prepare(
          `INSERT INTO spaces (client_space_id, cloud_space_id, workspace_id, kind, name, emoji,
             sort_order, my_role, my_direct_role, member_count, teams, sync_status, created_at,
             updated_at)
           VALUES (?, ?, ?, 'team', ?, ?, ?, ?, ?, ?, ?, 'pending', ?, ?)`
        )
        .run(
          randomUUID(),
          space.id,
          space.workspace_id ?? null,
          space.name,
          space.emoji ?? null,
          (maxOrder?.max_order ?? 0) + 1,
          space.my_role ?? null,
          space.my_direct_role ?? null,
          space.member_count ?? null,
          teamsJson,
          space.created_at || updatedAt,
          updatedAt
        );
      this.db
        .prepare("INSERT OR IGNORE INTO space_accounts (space_id, account_id) VALUES (?, ?)")
        .run(result.lastInsertRowid, this.activeAccountId);
      return this._spaceRow(
        this.db.prepare("SELECT * FROM spaces WHERE id = ?").get(result.lastInsertRowid)
      );
    } catch (error) {
      debugLogger.error("Error upserting space from cloud", { error: error.message }, "spaces");
      throw error;
    }
  },

  purgeSpace(localSpaceId, options = {}) {
    try {
      if (!this.db) throw new Error("Database not initialized");
      const mode = options?.mode ?? "preserve-dirty";
      if (mode !== "preserve-dirty" && mode !== "destructive") {
        return { success: false, error: "Invalid purge mode" };
      }
      const destructive = mode === "destructive";
      const space = this.getSpace(localSpaceId);
      if (!space) return { success: false, error: "Space not found" };
      if (space.kind === "private") {
        return { success: false, error: "Cannot purge the private space" };
      }
      if (this._releaseActiveSpaceMembershipIfShared(localSpaceId)) {
        return {
          success: true,
          noteIds: [],
          folderNames: [],
          spaceId: localSpaceId,
          relocatedNotes: [],
          relocatedCount: 0,
          relocatedTitles: [],
          preservedForOtherAccounts: true,
        };
      }
      if (!destructive) {
        // Space revocation supersedes any unresolved folder delete. Recover
        // the held rows first so dirty/local-only children are classified by
        // their real pre-delete state and can still relocate to Personal.
        const heldFolderIds = this.db
          .prepare(
            `SELECT DISTINCT r.folder_id
             FROM optimistic_folder_delete_rows r
             JOIN folders f ON f.id = r.folder_id
             WHERE r.entity_type = 'folder' AND f.space_id = ?`
          )
          .all(localSpaceId)
          .map((row) => row.folder_id);
        for (const folderId of heldFolderIds) {
          const rollback = this.restoreFolderAfterDeniedDelete(folderId);
          if (!rollback.success) return rollback;
        }
      }
      const privateSpaceId = this.getPrivateSpaceId();
      const { noteIds, folderNames, relocatedNotes } = this.db.transaction(() => {
        // Dirty or never-synced notes are the only surviving content (plan
        // §7.2, matching relocateRevokedFolder): they move to the private
        // space root with forked identities — the server row (if any) stays
        // the team's, so the next push re-creates them as personal notes.
        let relocated = [];
        if (!destructive && privateSpaceId != null) {
          const preservedIds = this.db
            .prepare(
              "SELECT id FROM notes WHERE space_id = ? AND deleted_at IS NULL AND (sync_status != 'synced' OR cloud_id IS NULL)"
            )
            .all(localSpaceId)
            .map((row) => row.id);
          if (preservedIds.length > 0) {
            const relocateNote = this.db.prepare(
              "UPDATE notes SET space_id = ?, folder_id = NULL, client_note_id = ?, cloud_id = NULL, cloud_updated_at = NULL, cloud_revision = NULL, cloud_create_rejected = 0, cloud_create_pending = NULL, owner_user_id = NULL, updated_by_user_id = NULL, sync_status = 'pending', left_team = 0, is_shared = 0, share_token = NULL, updated_at = datetime('now') WHERE id = ?"
            );
            const detachNoteConversation = this.db.prepare(
              "UPDATE agent_conversations SET space_id = NULL, folder_id = NULL WHERE note_id = ?"
            );
            for (const noteId of preservedIds) {
              relocateNote.run(privateSpaceId, randomUUID(), noteId);
              // A note chat follows the dirty note fork into Personal. Clear
              // any redundant team-container scope so the container cleanup
              // below cannot retire a conversation whose note survived.
              detachNoteConversation.run(noteId);
            }
            const getNote = this.db.prepare("SELECT * FROM notes WHERE id = ?");
            relocated = preservedIds.map((id) => getNote.get(id));
          }
        }
        const ids = this.db
          .prepare("SELECT id FROM notes WHERE space_id = ?")
          .all(localSpaceId)
          .map((row) => row.id);
        const names = this.db
          .prepare("SELECT name FROM folders WHERE space_id = ?")
          .all(localSpaceId)
          .map((row) => row.name);
        // Note chats normally carry only note_id, so container cleanup alone
        // cannot see them. Retire them while the doomed note rows still
        // identify the space; relocated dirty-note chats were moved above.
        if (destructive) {
          // Account-boundary cleanup must leave neither visible chats nor
          // cloud-delete tombstones. Match note-only chats and both kinds of
          // container scope before deleting their parent rows.
          this._hardDeleteConversationsWhere(
            `note_id IN (SELECT id FROM notes WHERE space_id = ?)
             OR space_id = ?
             OR folder_id IN (SELECT id FROM folders WHERE space_id = ?)`,
            [localSpaceId, localSpaceId, localSpaceId]
          );
          this.db
            .prepare(
              `DELETE FROM optimistic_folder_delete_rows
               WHERE folder_id IN (SELECT id FROM folders WHERE space_id = ?)`
            )
            .run(localSpaceId);
        } else {
          this._retireConversationsWhere(
            "note_id IN (SELECT id FROM notes WHERE space_id = ?)",
            [localSpaceId],
            { scrubSyncedMessages: true }
          );
        }
        this._deleteSpeakerRowsForNotes("SELECT id FROM notes WHERE space_id = ?", localSpaceId);
        this.db.prepare("DELETE FROM notes WHERE space_id = ?").run(localSpaceId);
        // Deleted-note tombstones in other spaces can still reference folders
        // in this space (folder moved across spaces after the delete); clear
        // the refs or the folder delete below aborts on the FK.
        this.db
          .prepare(
            "UPDATE notes SET folder_id = NULL WHERE space_id != ? AND folder_id IN (SELECT id FROM folders WHERE space_id = ?)"
          )
          .run(localSpaceId, localSpaceId);
        if (!destructive) {
          this._retireConversationsWhere(
            "space_id = ? OR folder_id IN (SELECT id FROM folders WHERE space_id = ?)",
            [localSpaceId, localSpaceId],
            { scrubSyncedMessages: true }
          );
        }
        this.db.prepare("DELETE FROM folders WHERE space_id = ?").run(localSpaceId);
        this.db.prepare("DELETE FROM spaces WHERE id = ?").run(localSpaceId);
        return { noteIds: ids, folderNames: names, relocatedNotes: relocated };
      })();
      return {
        success: true,
        noteIds,
        folderNames,
        spaceId: localSpaceId,
        relocatedNotes,
        relocatedCount: relocatedNotes.length,
        relocatedTitles: relocatedNotes.slice(0, 3).map((note) => note.title),
      };
    } catch (error) {
      debugLogger.error("Error purging space", { error: error.message }, "spaces");
      throw error;
    }
  },
};
