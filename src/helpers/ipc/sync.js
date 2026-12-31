const { ipcMain } = require("electron");
const { broadcastToWindows } = require("../windowBroadcast");

// Called with the IPCHandlers instance as `this`.
module.exports = function registerSync() {
  // Notes sync
  ipcMain.handle("db-get-pending-notes", (_, spaceKind) =>
    this.databaseManager.getPendingNotes(spaceKind)
  );
  ipcMain.handle("db-get-pending-note-deletes", () => this.databaseManager.getPendingNoteDeletes());
  ipcMain.handle("db-get-note-by-client-id", (_, clientNoteId) =>
    this.databaseManager.getNoteByClientId(clientNoteId)
  );
  ipcMain.handle("db-upsert-note-from-cloud", (_, cloudNote, localFolderId, localSpaceId) => {
    const note = this.databaseManager.upsertNoteFromCloud(cloudNote, localFolderId, localSpaceId);
    if (note) {
      setImmediate(() => broadcastToWindows("note-synced", note));
    }
    return note;
  });
  ipcMain.handle(
    "db-acknowledge-note-create",
    (_, id, snapshot, cloudId, cloudUpdatedAt, ownerUserId, options) => {
      const result = this.databaseManager.acknowledgeNoteCreate(
        id,
        snapshot,
        cloudId,
        cloudUpdatedAt,
        ownerUserId,
        options
      );
      if (result.note) {
        setImmediate(() => broadcastToWindows("note-synced", result.note));
      }
      return result;
    }
  );
  ipcMain.handle(
    "db-mark-note-synced-if-unchanged",
    (_, id, snapshot, expectedCloudId, cloudUpdatedAt, ownerUserId, cloudRevision, cloudNote) => {
      const result = this.databaseManager.markNoteSyncedIfUnchanged(
        id,
        snapshot,
        expectedCloudId,
        cloudUpdatedAt,
        ownerUserId,
        cloudRevision,
        cloudNote
      );
      // The ack took the server's copy of a field: refresh open editors.
      if (result.note) {
        setImmediate(() => broadcastToWindows("note-synced", result.note));
      }
      return result;
    }
  );
  ipcMain.handle("db-set-note-cloud-base", (_, id, cloudUpdatedAt, cloudRevision, options) =>
    this.databaseManager.setNoteCloudBase(id, cloudUpdatedAt, cloudRevision, options)
  );
  ipcMain.handle("db-set-note-owner-from-cloud", (_, id, ownerUserId) =>
    this.databaseManager.setNoteOwnerFromCloud(id, ownerUserId)
  );
  ipcMain.handle("db-count-notes-missing-revision", (_, spaceKind) =>
    this.databaseManager.countNotesMissingRevision(spaceKind)
  );
  ipcMain.handle("db-count-team-notes-missing-owner", () =>
    this.databaseManager.countTeamNotesMissingOwner()
  );
  ipcMain.handle("db-mark-note-sync-error", (_, id) => this.databaseManager.markNoteSyncError(id));
  ipcMain.handle("db-restore-note-after-denied-delete", (_, id) =>
    this.databaseManager.restoreNoteAfterDeniedDelete(id)
  );
  ipcMain.handle("db-hard-delete-note", (_, id) => {
    const result = this.databaseManager.hardDeleteNote(id);
    this._forgetMeetingsOfNotes([id]);
    if (result?.success) {
      this._asyncMirrorDelete(id);
      setImmediate(() => broadcastToWindows("note-deleted", { id }));
    }
    return result;
  });

  // Folders sync
  ipcMain.handle("db-get-pending-folders", (_, spaceKind) =>
    this.databaseManager.getPendingFolders(spaceKind)
  );
  ipcMain.handle("db-get-folder-by-client-id", (_, clientFolderId) =>
    this.databaseManager.getFolderByClientId(clientFolderId)
  );
  ipcMain.handle("db-upsert-folder-from-cloud", (_, cloudFolder, localSpaceId) => {
    const folder = this.databaseManager.upsertFolderFromCloud(cloudFolder, localSpaceId);
    if (folder) setImmediate(() => broadcastToWindows("folder-synced", folder));
    return folder;
  });
  ipcMain.handle(
    "db-acknowledge-folder-create",
    (_, id, snapshot, expectedCloudId, responseClientFolderId, cloudId, cloudUpdatedAt) =>
      this.databaseManager.acknowledgeFolderCreate(
        id,
        snapshot,
        expectedCloudId,
        responseClientFolderId,
        cloudId,
        cloudUpdatedAt
      )
  );
  ipcMain.handle("db-mark-folder-synced-if-unchanged", (_, id, snapshot, expectedCloudId) =>
    this.databaseManager.markFolderSyncedIfUnchanged(id, snapshot, expectedCloudId)
  );
  ipcMain.handle("db-get-folder-id-map", () => this.databaseManager.getFolderIdMap());
  ipcMain.handle("db-get-pending-folder-deletes", () =>
    this.databaseManager.getPendingFolderDeletes()
  );
  ipcMain.handle("db-restore-folder-after-denied-delete", (_, id) => {
    const result = this.databaseManager.restoreFolderAfterDeniedDelete(id);
    if (result?.success) {
      for (const note of result.notes ?? []) {
        this._asyncMirrorWrite(note);
      }
      setImmediate(() => {
        if (result.folder) broadcastToWindows("folder-synced", result.folder);
        for (const note of result.notes ?? []) {
          broadcastToWindows("note-synced", note);
        }
      });
    }
    return result;
  });
  ipcMain.handle("db-hard-delete-folder", (_, id) => {
    const result = this.databaseManager.hardDeleteFolder(id);
    if (result?.success) {
      // Other accounts' notes were released to the space root; their mirror
      // files leave with the folder directory, so rewrite the live ones.
      for (const note of result.relocatedNotes ?? []) {
        if (!note.deleted_at) this._asyncMirrorWrite(note);
      }
      setImmediate(() => {
        broadcastToWindows("folder-deleted", { id });
        if (result.name) this._mirrorDeleteFolderIfUnshared(result.name);
      });
    }
    return result;
  });
  ipcMain.handle("db-relocate-revoked-folder", (_, id, privateSpaceId, preserveFolder) => {
    const result = this.databaseManager.relocateRevokedFolder(id, privateSpaceId, preserveFolder);
    if (result?.success) {
      // Mirror files live by folder, so rewrite the relocated notes and drop the
      // server-owned ones.
      for (const note of result.relocatedNotes ?? []) {
        this._asyncMirrorWrite(note);
      }
      for (const noteId of result.deletedNoteIds ?? []) {
        this._asyncMirrorDelete(noteId);
      }
      setImmediate(() => {
        if (result.folder) broadcastToWindows("folder-synced", result.folder);
        else broadcastToWindows("folder-deleted", { id });
        for (const note of result.relocatedNotes ?? []) {
          broadcastToWindows("note-updated", note);
        }
        for (const noteId of result.deletedNoteIds ?? []) {
          broadcastToWindows("note-deleted", { id: noteId });
        }
        const folderGone = !result.folder || result.folder.name !== result.folderName;
        if (result.folderName && folderGone) {
          this._mirrorDeleteFolderIfUnshared(result.folderName);
        }
      });
    }
    return result;
  });

  // Spaces sync
  ipcMain.handle("db-upsert-space-from-cloud", (_, cloudSpace) => {
    const space = this.databaseManager.upsertSpaceFromCloud(cloudSpace);
    if (space) setImmediate(() => broadcastToWindows("space-synced", space));
    return space;
  });
  ipcMain.handle("db-set-space-sync-status", (_, id, status) => {
    const result = this.databaseManager.setSpaceSyncStatus(id, status);
    if (result?.success && result.space) {
      // Live skeleton toggling: the tree keys pending/synced off this flag.
      setImmediate(() => broadcastToWindows("space-synced", result.space));
    }
    return result;
  });

  // Conversations sync
  ipcMain.handle("db-get-pending-conversations", () =>
    this.databaseManager.getPendingConversations()
  );
  ipcMain.handle("db-get-pending-conversation-deletes", () =>
    this.databaseManager.getPendingConversationDeletes()
  );
  ipcMain.handle("db-get-conversation-by-client-id", (_, clientId) =>
    this.databaseManager.getConversationByClientId(clientId)
  );
  ipcMain.handle("db-upsert-conversation-from-cloud", (_, cloudConv, messages) =>
    this.databaseManager.upsertConversationFromCloud(cloudConv, messages)
  );
  ipcMain.handle("db-acknowledge-conversation-create", (_, id, snapshot, cloudId) =>
    this.databaseManager.acknowledgeConversationCreate(id, snapshot, cloudId)
  );
  ipcMain.handle("db-mark-conversation-synced", (_, id, cloudId) =>
    this.databaseManager.markConversationSynced(id, cloudId)
  );
  ipcMain.handle("db-hard-delete-conversation", (_, id) => {
    const result = this.databaseManager.hardDeleteConversation(id);
    if (result?.success) {
      setImmediate(() => broadcastToWindows("conversation-deleted", { id }));
    }
    return result;
  });

  // Transcriptions sync
  ipcMain.handle("db-get-pending-transcriptions", () =>
    this.databaseManager.getPendingTranscriptions()
  );
  ipcMain.handle("db-get-transcription-by-client-id", (_, clientId) =>
    this.databaseManager.getTranscriptionByClientId(clientId)
  );
  ipcMain.handle("db-upsert-transcription-from-cloud", (_, cloudTranscription) => {
    return this.databaseManager.upsertTranscriptionFromCloud(cloudTranscription);
  });
  ipcMain.handle("db-mark-transcription-synced", (_, id, cloudId) =>
    this.databaseManager.markTranscriptionSynced(id, cloudId)
  );
  ipcMain.handle("db-get-pending-transcription-deletes", () =>
    this.databaseManager.getPendingTranscriptionDeletes()
  );
  ipcMain.handle("db-hard-delete-transcription", (_, id) => {
    const result = this.databaseManager.hardDeleteTranscription(id);
    if (result?.success) {
      setImmediate(() => broadcastToWindows("transcription-deleted", { id }));
    }
    return result;
  });
};
