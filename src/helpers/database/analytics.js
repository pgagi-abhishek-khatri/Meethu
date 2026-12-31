const { randomUUID } = require("crypto");
const debugLogger = require("../debugLogger");
// An explicit zone marks an instant this app captured at dictation time. A
// naive timestamp may instead be a sync artifact: upsertTranscriptionFromCloud
// keeps the cloud created_at but lets timestamp default to the local pull, so
// a naive value must never outrank created_at when dating a historical row.
const { hasExplicitTimeZone, parseDbTimestamp } = require("../dbTimestamp");
const {
  ANALYTICS_COUNTER_VERSION,
  ANALYTICS_HISTORY_BACKFILL_VERSION,
  ANALYTICS_HISTORICAL_COUNTER_VERSION,
  countSpokenWords,
  inferHistoricalAnalyticsMode,
  localDateKey,
  summarizeAnalyticsDays,
} = require("../analytics");

module.exports = {
  _ensureAnalyticsHistoryBackfillState(version) {
    this.db
      .prepare(
        `INSERT INTO analytics_history_backfill_state (
           id, version, scanned_through_transcription_id
         ) VALUES (1, ?, 0)
         ON CONFLICT(id) DO UPDATE SET
           version = excluded.version,
           scanned_through_transcription_id = 0
         WHERE analytics_history_backfill_state.version <> excluded.version`
      )
      .run(version);
    return this.db
      .prepare(
        `SELECT version, scanned_through_transcription_id
         FROM analytics_history_backfill_state WHERE id = 1`
      )
      .get();
  },

  getAnalyticsHistoryBackfillState(version = ANALYTICS_HISTORY_BACKFILL_VERSION) {
    try {
      if (!this.db) throw new Error("Database not initialized");
      const safeVersion = Math.max(1, Math.trunc(Number(version)) || 1);
      return this.db.transaction(() => {
        const state = this._ensureAnalyticsHistoryBackfillState(safeVersion);
        const target = this.db
          .prepare("SELECT COALESCE(MAX(id), 0) AS id FROM transcriptions")
          .get();
        return {
          version: safeVersion,
          scannedThroughId: Number(state.scanned_through_transcription_id),
          targetId: Number(target.id),
        };
      })();
    } catch (error) {
      debugLogger.error(
        "Error reading analytics history backfill state",
        { error: error.message },
        "database"
      );
      throw error;
    }
  },

  _invalidateAnalyticsHistoryFromTranscription(id) {
    const resumeBeforeId = Math.max(0, Math.trunc(Number(id)) - 1);
    this.db
      .prepare(
        `INSERT INTO analytics_history_backfill_state (
           id, version, scanned_through_transcription_id
         ) VALUES (1, ?, 0)
         ON CONFLICT(id) DO UPDATE SET
           version = excluded.version,
           scanned_through_transcription_id = CASE
             WHEN analytics_history_backfill_state.version = excluded.version
             THEN MIN(
               analytics_history_backfill_state.scanned_through_transcription_id,
               ?
             )
             ELSE 0
           END`
      )
      .run(ANALYTICS_HISTORY_BACKFILL_VERSION, resumeBeforeId);
  },

  backfillAnalyticsHistoryBatch({
    afterId = 0,
    throughId = null,
    checkpointVersion = null,
    limit = 250,
  } = {}) {
    try {
      if (!this.db) throw new Error("Database not initialized");
      const safeLimit = Math.max(1, Math.min(Math.trunc(Number(limit)) || 250, 1_000));
      const safeAfterId = Math.max(0, Math.trunc(Number(afterId)) || 0);
      const safeThroughId =
        throughId === null || throughId === undefined
          ? null
          : Math.max(0, Math.trunc(Number(throughId)) || 0);
      const safeCheckpointVersion =
        checkpointVersion === null || checkpointVersion === undefined
          ? null
          : Math.max(1, Math.trunc(Number(checkpointVersion)) || 1);

      return this.db.transaction(() => {
        const checkpoint =
          safeCheckpointVersion === null
            ? null
            : this._ensureAnalyticsHistoryBackfillState(safeCheckpointVersion);
        const effectiveAfterId = checkpoint
          ? Number(checkpoint.scanned_through_transcription_id)
          : safeAfterId;
        if (safeThroughId !== null && effectiveAfterId >= safeThroughId) {
          return {
            complete: true,
            nextCursor: effectiveAfterId,
            scanned: 0,
            inserted: 0,
            skipped: 0,
          };
        }

        const clearState = this.db
          .prepare("SELECT cleared_through FROM analytics_device_clear_state WHERE id = 1")
          .get();
        // Legacy SQLite timestamps are completion times without an offset. Once
        // the user has cleared Insights, only a client-captured occurrence time
        // can prove that a historical row happened afterward, so an ambiguous
        // legacy row stays out rather than reviving a cleared counter. That is
        // the eligibility rule below; the boundary on the instant actually
        // written is enforced in the loop, where the chosen value is known.
        const rows = this.db
          .prepare(
            `SELECT transcription.id, transcription.client_transcription_id,
                    transcription.text, transcription.raw_text, transcription.timestamp,
                    transcription.created_at,
                    audio_duration_ms, provider, model
             FROM transcriptions transcription
             WHERE transcription.id > ?
               AND (? IS NULL OR transcription.id <= ?)
               AND transcription.deleted_at IS NULL
               AND transcription.status = 'completed'
               AND TRIM(COALESCE(NULLIF(TRIM(transcription.raw_text), ''), transcription.text, '')) != ''
               AND NOT EXISTS (
                 SELECT 1 FROM analytics_events event
                 WHERE event.event_id = TRIM(transcription.client_transcription_id)
               )
               AND (
                 ? IS NULL
                 OR (
                   (TRIM(transcription.timestamp) LIKE '%Z'
                    OR SUBSTR(TRIM(transcription.timestamp), -6, 1) IN ('+', '-'))
                   AND JULIANDAY(transcription.timestamp) > JULIANDAY(?)
                 )
               )
             ORDER BY transcription.id ASC
             LIMIT ?`
          )
          .all(
            effectiveAfterId,
            safeThroughId,
            safeThroughId,
            clearState?.cleared_through ?? null,
            clearState?.cleared_through ?? null,
            safeLimit
          );

        let inserted = 0;
        let skipped = 0;
        const clearedThrough = clearState ? Date.parse(clearState.cleared_through) : null;
        const insert = this.db.prepare(
          `INSERT INTO analytics_events (
             event_id, account_id, occurred_at, local_date, word_count,
             spoken_duration_ms, mode, provider, model, counter_version, created_at
           ) VALUES (?, NULL, ?, ?, ?, ?, ?, ?, ?, ?, DATETIME(?))
           ON CONFLICT(event_id) DO NOTHING`
        );
        const assignClientId = this.db.prepare(
          `UPDATE transcriptions SET client_transcription_id = ?
           WHERE id = ? AND (client_transcription_id IS NULL OR TRIM(client_transcription_id) = '')`
        );

        for (const row of rows) {
          const sourceText = row.raw_text?.trim() ? row.raw_text : row.text;
          const wordCount = countSpokenWords(sourceText);
          if (wordCount === 0) {
            skipped += 1;
            continue;
          }

          const createdAt = parseDbTimestamp(row.created_at);
          // A naive timestamp can be a sync artifact rather than an occurrence
          // time, so it is never the answer: created_at carries the cloud row's
          // own instant, while timestamp defaulted to the moment of the pull.
          const occurredAt =
            (hasExplicitTimeZone(row.timestamp) ? parseDbTimestamp(row.timestamp) : null) ??
            createdAt;
          // Guessing a date would put an old dictation on today, inflating
          // today's counters and manufacturing a current streak out of a row
          // whose age we could not read. It stays out instead.
          if (!occurredAt) {
            skipped += 1;
            continue;
          }
          // Not a restatement of the query's clear filter: that one decides
          // eligibility from transcription.timestamp, while this guards the
          // instant actually chosen, which may be created_at. It also catches
          // what the SQL shape test cannot -- a bare YYYY-MM-DD reads as zoned
          // there, its day hyphen sitting six characters from the end.
          if (clearedThrough !== null && occurredAt.getTime() <= clearedThrough) {
            skipped += 1;
            continue;
          }

          const eventId = row.client_transcription_id?.trim() || randomUUID();
          if (!row.client_transcription_id?.trim()) assignClientId.run(eventId, row.id);
          const result = insert.run(
            eventId,
            occurredAt.toISOString(),
            localDateKey(occurredAt),
            wordCount,
            Number(row.audio_duration_ms) > 0 ? Number(row.audio_duration_ms) : null,
            inferHistoricalAnalyticsMode(row.provider),
            row.provider || null,
            row.model || null,
            ANALYTICS_HISTORICAL_COUNTER_VERSION,
            (createdAt ?? occurredAt).toISOString()
          );
          if (result.changes > 0) inserted += 1;
          else skipped += 1;
        }

        const complete = rows.length < safeLimit;
        const lastCandidateId =
          rows.length > 0 ? Number(rows[rows.length - 1].id) : effectiveAfterId;
        const nextCursor = complete && safeThroughId !== null ? safeThroughId : lastCandidateId;
        if (checkpoint) {
          this.db
            .prepare(
              `UPDATE analytics_history_backfill_state
               SET scanned_through_transcription_id = ?
               WHERE id = 1 AND version = ?`
            )
            .run(nextCursor, safeCheckpointVersion);
        }

        return {
          complete,
          nextCursor,
          scanned: rows.length,
          inserted,
          skipped,
        };
      })();
    } catch (error) {
      debugLogger.error(
        "Error backfilling analytics history",
        { error: error.message },
        "database"
      );
      throw error;
    }
  },

  recordAnalyticsEvent({
    eventId,
    wordCount,
    occurredAt,
    localDate,
    spokenDurationMs = null,
    mode = "unknown",
    provider = null,
    model = null,
  }) {
    try {
      if (!this.db) throw new Error("Database not initialized");
      if (wordCount === 0) return { success: true, ignored: true };
      // Clear History is device-wide, so an in-flight recording must stay
      // cleared even if its account changes before this late write lands.
      const cleared = this.db
        .prepare(
          `SELECT 1 FROM analytics_device_clear_state
           WHERE id = 1 AND ? <= cleared_through`
        )
        .get(occurredAt);
      if (cleared) return { success: true, ignored: true };
      this.db
        .prepare(
          `INSERT INTO analytics_events (
             event_id, account_id, occurred_at, local_date, word_count,
             spoken_duration_ms, mode, provider, model, counter_version
           ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
           ON CONFLICT(event_id) DO UPDATE SET
             account_id = COALESCE(analytics_events.account_id, excluded.account_id),
             occurred_at = excluded.occurred_at,
             local_date = excluded.local_date,
             word_count = excluded.word_count,
             spoken_duration_ms = COALESCE(
               excluded.spoken_duration_ms,
               analytics_events.spoken_duration_ms
             ),
             mode = excluded.mode,
             provider = COALESCE(excluded.provider, analytics_events.provider),
             model = COALESCE(excluded.model, analytics_events.model),
             counter_version = excluded.counter_version,
             sync_status = 'pending'
           WHERE analytics_events.deleted_at IS NULL`
        )
        .run(
          eventId,
          this.activeAccountId,
          occurredAt,
          localDate,
          wordCount,
          Number(spokenDurationMs) > 0 ? Number(spokenDurationMs) : null,
          mode,
          provider,
          model,
          ANALYTICS_COUNTER_VERSION
        );
      return { success: true, eventId };
    } catch (error) {
      debugLogger.error("Error recording analytics event", { error: error.message }, "database");
      throw error;
    }
  },

  getAnalyticsSummary() {
    try {
      if (!this.db) throw new Error("Database not initialized");
      // Grouped in SQL so the row count is bounded by distinct days rather than
      // by dictations; summarizeAnalyticsDays still owns every derived figure.
      // Device-scoped by design: account_id only attributes rows for cloud
      // sync, so filtering on it here would blank the view on every sign-out.
      const days = this.db
        .prepare(
          `SELECT local_date AS date,
                  SUM(word_count) AS words,
                  COUNT(*) AS dictations,
                  SUM(CASE WHEN spoken_duration_ms > 0 THEN spoken_duration_ms ELSE 0 END)
                    AS spokenDurationMs,
                  SUM(CASE WHEN spoken_duration_ms > 0 THEN word_count ELSE 0 END)
                    AS coveredWords
           FROM analytics_events
           WHERE deleted_at IS NULL
           GROUP BY local_date`
        )
        .all();
      return summarizeAnalyticsDays(days);
    } catch (error) {
      debugLogger.error("Error reading analytics summary", { error: error.message }, "database");
      throw error;
    }
  },

  analyticsAccountId(expectedAccountId) {
    if (expectedAccountId == null) return this.activeAccountId;
    if (expectedAccountId !== this.activeAccountId) {
      throw Object.assign(new Error("Analytics account context changed"), {
        code: "AUTH_CONTEXT_CHANGED",
      });
    }
    return expectedAccountId;
  },

  getPendingAnalyticsEvents(limit = 200, expectedAccountId) {
    try {
      if (!this.db) throw new Error("Database not initialized");
      const accountId = this.analyticsAccountId(expectedAccountId);
      if (!accountId) return [];
      const safeLimit = Math.max(1, Math.min(Number(limit) || 200, 200));
      // The projection is the wire shape: AnalyticsService posts these rows
      // verbatim, so every column here has to satisfy the batch endpoint's
      // event schema -- occurred_at included, which that schema requires
      // alongside local_date. Exact events go first so rejected historical
      // rows cannot block current activity during an API rollback.
      return this.db
        .prepare(
          `SELECT event_id, occurred_at, local_date, word_count, spoken_duration_ms,
                  mode, provider, model, counter_version
           FROM analytics_events
           WHERE account_id = ? AND sync_status = 'pending' AND deleted_at IS NULL
           ORDER BY (counter_version = 0) ASC, occurred_at ASC LIMIT ?`
        )
        .all(accountId, safeLimit);
    } catch (error) {
      debugLogger.error("Error reading pending analytics", { error: error.message }, "database");
      throw error;
    }
  },

  markAnalyticsEventsSynced(eventIds, expectedAccountId) {
    try {
      if (!this.db) throw new Error("Database not initialized");
      const accountId = this.analyticsAccountId(expectedAccountId);
      if (!accountId || !Array.isArray(eventIds) || eventIds.length === 0) {
        return { success: true, updated: 0 };
      }
      const placeholders = eventIds.map(() => "?").join(", ");
      const result = this.db
        .prepare(
          `UPDATE analytics_events SET sync_status = 'synced'
           WHERE account_id = ? AND deleted_at IS NULL
             AND event_id IN (${placeholders})`
        )
        .run(accountId, ...eventIds);
      return { success: true, updated: result.changes };
    } catch (error) {
      debugLogger.error("Error marking analytics synced", { error: error.message }, "database");
      throw error;
    }
  },

  getPendingAnalyticsDeletes(limit = 200, expectedAccountId) {
    try {
      if (!this.db) throw new Error("Database not initialized");
      const accountId = this.analyticsAccountId(expectedAccountId);
      if (!accountId) return [];
      const safeLimit = Math.max(1, Math.min(Number(limit) || 200, 200));
      return this.db
        .prepare(
          `SELECT event_id FROM analytics_events
           WHERE account_id = ? AND deleted_at IS NOT NULL AND sync_status = 'pending'
           ORDER BY occurred_at ASC LIMIT ?`
        )
        .all(accountId, safeLimit);
    } catch (error) {
      debugLogger.error(
        "Error reading pending analytics deletes",
        { error: error.message },
        "database"
      );
      throw error;
    }
  },

  hardDeleteAnalyticsEvents(eventIds, expectedAccountId) {
    try {
      if (!this.db) throw new Error("Database not initialized");
      const accountId = this.analyticsAccountId(expectedAccountId);
      if (!accountId || !Array.isArray(eventIds) || eventIds.length === 0) {
        return { success: true, deleted: 0 };
      }
      const placeholders = eventIds.map(() => "?").join(", ");
      const result = this.db
        .prepare(
          `DELETE FROM analytics_events
           WHERE account_id = ? AND deleted_at IS NOT NULL
             AND event_id IN (${placeholders})`
        )
        .run(accountId, ...eventIds);
      return { success: true, deleted: result.changes };
    } catch (error) {
      debugLogger.error(
        "Error deleting synced analytics tombstones",
        { error: error.message },
        "database"
      );
      throw error;
    }
  },

  getPendingAnalyticsClear(expectedAccountId) {
    if (!this.db) throw new Error("Database not initialized");
    const accountId = this.analyticsAccountId(expectedAccountId);
    if (!accountId) return null;
    return (
      this.db
        .prepare(
          `SELECT cleared_through FROM analytics_clear_requests
           WHERE account_id = ? AND synced = 0`
        )
        .get(accountId) ?? null
    );
  },

  completeAnalyticsClear(clearedThrough, expectedAccountId) {
    if (!this.db) throw new Error("Database not initialized");
    const accountId = this.analyticsAccountId(expectedAccountId);
    if (!accountId || typeof clearedThrough !== "string") {
      return { success: false, deleted: 0 };
    }

    const complete = this.db.transaction(() => {
      const request = this.db
        .prepare(
          `UPDATE analytics_clear_requests SET synced = 1
           WHERE account_id = ? AND cleared_through = ? AND synced = 0`
        )
        .run(accountId, clearedThrough);
      if (request.changes === 0) return 0;
      return this.db
        .prepare(
          `DELETE FROM analytics_events
           WHERE account_id = ? AND occurred_at <= ?`
        )
        .run(accountId, clearedThrough).changes;
    });
    return { success: true, deleted: complete() };
  },

  countUnclaimedAnalyticsEvents() {
    if (!this.db) throw new Error("Database not initialized");
    return this.db
      .prepare(
        "SELECT COUNT(*) AS count FROM analytics_events WHERE account_id IS NULL AND deleted_at IS NULL"
      )
      .get().count;
  },

  // Everything turning Insights sync on would upload: this account's queued
  // rows plus the pre-sign-in ones the prompt offers to claim.
  //
  // The claim count alone is not that number and badly understates it. Every
  // dictation made while signed in is already attributed to the account, so a
  // user who had been signed in for months had nothing "unclaimed" — the
  // consent prompt never opened, and flipping the toggle uploaded their entire
  // history in one pass.
  countAnalyticsEventsAwaitingUpload(expectedAccountId) {
    if (!this.db) throw new Error("Database not initialized");
    const accountId = this.analyticsAccountId(expectedAccountId);
    return this.db
      .prepare(
        `SELECT COUNT(*) AS count FROM analytics_events
         WHERE deleted_at IS NULL AND sync_status <> 'synced'
           AND (account_id IS NULL OR account_id = ?)`
      )
      .get(accountId).count;
  },

  // Device-local rows stay unattributed until the signed-in user explicitly
  // asks for them, so signing in never silently adopts someone else's history.
  claimAnonymousAnalyticsEvents(expectedAccountId) {
    try {
      if (!this.db) throw new Error("Database not initialized");
      const accountId =
        typeof expectedAccountId === "string" && expectedAccountId.trim().length > 0
          ? expectedAccountId.trim()
          : null;
      if (!accountId || accountId !== this.activeAccountId) {
        return { success: false, claimed: 0 };
      }
      const result = this.db
        .prepare(
          "UPDATE analytics_events SET account_id = ? WHERE account_id IS NULL AND deleted_at IS NULL"
        )
        .run(accountId);
      return { success: true, claimed: result.changes };
    } catch (error) {
      debugLogger.error("Error claiming analytics events", { error: error.message }, "database");
      throw error;
    }
  },
};
