const { ipcMain } = require("electron");
const debugLogger = require("../debugLogger");
const { isSherpaLocalProvider } = require("../parakeetModelInfo");
const autoStart = require("../autoStart");
const { changeLanguage } = require("../i18nMain");

// Called with the IPCHandlers instance as `this`.
module.exports = function registerSettings({ saveSecretKey }) {
  ipcMain.handle("get-auto-start-enabled", async () => {
    try {
      return autoStart.getAutoStartState();
    } catch (error) {
      debugLogger.error("Error getting auto-start status:", error);
      return { enabled: false, requiresApproval: false };
    }
  });

  ipcMain.handle("set-auto-start-enabled", async (event, enabled) => {
    try {
      autoStart.setAutoStartEnabled(enabled);
      debugLogger.debug("Auto-start setting updated", { enabled });
      return { success: true };
    } catch (error) {
      debugLogger.error("Error setting auto-start:", error);
      return { success: false, error: error.message };
    }
  });

  ipcMain.handle("model-get-active-downloads", async () => {
    return this.localModelDownloadStatus.getActiveDownloads();
  });

  ipcMain.handle("get-corti-client-id", async () => {
    return this.environmentManager.getCortiClientId();
  });

  ipcMain.handle(
    "save-corti-client-id",
    saveSecretKey("getCortiClientId", "saveCortiClientId", "cortiClientId")
  );

  ipcMain.handle("get-corti-client-secret", async () => {
    return this.environmentManager.getCortiClientSecret();
  });

  ipcMain.handle(
    "save-corti-client-secret",
    saveSecretKey("getCortiClientSecret", "saveCortiClientSecret", "cortiClientSecret")
  );

  ipcMain.handle("get-custom-transcription-key", async () => {
    return this.environmentManager.getCustomTranscriptionKey();
  });

  ipcMain.handle(
    "save-custom-transcription-key",
    saveSecretKey(
      "getCustomTranscriptionKey",
      "saveCustomTranscriptionKey",
      "customTranscriptionApiKey"
    )
  );

  ipcMain.handle("get-cleanup-custom-key", async () => {
    return this.environmentManager.getCleanupCustomKey();
  });

  ipcMain.handle(
    "save-cleanup-custom-key",
    saveSecretKey("getCleanupCustomKey", "saveCleanupCustomKey", "cleanupCustomApiKey")
  );

  // Enterprise provider key handlers
  ipcMain.handle("get-bedrock-region", async () => {
    return this.environmentManager.getBedrockRegion();
  });
  ipcMain.handle("save-bedrock-region", async (event, value) => {
    return this.environmentManager.saveBedrockRegion(value);
  });
  ipcMain.handle("get-bedrock-profile", async () => {
    return this.environmentManager.getBedrockProfile();
  });
  ipcMain.handle("save-bedrock-profile", async (event, value) => {
    return this.environmentManager.saveBedrockProfile(value);
  });
  ipcMain.handle("get-bedrock-access-key-id", async () => {
    return this.environmentManager.getBedrockAccessKeyId();
  });
  ipcMain.handle(
    "save-bedrock-access-key-id",
    saveSecretKey("getBedrockAccessKeyId", "saveBedrockAccessKeyId", "bedrockAccessKeyId")
  );
  ipcMain.handle("get-bedrock-secret-access-key", async () => {
    return this.environmentManager.getBedrockSecretAccessKey();
  });
  ipcMain.handle(
    "save-bedrock-secret-access-key",
    saveSecretKey(
      "getBedrockSecretAccessKey",
      "saveBedrockSecretAccessKey",
      "bedrockSecretAccessKey"
    )
  );
  ipcMain.handle("get-bedrock-session-token", async () => {
    return this.environmentManager.getBedrockSessionToken();
  });
  ipcMain.handle(
    "save-bedrock-session-token",
    saveSecretKey("getBedrockSessionToken", "saveBedrockSessionToken", "bedrockSessionToken")
  );
  ipcMain.handle("get-azure-endpoint", async () => {
    return this.environmentManager.getAzureEndpoint();
  });
  ipcMain.handle("save-azure-endpoint", async (event, value) => {
    return this.environmentManager.saveAzureEndpoint(value);
  });
  ipcMain.handle("get-azure-api-key", async () => {
    return this.environmentManager.getAzureApiKey();
  });
  ipcMain.handle(
    "save-azure-api-key",
    saveSecretKey("getAzureApiKey", "saveAzureApiKey", "azureApiKey")
  );
  ipcMain.handle("get-azure-deployment", async () => {
    return this.environmentManager.getAzureDeployment();
  });
  ipcMain.handle("save-azure-deployment", async (event, value) => {
    return this.environmentManager.saveAzureDeployment(value);
  });
  ipcMain.handle("get-azure-api-version", async () => {
    return this.environmentManager.getAzureApiVersion();
  });
  ipcMain.handle("save-azure-api-version", async (event, value) => {
    return this.environmentManager.saveAzureApiVersion(value);
  });
  ipcMain.handle("get-vertex-project", async () => {
    return this.environmentManager.getVertexProject();
  });
  ipcMain.handle("save-vertex-project", async (event, value) => {
    return this.environmentManager.saveVertexProject(value);
  });
  ipcMain.handle("get-vertex-location", async () => {
    return this.environmentManager.getVertexLocation();
  });
  ipcMain.handle("save-vertex-location", async (event, value) => {
    return this.environmentManager.saveVertexLocation(value);
  });
  ipcMain.handle("get-vertex-api-key", async () => {
    return this.environmentManager.getVertexApiKey();
  });
  ipcMain.handle(
    "save-vertex-api-key",
    saveSecretKey("getVertexApiKey", "saveVertexApiKey", "vertexApiKey")
  );

  ipcMain.handle("get-dictation-key", async () => {
    return this.environmentManager.getDictationKey();
  });

  ipcMain.handle("save-dictation-key", async (event, key) => {
    return this.environmentManager.saveDictationKey(key);
  });

  ipcMain.handle("get-active-dictation-key", async () => {
    const hotkeys = this.windowManager?.hotkeyManager?.getSlotHotkeys?.("dictation") ?? [];
    return hotkeys.length > 0 ? hotkeys.join(",") : null;
  });

  // The mode in effect: startup can fall back to Tap for this session while
  // the saved preference stays Hold for the next launch.
  ipcMain.handle("get-activation-mode", async () => {
    return this.windowManager.getActivationMode();
  });

  ipcMain.handle("get-ui-language", async () => {
    return this.environmentManager.getUiLanguage();
  });

  ipcMain.handle("save-ui-language", async (event, language) => {
    return this.environmentManager.saveUiLanguage(language);
  });

  ipcMain.handle("set-ui-language", async (event, language) => {
    const result = this.environmentManager.saveUiLanguage(language);
    process.env.UI_LANGUAGE = result.language;
    changeLanguage(result.language);
    this.windowManager?.refreshLocalizedUi?.();
    this.getTrayManager?.()?.updateTrayMenu?.();
    return { success: true, language: result.language };
  });

  ipcMain.handle("save-all-keys-to-env", async () => {
    return this.environmentManager.saveAllKeysToEnvFile();
  });

  ipcMain.handle("sync-startup-preferences", async (event, prefs) => {
    const setVars = {};
    const clearVars = [];

    if (prefs.useLocalWhisper && prefs.model) {
      // Local mode with model selected - set provider and model for pre-warming
      setVars.LOCAL_TRANSCRIPTION_PROVIDER = prefs.localTranscriptionProvider;
      if (prefs.language) setVars.DICTATION_LANGUAGE = prefs.language;
      if (isSherpaLocalProvider(prefs.localTranscriptionProvider)) {
        setVars.PARAKEET_MODEL = prefs.model;
        clearVars.push("LOCAL_WHISPER_MODEL");
        this.whisperManager.stopServer().catch((err) => {
          debugLogger.error("Failed to stop whisper-server on provider switch", {
            error: err.message,
          });
        });
      } else {
        setVars.LOCAL_WHISPER_MODEL = prefs.model;
        clearVars.push("PARAKEET_MODEL");
        this.parakeetManager.stopServer().catch((err) => {
          debugLogger.error("Failed to stop parakeet-server on provider switch", {
            error: err.message,
          });
        });
      }
    } else if (prefs.useLocalWhisper) {
      // Local mode enabled but no model selected - clear pre-warming vars
      clearVars.push("LOCAL_TRANSCRIPTION_PROVIDER", "PARAKEET_MODEL", "LOCAL_WHISPER_MODEL");
    } else {
      // Cloud mode - stop local servers to free RAM
      clearVars.push("LOCAL_TRANSCRIPTION_PROVIDER", "PARAKEET_MODEL", "LOCAL_WHISPER_MODEL");
      this.whisperManager.stopServer().catch((err) => {
        debugLogger.error("Failed to stop whisper-server on cloud switch", {
          error: err.message,
        });
      });
      this.parakeetManager.stopServer().catch((err) => {
        debugLogger.error("Failed to stop parakeet-server on cloud switch", {
          error: err.message,
        });
      });
    }

    // Left by versions that ran a language model on this computer.
    clearVars.push(
      "REASONING_PROVIDER",
      "LOCAL_REASONING_MODEL",
      "CLEANUP_PROVIDER",
      "LOCAL_CLEANUP_MODEL",
      "DICTATION_AGENT_PROVIDER",
      "LOCAL_DICTATION_AGENT_MODEL"
    );

    this._syncStartupEnv(setVars, clearVars);
  });

  ipcMain.handle("detect-vulkan-gpu", async () => {
    try {
      const { detectVulkanGpu } = require("../../utils/vulkanDetection");
      return await detectVulkanGpu();
    } catch (error) {
      return { available: false, error: error.message };
    }
  });

  ipcMain.handle("get-log-level", async () => {
    return debugLogger.getLevel();
  });

  ipcMain.handle("app-log", async (event, entry) => {
    debugLogger.logEntry(entry);
    return { success: true };
  });
};
