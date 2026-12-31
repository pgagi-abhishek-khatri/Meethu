const {
  NOTE_TEXT_FIELDS,
  SUMMARY_CLEARED_METADATA,
  SUMMARY_METADATA,
  clearedNoteFields,
  cloudTextUpdates,
  hasNoteRevision,
  hasPendingNoteClear,
} = require("../noteFieldSync");
const noteUndo = require("../noteUndo");
const debugLogger = require("../debugLogger");
const { normalizeStoredSpeakerCount } = require("../speakerCount");
const { rowMatchesSnapshot } = require("./shared");

// Every local field a note create (POST) carries; the acknowledgement compares
// these atomically against the pushed snapshot. Must mirror NotePushSnapshot
// in src/types/electron.ts.
const NOTE_CREATE_ACK_FIELDS = [
  "client_note_id",
  "title",
  "content",
  "enhanced_content",
  "content_sync_operation",
  "enhanced_content_sync_operation",
  "content_edit_generation",
  "enhanced_content_edit_generation",
  "enhancement_prompt",
  "enhancement_template_id",
  "enhanced_at_content_hash",
  "note_type",
  "source_file",
  "audio_duration_seconds",
  "folder_id",
  "space_id",
  "transcript",
  "calendar_event_id",
  "participants",
  "diarization_enabled",
  "expected_speaker_count",
  "created_at",
  "updated_at",
  "sync_status",
  "deleted_at",
];

// A PATCH additionally pins the server base and any pending scope retraction.
const NOTE_PATCH_ACK_FIELDS = [
  ...NOTE_CREATE_ACK_FIELDS,
  "cloud_updated_at",
  "cloud_revision",
  "left_team",
];

function noteTextMatchesSnapshot(row, snapshot, field) {
  return rowMatchesSnapshot(row, snapshot, [
    field,
    `${field}_sync_operation`,
    `${field}_edit_generation`,
    ...(field === "enhanced_content" ? SUMMARY_METADATA : []),
  ]);
}

// An applied create acknowledges the submitted sets, even if the server kept
// a clear instead. Later edits and undelivered clears still belong to this device.
function acknowledgedCreateTextUpdates(current, snapshot, cloudNote) {
  const fields = NOTE_TEXT_FIELDS.filter(
    (field) =>
      snapshot[`${field}_sync_operation`] !== "clear" &&
      noteTextMatchesSnapshot(current, snapshot, field)
  );
  return {
    ...cloudTextUpdates(current, cloudNote, fields),
    ...Object.fromEntries(fields.map((field) => [`${field}_sync_operation`, null])),
  };
}

module.exports = {
  getPendingNotes(spaceKind = null) {
    try {
      if (!this.db) throw new Error("Database not initialized");
      const accountScope = this._accountScopeCondition("n");
      if (spaceKind != null) {
        // 'team' also returns cloud-backed rows that just LEFT a team: their
        // scope retraction must push even when cloud backup is off (D6).
        const leftTeam =
          spaceKind === "team" ? " OR (n.left_team = 1 AND n.cloud_id IS NOT NULL)" : "";
        return this.db
          .prepare(
            `SELECT n.* FROM notes n JOIN spaces s ON s.id = n.space_id
             WHERE n.sync_status IN ('pending', 'error') AND n.deleted_at IS NULL
               AND ${accountScope.sql} AND (s.kind = ?${leftTeam})`
          )
          .all(...accountScope.params, spaceKind);
      }
      // 'error' rows retry too: a transient failure (e.g. one offline pass)
      // must not strand a note until its next local edit.
      return this.db
        .prepare(
          `SELECT n.* FROM notes n
           WHERE n.sync_status IN ('pending', 'error') AND n.deleted_at IS NULL
             AND ${accountScope.sql}`
        )
        .all(...accountScope.params);
    } catch (error) {
      debugLogger.error("Error getting pending notes", { error: error.message }, "database");
      throw error;
    }
  },

  getPendingNoteDeletes() {
    try {
      if (!this.db) throw new Error("Database not initialized");
      const accountScope = this._accountScopeCondition("n");
      return this.db
        .prepare(
          `SELECT * FROM notes n
           WHERE deleted_at IS NOT NULL AND cloud_id IS NOT NULL
             AND sync_status = 'pending'
             AND ${accountScope.sql}
             AND NOT EXISTS (
               SELECT 1 FROM optimistic_folder_delete_rows r
               WHERE r.entity_type = 'note' AND r.entity_id = n.id
             )`
        )
        .all(...accountScope.params);
    } catch (error) {
      debugLogger.error("Error getting pending note deletes", { error: error.message }, "database");
      throw error;
    }
  },

  getNoteByClientId(clientNoteId) {
    try {
      if (!this.db) throw new Error("Database not initialized");
      const accountScope = this._accountScopeCondition("n");
      return (
        this.db
          .prepare(
            `SELECT n.*,
               EXISTS (
                 SELECT 1 FROM optimistic_folder_delete_rows r
                 WHERE r.entity_type = 'note' AND r.entity_id = n.id
               ) AS folder_delete_pending
             FROM notes n
             WHERE n.client_note_id = ? AND ${accountScope.sql}`
          )
          .get(clientNoteId, ...accountScope.params) || null
      );
    } catch (error) {
      debugLogger.error("Error getting note by client id", { error: error.message }, "database");
      throw error;
    }
  },

  upsertNoteFromCloud(cloudNote, localFolderId, localSpaceId = null) {
    try {
      if (!this.db) throw new Error("Database not initialized");
      const spaceId = localSpaceId ?? this.getPrivateSpaceId();
      const accountId = this._accountIdForSpace(spaceId);
      const existing = this.db
        .prepare("SELECT * FROM notes WHERE client_note_id = ?")
        .get(cloudNote.client_note_id);
      // Rows without an account (created signed out or before attribution) and
      // personal<->team moves are adopted as before; only another account's
      // row or another cloud row is left alone. Never throw: one bad row would
      // abort the whole pull and stall its cursor.
      const otherAccount = existing?.account_id && accountId && existing.account_id !== accountId;
      const otherCloudRow = existing?.cloud_id && existing.cloud_id !== cloudNote.id;
      if (otherAccount || otherCloudRow) {
        debugLogger.warn(
          "Skipping cloud note that belongs to another local row",
          { otherAccount: Boolean(otherAccount), otherCloudRow: Boolean(otherCloudRow) },
          "database"
        );
        // IPC broadcasts every returned note, so a skipped row must stay private.
        return null;
      }
      const versioned = hasNoteRevision(cloudNote.revision);
      // A copy older than the revision this device acknowledged is stale. One
      // without a revision (an API that predates them) applies as before and
      // drops the local revision.
      if (
        versioned &&
        hasNoteRevision(existing?.cloud_revision) &&
        cloudNote.revision < existing.cloud_revision
      )
        return existing;
      const cleared = versioned ? clearedNoteFields(cloudNote) : [];
      const clearsContent = cleared.includes("content");
      const clearsSummary = cleared.includes("enhanced_content");
      cloudNote = { ...cloudNote };
      if (!cloudNote.content?.trim()) cloudNote.content = "";
      if (!cloudNote.enhanced_content?.trim()) cloudNote.enhanced_content = null;
      if (clearsSummary) {
        for (const key of SUMMARY_CLEARED_METADATA) cloudNote[key] = null;
      }
      const hasExplicitCreator = Object.prototype.hasOwnProperty.call(
        cloudNote,
        "created_by_user_id"
      );
      const hasLegacyCreator = Object.prototype.hasOwnProperty.call(cloudNote, "user_id");
      const createdByUserId = hasExplicitCreator ? cloudNote.created_by_user_id : cloudNote.user_id;
      const creatorUpdate =
        hasExplicitCreator || hasLegacyCreator
          ? "excluded.created_by_user_id"
          : "created_by_user_id";
      const hasExplicitUpdater = Object.prototype.hasOwnProperty.call(
        cloudNote,
        "updated_by_user_id"
      );
      const updaterUpdate = hasExplicitUpdater
        ? "excluded.updated_by_user_id"
        : "updated_by_user_id";
      // Sync must never replace non-empty local content/enhanced_content/
      // transcript with an empty cloud value (#1290, the #938 invariant),
      // unless the cloud recorded that empty value as a deliberate clear.
      // The enhancement prompt/hash/template travel with enhanced_content.
      const keepsLocalContent = clearsContent
        ? "0"
        : "COALESCE(excluded.content, '') = '' AND COALESCE(content, '') <> ''";
      const keepsLocalSummary = clearsSummary
        ? "0"
        : "COALESCE(excluded.enhanced_content, '') = '' AND COALESCE(enhanced_content, '') <> ''";
      // An API that predates template ids omits the key; keep the local one.
      const templateIdUpdate = Object.prototype.hasOwnProperty.call(
        cloudNote,
        "enhancement_template_id"
      )
        ? `CASE WHEN ${keepsLocalSummary}
            THEN enhancement_template_id ELSE excluded.enhancement_template_id END`
        : "enhancement_template_id";
      const stmt = this.db.prepare(`
        INSERT INTO notes (client_note_id, cloud_id, title, content, enhanced_content,
          enhancement_prompt, enhancement_template_id, enhanced_at_content_hash, note_type, source_file,
          audio_duration_seconds, transcript, folder_id, space_id, participants, calendar_event_id,
          diarization_enabled, expected_speaker_count, updated_by_user_id, owner_user_id, created_by_user_id, sync_status, created_at, updated_at,
          cloud_updated_at, account_id, cloud_revision)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'synced', ?, ?, ?, ?, ?)
        ON CONFLICT(client_note_id) DO UPDATE SET
          cloud_id = excluded.cloud_id,
          title = excluded.title,
          content = CASE WHEN ${keepsLocalContent}
            THEN content ELSE excluded.content END,
          enhanced_content = CASE WHEN ${keepsLocalSummary}
            THEN enhanced_content ELSE excluded.enhanced_content END,
          enhancement_prompt = CASE WHEN ${keepsLocalSummary}
            THEN enhancement_prompt ELSE excluded.enhancement_prompt END,
          enhancement_template_id = ${templateIdUpdate},
          enhanced_at_content_hash = CASE WHEN ${keepsLocalSummary}
            THEN enhanced_at_content_hash ELSE excluded.enhanced_at_content_hash END,
          transcript = CASE
            WHEN COALESCE(excluded.transcript, '') = '' AND COALESCE(transcript, '') <> ''
            THEN transcript ELSE excluded.transcript END,
          folder_id = excluded.folder_id,
          space_id = excluded.space_id,
          account_id = excluded.account_id,
          participants = COALESCE(excluded.participants, participants),
          calendar_event_id = COALESCE(excluded.calendar_event_id, calendar_event_id),
          diarization_enabled = COALESCE(excluded.diarization_enabled, diarization_enabled),
          expected_speaker_count = COALESCE(excluded.expected_speaker_count, expected_speaker_count),
          updated_by_user_id = ${updaterUpdate},
          owner_user_id = COALESCE(excluded.owner_user_id, owner_user_id),
          created_by_user_id = ${creatorUpdate},
          sync_status = 'synced',
          left_team = 0,
          updated_at = excluded.updated_at,
          cloud_updated_at = excluded.cloud_updated_at,
          cloud_revision = excluded.cloud_revision,
          cloud_create_rejected = 0,
          cloud_create_pending = NULL,
          content_sync_operation = NULL,
          enhanced_content_sync_operation = NULL
      `);
      stmt.run(
        cloudNote.client_note_id,
        cloudNote.id,
        cloudNote.title,
        cloudNote.content,
        cloudNote.enhanced_content || null,
        cloudNote.enhancement_prompt || null,
        cloudNote.enhancement_template_id || null,
        cloudNote.enhanced_at_content_hash || null,
        cloudNote.note_type || "personal",
        cloudNote.source_file || null,
        cloudNote.audio_duration_seconds || null,
        cloudNote.transcript || null,
        localFolderId,
        spaceId,
        cloudNote.participants || null,
        // "" is the cloud's record of a deliberate unlink; NULL means the API
        // omitted the field, which the COALESCE above treats as "keep local".
        cloudNote.calendar_event_id ?? null,
        cloudNote.diarization_enabled ?? null,
        normalizeStoredSpeakerCount(cloudNote.expected_speaker_count),
        cloudNote.updated_by_user_id || null,
        cloudNote.user_id ?? null,
        createdByUserId ?? null,
        cloudNote.created_at,
        cloudNote.updated_at,
        cloudNote.updated_at,
        accountId,
        versioned ? cloudNote.revision : null
      );
      return this.db
        .prepare("SELECT * FROM notes WHERE client_note_id = ?")
        .get(cloudNote.client_note_id);
    } catch (error) {
      debugLogger.error("Error upserting note from cloud", { error: error.message }, "database");
      throw error;
    }
  },

  markNoteSynced(id, cloudId, cloudUpdatedAt = null, ownerUserId = null) {
    try {
      if (!this.db) throw new Error("Database not initialized");
      if (!this.getNote(id)) return { success: false, changes: 0 };
      // cloud_updated_at and owner_user_id are overwritten even with null: a
      // forked row that re-creates under a new cloud_id must not keep the old
      // note's base or its previous owner (a null base settles last-write-wins
      // once; a null owner fails closed until a pull records the real one).
      this.db
        .prepare(
          "UPDATE notes SET sync_status = 'synced', cloud_id = ?, left_team = 0, cloud_updated_at = ?, owner_user_id = ? WHERE id = ?"
        )
        .run(cloudId, cloudUpdatedAt, ownerUserId, id);
      return { success: true };
    } catch (error) {
      debugLogger.error("Error marking note synced", { error: error.message }, "database");
      throw error;
    }
  },

  // A row moved from a team space to Personal while its push was in flight
  // still owes the server a scope retraction for the returned team-side copy.
  _leftTeamDuringPush(snapshotSpaceId, currentSpaceId) {
    const kindOf = this.db.prepare("SELECT kind FROM spaces WHERE id = ?");
    return kindOf.get(snapshotSpaceId)?.kind === "team" &&
      kindOf.get(currentSpaceId)?.kind === "private"
      ? 1
      : 0;
  },

  // A create response arrives after an arbitrary network delay. Adopt it only
  // for the exact local identity that issued the request, and settle only when
  // every pushed field still matches that request's snapshot. A newer edit
  // adopts the cloud identity/base but remains pending. Response metadata is
  // assigned even when null because a fork may still carry the old identity's
  // base/owner. A purge forks the client_note_id, so the relocated Personal
  // row is never mutated. Partial migration creates explicitly opt out of
  // settling so a later full PATCH still delivers fields the POST omitted.
  // writeRejected links a create the server refused without writing it, so
  // the row stays parked until a pull resolves it (cloud_create_rejected).
  acknowledgeNoteCreate(
    id,
    snapshot,
    cloudId,
    cloudUpdatedAt = null,
    ownerUserId = null,
    options = {}
  ) {
    let { settleIfUnchanged = true } = options;
    const {
      cloudRevision = null,
      writeRejected = false,
      cloudNote = null,
      requiresReconciliation = false,
      reconcilePending = false,
    } = options;
    try {
      if (!this.db) throw new Error("Database not initialized");
      if (!this.getNote(id)) {
        return { success: true, outcome: "identity-changed", changes: 0 };
      }
      const expectedClientNoteId = snapshot?.client_note_id;
      if (!expectedClientNoteId || !cloudId) {
        return { success: false, outcome: "unresolved" };
      }

      return this.db.transaction(() => {
        const current = this.db.prepare("SELECT * FROM notes WHERE id = ?").get(id);
        if (!current || current.client_note_id !== expectedClientNoteId) {
          // If the same identity exists under an unexpected numeric row, do
          // not mutate it and do not authorize deletion of its cloud result.
          const identityStillExists = this.db
            .prepare("SELECT 1 FROM notes WHERE client_note_id = ?")
            .get(expectedClientNoteId);
          return {
            success: true,
            outcome: identityStillExists ? "unresolved" : "orphaned",
          };
        }

        if (
          current.cloud_id &&
          !(reconcilePending && current.cloud_create_pending && current.cloud_id === cloudId)
        ) {
          // Concurrent creates should be idempotent and return the same id.
          // A different id is ambiguous, though, so never replace the adopted
          // identity or authorize destructive cleanup in that case.
          return {
            success: true,
            outcome: current.cloud_id === cloudId ? "already-linked" : "unresolved",
          };
        }

        if (reconcilePending && current.cloud_create_pending) {
          const pending = JSON.parse(current.cloud_create_pending);
          snapshot = pending.snapshot;
          settleIfUnchanged = pending.settleIfUnchanged;
          if (!cloudNote) return { success: true, outcome: "awaiting-cloud" };
          if (
            hasNoteRevision(pending.revision) &&
            hasNoteRevision(cloudRevision) &&
            cloudRevision < pending.revision
          )
            return { success: true, outcome: "awaiting-cloud" };
          if (
            !hasNoteRevision(pending.revision) &&
            pending.updatedAt &&
            Date.parse(cloudUpdatedAt) < Date.parse(pending.updatedAt)
          )
            return { success: true, outcome: "awaiting-cloud" };
          const sameReceipt = hasNoteRevision(pending.revision)
            ? cloudRevision === pending.revision
            : Boolean(
                pending.updatedAt && Date.parse(pending.updatedAt) === Date.parse(cloudUpdatedAt)
              );
          if (!sameReceipt) {
            // A pull can already contain another device's newer write. Only
            // an unchanged full create can take it without a conflict choice.
            if (
              !settleIfUnchanged ||
              hasPendingNoteClear(snapshot) ||
              !rowMatchesSnapshot(current, snapshot, NOTE_CREATE_ACK_FIELDS) ||
              options.localSpaceId === undefined
            )
              return { success: true, outcome: "conflict" };
            const note = this.upsertNoteFromCloud(
              {
                ...cloudNote,
                id: cloudId,
                client_note_id: expectedClientNoteId,
                updated_at: cloudUpdatedAt,
                revision: cloudRevision,
              },
              options.localFolderId ?? null,
              options.localSpaceId
            );
            return { success: true, outcome: "synced", note };
          }
        }
        const unchanged = rowMatchesSnapshot(current, snapshot, NOTE_CREATE_ACK_FIELDS);
        const leftTeam = this._leftTeamDuringPush(snapshot.space_id, current.space_id);

        // A metadata-only receipt proves identity, not which text survived
        // the upsert. Save its request and keep every push gated until a pull
        // reconciles that exact receipt (including after restart).
        if (requiresReconciliation) {
          this.db
            .prepare(
              `UPDATE notes SET cloud_id = ?, owner_user_id = ?,
              sync_status = CASE WHEN sync_status = 'synced' THEN 'pending' ELSE sync_status END,
              cloud_create_pending = ?,
              left_team = CASE WHEN ? = 1 THEN 1 ELSE left_team END
            WHERE id = ? AND client_note_id = ?`
            )
            .run(
              cloudId,
              ownerUserId,
              JSON.stringify({
                snapshot: {
                  ...snapshot,
                  sync_status: snapshot.sync_status === "synced" ? "pending" : snapshot.sync_status,
                },
                settleIfUnchanged,
                revision: cloudRevision,
                updatedAt: cloudUpdatedAt,
              }),
              leftTeam,
              id,
              expectedClientNoteId
            );
          return { success: true, outcome: "awaiting-cloud" };
        }

        // A create's submitted set may have been ignored by the server. Take
        // the returned copy only for bundles still equal to that submission,
        // and retire those sets even when another field was edited in flight.
        // POST never delivers a deliberate clear; it still owes a PATCH.
        if (cloudNote && !writeRejected) {
          const adopted = acknowledgedCreateTextUpdates(current, snapshot, cloudNote);
          noteUndo.preserveUnchangedUndo(this, id, Object.keys(adopted), () => {
            this._setNoteColumns(id, adopted);
          });
        }

        // A clear still follows as a revisioned PATCH. A team-to-Personal
        // move stays pending for its scope retraction, even with backup off.
        if (unchanged && settleIfUnchanged && !hasPendingNoteClear(snapshot) && !writeRejected) {
          this.db
            .prepare(
              `UPDATE notes
               SET sync_status = 'synced', cloud_id = ?, left_team = 0,
                   cloud_updated_at = ?, cloud_revision = ?,
                   owner_user_id = ?,
                   content_sync_operation = NULL, enhanced_content_sync_operation = NULL,
                   cloud_create_pending = NULL
               WHERE id = ? AND client_note_id = ?`
            )
            .run(
              cloudId,
              cloudUpdatedAt,
              hasNoteRevision(cloudRevision) ? cloudRevision : null,
              ownerUserId,
              id,
              expectedClientNoteId
            );
          return { success: true, outcome: "synced", ...(cloudNote && { note: this.getNote(id) }) };
        }

        this.db
          .prepare(
            `UPDATE notes
             SET cloud_id = ?,
                 cloud_updated_at = ?, cloud_revision = ?,
                 owner_user_id = ?,
                 sync_status = 'pending', cloud_create_rejected = ?, cloud_create_pending = NULL,
                 left_team = CASE WHEN ? = 1 THEN 1 ELSE left_team END
             WHERE id = ? AND client_note_id = ?`
          )
          .run(
            cloudId,
            cloudUpdatedAt,
            hasNoteRevision(cloudRevision) ? cloudRevision : null,
            ownerUserId,
            writeRejected ? 1 : 0,
            leftTeam,
            id,
            expectedClientNoteId
          );
        return { success: true, outcome: "pending", ...(cloudNote && { note: this.getNote(id) }) };
      })();
    } catch (error) {
      debugLogger.error("Error acknowledging note create", { error: error.message }, "database");
      throw error;
    }
  },

  // A PATCH response belongs to both the local client identity and the cloud
  // identity that issued it. Purge/revocation forks in place, so numeric id
  // alone is never sufficient. An exact pushed snapshot settles; newer work
  // on the same identity remains pending while advancing its server base.
  // cloudNote is the response row: a text field this device pushed without
  // an edit and has not touched since takes the server's copy (see
  // cloudTextUpdates), so the ack never pins a revision over text the server
  // no longer holds (a clear this device missed, or a blank it left out).
  markNoteSyncedIfUnchanged(
    id,
    snapshot,
    expectedCloudId,
    cloudUpdatedAt = null,
    ownerUserId = null,
    cloudRevision = null,
    cloudNote = null
  ) {
    try {
      if (!this.db) throw new Error("Database not initialized");
      if (!this.getNote(id)) {
        return { success: true, outcome: "identity-changed", changes: 0 };
      }
      if (!snapshot?.client_note_id || !expectedCloudId) {
        return { success: false, outcome: "identity-changed", changes: 0 };
      }

      return this.db.transaction(() => {
        const current = this.db.prepare("SELECT * FROM notes WHERE id = ?").get(id);
        if (
          !current ||
          current.client_note_id !== snapshot.client_note_id ||
          current.cloud_id !== expectedCloudId
        ) {
          return { success: true, outcome: "identity-changed", changes: 0 };
        }

        if (current.cloud_create_rejected || current.cloud_create_pending)
          return { success: true, outcome: "pending", changes: 0 };
        // An older response arriving out of order must not regress the
        // revision. A response without one (an API that predates revisions)
        // drops it, so pushes fall back to the timestamp base.
        const incomingRevision = hasNoteRevision(cloudRevision) ? cloudRevision : null;
        if (
          incomingRevision !== null &&
          hasNoteRevision(current.cloud_revision) &&
          incomingRevision < current.cloud_revision
        ) {
          return { success: true, outcome: "pending", changes: 0 };
        }
        const unchanged = rowMatchesSnapshot(current, snapshot, NOTE_PATCH_ACK_FIELDS);
        const adopted = cloudNote
          ? cloudTextUpdates(
              current,
              cloudNote,
              NOTE_TEXT_FIELDS.filter(
                (field) =>
                  !current[`${field}_sync_operation`] &&
                  noteTextMatchesSnapshot(current, snapshot, field)
              )
            )
          : {};
        this._setNoteColumns(id, adopted);
        const note = Object.keys(adopted).length > 0 ? this.getNote(id) : undefined;
        const nextCloudUpdatedAt = (() => {
          if (!cloudUpdatedAt) return current.cloud_updated_at;
          if (!current.cloud_updated_at) return cloudUpdatedAt;
          const incomingMs = Date.parse(cloudUpdatedAt);
          const currentMs = Date.parse(current.cloud_updated_at);
          if (Number.isFinite(incomingMs) && Number.isFinite(currentMs)) {
            return incomingMs > currentMs ? cloudUpdatedAt : current.cloud_updated_at;
          }
          return cloudUpdatedAt > current.cloud_updated_at
            ? cloudUpdatedAt
            : current.cloud_updated_at;
        })();

        if (unchanged) {
          const result = this.db
            .prepare(
              `UPDATE notes
               SET sync_status = 'synced', left_team = 0, content_sync_operation = NULL, enhanced_content_sync_operation = NULL,
                   cloud_updated_at = ?, cloud_revision = ?,
                   owner_user_id = COALESCE(?, owner_user_id)
               WHERE id = ? AND client_note_id = ? AND cloud_id = ?`
            )
            .run(
              nextCloudUpdatedAt,
              incomingRevision,
              ownerUserId,
              id,
              snapshot.client_note_id,
              expectedCloudId
            );
          return { success: true, outcome: "synced", changes: result.changes, note };
        }

        // The delivered PATCH still advances this identity's base; otherwise
        // the next push would 409 against this device's own write. An older
        // response arriving out of order must not regress a newer base. Never
        // run this update for an identity/cloud mismatch.
        this.db
          .prepare(
            `UPDATE notes
             SET cloud_updated_at = ?, cloud_revision = ?,
                 owner_user_id = COALESCE(?, owner_user_id)
             WHERE id = ? AND client_note_id = ? AND cloud_id = ?`
          )
          .run(
            nextCloudUpdatedAt,
            incomingRevision,
            ownerUserId,
            id,
            snapshot.client_note_id,
            expectedCloudId
          );
        return { success: true, outcome: "pending", changes: 0, note };
      })();
    } catch (error) {
      debugLogger.error(
        "Error marking note synced if unchanged",
        { error: error.message },
        "database"
      );
      throw error;
    }
  },

  // Copies the cloud owner onto a local row without touching updated_at or
  // sync_status: an unchanged note skips the last-write-wins upsert but must
  // still gain its owner (the owner_user_id backfill relies on this).
  setNoteOwnerFromCloud(id, ownerUserId) {
    try {
      if (!this.db) throw new Error("Database not initialized");
      if (!this.getNote(id)) return { success: false };
      this.db.prepare("UPDATE notes SET owner_user_id = ? WHERE id = ?").run(ownerUserId, id);
      return { success: true };
    } catch (error) {
      debugLogger.error(
        "Error setting note owner from cloud",
        { error: error.message },
        "database"
      );
      throw error;
    }
  },

  // Live cloud-backed team notes whose owner is still unknown — the UI fails
  // closed on them, so a snapshot backfill runs while any remain.
  countTeamNotesMissingOwner() {
    try {
      if (!this.db) throw new Error("Database not initialized");
      const accountScope = this._accountScopeCondition("n");
      const row = this.db
        .prepare(
          `SELECT COUNT(*) AS count FROM notes n
             JOIN spaces s ON s.id = n.space_id
            WHERE s.kind = 'team' AND n.deleted_at IS NULL
              AND n.cloud_id IS NOT NULL AND n.owner_user_id IS NULL
              AND ${accountScope.sql}`
        )
        .get(...accountScope.params);
      return row?.count ?? 0;
    } catch (error) {
      debugLogger.error(
        "Error counting team notes missing owner",
        { error: error.message },
        "database"
      );
      throw error;
    }
  },

  // Clean cloud-backed notes synced before the server kept revisions. Their
  // server rows may never re-enter a delta pull, so a snapshot pull applies
  // them while any remain. spaceKind narrows like getPendingNotes.
  countNotesMissingRevision(spaceKind = null) {
    try {
      if (!this.db) throw new Error("Database not initialized");
      const accountScope = this._accountScopeCondition("n");
      const row = this.db
        .prepare(
          `SELECT COUNT(*) AS count FROM notes n
             JOIN spaces s ON s.id = n.space_id
            WHERE n.sync_status = 'synced' AND n.deleted_at IS NULL
              AND n.cloud_id IS NOT NULL AND n.cloud_revision IS NULL
              AND (? IS NULL OR s.kind = ?)
              AND ${accountScope.sql}`
        )
        .get(spaceKind, spaceKind, ...accountScope.params);
      return row?.count ?? 0;
    } catch (error) {
      debugLogger.error(
        "Error counting notes missing a revision",
        { error: error.message },
        "database"
      );
      throw error;
    }
  },

  // Records the server revision the user knowingly overwrites ("Keep editing"
  // on the conflict banner, keepLocal) or that a pull found equal to this
  // device's base. Deliberately leaves updated_at and sync_status alone — a
  // local edit stays pending and pushes with the advanced base. Keep merges
  // per field against the conflicting cloud copy: a field this device edited
  // (it has a sync operation) keeps the local value, and one it never edited
  // takes the cloud's, set or clear, so Keep never pushes a stale copy over
  // another device's edit.
  setNoteCloudBase(id, cloudUpdatedAt, cloudRevision = null, options = {}) {
    const { keepLocal = false, cloudNote = null } = options;
    try {
      if (!this.db) throw new Error("Database not initialized");
      return this.db.transaction(() => {
        const current = this.getNote(id);
        if (!current) return { success: false };
        const revision = hasNoteRevision(cloudRevision) ? cloudRevision : null;
        if (
          hasNoteRevision(current.cloud_revision) &&
          revision !== null &&
          revision < current.cloud_revision
        )
          return { success: false };
        if (keepLocal && cloudNote) {
          // A deferred create may already have delivered (or had the server
          // discard) these sets. Keep preserves edits made after that POST,
          // not the unchanged submitted text a newer cloud copy cleared.
          const acknowledged = current.cloud_create_pending
            ? acknowledgedCreateTextUpdates(
                current,
                JSON.parse(current.cloud_create_pending).snapshot,
                cloudNote
              )
            : {};
          const merged = { ...current, ...acknowledged };
          const adopted = {
            ...acknowledged,
            ...cloudTextUpdates(
              merged,
              cloudNote,
              NOTE_TEXT_FIELDS.filter((field) => !merged[`${field}_sync_operation`])
            ),
          };
          noteUndo.preserveUnchangedUndo(this, id, Object.keys(adopted), () => {
            this._setNoteColumns(id, adopted);
          });
        }
        this.db
          .prepare(
            `UPDATE notes SET cloud_updated_at = ?, cloud_revision = ?,
               cloud_create_rejected = CASE WHEN ? THEN 0 ELSE cloud_create_rejected END,
               cloud_create_pending = CASE WHEN ? THEN NULL ELSE cloud_create_pending END
             WHERE id = ?`
          )
          .run(cloudUpdatedAt, revision, keepLocal ? 1 : 0, keepLocal ? 1 : 0, id);
        return { success: true, note: this.getNote(id) };
      })();
    } catch (error) {
      debugLogger.error("Error setting note cloud base", { error: error.message }, "database");
      throw error;
    }
  },

  // Writes sync-owned columns (from cloudTextUpdates) without touching
  // updated_at or sync_status. Keys come from that fixed set, never input.
  _setNoteColumns(id, columns) {
    const keys = Object.keys(columns);
    if (keys.length === 0) return;
    this.db
      .prepare(`UPDATE notes SET ${keys.map((key) => `${key} = ?`).join(", ")} WHERE id = ?`)
      .run(...Object.values(columns), id);
  },

  markNoteSyncError(id) {
    try {
      if (!this.db) throw new Error("Database not initialized");
      if (!this.getNote(id)) return { success: false };
      this.db.prepare("UPDATE notes SET sync_status = 'error' WHERE id = ?").run(id);
      return { success: true };
    } catch (error) {
      debugLogger.error("Error marking note sync error", { error: error.message }, "database");
      throw error;
    }
  },

  // A denied optimistic delete leaves the server row untouched. Revive the
  // local tombstone in place so its numeric id, chats and speaker rows survive;
  // the deliberately old timestamp lets the mandatory snapshot pull replace
  // it with the authoritative cloud row.
  restoreNoteAfterDeniedDelete(id) {
    try {
      if (!this.db) throw new Error("Database not initialized");
      const accountScope = this._accountScopeCondition("notes");
      const result = this.db
        .prepare(
          `UPDATE notes
           SET deleted_at = NULL, sync_status = 'synced',
               updated_at = '1970-01-01 00:00:00'
           WHERE id = ? AND deleted_at IS NOT NULL AND ${accountScope.sql}`
        )
        .run(id, ...accountScope.params);
      return { success: result.changes > 0, id };
    } catch (error) {
      debugLogger.error(
        "Error restoring note after denied delete",
        { error: error.message },
        "database"
      );
      throw error;
    }
  },

  // Confirmed cloud deletes and access revocation retire note chats; denied
  // deletes use the restore method above instead.
  hardDeleteNote(id) {
    try {
      if (!this.db) throw new Error("Database not initialized");
      if (!this.getNote(id)) return { success: false, id, error: "Note not found" };
      const result = this.db.transaction(() => {
        this._retireConversationsWhere("note_id = ?", [id], {
          scrubSyncedMessages: true,
        });
        this._deleteSpeakerRowsForNotes("SELECT id FROM notes WHERE id = ?", id);
        return this.db.prepare("DELETE FROM notes WHERE id = ?").run(id);
      })();
      return { success: result.changes > 0, id };
    } catch (error) {
      debugLogger.error("Error hard deleting note", { error: error.message }, "database");
      throw error;
    }
  },
};
