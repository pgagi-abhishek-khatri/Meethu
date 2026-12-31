const { ipcMain } = require("electron");
const debugLogger = require("../debugLogger");
const liveSpeakerIdentifier = require("../liveSpeakerIdentifier");

// Called with the IPCHandlers instance as `this`.
module.exports = function registerSpeakers() {
  ipcMain.handle("get-speaker-mappings", async (_event, noteId) => {
    return this.databaseManager.getSpeakerMappings(noteId);
  });

  ipcMain.handle(
    "set-speaker-mapping",
    async (_event, noteId, speakerId, displayName, email, profileId) => {
      const embeddings = this.databaseManager.getNoteSpeakerEmbeddings(noteId);
      const noteSpeakerEmbedding = embeddings.find((e) => e.speaker_id === speakerId);
      const liveSpeakerEmbedding = liveSpeakerIdentifier.getSpeakerEmbedding(speakerId);
      const speakerEmbeddingBuffer =
        noteSpeakerEmbedding?.embedding ||
        (liveSpeakerEmbedding ? Buffer.from(liveSpeakerEmbedding.buffer) : null);

      let resolvedProfileId = profileId ?? null;
      if (speakerEmbeddingBuffer) {
        const profile = this.databaseManager.upsertSpeakerProfile(
          displayName,
          email || null,
          speakerEmbeddingBuffer,
          resolvedProfileId
        );
        resolvedProfileId = profile.id;
        this._retroactiveMapping(profile);
      }

      this.databaseManager.setSpeakerMapping(noteId, speakerId, resolvedProfileId, displayName);
      liveSpeakerIdentifier.mapSpeaker(speakerId, resolvedProfileId, displayName, noteId);
      return { success: true, profileId: resolvedProfileId };
    }
  );

  ipcMain.handle("remove-speaker-mapping", async (_event, noteId, speakerId) => {
    this.databaseManager.removeSpeakerMapping(noteId, speakerId);
    return { success: true };
  });

  ipcMain.handle("get-speaker-profiles", async () => {
    return this.databaseManager.getSpeakerProfiles();
  });

  ipcMain.handle("attach-speaker-email", async (_event, profileId, email) => {
    try {
      const profile = this.databaseManager.attachEmailToProfile(profileId, email);
      this._retroactiveMapping(profile);
      return {
        success: true,
        profile: {
          id: profile.id,
          display_name: profile.display_name,
          email: profile.email,
          sample_count: profile.sample_count,
        },
      };
    } catch (error) {
      debugLogger.error(
        "Failed to attach email to speaker profile",
        { error: error.message },
        "speaker"
      );
      return { success: false, error: error.message };
    }
  });

  ipcMain.handle("save-note-speaker-embeddings", async (_event, noteId, embeddingsObj) => {
    const buffers = {};
    for (const [speakerId, arr] of Object.entries(embeddingsObj)) {
      buffers[speakerId] = Buffer.from(new Float32Array(arr).buffer);
    }
    this.databaseManager.saveNoteSpeakerEmbeddings(noteId, buffers);
    this._tryAutoLabelOneOnOne(noteId);
    return { success: true };
  });
};
