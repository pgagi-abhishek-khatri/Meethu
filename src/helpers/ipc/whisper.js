const { ipcMain } = require("electron");
const debugLogger = require("../debugLogger");
const { WHISPER_GPU_FAILURE_REASON_KEYS } = require("../whisperGpuFailureReason");

// Called with the IPCHandlers instance as `this`.
module.exports = function registerWhisper() {
  ipcMain.handle("transcribe-local-whisper", async (_event, audioBlob, options = {}) => {
    debugLogger.log("transcribe-local-whisper called", {
      audioBlobType: typeof audioBlob,
      audioBlobSize: audioBlob?.byteLength || audioBlob?.length || 0,
      options,
    });

    try {
      // skipVad: dictionary-echo rescue retries decode VAD-free, since VAD
      // stripping the speech is what turned the transcript into prompt echo.
      const { skipVad, ...requestOptions } = options;
      const vadOptions = skipVad
        ? { vadEnabled: false }
        : this._resolveWhisperVadOptions("dictation");
      const result = await this.whisperManager.transcribeLocalWhisper(audioBlob, {
        ...requestOptions,
        ...vadOptions,
      });

      debugLogger.log("Whisper result", {
        success: result.success,
        hasText: !!result.text,
        message: result.message,
        error: result.error,
      });

      return result;
    } catch (error) {
      debugLogger.error("Local Whisper transcription error", error);
      const errorMessage = error.message || "Unknown error";

      // Return specific error types for better user feedback
      if (errorMessage.includes("FFmpeg not found")) {
        return {
          success: false,
          error: "ffmpeg_not_found",
          message: "FFmpeg is missing. Please reinstall the app or install FFmpeg manually.",
        };
      }
      if (
        errorMessage.includes("FFmpeg conversion failed") ||
        errorMessage.includes("FFmpeg process error")
      ) {
        return {
          success: false,
          error: "ffmpeg_error",
          message: "Audio conversion failed. The recording may be corrupted.",
        };
      }
      if (errorMessage.includes("whisper.cpp not found") || errorMessage.includes("whisper-cpp")) {
        return {
          success: false,
          error: "whisper_not_found",
          message: "Whisper binary is missing. Please reinstall the app.",
        };
      }
      if (
        errorMessage.includes("Audio buffer is empty") ||
        errorMessage.includes("Audio data too small")
      ) {
        return {
          success: false,
          error: "no_audio_data",
          message: "No audio detected",
        };
      }
      if (errorMessage.includes("model") && errorMessage.includes("not downloaded")) {
        return {
          success: false,
          error: "model_not_found",
          message: errorMessage,
        };
      }

      throw error;
    }
  });

  ipcMain.handle("check-whisper-installation", async (event) => {
    return this.whisperManager.checkWhisperInstallation();
  });

  ipcMain.handle("download-whisper-model", async (event, modelName) => {
    const hadActiveDownload = this.localModelDownloadStatus.has("whisper", modelName);
    this.localModelDownloadStatus.start("whisper", modelName);
    try {
      const result = await this.whisperManager.downloadWhisperModel(modelName, (progressData) => {
        const status = this._updateNativeModelDownloadStatus("whisper", modelName, progressData);
        this.windowManager.sendToControlPanel("whisper-download-progress", {
          ...progressData,
          sequence: status?.sequence,
        });
      });
      const status = this.localModelDownloadStatus.has("whisper", modelName)
        ? this.localModelDownloadStatus.finish("whisper", modelName)
        : null;
      if (status) {
        this.windowManager.sendToControlPanel("whisper-download-progress", {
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
        : this.localModelDownloadStatus.finish("whisper", modelName);
      if (!hadActiveDownload && error.code !== "DOWNLOAD_IN_PROGRESS") {
        this.windowManager.sendToControlPanel("whisper-download-progress", {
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

  ipcMain.handle("check-model-status", async (event, modelName) => {
    return this.whisperManager.checkModelStatus(modelName);
  });

  ipcMain.handle("list-whisper-models", async (event) => {
    return this.whisperManager.listWhisperModels();
  });

  ipcMain.handle("delete-whisper-model", async (event, modelName) => {
    return this.whisperManager.deleteWhisperModel(modelName);
  });

  ipcMain.handle("delete-all-whisper-models", async () => {
    return this.whisperManager.deleteAllWhisperModels();
  });

  ipcMain.handle("cancel-whisper-download", async (event) => {
    return this.whisperManager.cancelDownload();
  });

  ipcMain.handle("whisper-server-status", async () => {
    return this.whisperManager.getServerStatus();
  });

  ipcMain.handle("get-cuda-whisper-status", async () => {
    const { detectNvidiaGpu } = require("../../utils/gpuDetection");
    const gpuInfo = await detectNvidiaGpu();
    if (!this.whisperCudaManager) {
      return { downloaded: false, needsUpdate: false, downloading: false, path: null, gpuInfo };
    }
    return {
      downloaded: this.whisperCudaManager.isDownloaded(),
      needsUpdate: this.whisperCudaManager.needsUpdate(),
      downloading: this.whisperCudaManager.isDownloading(),
      path: this.whisperCudaManager.getCudaBinaryPath(),
      gpuInfo,
      ...this._whisperGpuFailureStatus("cuda"),
      inUse: this.whisperManager.resolveGpuPackInUse() === "cuda",
      bundledGpu: this._whisperBundledGpu(),
    };
  });

  ipcMain.handle("download-cuda-whisper-binary", async (event) => {
    if (!this.whisperCudaManager) {
      return { success: false, error: "CUDA not supported on this platform" };
    }
    try {
      const reloadModel = this._whisperReloadModel();
      // Stop the server first: swapping in a pack a running binary is loaded
      // from EBUSYs on Windows (same rule as the Vulkan handler below)
      await this.whisperManager.stopServer().catch(() => {});
      await this.whisperCudaManager.download((downloaded, total) => {
        if (!event.sender.isDestroyed()) {
          event.sender.send("cuda-download-progress", {
            downloadedBytes: downloaded,
            totalBytes: total,
            percentage: total > 0 ? Math.round((downloaded / total) * 100) : 0,
          });
        }
      });
      this._syncStartupEnv({ WHISPER_CUDA_ENABLED: "true" });
      this._clearWhisperGpuFailure("cuda");
      return { success: true, willRestart: this._applyWhisperGpuPreference(reloadModel) };
    } catch (error) {
      debugLogger.error("CUDA binary download failed", {
        error: error.message,
        stack: error.stack,
      });
      return { success: false, error: error.message };
    }
  });

  ipcMain.handle("cancel-cuda-whisper-download", async () => {
    if (!this.whisperCudaManager) return { success: false };
    return this.whisperCudaManager.cancelDownload();
  });

  ipcMain.handle("delete-cuda-whisper-binary", async () => {
    if (!this.whisperCudaManager) return { success: false };
    const reloadModel = this._whisperReloadModel();
    // Stop the server first so the running binary can be deleted on Windows
    await this.whisperManager.stopServer().catch(() => {});
    const result = await this.whisperCudaManager.delete();
    if (result.success) {
      this._syncStartupEnv({}, ["WHISPER_CUDA_ENABLED"]);
      this._clearWhisperGpuFailure("cuda");
      this._applyWhisperGpuPreference(reloadModel);
    }
    return result;
  });

  ipcMain.handle("get-vulkan-whisper-status", async () => {
    const { detectVulkanGpu } = require("../../utils/vulkanDetection");
    const { detectNvidiaGpu } = require("../../utils/gpuDetection");
    const [vulkan, gpuInfo] = await Promise.all([detectVulkanGpu(), detectNvidiaGpu()]);
    return {
      downloaded: this.whisperVulkanManager?.isDownloaded() ?? false,
      needsUpdate: this.whisperVulkanManager?.needsUpdate() ?? false,
      downloading: this.whisperVulkanManager?.isDownloading() ?? false,
      vulkan,
      hasNvidiaGpu: gpuInfo.hasNvidiaGpu,
      ...this._whisperGpuFailureStatus("vulkan"),
      inUse: this.whisperManager.resolveGpuPackInUse() === "vulkan",
      bundledGpu: this._whisperBundledGpu(),
    };
  });

  ipcMain.handle("download-vulkan-whisper-binary", async (event) => {
    if (!this.whisperVulkanManager) {
      return { success: false, error: "Vulkan not supported on this platform" };
    }
    try {
      const reloadModel = this._whisperReloadModel();
      // Stop the server first: overwriting a running binary EBUSYs on Windows
      await this.whisperManager.stopServer().catch(() => {});
      await this.whisperVulkanManager.download((downloaded, total) => {
        if (!event.sender.isDestroyed()) {
          event.sender.send("vulkan-whisper-download-progress", {
            downloadedBytes: downloaded,
            totalBytes: total,
            percentage: total > 0 ? Math.round((downloaded / total) * 100) : 0,
          });
        }
      });
      this._syncStartupEnv({ WHISPER_VULKAN_ENABLED: "true" });
      this._clearWhisperGpuFailure("vulkan");
      return { success: true, willRestart: this._applyWhisperGpuPreference(reloadModel) };
    } catch (error) {
      debugLogger.error("Vulkan whisper binary download failed", {
        error: error.message,
        stack: error.stack,
      });
      return { success: false, error: error.message };
    }
  });

  ipcMain.handle("cancel-vulkan-whisper-download", async () => {
    if (!this.whisperVulkanManager) return { success: false };
    return { success: this.whisperVulkanManager.cancelDownload() };
  });

  ipcMain.handle("delete-vulkan-whisper-binary", async () => {
    if (!this.whisperVulkanManager) return { success: false };
    const reloadModel = this._whisperReloadModel();
    // Stop the server first so the running binary can be deleted on Windows
    await this.whisperManager.stopServer().catch(() => {});
    const { deletedCount } = await this.whisperVulkanManager.delete();
    this._syncStartupEnv({}, ["WHISPER_VULKAN_ENABLED", "WHISPER_VULKAN_DEVICE"]);
    this._clearWhisperGpuFailure("vulkan");
    this._applyWhisperGpuPreference(reloadModel);
    return { success: true, deletedCount };
  });

  // One-time "GPU pack needs re-downloading" notice recorded before any
  // window existed (#1606). Only the window that shows it can take it.
  ipcMain.handle("take-gpu-pack-migration-notice", (event) => {
    if (event.sender !== this._gpuPackNoticeWindow()?.webContents) return null;
    return require("../gpuPackMigrationNotice").take();
  });

  // Clears the remembered GPU failure and reloads the server with the GPU
  // backend re-enabled (Retry on the "GPU could not be activated" state)
  ipcMain.handle("whisper-gpu-retry", async () => {
    this._syncStartupEnv({}, [
      "WHISPER_GPU_FAILED",
      ...Object.values(WHISPER_GPU_FAILURE_REASON_KEYS),
    ]);
    return {
      success: true,
      willRestart: this._applyWhisperGpuPreference(this._whisperReloadModel()),
    };
  });
};
