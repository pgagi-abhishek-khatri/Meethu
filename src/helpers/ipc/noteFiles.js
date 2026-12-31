const { ipcMain, app } = require("electron");
const path = require("path");
const debugLogger = require("../debugLogger");

// Called with the IPCHandlers instance as `this`.
module.exports = function registerNoteFiles() {
  // Note files (markdown mirror) handlers
  ipcMain.handle("note-files-set-enabled", async (_event, enabled, customPath, options) => {
    try {
      this._noteFilesEnabled = !!enabled;
      if (!enabled) return { success: true };
      const basePath = customPath || path.join(app.getPath("userData"), "notes");
      if (options?.skipRebuild) {
        require("../markdownMirror").init(basePath);
      } else {
        this._rebuildMirror(basePath);
      }
      return { success: true };
    } catch (error) {
      debugLogger.error("Failed to set note-files enabled", { error: error.message }, "note-files");
      return { success: false, error: error.message };
    }
  });

  ipcMain.handle("note-files-set-path", async (_event, newPath) => {
    try {
      if (!this._noteFilesEnabled) return { success: false, error: "Note files not enabled" };
      this._rebuildMirror(newPath);
      return { success: true };
    } catch (error) {
      debugLogger.error("Failed to set note-files path", { error: error.message }, "note-files");
      return { success: false, error: error.message };
    }
  });

  ipcMain.handle("note-files-rebuild", async () => {
    try {
      if (!this._noteFilesEnabled) return { success: false, error: "Note files not enabled" };
      this._rebuildMirror();
      return { success: true };
    } catch (error) {
      debugLogger.error("Failed to rebuild note files", { error: error.message }, "note-files");
      return { success: false, error: error.message };
    }
  });

  ipcMain.handle("note-files-get-default-path", async () => {
    return path.join(app.getPath("userData"), "notes");
  });

  ipcMain.handle("note-files-pick-folder", async () => {
    try {
      const { dialog } = require("electron");
      const result = await dialog.showOpenDialog({ properties: ["openDirectory"] });
      if (result.canceled || !result.filePaths.length) {
        return { canceled: true };
      }
      return { canceled: false, path: result.filePaths[0] };
    } catch (error) {
      debugLogger.error("Failed to pick folder", { error: error.message }, "note-files");
      return { canceled: true };
    }
  });
};
