const { randomUUID } = require("crypto");
const debugLogger = require("../debugLogger");
const { rowMatchesSnapshot } = require("./shared");

// Must mirror FolderPushSnapshot in src/types/electron.ts.
const FOLDER_ACK_FIELDS = [
  "client_folder_id",
  "name",
  "is_default",
  "sort_order",
  "space_id",
  "created_at",
  "updated_at",
  "sync_status",
  "deleted_at",
  "left_team",
];

// An optimistically deleted folder still holds its server-side name until the
// DELETE is confirmed, so it must keep blocking reuse of that name.
const FOLDER_NAME_TAKEN_FILTER = `(deleted_at IS NULL OR EXISTS (
  SELECT 1 FROM optimistic_folder_delete_rows r
  WHERE r.folder_id = folders.id AND r.entity_type = 'folder'
))`;

module.exports = {
  getFolders(spaceId = null) {
    try {
      if (!this.db) throw new Error("Database not initialized");
      const conditions = ["deleted_at IS NULL"];
      const params = [];
      const accountScope = this._accountScopeCondition("folders");
      conditions.push(accountScope.sql);
      params.push(...accountScope.params);
      if (spaceId != null) {
        conditions.push("space_id = ?");
        params.push(spaceId);
      }
      return this.db
        .prepare(
          `SELECT * FROM folders WHERE ${conditions.join(" AND ")} ORDER BY sort_order ASC, created_at ASC`
        )
        .all(...params);
    } catch (error) {
      debugLogger.error("Error getting folders", { error: error.message }, "notes");
      throw error;
    }
  },

  createFolder(name, spaceId = null) {
    try {
      if (!this.db) throw new Error("Database not initialized");
      const trimmed = (name || "").trim();
      if (!trimmed) return { success: false, error: "Folder name is required" };
      if (spaceId == null) spaceId = this.getPrivateSpaceId();
      if (!this.getSpace(spaceId)) {
        return { success: false, error: "Space not found" };
      }
      const accountScope = this._accountScopeCondition("folders");
      const existing = this.db
        .prepare(
          `SELECT id FROM folders
           WHERE name = ? AND space_id = ? AND ${FOLDER_NAME_TAKEN_FILTER}
             AND ${accountScope.sql}`
        )
        .get(trimmed, spaceId, ...accountScope.params);
      if (existing) return { success: false, error: "A folder with that name already exists" };
      const maxOrder = this.db
        .prepare("SELECT MAX(sort_order) as max_order FROM folders WHERE space_id = ?")
        .get(spaceId);
      const sortOrder = (maxOrder?.max_order ?? 0) + 1;
      const clientFolderId = randomUUID();
      const accountId = this._accountIdForSpace(spaceId);
      const result = this.db
        .prepare(
          "INSERT INTO folders (name, sort_order, space_id, client_folder_id, account_id) VALUES (?, ?, ?, ?, ?)"
        )
        .run(trimmed, sortOrder, spaceId, clientFolderId, accountId);
      const folder = this.db
        .prepare("SELECT * FROM folders WHERE id = ?")
        .get(result.lastInsertRowid);
      return { success: true, folder };
    } catch (error) {
      debugLogger.error("Error creating folder", { error: error.message }, "notes");
      throw error;
    }
  },

  deleteFolder(id) {
    try {
      if (!this.db) throw new Error("Database not initialized");
      const folder = this._getFolderInAccountScope(id);
      if (folder?.deleted_at) return { success: false, error: "Folder not found" };
      if (!folder) return { success: false, error: "Folder not found" };
      if (folder.is_default) return { success: false, error: "Cannot delete default folders" };
      const allChildNotes = "SELECT id FROM notes WHERE folder_id = ?";
      const childNotes = `${allChildNotes} AND deleted_at IS NULL`;
      const accountScope = this._accountScopeCondition("notes");
      const noteIds = this.db
        .prepare(`${childNotes} AND ${accountScope.sql}`)
        .all(id, ...accountScope.params)
        .map((row) => row.id);
      let relocatedNotes = [];
      this.db.transaction(() => {
        relocatedNotes = this._releaseOutOfScopeChildNotes(id);
        if (!folder.cloud_id) {
          // There is no server operation to deny. Local-only folders can
          // finalize immediately, including their local-only child content.
          this._retireConversationsWhere(`note_id IN (${allChildNotes})`, [id], {
            scrubSyncedMessages: true,
          });
          this._deleteSpeakerRowsForNotes(allChildNotes, id);
          this.db.prepare("DELETE FROM notes WHERE folder_id = ?").run(id);
          this._retireConversationsWhere("folder_id = ?", [id], {
            scrubSyncedMessages: true,
          });
          this.db.prepare("DELETE FROM folders WHERE id = ?").run(id);
          return;
        }

        const journal = this.db.prepare(
          `INSERT OR IGNORE INTO optimistic_folder_delete_rows
             (folder_id, entity_type, entity_id, original_sync_status,
              original_deleted_at, original_updated_at)
           VALUES (?, ?, ?, ?, ?, ?)`
        );
        journal.run(
          id,
          "folder",
          id,
          folder.sync_status ?? "synced",
          folder.deleted_at ?? null,
          folder.updated_at ?? null
        );

        const activeNotes = this.db.prepare(
          "SELECT id, sync_status, deleted_at, updated_at FROM notes WHERE folder_id = ? AND deleted_at IS NULL"
        );
        for (const note of activeNotes.all(id)) {
          journal.run(
            id,
            "note",
            note.id,
            note.sync_status ?? "pending",
            note.deleted_at ?? null,
            note.updated_at ?? null
          );
        }

        // Only live conversations belong to this rollback. A tombstone that
        // predates the folder action is an independent user-requested delete
        // and must remain pending on both denial and confirmation.
        const activeConversations = this.db
          .prepare(
            `SELECT id, sync_status, deleted_at, updated_at
             FROM agent_conversations
             WHERE deleted_at IS NULL
               AND (folder_id = ? OR note_id IN (${childNotes}))`
          )
          .all(id, id);
        for (const conversation of activeConversations) {
          journal.run(
            id,
            "conversation",
            conversation.id,
            conversation.sync_status ?? "pending",
            conversation.deleted_at ?? null,
            conversation.updated_at ?? null
          );
        }

        // Keep every child row and message body in place while hiding them
        // from normal readers and all per-note/per-conversation sync queues.
        this.db
          .prepare(
            `UPDATE notes
             SET deleted_at = datetime('now'), sync_status = 'folder_delete_pending',
                 updated_at = datetime('now')
             WHERE id IN (
               SELECT entity_id FROM optimistic_folder_delete_rows
               WHERE folder_id = ? AND entity_type = 'note'
             )`
          )
          .run(id);
        this.db
          .prepare(
            `UPDATE agent_conversations
             SET deleted_at = datetime('now'), sync_status = 'folder_delete_pending',
                 updated_at = datetime('now')
             WHERE id IN (
               SELECT entity_id FROM optimistic_folder_delete_rows
               WHERE folder_id = ? AND entity_type = 'conversation'
             )`
          )
          .run(id);
        this.db
          .prepare(
            `UPDATE folders
             SET deleted_at = datetime('now'), updated_at = datetime('now'),
                 sync_status = 'pending'
             WHERE id = ?`
          )
          .run(id);
      })();
      return { success: true, id, noteIds, relocatedNotes };
    } catch (error) {
      debugLogger.error("Error deleting folder", { error: error.message }, "notes");
      throw error;
    }
  },

  renameFolder(id, name) {
    try {
      if (!this.db) throw new Error("Database not initialized");
      const folder = this._getFolderInAccountScope(id);
      if (folder?.deleted_at) return { success: false, error: "Folder not found" };
      if (!folder) return { success: false, error: "Folder not found" };
      if (folder.is_default) return { success: false, error: "Cannot rename default folders" };
      const trimmed = (name || "").trim();
      if (!trimmed) return { success: false, error: "Folder name is required" };
      const folderScope = this._accountScopeCondition("folders");
      const existing = this.db
        .prepare(
          `SELECT id FROM folders
           WHERE name = ? AND space_id = ? AND id != ? AND ${FOLDER_NAME_TAKEN_FILTER}
             AND ${folderScope.sql}`
        )
        .get(trimmed, folder.space_id, id, ...folderScope.params);
      if (existing) return { success: false, error: "A folder with that name already exists" };
      this.db
        .prepare(
          "UPDATE folders SET name = ?, sync_status = 'pending', updated_at = datetime('now') WHERE id = ?"
        )
        .run(trimmed, id);
      const updated = this.db.prepare("SELECT * FROM folders WHERE id = ?").get(id);
      return { success: true, folder: updated };
    } catch (error) {
      debugLogger.error("Error renaming folder", { error: error.message }, "notes");
      throw error;
    }
  },

  moveFolderToSpace(id, spaceId) {
    try {
      if (!this.db) throw new Error("Database not initialized");
      const folder = this._getFolderInAccountScope(id);
      if (folder?.deleted_at) return { success: false, error: "Folder not found" };
      if (!folder) return { success: false, error: "Folder not found" };
      if (folder.is_default) return { success: false, error: "Cannot move default folders" };
      const space = this.getSpace(spaceId);
      if (!space) return { success: false, error: "Space not found" };
      if (folder.space_id === spaceId) return { success: true, folder, notes: [] };
      const folderScope = this._accountScopeCondition("folders");
      const existing = this.db
        .prepare(
          `SELECT id FROM folders
           WHERE name = ? AND space_id = ? AND id != ? AND ${FOLDER_NAME_TAKEN_FILTER}
             AND ${folderScope.sql}`
        )
        .get(folder.name, spaceId, id, ...folderScope.params);
      if (existing) return { success: false, error: "A folder with that name already exists" };
      // D6: cloud-backed rows leaving a team must keep pushing their scope
      // retraction even in the backup-off team-only pass (left_team).
      const oldKind = this.db
        .prepare("SELECT kind FROM spaces WHERE id = ?")
        .get(folder.space_id)?.kind;
      const leftTeam = oldKind === "team" && space.kind === "private" ? 1 : 0;
      const nextAccountId = this._accountIdForSpace(spaceId);
      const notes = this.db.transaction(() => {
        this.db
          .prepare(
            "UPDATE folders SET space_id = ?, account_id = ?, sync_status = 'pending', updated_at = datetime('now'), left_team = ? WHERE id = ?"
          )
          .run(spaceId, nextAccountId, leftTeam && folder.cloud_id ? 1 : 0, id);
        this.db
          .prepare(
            "UPDATE notes SET space_id = ?, account_id = ?, sync_status = 'pending', updated_at = datetime('now'), left_team = (CASE WHEN ? = 1 AND cloud_id IS NOT NULL THEN 1 ELSE 0 END) WHERE folder_id = ? AND deleted_at IS NULL"
          )
          .run(spaceId, nextAccountId, leftTeam, id);
        this.db
          .prepare("UPDATE agent_conversations SET space_id = ? WHERE folder_id = ?")
          .run(spaceId, id);
        return this.db
          .prepare("SELECT * FROM notes WHERE folder_id = ? AND deleted_at IS NULL")
          .all(id);
      })();
      const updated = this.db.prepare("SELECT * FROM folders WHERE id = ?").get(id);
      return { success: true, folder: updated, notes };
    } catch (error) {
      debugLogger.error("Error moving folder to space", { error: error.message }, "spaces");
      throw error;
    }
  },

  getFolderNoteCounts() {
    try {
      if (!this.db) throw new Error("Database not initialized");
      // folder_id NULL rows are space-root notes; grouping by space_id too
      // attributes them per space so the tree shows true space totals.
      const accountScope = this._accountScopeCondition("notes");
      return this.db
        .prepare(
          `SELECT space_id, folder_id, COUNT(*) as count
           FROM notes
           WHERE deleted_at IS NULL AND ${accountScope.sql}
           GROUP BY space_id, folder_id`
        )
        .all(...accountScope.params);
    } catch (error) {
      debugLogger.error("Error getting folder note counts", { error: error.message }, "notes");
      throw error;
    }
  },

  getMeetingsFolder(spaceId = null) {
    try {
      if (!this.db) throw new Error("Database not initialized");
      const accountScope = this._accountScopeCondition("folders");
      return (
        this.db
          .prepare(
            `SELECT id FROM folders
             WHERE name = 'Meetings' AND is_default = 1 AND space_id = ?
               AND ${accountScope.sql}`
          )
          .get(spaceId ?? this.getPrivateSpaceId(), ...accountScope.params) || null
      );
    } catch (error) {
      debugLogger.error("Error getting meetings folder", { error: error.message }, "gcal");
      throw error;
    }
  },

  getPendingFolders(spaceKind = null) {
    try {
      if (!this.db) throw new Error("Database not initialized");
      const accountScope = this._accountScopeCondition("f");
      if (spaceKind != null) {
        // 'team' also returns cloud-backed rows that just LEFT a team: their
        // scope retraction must push even when cloud backup is off (D6).
        const leftTeam =
          spaceKind === "team" ? " OR (f.left_team = 1 AND f.cloud_id IS NOT NULL)" : "";
        return this.db
          .prepare(
            `SELECT f.* FROM folders f JOIN spaces s ON s.id = f.space_id
             WHERE f.sync_status = 'pending' AND f.deleted_at IS NULL
               AND ${accountScope.sql} AND (s.kind = ?${leftTeam})
             ORDER BY f.space_id, f.name`
          )
          .all(...accountScope.params, spaceKind);
      }
      return this.db
        .prepare(
          `SELECT f.* FROM folders f
           WHERE f.sync_status = 'pending' AND f.deleted_at IS NULL
             AND ${accountScope.sql}
           ORDER BY f.space_id, f.name`
        )
        .all(...accountScope.params);
    } catch (error) {
      debugLogger.error("Error getting pending folders", { error: error.message }, "database");
      throw error;
    }
  },

  getPendingFolderDeletes() {
    try {
      if (!this.db) throw new Error("Database not initialized");
      const accountScope = this._accountScopeCondition("f");
      return this.db
        .prepare(
          `SELECT * FROM folders f
           WHERE deleted_at IS NOT NULL AND cloud_id IS NOT NULL
             AND ${accountScope.sql}
             AND (sync_status = 'pending' OR EXISTS (
               SELECT 1 FROM optimistic_folder_delete_rows r
               WHERE r.folder_id = f.id AND r.entity_type = 'folder'
             ))`
        )
        .all(...accountScope.params);
    } catch (error) {
      debugLogger.error(
        "Error getting pending folder deletes",
        { error: error.message },
        "database"
      );
      throw error;
    }
  },

  // A folder DELETE permission denial means the server changed nothing.
  // Restore only rows hidden by that exact optimistic operation; independent
  // note/conversation tombstones were never journaled and remain deleted.
  restoreFolderAfterDeniedDelete(id) {
    try {
      if (!this.db) throw new Error("Database not initialized");
      if (!this._getFolderInAccountScope(id)) {
        return { success: false, id, error: "Folder not found" };
      }
      return this.db.transaction(() => {
        const journalRows = this.db
          .prepare(
            `SELECT * FROM optimistic_folder_delete_rows
             WHERE folder_id = ?
             ORDER BY CASE entity_type
               WHEN 'folder' THEN 0 WHEN 'note' THEN 1 ELSE 2 END, entity_id`
          )
          .all(id);
        const folderState = journalRows.find((row) => row.entity_type === "folder");
        if (!folderState) {
          return { success: false, id, error: "Folder delete rollback not found" };
        }

        const folder = this.db.prepare("SELECT * FROM folders WHERE id = ?").get(id);
        if (!folder) {
          return { success: false, id, error: "Folder row is missing" };
        }
        const collision = this.db
          .prepare(
            "SELECT id FROM folders WHERE name = ? AND space_id = ? AND deleted_at IS NULL AND id != ?"
          )
          .get(folder.name, folder.space_id, id);
        if (collision) {
          return {
            success: false,
            id,
            reason: "name-taken",
            error: "Folder name is no longer available",
          };
        }

        const noteStates = journalRows.filter((row) => row.entity_type === "note");
        const conversationStates = journalRows.filter((row) => row.entity_type === "conversation");
        const noteExists = this.db.prepare("SELECT 1 FROM notes WHERE id = ?");
        const conversationExists = this.db.prepare(
          "SELECT 1 FROM agent_conversations WHERE id = ?"
        );
        if (noteStates.some((row) => !noteExists.get(row.entity_id))) {
          return { success: false, id, error: "A folder note row is missing" };
        }
        if (conversationStates.some((row) => !conversationExists.get(row.entity_id))) {
          return { success: false, id, error: "A folder conversation row is missing" };
        }

        this.db
          .prepare(
            `UPDATE folders
             SET deleted_at = ?, sync_status = ?, updated_at = ?
             WHERE id = ?`
          )
          .run(
            folderState.original_deleted_at,
            folderState.original_sync_status,
            folderState.original_updated_at,
            id
          );
        const restoreNote = this.db.prepare(
          `UPDATE notes
           SET deleted_at = ?, sync_status = ?, updated_at = ?
           WHERE id = ?`
        );
        for (const state of noteStates) {
          restoreNote.run(
            state.original_deleted_at,
            state.original_sync_status,
            state.original_updated_at,
            state.entity_id
          );
        }
        const restoreConversation = this.db.prepare(
          `UPDATE agent_conversations
           SET deleted_at = ?, sync_status = ?, updated_at = ?
           WHERE id = ?`
        );
        for (const state of conversationStates) {
          restoreConversation.run(
            state.original_deleted_at,
            state.original_sync_status,
            state.original_updated_at,
            state.entity_id
          );
        }

        this.db.prepare("DELETE FROM optimistic_folder_delete_rows WHERE folder_id = ?").run(id);
        const getNote = this.db.prepare("SELECT * FROM notes WHERE id = ?");
        return {
          success: true,
          id,
          folder: this.db.prepare("SELECT * FROM folders WHERE id = ?").get(id),
          notes: noteStates.map((state) => getNote.get(state.entity_id)),
          conversationIds: conversationStates.map((state) => state.entity_id),
        };
      })();
    } catch (error) {
      debugLogger.error(
        "Error restoring folder after denied delete",
        { error: error.message },
        "database"
      );
      throw error;
    }
  },

  hardDeleteFolder(id) {
    try {
      if (!this.db) throw new Error("Database not initialized");
      const folder = this._getFolderInAccountScope(id);
      if (!folder) return { success: false, id, error: "Folder not found" };
      const childNotes = "SELECT id FROM notes WHERE folder_id = ?";
      const heldNotes =
        "SELECT entity_id FROM optimistic_folder_delete_rows WHERE folder_id = ? AND entity_type = 'note'";
      const heldConversations =
        "SELECT entity_id FROM optimistic_folder_delete_rows WHERE folder_id = ? AND entity_type = 'conversation'";
      const accountScope = this._accountScopeCondition("notes");
      const noteIds = this.db
        .prepare(`${childNotes} AND ${accountScope.sql}`)
        .all(id, ...accountScope.params)
        .map((row) => row.id);
      let relocatedNotes = [];
      const result = this.db.transaction(() => {
        relocatedNotes = this._releaseOutOfScopeChildNotes(id);
        // Note chats normally have note_id only. Retire them while the child
        // rows still identify which chats belong to this folder cleanup, then
        // handle independently folder-scoped conversations.
        this._retireConversationsWhere(`note_id IN (${childNotes})`, [id], {
          scrubSyncedMessages: true,
        });
        // The journal is the authoritative ownership record for the
        // optimistic operation. Use it as well as current parent columns so a
        // late stale write cannot strand a held row by changing its scope.
        this.db
          .prepare(
            `DELETE FROM agent_messages
             WHERE conversation_id IN (${heldConversations})`
          )
          .run(id);
        this.db
          .prepare(
            `DELETE FROM agent_conversations
             WHERE cloud_id IS NULL AND id IN (${heldConversations})`
          )
          .run(id);
        this.db
          .prepare(
            `UPDATE agent_conversations
             SET deleted_at = COALESCE(deleted_at, datetime('now')),
                 sync_status = 'pending', updated_at = datetime('now')
             WHERE cloud_id IS NOT NULL AND id IN (${heldConversations})`
          )
          .run(id);
        this._deleteSpeakerRowsForNotes(childNotes, id);
        this._deleteSpeakerRowsForNotes(heldNotes, id);
        this.db.prepare(`DELETE FROM notes WHERE id IN (${heldNotes})`).run(id);
        this.db.prepare(`DELETE FROM notes WHERE id IN (${childNotes})`).run(id);
        this._retireConversationsWhere("folder_id = ?", [id], {
          scrubSyncedMessages: true,
        });
        // Held cloud chats now become ordinary pending cloud deletes. Rows
        // tombstoned before the folder action were never journaled and keep
        // their existing pending state.
        const deleted = this.db.prepare("DELETE FROM folders WHERE id = ?").run(id);
        this.db.prepare("DELETE FROM optimistic_folder_delete_rows WHERE folder_id = ?").run(id);
        return deleted;
      })();
      return {
        success: result.changes > 0,
        id,
        noteIds,
        relocatedNotes,
        name: folder?.name ?? null,
      };
    } catch (error) {
      debugLogger.error("Error hard deleting folder", { error: error.message }, "database");
      throw error;
    }
  },

  // The folder's server row moved into a team this user can't access
  // (access_removed stub or a team_access_revoked push rejection). Clean
  // server-owned child notes are no longer ours to keep — the server retains
  // them; dirty or never-synced children are the only surviving content
  // (plan §7.2): they relocate to the private space with forked identities so
  // the next push re-creates them as personal rows. The folder row itself
  // survives in the private space only when it carries unpushed changes
  // (preserveFolder), renamed "name (2)" on a collision; otherwise it is
  // deleted.
  relocateRevokedFolder(id, privateSpaceId, preserveFolder = false) {
    try {
      if (!this.db) throw new Error("Database not initialized");
      if (!this._getFolderInAccountScope(id)) {
        return { success: false, error: "Folder not found" };
      }
      // If access revocation overtakes an optimistic delete, first recover the
      // held rows so the normal dirty-note preservation rules can classify
      // them from their real pre-delete state.
      const held = this.db
        .prepare(
          "SELECT 1 FROM optimistic_folder_delete_rows WHERE folder_id = ? AND entity_type = 'folder'"
        )
        .get(id);
      if (held) {
        const rollback = this.restoreFolderAfterDeniedDelete(id);
        if (!rollback.success) return rollback;
      }

      const folder = this.db.prepare("SELECT * FROM folders WHERE id = ?").get(id);
      if (!folder) return { success: false, error: "Folder not found" };
      const serverOwnedChildren =
        "SELECT id FROM notes WHERE folder_id = ? AND (deleted_at IS NOT NULL OR (sync_status = 'synced' AND cloud_id IS NOT NULL))";
      const result = this.db.transaction(() => {
        const preservedIds = this.db
          .prepare(
            "SELECT id FROM notes WHERE folder_id = ? AND deleted_at IS NULL AND (sync_status != 'synced' OR cloud_id IS NULL)"
          )
          .all(id)
          .map((row) => row.id);
        const deletedNoteIds = this.db
          .prepare(serverOwnedChildren)
          .all(id)
          .map((row) => row.id);
        // Note chats have no folder_id, so retire them before deleting the
        // server-owned notes that prove they belonged to this revoked folder.
        this._retireConversationsWhere(`note_id IN (${serverOwnedChildren})`, [id], {
          scrubSyncedMessages: true,
        });
        this._deleteSpeakerRowsForNotes(serverOwnedChildren, id);
        this.db.prepare(`DELETE FROM notes WHERE id IN (${serverOwnedChildren})`).run(id);
        const relocateNote = this.db.prepare(
          "UPDATE notes SET space_id = ?, folder_id = ?, client_note_id = ?, cloud_id = NULL, cloud_updated_at = NULL, cloud_revision = NULL, cloud_create_rejected = 0, cloud_create_pending = NULL, owner_user_id = NULL, updated_by_user_id = NULL, sync_status = 'pending', left_team = 0, is_shared = 0, share_token = NULL, updated_at = datetime('now') WHERE id = ?"
        );
        const detachNoteConversation = this.db.prepare(
          "UPDATE agent_conversations SET space_id = NULL, folder_id = NULL WHERE note_id = ?"
        );
        for (const noteId of preservedIds) {
          relocateNote.run(privateSpaceId, preserveFolder ? id : null, randomUUID(), noteId);
          // Note-scoped chats follow a preserved dirty note, not the revoked
          // team container. Folder-only chats are handled separately below.
          detachNoteConversation.run(noteId);
        }
        let preservedFolder = null;
        if (preserveFolder) {
          let name = folder.name;
          const taken = this.db.prepare(
            "SELECT 1 FROM folders WHERE name = ? AND space_id = ? AND deleted_at IS NULL AND id != ?"
          );
          for (let n = 2; taken.get(name, privateSpaceId, id); n++) {
            name = `${folder.name} (${n})`;
          }
          this.db
            .prepare(
              "UPDATE folders SET space_id = ?, name = ?, client_folder_id = ?, cloud_id = NULL, sync_status = 'pending', left_team = 0, updated_at = datetime('now') WHERE id = ?"
            )
            .run(privateSpaceId, name, randomUUID(), id);
          preservedFolder = this.db.prepare("SELECT * FROM folders WHERE id = ?").get(id);
          // Folder-scoped chats follow the preserved folder into the private
          // space so their space ref doesn't dangle on the revoked space.
          this.db
            .prepare("UPDATE agent_conversations SET space_id = ? WHERE folder_id = ?")
            .run(privateSpaceId, id);
        } else {
          this._retireConversationsWhere("folder_id = ?", [id], {
            scrubSyncedMessages: true,
          });
          this.db.prepare("DELETE FROM folders WHERE id = ?").run(id);
        }
        const getNote = this.db.prepare("SELECT * FROM notes WHERE id = ?");
        return {
          folder: preservedFolder,
          relocatedNotes: preservedIds.map((noteId) => getNote.get(noteId)),
          deletedNoteIds,
        };
      })();
      return { success: true, folderName: folder.name, ...result };
    } catch (error) {
      debugLogger.error("Error relocating revoked folder", { error: error.message }, "database");
      throw error;
    }
  },

  getFolderByClientId(clientFolderId) {
    try {
      if (!this.db) throw new Error("Database not initialized");
      const accountScope = this._accountScopeCondition("folders");
      return (
        this.db
          .prepare(`SELECT * FROM folders WHERE client_folder_id = ? AND ${accountScope.sql}`)
          .get(clientFolderId, ...accountScope.params) || null
      );
    } catch (error) {
      debugLogger.error("Error getting folder by client id", { error: error.message }, "database");
      throw error;
    }
  },

  upsertFolderFromCloud(cloudFolder, localSpaceId = null) {
    try {
      if (!this.db) throw new Error("Database not initialized");
      const spaceId = localSpaceId ?? this.getPrivateSpaceId();
      const accountId = this._accountIdForSpace(spaceId);
      const updatedAt = cloudFolder.updated_at || cloudFolder.created_at;
      const stmt = this.db.prepare(`
        INSERT INTO folders (client_folder_id, cloud_id, name, is_default, sort_order, space_id, account_id, sync_status, created_at, updated_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, 'synced', ?, ?)
        ON CONFLICT(client_folder_id) DO UPDATE SET
          cloud_id = excluded.cloud_id,
          name = excluded.name,
          sort_order = excluded.sort_order,
          space_id = excluded.space_id,
          account_id = excluded.account_id,
          sync_status = 'synced',
          left_team = 0,
          updated_at = excluded.updated_at
      `);
      try {
        stmt.run(
          cloudFolder.client_folder_id,
          cloudFolder.id,
          cloudFolder.name,
          cloudFolder.is_default ? 1 : 0,
          cloudFolder.sort_order || 0,
          spaceId,
          accountId,
          cloudFolder.created_at,
          updatedAt
        );
      } catch (err) {
        // A live same-named folder already exists in this space (partial unique
        // index idx_folders_space_name is a different conflict target than the
        // client_folder_id upsert). Converge on the existing folder by adopting
        // the cloud row's identity instead of wedging the pull.
        // Match the error code, not the message text (which SQLite could
        // reformat); the column check keeps client_folder_id collisions on
        // the rethrow path.
        if (err.code !== "SQLITE_CONSTRAINT_UNIQUE" || !err.message.includes("folders.space_id")) {
          throw err;
        }
        const existing = this.db
          .prepare(
            "SELECT id FROM folders WHERE space_id = ? AND name = ? AND account_id IS ? AND deleted_at IS NULL"
          )
          .get(spaceId, cloudFolder.name, accountId);
        if (!existing) throw err;
        this.db.transaction(() => {
          const holder = this.db
            .prepare("SELECT id FROM folders WHERE client_folder_id = ? AND id != ?")
            .get(cloudFolder.client_folder_id, existing.id);
          // A different local row already tracked this cloud folder (rename
          // collision via the DO UPDATE branch) — fork it so the winner can
          // take the cloud identity without violating the client id index.
          if (holder) this.forkFolderIdentity(holder.id);
          this.db
            .prepare(
              "UPDATE folders SET client_folder_id = ?, cloud_id = ?, sort_order = ?, sync_status = 'synced', left_team = 0, updated_at = ? WHERE id = ?"
            )
            .run(
              cloudFolder.client_folder_id,
              cloudFolder.id,
              cloudFolder.sort_order || 0,
              updatedAt,
              existing.id
            );
        })();
      }
      return this.db
        .prepare("SELECT * FROM folders WHERE client_folder_id = ?")
        .get(cloudFolder.client_folder_id);
    } catch (error) {
      debugLogger.error("Error upserting folder from cloud", { error: error.message }, "database");
      throw error;
    }
  },

  markFolderSynced(id, cloudId) {
    try {
      if (!this.db) throw new Error("Database not initialized");
      if (!this._getFolderInAccountScope(id)) return { success: false };
      this.db
        .prepare(
          "UPDATE folders SET sync_status = 'synced', cloud_id = ?, left_team = 0 WHERE id = ?"
        )
        .run(cloudId, id);
      return { success: true };
    } catch (error) {
      debugLogger.error("Error marking folder synced", { error: error.message }, "database");
      throw error;
    }
  },

  // A folder create or pull-side name adoption may return a canonical client
  // identity different from the local one. Adopt it only while both identities
  // captured before the request still occupy this numeric row. A newer rename
  // or move adopts the cloud identity but remains pending for its follow-up
  // PATCH; an in-place revocation fork is never touched.
  acknowledgeFolderCreate(
    id,
    snapshot,
    expectedCloudId,
    responseClientFolderId,
    cloudId,
    cloudUpdatedAt = null
  ) {
    try {
      if (!this.db) throw new Error("Database not initialized");
      if (!this._getFolderInAccountScope(id)) {
        return { success: true, outcome: "identity-changed", changes: 0 };
      }
      if (
        !snapshot?.client_folder_id ||
        (expectedCloudId !== null && typeof expectedCloudId !== "string") ||
        !responseClientFolderId ||
        !cloudId
      ) {
        return { success: false, outcome: "unresolved", changes: 0 };
      }

      return this.db.transaction(() => {
        const current = this.db.prepare("SELECT * FROM folders WHERE id = ?").get(id);
        if (
          !current ||
          current.client_folder_id !== snapshot.client_folder_id ||
          current.cloud_id !== expectedCloudId
        ) {
          return { success: true, outcome: "identity-changed", changes: 0 };
        }
        if (expectedCloudId !== null && expectedCloudId !== cloudId) {
          return { success: true, outcome: "unresolved", changes: 0 };
        }
        const responseIdentityHolder = this.db
          .prepare("SELECT id FROM folders WHERE client_folder_id = ? AND id != ?")
          .get(responseClientFolderId, id);
        if (responseIdentityHolder) {
          return { success: true, outcome: "unresolved", changes: 0 };
        }

        const unchanged = rowMatchesSnapshot(current, snapshot, FOLDER_ACK_FIELDS);
        const leftTeam = this._leftTeamDuringPush(snapshot.space_id, current.space_id);

        if (unchanged) {
          const result = this.db
            .prepare(
              `UPDATE folders
               SET client_folder_id = ?, cloud_id = ?, sync_status = 'synced',
                   left_team = 0, updated_at = COALESCE(?, updated_at)
               WHERE id = ? AND client_folder_id = ? AND cloud_id IS ?`
            )
            .run(
              responseClientFolderId,
              cloudId,
              cloudUpdatedAt,
              id,
              snapshot.client_folder_id,
              expectedCloudId
            );
          return { success: true, outcome: "synced", changes: result.changes };
        }

        const result = this.db
          .prepare(
            `UPDATE folders
             SET client_folder_id = ?, cloud_id = ?, sync_status = 'pending',
                 left_team = CASE WHEN ? = 1 THEN 1 ELSE left_team END
             WHERE id = ? AND client_folder_id = ? AND cloud_id IS ?`
          )
          .run(
            responseClientFolderId,
            cloudId,
            leftTeam,
            id,
            snapshot.client_folder_id,
            expectedCloudId
          );
        return { success: true, outcome: "pending", changes: result.changes };
      })();
    } catch (error) {
      debugLogger.error("Error acknowledging folder create", { error: error.message }, "database");
      throw error;
    }
  },

  // Folder PATCH twin of the guarded note acknowledgement. Bind the response
  // to both client and cloud identity and compare every pushed field so a
  // same-second rename or an in-place revocation fork cannot be settled.
  markFolderSyncedIfUnchanged(id, snapshot, expectedCloudId) {
    try {
      if (!this.db) throw new Error("Database not initialized");
      if (!this._getFolderInAccountScope(id)) {
        return { success: true, outcome: "identity-changed", changes: 0 };
      }
      if (!snapshot?.client_folder_id || !expectedCloudId) {
        return { success: false, outcome: "identity-changed", changes: 0 };
      }
      return this.db.transaction(() => {
        const current = this.db.prepare("SELECT * FROM folders WHERE id = ?").get(id);
        if (
          !current ||
          current.client_folder_id !== snapshot.client_folder_id ||
          current.cloud_id !== expectedCloudId
        ) {
          return { success: true, outcome: "identity-changed", changes: 0 };
        }
        const unchanged = rowMatchesSnapshot(current, snapshot, FOLDER_ACK_FIELDS);
        if (!unchanged) {
          return { success: true, outcome: "pending", changes: 0 };
        }
        const result = this.db
          .prepare(
            `UPDATE folders
             SET sync_status = 'synced', left_team = 0
             WHERE id = ? AND client_folder_id = ? AND cloud_id = ?`
          )
          .run(id, snapshot.client_folder_id, expectedCloudId);
        return { success: true, outcome: "synced", changes: result.changes };
      })();
    } catch (error) {
      debugLogger.error(
        "Error marking folder synced if unchanged",
        { error: error.message },
        "database"
      );
      throw error;
    }
  },

  // A folder whose server row moved into a scope this user can no longer
  // write gets a fresh identity, so the next push creates it as a new
  // personal folder instead of PATCHing the inaccessible row forever.
  forkFolderIdentity(id) {
    try {
      if (!this.db) throw new Error("Database not initialized");
      if (!this._getFolderInAccountScope(id)) return { success: false };
      const result = this.db
        .prepare(
          "UPDATE folders SET client_folder_id = ?, cloud_id = NULL, sync_status = 'pending', left_team = 0 WHERE id = ?"
        )
        .run(randomUUID(), id);
      return { success: result.changes > 0 };
    } catch (error) {
      debugLogger.error("Error forking folder identity", { error: error.message }, "database");
      throw error;
    }
  },

  getFolderIdMap() {
    try {
      if (!this.db) throw new Error("Database not initialized");
      const accountScope = this._accountScopeCondition("folders");
      return this.db
        .prepare(`SELECT * FROM folders WHERE deleted_at IS NULL AND ${accountScope.sql}`)
        .all(...accountScope.params);
    } catch (error) {
      debugLogger.error("Error getting folder id map", { error: error.message }, "database");
      throw error;
    }
  },
};
