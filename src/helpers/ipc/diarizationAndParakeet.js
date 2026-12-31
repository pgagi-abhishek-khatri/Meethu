const { ipcMain } = require("electron");
const path = require("path");
const fs = require("fs");
const debugLogger = require("../debugLogger");
const { PARAKEET_UNSUPPORTED_OS_CODE } = require("../parakeetCapability");
const { normalizeStoredSpeakerCount } = require("../speakerCount");
const { MAX_SPEAKER_COUNT } = require("../../constants/speakerDetection.json");
const { mergeSpeakersWithText, formatSpeakerTranscript } = require("../speakerMerge");

// Called with the IPCHandlers instance as `this`.
module.exports = function registerDiarizationAndParakeet({ resolveAllowedAudioPath }) {
  ipcMain.handle("check-ffmpeg-availability", async (event) => {
    return this.whisperManager.checkFFmpegAvailability();
  });

  ipcMain.handle("transcribe-local-parakeet", async (_event, audioBlob, options = {}) => {
    debugLogger.log("transcribe-local-parakeet called", {
      audioBlobType: typeof audioBlob,
      audioBlobSize: audioBlob?.byteLength || audioBlob?.length || 0,
      options,
    });

    try {
      const result = await this.parakeetManager.transcribeLocalParakeet(audioBlob, options);

      debugLogger.log("Parakeet result", {
        success: result.success,
        hasText: !!result.text,
        message: result.message,
        error: result.error,
      });

      return result;
    } catch (error) {
      debugLogger.error("Local Parakeet transcription error", error);
      const errorMessage = error.message || "Unknown error";

      if (errorMessage.includes("sherpa-onnx") && errorMessage.includes("not found")) {
        return {
          success: false,
          error: "parakeet_not_found",
          message: "Parakeet binary is missing. Please reinstall the app.",
        };
      }
      if (errorMessage.includes("model") && errorMessage.includes("not downloaded")) {
        return {
          success: false,
          error: "model_not_found",
          message: errorMessage,
        };
      }
      if (error.code === PARAKEET_UNSUPPORTED_OS_CODE) {
        return {
          success: false,
          error: error.code,
          message: errorMessage,
        };
      }

      throw error;
    }
  });

  ipcMain.handle("check-parakeet-installation", async () => {
    return this.parakeetManager.checkInstallation();
  });

  ipcMain.handle("download-parakeet-model", async (event, modelName) => {
    const hadActiveDownload = this.localModelDownloadStatus.has("parakeet", modelName);
    this.localModelDownloadStatus.start("parakeet", modelName);
    try {
      const result = await this.parakeetManager.downloadParakeetModel(modelName, (progressData) => {
        const status = this._updateNativeModelDownloadStatus("parakeet", modelName, progressData);
        this.windowManager.sendToControlPanel("parakeet-download-progress", {
          ...progressData,
          sequence: status?.sequence,
        });
      });
      const status = this.localModelDownloadStatus.has("parakeet", modelName)
        ? this.localModelDownloadStatus.finish("parakeet", modelName)
        : null;
      if (status) {
        this.windowManager.sendToControlPanel("parakeet-download-progress", {
          type: "complete",
          model: modelName,
          percentage: 100,
          sequence: status.sequence,
        });
      }
      return result;
    } catch (error) {
      const status = hadActiveDownload
        ? null
        : this.localModelDownloadStatus.finish("parakeet", modelName);
      if (!hadActiveDownload && error.code !== "DOWNLOAD_IN_PROGRESS") {
        this.windowManager.sendToControlPanel("parakeet-download-progress", {
          type: "error",
          model: modelName,
          error: error.message,
          code: error.code || "DOWNLOAD_FAILED",
          sequence: status?.sequence,
        });
      }
      return {
        success: false,
        error: error.message,
        code: error.code || "DOWNLOAD_FAILED",
      };
    }
  });

  ipcMain.handle("check-parakeet-model-status", async (_event, modelName) => {
    return this.parakeetManager.checkModelStatus(modelName);
  });

  ipcMain.handle("list-parakeet-models", async () => {
    return this.parakeetManager.listParakeetModels();
  });

  ipcMain.handle("delete-parakeet-model", async (_event, modelName) => {
    return this.parakeetManager.deleteParakeetModel(modelName);
  });

  ipcMain.handle("delete-all-parakeet-models", async () => {
    return this.parakeetManager.deleteAllParakeetModels();
  });

  ipcMain.handle("cancel-parakeet-download", async () => {
    return this.parakeetManager.cancelDownload();
  });

  ipcMain.handle("diarize-audio-file", async (event, filePath, options = {}) => {
    // Registered under the same requestId as the upload's transcription, so
    // one cancel kills both the decode and the diarization child process.
    const { signal, release } = this._uploadCancelRegistry.register(options.requestId);
    try {
      if (!this.diarizationManager) {
        return { success: false, error: "Diarization not available" };
      }
      if (!this.diarizationManager.isModelDownloaded()) {
        return { success: false, error: "Diarization models not downloaded" };
      }

      if (typeof filePath !== "string") {
        return { success: false, error: "Invalid file path" };
      }
      const realPath = resolveAllowedAudioPath(filePath);
      if (!realPath) return { success: false, error: "File path not allowed" };
      filePath = realPath;

      const maxSpeakers = normalizeStoredSpeakerCount(options.numSpeakers) ?? MAX_SPEAKER_COUNT;

      const { convertToWav } = require("../ffmpegUtils");
      const { getSafeTempDir } = require("../safeTempDir");
      const {
        resolveClusterThreshold,
        dropNegligibleClusters,
        isCollapsedDiarization,
        capSpeakerClustersByVoice,
      } = require("../diarizationPolicy");
      const { PCM16_MONO_16K_BYTES_PER_SECOND } = require("../transcriptionTimeout");
      const wavPath = path.join(getSafeTempDir(), `ow-diarize-${Date.now()}.wav`);

      try {
        await convertToWav(filePath, wavPath, { sampleRate: 16000, channels: 1 });
        if (signal?.aborted) {
          return { success: false, error: "Cancelled", code: "UPLOAD_CANCELLED" };
        }
        // Auto-clustering over-splits long single-mic audio at the 0.55
        // default, so the threshold ramps with duration unless pinned.
        const durationSeconds = fs.statSync(wavPath).size / PCM16_MONO_16K_BYTES_PER_SECOND;
        const threshold = resolveClusterThreshold(durationSeconds, options.threshold);

        // Always auto-cluster: forcing 2 clusters on #2021's two-person call
        // split short utterances from long ones instead of one speaker from
        // the other, merging both speakers. The requested count is applied
        // as a cap after cleanup instead.
        let segments = await this.diarizationManager.diarize(wavPath, { threshold, signal });
        if (signal?.aborted) {
          return { success: false, error: "Cancelled", code: "UPLOAD_CANCELLED" };
        }
        // A collapsed run's labels are wrong either way: two people under
        // one label, or one person split off into a phantom. With no
        // segments the renderer keeps the plain transcript and shows the
        // diarization warning instead. Judged before phantoms are dropped;
        // a request for one speaker is met by the cap below instead.
        if (maxSpeakers > 1 && isCollapsedDiarization(segments)) {
          debugLogger.warn("Discarding diarization: one cluster holds nearly all speech", {
            durationSeconds,
          });
          segments = [];
        }
        // The meeting path caps clusters via its expectation resolver; this
        // path fed raw sherpa output to the merge, which is how a 2-person
        // voice memo surfaced 46 speakers.
        segments = dropNegligibleClusters(segments);
        if (new Set(segments.map((s) => s.speaker)).size > maxSpeakers) {
          const speakerEmbeddings = require("../speakerEmbeddings");
          let centroids = new Map();
          try {
            centroids = await speakerEmbeddings.extractClusterCentroids(wavPath, segments, {
              signal,
            });
          } catch (error) {
            debugLogger.warn("Speaker voices unavailable; extra clusters fold into the largest", {
              error: error.message,
            });
          }
          if (signal?.aborted) {
            return { success: false, error: "Cancelled", code: "UPLOAD_CANCELLED" };
          }
          segments = capSpeakerClustersByVoice(segments, maxSpeakers, centroids, (a, b) =>
            speakerEmbeddings.cosineSimilarity(a, b)
          );
        }
        // Callers persist this as audio_duration_seconds: for picked files
        // the renderer has no other duration source.
        return { success: true, segments, durationSeconds };
      } finally {
        try {
          fs.unlinkSync(wavPath);
        } catch {}
      }
    } catch (error) {
      if (error?.name === "AbortError" || signal?.aborted) {
        debugLogger.debug("Diarization cancelled", { requestId: options.requestId });
        return { success: false, error: "Cancelled", code: "UPLOAD_CANCELLED" };
      }
      debugLogger.error("Diarization error", { error: error.message });
      return { success: false, error: error.message };
    } finally {
      release();
    }
  });

  ipcMain.handle("merge-speaker-text", async (event, { segments, text, duration }) => {
    try {
      if (
        !Array.isArray(segments) ||
        typeof text !== "string" ||
        typeof duration !== "number" ||
        !isFinite(duration)
      ) {
        return { success: false, error: "Invalid arguments" };
      }
      if (segments.length > 10000 || text.length > 1_000_000) {
        return { success: false, error: "Input too large" };
      }
      const sanitizedSegments = segments.map((s) => ({
        speaker: typeof s.speaker === "string" ? s.speaker.slice(0, 100) : "unknown",
        start: typeof s.start === "number" && isFinite(s.start) ? s.start : 0,
        end: typeof s.end === "number" && isFinite(s.end) ? s.end : 0,
      }));
      const merged = mergeSpeakersWithText(sanitizedSegments, text, duration);
      return { success: true, text: formatSpeakerTranscript(merged), segments: merged };
    } catch (error) {
      debugLogger.error("Speaker merge error", { error: error.message });
      return { success: false, error: error.message };
    }
  });
};
