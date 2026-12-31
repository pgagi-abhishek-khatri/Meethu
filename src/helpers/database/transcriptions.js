const { randomUUID } = require("crypto");
const debugLogger = require("../debugLogger");
// An explicit zone marks an instant this app captured at dictation time. A
// naive timestamp may instead be a sync artifact: upsertTranscriptionFromCloud
// keeps the cloud created_at but lets timestamp default to the local pull, so
// a naive value must never outrank created_at when dating a historical row.
const { toDbTimestamp } = require("../dbTimestamp");

module.exports = {
  saveTranscription(
    text,
    rawText = null,
    {
      status = "completed",
      errorMessage = null,
      errorCode = null,
      routeKind = null,
      clientTranscriptionId = randomUUID(),
      analyticsOccurredAt = null,
    } = {}
  ) {
    try {
      if (!this.db) {
        throw new Error("Database not initialized");
      }
      // With an occurrence time this column carries when the dictation was
      // spoken rather than when the row was written -- earlier by the length
      // of the recording plus transcription. History reads it through
      // normalizeDbDate, which already branches on a trailing zone.
      // Keep the existing SQLite-friendly separator so mixed old/new rows
      // continue to sort chronologically, while the trailing Z marks this as
      // an exact client-captured instant for clear-state reconciliation.
      const occurredAt = toDbTimestamp(analyticsOccurredAt);
      const stmt = this.db.prepare(
        `INSERT INTO transcriptions (
           text, raw_text, status, error_message, error_code, route_kind,
           client_transcription_id, timestamp
         ) VALUES (?, ?, ?, ?, ?, ?, ?, COALESCE(?, CURRENT_TIMESTAMP))`
      );
      const result = stmt.run(
        text,
        rawText,
        status,
        errorMessage,
        errorCode,
        routeKind,
        clientTranscriptionId,
        occurredAt
      );

      const fetchStmt = this.db.prepare("SELECT * FROM transcriptions WHERE id = ?");
      const transcription = fetchStmt.get(result.lastInsertRowid);

      return { id: result.lastInsertRowid, success: true, transcription };
    } catch (error) {
      debugLogger.error("Error saving transcription", { error: error.message }, "database");
      throw error;
    }
  },

  getTranscriptions(limit = 50, { includeDiscarded = false } = {}) {
    try {
      if (!this.db) {
        throw new Error("Database not initialized");
      }
      const statusFilter = includeDiscarded ? "" : " AND status != 'discarded'";
      const stmt = this.db.prepare(
        `SELECT * FROM transcriptions WHERE deleted_at IS NULL${statusFilter} ORDER BY timestamp DESC LIMIT ?`
      );
      const transcriptions = stmt.all(limit);
      return transcriptions;
    } catch (error) {
      debugLogger.error("Error getting transcriptions", { error: error.message }, "database");
      throw error;
    }
  },

  clearTranscriptions() {
    try {
      if (!this.db) {
        throw new Error("Database not initialized");
      }
      const tombstone = this.db.prepare(
        "UPDATE transcriptions SET deleted_at = datetime('now'), sync_status = 'pending' WHERE cloud_id IS NOT NULL AND deleted_at IS NULL"
      );
      const hardDelete = this.db.prepare("DELETE FROM transcriptions WHERE cloud_id IS NULL");
      // One rule decides every row: a counter the cloud never received is
      // erased outright, and only a counter it did receive leaves a tombstone
      // behind for the delete pusher.
      //
      // It matters in both directions. Tombstoning a row that was never
      // uploaded sent its event id to the server on the next pass — for an
      // account that never turned Insights sync on, that was the only
      // analytics traffic it ever produced, and the server stores a row per id
      // it is asked to delete. Hard-deleting a row that *was* uploaded stranded
      // it in the cloud with nothing left on the device to erase it, which is
      // what signing out before clearing used to do.
      //
      // Scope follows the credentials: only the active account can be erased
      // remotely, so another account's synced rows keep their tombstones until
      // that account signs in here again.
      const hardDeleteLocalAnalytics = this.db.prepare(
        `DELETE FROM analytics_events
         WHERE account_id IS NULL OR (sync_status <> 'synced' AND deleted_at IS NULL)`
      );
      const tombstoneSyncedAnalytics = this.db.prepare(
        `UPDATE analytics_events
         SET deleted_at = ?, sync_status = 'pending'
         WHERE sync_status = 'synced' AND deleted_at IS NULL`
      );
      const countSyncedAnalytics = this.db.prepare(
        "SELECT COUNT(*) AS count FROM analytics_events WHERE account_id = ? AND sync_status = 'synced'"
      );
      const queueAnalyticsClear = this.db.prepare(
        `INSERT INTO analytics_clear_requests (account_id, cleared_through, synced)
         VALUES (?, ?, 0)
         ON CONFLICT(account_id) DO UPDATE SET
           cleared_through = MAX(analytics_clear_requests.cleared_through, excluded.cleared_through),
           synced = 0`
      );
      const updateDeviceClearState = this.db.prepare(
        `INSERT INTO analytics_device_clear_state (id, cleared_through)
         VALUES (1, ?)
         ON CONFLICT(id) DO UPDATE SET
           cleared_through = MAX(analytics_device_clear_state.cleared_through, excluded.cleared_through)`
      );
      const clearedThrough = new Date().toISOString();
      const clearAll = this.db.transaction(() => {
        const cleared = tombstone.run().changes + hardDelete.run().changes;
        updateDeviceClearState.run(clearedThrough);
        // The account-wide cutoff is what erases rows this device no longer
        // has — another device's uploads. It is only meaningful once this
        // account has actually put something in the cloud; queueing it for an
        // account that never synced would be a bare request to the analytics
        // API from a user who never opted in.
        const hasSyncedRows =
          this.activeAccountId && countSyncedAnalytics.get(this.activeAccountId).count > 0;
        tombstoneSyncedAnalytics.run(clearedThrough);
        hardDeleteLocalAnalytics.run();
        if (hasSyncedRows) {
          queueAnalyticsClear.run(this.activeAccountId, clearedThrough);
        }
        return cleared;
      });
      return { cleared: clearAll(), success: true };
    } catch (error) {
      debugLogger.error("Error clearing transcriptions", { error: error.message }, "database");
      throw error;
    }
  },

  /** Purges transcriptions and their Insights counters older than the retention window.
   *  Returns the affected transcription ids so callers can drop the matching audio files.
   *  Runs even with no expired transcriptions: counters outlive tombstoned rows. */
  deleteTranscriptionsExpiredBefore(retentionDays) {
    try {
      if (!this.db) {
        throw new Error("Database not initialized");
      }
      // Resolve the cutoff once so the ids we report are exactly the rows we purge.
      const cutoff = this.db
        .prepare("SELECT datetime('now', ?) AS cutoff")
        .get(`-${retentionDays} days`).cutoff;
      const expired = this.db
        .prepare("SELECT id FROM transcriptions WHERE deleted_at IS NULL AND created_at < ?")
        .all(cutoff)
        .map((row) => row.id);

      const tombstone = this.db.prepare(
        "UPDATE transcriptions SET deleted_at = datetime('now'), sync_status = 'pending' WHERE cloud_id IS NOT NULL AND deleted_at IS NULL AND created_at < ?"
      );
      const hardDelete = this.db.prepare(
        "DELETE FROM transcriptions WHERE cloud_id IS NULL AND created_at < ?"
      );
      // Counters follow the transcripts they describe, on the same cutoff and
      // in the same transaction. Matched on created_at, never occurred_at:
      // created_at uses the same SQLite timestamp format as the cutoff.
      //
      // Same rule as clearTranscriptions: only a row the cloud actually holds
      // leaves a tombstone. Attribution alone is not enough — every dictation
      // made while signed in carries an account_id whether or not Insights
      // sync was ever turned on, so tombstoning on that basis shipped the event
      // ids of a user who never opted in.
      const tombstoneSyncedAnalytics = this.db.prepare(
        `UPDATE analytics_events
         SET deleted_at = datetime('now'), sync_status = 'pending'
         WHERE sync_status = 'synced' AND deleted_at IS NULL AND created_at < ?`
      );
      const purgeUnsyncedAnalytics = this.db.prepare(
        `DELETE FROM analytics_events
         WHERE (account_id IS NULL OR sync_status <> 'synced')
           AND deleted_at IS NULL AND created_at < ?`
      );
      let analyticsPurged = 0;
      this.db.transaction(() => {
        tombstone.run(cutoff);
        hardDelete.run(cutoff);
        analyticsPurged =
          tombstoneSyncedAnalytics.run(cutoff).changes + purgeUnsyncedAnalytics.run(cutoff).changes;
      })();
      return { ids: expired, analyticsPurged };
    } catch (error) {
      debugLogger.error(
        "Error purging expired transcriptions",
        { error: error.message },
        "database"
      );
      throw error;
    }
  },

  deleteTranscription(id) {
    try {
      if (!this.db) {
        throw new Error("Database not initialized");
      }
      const row = this.db
        .prepare("SELECT cloud_id, deleted_at FROM transcriptions WHERE id = ?")
        .get(id);
      if (!row || row.deleted_at) return { success: false, id };
      const stmt = row.cloud_id
        ? this.db.prepare(
            "UPDATE transcriptions SET deleted_at = datetime('now'), sync_status = 'pending' WHERE id = ? AND deleted_at IS NULL"
          )
        : this.db.prepare("DELETE FROM transcriptions WHERE id = ?");
      const result = stmt.run(id);
      return { success: result.changes > 0, id };
    } catch (error) {
      debugLogger.error("Error deleting transcription", { error: error.message }, "database");
      throw error;
    }
  },

  updateTranscriptionText(id, text, rawText) {
    try {
      if (!this.db) throw new Error("Database not initialized");
      const stmt = this.db.prepare("UPDATE transcriptions SET text = ?, raw_text = ? WHERE id = ?");
      this.db.transaction(() => {
        const existing = this.db
          .prepare("SELECT text, raw_text FROM transcriptions WHERE id = ?")
          .get(id);
        if (existing && (existing.text !== text || existing.raw_text !== rawText)) {
          this._invalidateAnalyticsHistoryFromTranscription(id);
        }
        stmt.run(text, rawText, id);
      })();
      return { success: true };
    } catch (error) {
      debugLogger.error("Error updating transcription text", { error: error.message }, "database");
      throw error;
    }
  },

  updateTranscriptionStatus(id, status, errorMessage = null, errorCode = null) {
    try {
      if (!this.db) throw new Error("Database not initialized");
      const stmt = this.db.prepare(
        "UPDATE transcriptions SET status = ?, error_message = ?, error_code = ? WHERE id = ?"
      );
      this.db.transaction(() => {
        const existing = this.db.prepare("SELECT status FROM transcriptions WHERE id = ?").get(id);
        if (existing && existing.status !== status && status === "completed") {
          this._invalidateAnalyticsHistoryFromTranscription(id);
        }
        stmt.run(status, errorMessage, errorCode, id);
      })();
      return { success: true };
    } catch (error) {
      debugLogger.error(
        "Error updating transcription status",
        { error: error.message },
        "database"
      );
      throw error;
    }
  },

  getTranscriptionById(id) {
    try {
      if (!this.db) throw new Error("Database not initialized");
      const stmt = this.db.prepare("SELECT * FROM transcriptions WHERE id = ?");
      return stmt.get(id) || null;
    } catch (error) {
      debugLogger.error("Error getting transcription by id", { error: error.message }, "database");
      throw error;
    }
  },

  clearAudioFlags(ids) {
    try {
      if (!this.db) throw new Error("Database not initialized");
      if (!ids || ids.length === 0) return { success: true };
      const transaction = this.db.transaction((idList) => {
        const stmt = this.db.prepare("UPDATE transcriptions SET has_audio = 0 WHERE id = ?");
        for (const id of idList) {
          stmt.run(id);
        }
      });
      transaction(ids);
      return { success: true };
    } catch (error) {
      debugLogger.error("Error clearing audio flags", { error: error.message }, "database");
      throw error;
    }
  },

  getPendingTranscriptions() {
    try {
      if (!this.db) throw new Error("Database not initialized");
      return this.db
        .prepare(
          "SELECT * FROM transcriptions WHERE sync_status = 'pending' AND deleted_at IS NULL"
        )
        .all();
    } catch (error) {
      debugLogger.error(
        "Error getting pending transcriptions",
        { error: error.message },
        "database"
      );
      throw error;
    }
  },

  getPendingTranscriptionDeletes() {
    try {
      if (!this.db) throw new Error("Database not initialized");
      return this.db
        .prepare(
          "SELECT * FROM transcriptions WHERE deleted_at IS NOT NULL AND cloud_id IS NOT NULL AND sync_status = 'pending'"
        )
        .all();
    } catch (error) {
      debugLogger.error(
        "Error getting pending transcription deletes",
        { error: error.message },
        "database"
      );
      throw error;
    }
  },

  hardDeleteTranscription(id) {
    try {
      if (!this.db) throw new Error("Database not initialized");
      const result = this.db.prepare("DELETE FROM transcriptions WHERE id = ?").run(id);
      return { success: result.changes > 0, id };
    } catch (error) {
      debugLogger.error("Error hard deleting transcription", { error: error.message }, "database");
      throw error;
    }
  },

  getTranscriptionByClientId(clientId) {
    try {
      if (!this.db) throw new Error("Database not initialized");
      return (
        this.db
          .prepare("SELECT * FROM transcriptions WHERE client_transcription_id = ?")
          .get(clientId) || null
      );
    } catch (error) {
      debugLogger.error(
        "Error getting transcription by client id",
        { error: error.message },
        "database"
      );
      throw error;
    }
  },

  upsertTranscriptionFromCloud(cloudTranscription) {
    try {
      if (!this.db) throw new Error("Database not initialized");
      const text = cloudTranscription.text ?? "";
      const rawText = cloudTranscription.raw_text || null;
      const status = cloudTranscription.status || "completed";
      // timestamp is what the history list sorts and groups on, so it takes the
      // cloud row's own instant rather than defaulting to the moment of the
      // pull -- which would land a whole archive at "now", above everything
      // spoken since. Deliberately not in the conflict update: a row this
      // device recorded already carries the recording's start time, which is
      // more precise than the cloud's creation time for the same dictation.
      //
      // The separator is normalized because that sort is a TEXT comparison and
      // the API sends ISO 8601: "T" (0x54) outranks the space (0x20) every
      // locally written row uses, so a raw cloud value would sort above every
      // local dictation from the same UTC day whatever the hour.
      const cloudOccurredAt = toDbTimestamp(cloudTranscription.created_at);
      const stmt = this.db.prepare(`
        INSERT INTO transcriptions (client_transcription_id, cloud_id, text, raw_text, status, sync_status, created_at, timestamp)
        VALUES (?, ?, ?, ?, ?, 'synced', ?, COALESCE(?, CURRENT_TIMESTAMP))
        ON CONFLICT(client_transcription_id) DO UPDATE SET
          cloud_id = excluded.cloud_id,
          text = excluded.text,
          raw_text = excluded.raw_text,
          status = excluded.status,
          sync_status = 'synced'
      `);
      return this.db.transaction(() => {
        const existing = this.db
          .prepare(
            `SELECT id, text, raw_text, status FROM transcriptions
             WHERE client_transcription_id = ?`
          )
          .get(cloudTranscription.client_transcription_id);
        if (
          existing &&
          (existing.text !== text || existing.raw_text !== rawText || existing.status !== status)
        ) {
          this._invalidateAnalyticsHistoryFromTranscription(existing.id);
        }
        stmt.run(
          cloudTranscription.client_transcription_id,
          cloudTranscription.id,
          text,
          rawText,
          status,
          cloudTranscription.created_at,
          cloudOccurredAt
        );
        return this.db
          .prepare("SELECT * FROM transcriptions WHERE client_transcription_id = ?")
          .get(cloudTranscription.client_transcription_id);
      })();
    } catch (error) {
      debugLogger.error(
        "Error upserting transcription from cloud",
        { error: error.message },
        "database"
      );
      throw error;
    }
  },

  markTranscriptionSynced(id, cloudId) {
    try {
      if (!this.db) throw new Error("Database not initialized");
      this.db
        .prepare("UPDATE transcriptions SET sync_status = 'synced', cloud_id = ? WHERE id = ?")
        .run(cloudId, id);
      return { success: true };
    } catch (error) {
      debugLogger.error("Error marking transcription synced", { error: error.message }, "database");
      throw error;
    }
  },
};
