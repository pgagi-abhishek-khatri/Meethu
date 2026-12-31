const { ipcMain } = require("electron");
const debugLogger = require("../debugLogger");
const { broadcastToWindows } = require("../windowBroadcast");
const tokenStore = require("../tokenStore");
const { createRetentionSettingsHandler } = require("../retentionSettings");

// Analytics uploads cross two asynchronous boundaries: renderer -> main and
// main -> cloud. Pin every local queue operation to the same authenticated
// account generation so a delayed pass cannot adopt a replacement session.
function assertAnalyticsSyncContext(context) {
  if (context == null) return null;
  const state = tokenStore.getState();
  if (
    typeof context !== "object" ||
    typeof context.accountId !== "string" ||
    context.accountId.length === 0 ||
    !Number.isInteger(context.authGeneration) ||
    !state.token ||
    state.generation !== context.authGeneration
  ) {
    throw Object.assign(new Error("Authentication context changed during analytics sync"), {
      code: "AUTH_CONTEXT_CHANGED",
    });
  }
  return context.accountId;
}

// Called with the IPCHandlers instance as `this`.
module.exports = function registerAnalytics() {
  ipcMain.handle("analytics-record-event", async (_event, input) => {
    // The renderer only warns when this write fails, then saves the
    // transcription as completed anyway -- leaving a row the backfill is
    // the only thing that will ever reconcile.
    const result = this.databaseManager.recordAnalyticsEvent(input);
    // Dictation and the control panel are separate renderers, so the
    // Insights view can only learn about a new event through the main process.
    if (result?.success && !result.ignored) {
      setImmediate(() => {
        broadcastToWindows("analytics-changed");
      });
    }
    return result;
  });

  ipcMain.handle("analytics-get-summary", async () => {
    await this._ensureAnalyticsHistoryBackfilled();
    return this.databaseManager.getAnalyticsSummary();
  });

  ipcMain.handle("analytics-get-pending", async (_event, limit, context) => {
    const accountId = assertAnalyticsSyncContext(context);
    await this._ensureAnalyticsHistoryBackfilled();
    return this.databaseManager.getPendingAnalyticsEvents(limit, accountId);
  });

  ipcMain.handle("analytics-mark-synced", async (_event, eventIds, context) => {
    const accountId = assertAnalyticsSyncContext(context);
    return this.databaseManager.markAnalyticsEventsSynced(eventIds, accountId);
  });

  ipcMain.handle("analytics-get-pending-deletes", async (_event, limit, context) => {
    const accountId = assertAnalyticsSyncContext(context);
    return this.databaseManager.getPendingAnalyticsDeletes(limit, accountId);
  });

  ipcMain.handle("analytics-hard-delete", async (_event, eventIds, context) => {
    const accountId = assertAnalyticsSyncContext(context);
    return this.databaseManager.hardDeleteAnalyticsEvents(eventIds, accountId);
  });

  ipcMain.handle("analytics-get-pending-clear", async (_event, context) => {
    const accountId = assertAnalyticsSyncContext(context);
    return this.databaseManager.getPendingAnalyticsClear(accountId);
  });

  ipcMain.handle("analytics-complete-clear", async (_event, clearedThrough, context) => {
    const accountId = assertAnalyticsSyncContext(context);
    return this.databaseManager.completeAnalyticsClear(clearedThrough, accountId);
  });

  ipcMain.handle("analytics-count-unclaimed", async (_event, context) => {
    assertAnalyticsSyncContext(context);
    await this._ensureAnalyticsHistoryBackfilled();
    return this.databaseManager.countUnclaimedAnalyticsEvents();
  });

  ipcMain.handle("analytics-count-awaiting-upload", async (_event, context) => {
    const accountId = assertAnalyticsSyncContext(context);
    await this._ensureAnalyticsHistoryBackfilled();
    return this.databaseManager.countAnalyticsEventsAwaitingUpload(accountId);
  });

  ipcMain.handle("analytics-claim-anonymous", async (_event, accountId, expectedAuthGeneration) => {
    const state = tokenStore.getState();
    if (!state.token || state.generation !== expectedAuthGeneration) {
      return { success: false, claimed: 0, code: "AUTH_CONTEXT_CHANGED" };
    }
    const result = this.databaseManager.claimAnonymousAnalyticsEvents(accountId);
    // Claimed rows are only pushed by the Insights view's reload, and the
    // claim itself changes nothing it renders, so tell it to reload.
    if (result?.claimed > 0) {
      setImmediate(() => {
        broadcastToWindows("analytics-changed");
      });
    }
    return result;
  });

  ipcMain.handle("db-delete-transcription", async (event, id) => {
    return this.deleteTranscriptionInternal(id);
  });

  ipcMain.handle("get-audio-storage-usage", async () => {
    return this.audioStorageManager.getStorageUsage();
  });

  ipcMain.on(
    "retention-settings-changed",
    createRetentionSettingsHandler({
      getCurrentSettings: () => this._retentionSettings,
      getOwner: () => this.windowManager.mainWindow?.webContents,
      hasSynced: () => this._retentionSettingsSynced,
      onSettingsChanged: (settings) => {
        this._retentionSettings = settings;
        this._retentionSettingsSynced = true;
        this._runRetentionCleanup();
        // First point at which the local-history switch is known to be real.
        // After the sweep, so expired transcripts are gone before they can be
        // reconstructed into counters the sweep would only have to purge.
        void this._ensureAnalyticsHistoryBackfilled();
      },
    })
  );

  ipcMain.handle("delete-all-audio", async () => {
    const result = this.audioStorageManager.deleteAllAudio();
    try {
      const rows = this.databaseManager.db
        .prepare("SELECT id FROM transcriptions WHERE has_audio = 1")
        .all();
      if (rows.length > 0) {
        this.databaseManager.clearAudioFlags(rows.map((r) => r.id));
      }
    } catch (error) {
      debugLogger.error(
        "Failed to clear audio flags after delete-all",
        { error: error.message },
        "audio-storage"
      );
    }
    return result;
  });

  ipcMain.handle("get-transcription-by-id", async (event, id) => {
    return this.databaseManager.getTranscriptionById(id);
  });
};
