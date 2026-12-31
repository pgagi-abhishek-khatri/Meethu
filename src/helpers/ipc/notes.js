const { ipcMain } = require("electron");
const { broadcastToWindows } = require("../windowBroadcast");
const tokenStore = require("../tokenStore");
const accountScopeBinding = require("../accountScopeBinding");

// Called with the IPCHandlers instance as `this`.
module.exports = function registerNotes() {
  // Dictionary handlers
  ipcMain.handle("db-get-dictionary", async () => {
    return this.databaseManager.getDictionary();
  });

  ipcMain.handle("db-set-dictionary", async (event, words) => {
    if (!Array.isArray(words)) {
      throw new Error("words must be an array");
    }
    return this.databaseManager.setDictionary(words);
  });

  ipcMain.handle("db-apply-dictionary-changes", async (_event, changes) => {
    const { add, remove } = changes ?? {};
    if (add !== undefined && !Array.isArray(add)) {
      throw new Error("add must be an array");
    }
    if (remove !== undefined && !Array.isArray(remove)) {
      throw new Error("remove must be an array");
    }
    return this.databaseManager.applyDictionaryChanges({ add, remove });
  });

  ipcMain.handle("db-get-pending-dictionary", async () => {
    return this.databaseManager.getPendingDictionary();
  });

  ipcMain.handle("db-get-pending-dictionary-deletes", async () => {
    return this.databaseManager.getPendingDictionaryDeletes();
  });

  ipcMain.handle("db-upsert-dictionary-from-cloud", async (_event, cloudEntry) => {
    return this.databaseManager.upsertDictionaryFromCloud(cloudEntry);
  });

  ipcMain.handle("db-clear-dictionary-cloud-id", async (_event, id) => {
    return this.databaseManager.clearDictionaryCloudId(id);
  });

  ipcMain.handle("db-get-snippets", async () => {
    return this.databaseManager.getSnippets();
  });

  ipcMain.handle("db-set-snippets", async (_event, snippets) => {
    if (!Array.isArray(snippets)) {
      throw new Error("snippets must be an array");
    }
    return this.databaseManager.setSnippets(snippets);
  });

  ipcMain.handle("db-get-pending-snippets", async () => {
    return this.databaseManager.getPendingSnippets();
  });

  ipcMain.handle("db-get-pending-snippet-deletes", async () => {
    return this.databaseManager.getPendingSnippetDeletes();
  });

  ipcMain.handle("db-get-snippet-for-cloud-merge", async (_event, cloudEntry) => {
    return this.databaseManager.getSnippetForCloudMerge(cloudEntry);
  });

  ipcMain.handle("db-upsert-snippet-from-cloud", async (_event, cloudEntry) => {
    return this.databaseManager.upsertSnippetFromCloud(cloudEntry);
  });

  ipcMain.handle(
    "db-mark-snippet-synced",
    async (_event, id, cloudId, serverUpdatedAt, expectedTrigger, expectedReplacement) => {
      return this.databaseManager.markSnippetSynced(
        id,
        cloudId,
        serverUpdatedAt,
        expectedTrigger,
        expectedReplacement
      );
    }
  );

  ipcMain.handle("db-hard-delete-snippet", async (_event, id) => {
    return this.databaseManager.hardDeleteSnippet(id);
  });

  ipcMain.handle("db-clear-snippet-cloud-id", async (_event, id) => {
    return this.databaseManager.clearSnippetCloudId(id);
  });

  ipcMain.handle(
    "db-save-note",
    async (
      event,
      title,
      content,
      noteType,
      sourceFile,
      audioDuration,
      folderId,
      spaceId,
      transcript
    ) => {
      const result = this.databaseManager.saveNote(
        title,
        content,
        noteType,
        sourceFile,
        audioDuration,
        folderId,
        spaceId,
        transcript
      );
      if (result?.success && result?.note) {
        setImmediate(() => broadcastToWindows("note-added", result.note));
        this._asyncMirrorWrite(result.note);
      }
      return result;
    }
  );

  ipcMain.handle("db-get-note", async (event, id) => {
    return this.databaseManager.getNote(id);
  });

  ipcMain.handle("db-get-notes", async (event, noteType, limit, folderId, spaceId) => {
    return this.databaseManager.getNotes(noteType, limit, folderId, spaceId);
  });

  ipcMain.handle("db-get-space-notes", async (event, spaceId, limit) => {
    return this.databaseManager.getNotesForSpace(spaceId, limit);
  });

  ipcMain.handle("db-get-note-undos", () => this.databaseManager.getNoteUndos());
  ipcMain.handle("db-claim-note-undo", (_event, token) =>
    this.databaseManager.claimNoteUndo(token)
  );
  ipcMain.handle("db-discard-note-undo", (_event, id, token) =>
    this.databaseManager.discardNoteUndo(id, token)
  );
  ipcMain.handle("db-undo-note-update", (_event, token) => {
    const result = this.databaseManager.undoNoteUpdate(token);
    if (result?.success && result?.note) {
      setImmediate(() => broadcastToWindows("note-updated", result.note));
      this._asyncMirrorWrite(result.note);
    }
    return result;
  });

  ipcMain.handle("db-update-note", async (event, id, updates, options) => {
    const result = this.databaseManager.updateNote(id, updates, options);
    if (result?.success && result?.note) {
      setImmediate(() => broadcastToWindows("note-updated", result.note));
      this._asyncMirrorWrite(result.note);
      if (
        typeof updates.title === "string" &&
        id === this.windowManager?.meetingDetectionEngine?._recordingSession?.noteId
      )
        this.copilot?.onNoteTitle?.(result.note.title);
      if (updates.participants) {
        this._tryAutoLabelOneOnOne(id);
        this._refreshMeetingSpeakerConfigFromNote(id, result.note);
      }
    }
    return result;
  });

  ipcMain.handle("db-delete-note", async (event, id) => {
    return this.deleteNoteInternal(id);
  });

  ipcMain.handle("db-search-notes", async (event, query, limit, spaceId, folderId) => {
    return this.databaseManager.searchNotes(query, limit, spaceId, folderId);
  });

  ipcMain.handle("db-update-note-cloud-id", async (event, id, cloudId) => {
    return this.databaseManager.updateNoteCloudId(id, cloudId);
  });

  ipcMain.handle("db-update-note-share-state", async (event, id, state) => {
    const note = this.databaseManager.updateNoteShareState(id, state);
    if (note) {
      setImmediate(() => broadcastToWindows("note-updated", note));
    }
    return note;
  });

  ipcMain.handle("db-get-folders", async (event, spaceId) => {
    return this.databaseManager.getFolders(spaceId);
  });

  ipcMain.handle("db-create-folder", (_event, name, spaceId) =>
    this.createFolderWithEffects(name, spaceId)
  );

  ipcMain.handle("db-delete-folder", async (event, id) => {
    const folderName = this._noteFilesEnabled ? this._getFolderName(id) : null;
    const result = this.databaseManager.deleteFolder(id);
    if (result?.success) {
      this._forgetMeetingsOfNotes(result.noteIds);
      // Other accounts' notes were released to the space root; their mirror
      // files leave with the folder directory, so rewrite the live ones.
      for (const note of result.relocatedNotes ?? []) {
        if (!note.deleted_at) this._asyncMirrorWrite(note);
      }
      setImmediate(() => {
        broadcastToWindows("folder-deleted", { id });
        if (folderName) this._mirrorDeleteFolderIfUnshared(folderName);
      });
    }
    return result;
  });

  ipcMain.handle("db-rename-folder", async (event, id, name) => {
    const oldName = this._noteFilesEnabled ? this._getFolderName(id) : null;
    const result = this.databaseManager.renameFolder(id, name);
    if (result?.success && result?.folder) {
      setImmediate(() => {
        broadcastToWindows("folder-renamed", result.folder);
        if (this._noteFilesEnabled && oldName) {
          const markdownMirror = require("../markdownMirror");
          markdownMirror.renameFolder(oldName, name);
        }
      });
    }
    return result;
  });

  ipcMain.handle("db-move-folder-to-space", async (event, id, spaceId) => {
    const result = this.databaseManager.moveFolderToSpace(id, spaceId);
    if (result?.success) {
      if (result.folder) {
        setImmediate(() => broadcastToWindows("folder-synced", result.folder));
      }
    }
    return result;
  });

  ipcMain.handle("db-get-folder-note-counts", async () => {
    return this.databaseManager.getFolderNoteCounts();
  });

  ipcMain.handle("db-get-spaces", async () => {
    return this.databaseManager.getSpaces();
  });

  ipcMain.handle("set-active-account-scope", async (_event, accountId, expectedGeneration) => {
    const state = tokenStore.getState();
    const verdict = accountScopeBinding.evaluateScopeRequest({
      accountId,
      expectedGeneration,
      token: state.token,
      generation: state.generation,
    });
    if (!verdict.ok) {
      return {
        success: false,
        code: verdict.code,
        error:
          verdict.code === "INVALID_ACCOUNT"
            ? "Invalid account scope"
            : "Authentication context changed before account scoping",
      };
    }
    const previousScope = accountScopeBinding.resolveActiveAccountScope({
      ...state,
      binding: accountScopeBinding.read(),
    });
    if (
      this.databaseManager.activeAccountId !== accountId ||
      (accountId !== null && previousScope?.accountId !== accountId)
    ) {
      this.windowManager.retireMeetingNotificationScope();
    }
    this.databaseManager.setActiveAccountId(accountId);
    if (accountId !== null) accountScopeBinding.persist(accountId, state.token);
    else accountScopeBinding.clear();
    broadcastToWindows(
      "active-account-scope-changed",
      accountId !== null ? { accountId, authGeneration: state.generation } : null
    );
    return { success: true };
  });

  ipcMain.handle("delete-account-data", async (_event, accountId, expectedGeneration, options) => {
    const state = tokenStore.getState();
    if (
      typeof accountId !== "string" ||
      accountId.trim().length === 0 ||
      !state.token ||
      state.generation !== expectedGeneration
    ) {
      return {
        success: false,
        code: "AUTH_CONTEXT_CHANGED",
        error: "Authentication context changed before local account cleanup",
      };
    }
    try {
      const result = this.databaseManager.deleteAccountData(accountId);
      for (const noteId of result.deletedNoteIds) {
        this._asyncMirrorDelete(noteId);
      }
      return { success: true, ...result };
    } catch (error) {
      return { success: false, code: "LOCAL_ACCOUNT_CLEANUP_FAILED", error: error.message };
    }
  });

  ipcMain.handle("db-update-space", async (event, id, updates) => {
    const result = this.databaseManager.updateSpace(id, updates);
    if (result?.success && result.space) {
      setImmediate(() => broadcastToWindows("space-synced", result.space));
    }
    return result;
  });

  ipcMain.handle("db-purge-space", async (event, id, options) => {
    if (options?.expectedAuthGeneration !== undefined) {
      const state = tokenStore.getState();
      if (!state.token || state.generation !== options.expectedAuthGeneration) {
        return {
          success: false,
          error: "Authentication context changed before account cleanup",
          code: "AUTH_CONTEXT_CHANGED",
        };
      }
    }
    const result = this.databaseManager.purgeSpace(id, options);
    if (result?.success) {
      if (!result.preservedForOtherAccounts) {
        this._forgetMeetingsOfNotes(result.noteIds);
        for (const note of result.relocatedNotes ?? []) {
          this._asyncMirrorWrite(note);
        }
        for (const noteId of result.noteIds ?? []) {
          this._asyncMirrorDelete(noteId);
        }
      }
      setImmediate(() => {
        broadcastToWindows("space-purged", { spaceId: result.spaceId });
        for (const folderName of result.folderNames ?? []) {
          this._mirrorDeleteFolderIfUnshared(folderName);
        }
      });
    }
    return result;
  });

  ipcMain.handle("db-get-actions", async () => {
    return this.databaseManager.getActions();
  });

  ipcMain.handle("db-get-action", async (event, id) => {
    return this.databaseManager.getAction(id);
  });

  ipcMain.handle("db-create-action", async (event, name, description, prompt, icon, fields) => {
    const result = this.databaseManager.createAction(name, description, prompt, icon, fields);
    if (result?.success && result?.action) {
      setImmediate(() => {
        broadcastToWindows("action-created", result.action);
      });
    }
    return result;
  });

  ipcMain.handle("db-update-action", async (event, id, updates) => {
    const result = this.databaseManager.updateAction(id, updates);
    if (result?.success && result?.action) {
      setImmediate(() => {
        broadcastToWindows("action-updated", result.action);
      });
    }
    return result;
  });

  ipcMain.handle("db-delete-action", async (event, id) => {
    const result = this.databaseManager.deleteAction(id);
    if (result?.success) {
      setImmediate(() => {
        broadcastToWindows("action-deleted", { id });
      });
    }
    return result;
  });

  // Agent conversation handlers
  ipcMain.handle(
    "db-create-agent-conversation",
    async (event, title, noteId, spaceId, folderId) => {
      return this.databaseManager.createAgentConversation(title, noteId, spaceId, folderId);
    }
  );

  ipcMain.handle("db-get-conversations-for-note", async (event, noteId, limit) => {
    return this.databaseManager.getConversationsForNote(noteId, limit);
  });

  ipcMain.handle("db-get-conversations-for-container", async (event, spaceId, folderId, limit) => {
    return this.databaseManager.getConversationsForContainer(spaceId, folderId, limit);
  });

  ipcMain.handle("db-get-agent-conversations", async (event, limit) => {
    return this.databaseManager.getAgentConversations(limit);
  });

  ipcMain.handle("db-get-agent-conversation", async (event, id) => {
    return this.databaseManager.getAgentConversation(id);
  });

  ipcMain.handle("db-delete-agent-conversation", async (event, id) => {
    return this.databaseManager.deleteAgentConversation(id);
  });

  ipcMain.handle("db-update-agent-conversation-title", async (event, id, title) => {
    return this.databaseManager.updateAgentConversationTitle(id, title);
  });

  ipcMain.handle("db-add-agent-message", async (event, conversationId, role, content, metadata) => {
    return this.databaseManager.addAgentMessage(conversationId, role, content, metadata);
  });

  ipcMain.handle("db-get-agent-messages", async (event, conversationId) => {
    return this.databaseManager.getAgentMessages(conversationId);
  });

  ipcMain.handle(
    "db-get-agent-conversations-with-preview",
    async (event, limit, offset, includeArchived) => {
      return this.databaseManager.getAgentConversationsWithPreview(limit, offset, includeArchived);
    }
  );

  ipcMain.handle("db-search-agent-conversations", async (event, query, limit) => {
    return this.databaseManager.searchAgentConversations(query, limit);
  });

  ipcMain.handle("db-archive-agent-conversation", async (event, id) => {
    return this.databaseManager.archiveAgentConversation(id);
  });

  ipcMain.handle("db-unarchive-agent-conversation", async (event, id) => {
    return this.databaseManager.unarchiveAgentConversation(id);
  });

  ipcMain.handle("db-update-agent-conversation-cloud-id", async (event, id, cloudId) => {
    return this.databaseManager.updateAgentConversationCloudId(id, cloudId);
  });
};
