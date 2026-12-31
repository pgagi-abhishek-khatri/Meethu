const { ipcMain, app, shell } = require("electron");
const path = require("path");
const debugLogger = require("../debugLogger");

// Called with the IPCHandlers instance as `this`.
module.exports = function registerDebugUpdates() {
  ipcMain.handle("get-debug-state", async () => {
    try {
      return {
        enabled: debugLogger.isEnabled(),
        logPath: debugLogger.getLogPath(),
        logLevel: debugLogger.getLevel(),
      };
    } catch (error) {
      debugLogger.error("Failed to get debug state:", error);
      return { enabled: false, logPath: null, logLevel: "info" };
    }
  });

  ipcMain.handle("set-debug-logging", async (event, enabled) => {
    try {
      const path = require("path");
      const fs = require("fs");
      const envPath = path.join(app.getPath("userData"), ".env");

      // Read current .env content
      let envContent = "";
      if (fs.existsSync(envPath)) {
        envContent = fs.readFileSync(envPath, "utf8");
      }

      // Parse lines
      const lines = envContent.split("\n");
      const logLevelIndex = lines.findIndex((line) => line.trim().startsWith("MEETHU_LOG_LEVEL="));

      if (enabled) {
        // Set to debug
        if (logLevelIndex !== -1) {
          lines[logLevelIndex] = "MEETHU_LOG_LEVEL=debug";
        } else {
          // Add new line
          if (lines.length > 0 && lines[lines.length - 1] !== "") {
            lines.push("");
          }
          lines.push("# Debug logging setting");
          lines.push("MEETHU_LOG_LEVEL=debug");
        }
      } else {
        // Remove or set to info
        if (logLevelIndex !== -1) {
          lines[logLevelIndex] = "MEETHU_LOG_LEVEL=info";
        }
      }

      // Write back
      fs.writeFileSync(envPath, lines.join("\n"), "utf8");

      // Update environment variable
      process.env.MEETHU_LOG_LEVEL = enabled ? "debug" : "info";

      // Refresh logger state
      debugLogger.refreshLogLevel();

      return {
        success: true,
        enabled: debugLogger.isEnabled(),
        logPath: debugLogger.getLogPath(),
      };
    } catch (error) {
      debugLogger.error("Failed to set debug logging:", error);
      return { success: false, error: error.message };
    }
  });

  ipcMain.handle("open-logs-folder", async () => {
    try {
      const logsDir = path.join(app.getPath("userData"), "logs");
      await shell.openPath(logsDir);
      return { success: true };
    } catch (error) {
      debugLogger.error("Failed to open logs folder:", error);
      return { success: false, error: error.message };
    }
  });

  ipcMain.handle("check-for-updates", async () => {
    return this.updateManager.checkForUpdates();
  });

  ipcMain.handle("download-update", async () => {
    return this.updateManager.downloadUpdate();
  });

  ipcMain.handle("install-update", async () => {
    return this.updateManager.installUpdate();
  });

  ipcMain.handle("get-app-version", async () => {
    return this.updateManager.getAppVersion();
  });

  ipcMain.handle("get-oauth-protocol-registered", () => this.oauthProtocolRegistered);

  ipcMain.handle("get-oauth-protocol", () => this.oauthProtocol);

  ipcMain.handle("get-update-status", async () => {
    return this.updateManager.getUpdateStatus();
  });

  ipcMain.handle("get-update-info", async () => {
    return this.updateManager.getUpdateInfo();
  });

  ipcMain.handle("set-auto-updates-enabled", async (_event, enabled) => {
    this.updateManager.setAutoUpdatesEnabled(enabled === true);
    return { success: true };
  });
};
