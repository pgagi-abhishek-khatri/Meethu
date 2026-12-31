const { ipcMain, app, BrowserWindow } = require("electron");
const path = require("path");
const debugLogger = require("../debugLogger");
const { openExternalUrl } = require("../externalUrlOpener");
const tokenStore = require("../tokenStore");
const autoStart = require("../autoStart");
const { getRelaunchOptions, getRelaunchWaiter } = require("../autoStartPolicy");
const { focusWindowsHotkeyCaptureWindow } = require("../hotkeyCaptureFocus");

// Called with the IPCHandlers instance as `this`.
module.exports = function registerAppLifecycle() {
  // Under `npm run dev` the Vite server dies with Electron, so a relaunched dev
  // instance would have no renderer: just quit there.
  ipcMain.handle("relaunch-app", async () => {
    if (process.env.NODE_ENV === "development") return app.quit();
    // Once Squirrel.Mac holds a downloaded update it installs it on this quit regardless
    // of any flag, so the updater owns that restart instead of racing app.relaunch().
    if (this.updateManager.hasStagedUpdate()) {
      const { success } = await this.updateManager
        .installUpdate()
        .catch(() => ({ success: false }));
      if (success) return;
    }
    this.updateManager.deferInstallOnQuit();
    const { launcherPath, args } = getRelaunchOptions({
      argv: process.argv,
      protocol: this.oauthProtocol,
      appImagePath: process.env.APPIMAGE,
    });
    if (launcherPath) {
      const waiter = getRelaunchWaiter({ launcherPath, args, pid: process.pid });
      require("child_process")
        .spawn(waiter.file, waiter.args, {
          detached: true,
          stdio: "ignore",
          cwd: path.dirname(launcherPath), // never inside the directory being removed
        })
        .unref();
    } else {
      app.relaunch({ args });
    }
    app.quit();
  });

  ipcMain.handle("cleanup-app", async (event) => {
    const fs = require("fs");
    const os = require("os");
    const errors = [];

    // Stop services before deleting files they hold open
    try {
      await this.parakeetManager?.stopServer();
    } catch (e) {
      errors.push(`Parakeet stop: ${e.message}`);
    }
    try {
      this.whisperManager?.stopServer();
    } catch (e) {
      errors.push(`Whisper stop: ${e.message}`);
    }
    try {
      this.googleCalendarManager?.stop();
    } catch (e) {
      errors.push(`GCal stop: ${e.message}`);
    }
    try {
      this.microsoftCalendarManager?.stop();
    } catch (e) {
      errors.push(`MCal stop: ${e.message}`);
    }
    try {
      this.appleCalendarManager?.stop();
    } catch (e) {
      errors.push(`ACal stop: ${e.message}`);
    }
    try {
      await this.diarizationManager?.shutdown();
    } catch (e) {
      errors.push(`Diarization stop: ${e.message}`);
    }
    try {
      const onnxWorkerClient = require("../onnxWorkerClient");
      await onnxWorkerClient.stop();
    } catch (e) {
      errors.push(`Embedding worker stop: ${e.message}`);
    }

    // Revoke Google OAuth tokens before DB is closed
    try {
      await this.googleCalendarManager?.revokeAllTokens();
    } catch (e) {
      errors.push(`GCal revoke: ${e.message}`);
    }

    try {
      const activationPath = path.join(app.getPath("userData"), "meta-activation.db");
      for (const suffix of ["", "-wal", "-shm"])
        fs.rmSync(activationPath + suffix, { force: true });
    } catch (e) {
      errors.push(`Activation data cleanup: ${e.message}`);
    }

    // The copilot has its own database, uploaded files, keys and logins.
    try {
      this.copilot?.close?.();
    } catch (e) {
      errors.push(`Copilot stop: ${e.message}`);
    }
    this.copilot = null;
    try {
      const { eraseCopilotData } = require("../../copilot/main/eraseData");
      errors.push(...eraseCopilotData(app.getPath("userData")));
    } catch (e) {
      errors.push(`Copilot data: ${e.message}`);
    }

    // Close DB connection before deleting the file
    try {
      this.databaseManager?.db?.close();
    } catch (e) {
      errors.push(`DB close: ${e.message}`);
    }

    // Delete audio files
    try {
      this.audioStorageManager.deleteAllAudio();
    } catch (e) {
      errors.push(`Audio delete: ${e.message}`);
    }

    // Delete downloaded models
    try {
      const { getModelsDirForService } = require("../modelDirUtils");
      const whisperDir = getModelsDirForService("whisper");
      if (fs.existsSync(whisperDir)) fs.rmSync(whisperDir, { recursive: true, force: true });
    } catch (e) {
      errors.push(`Whisper models: ${e.message}`);
    }
    try {
      await this.parakeetManager?.deleteAllParakeetModels();
    } catch (e) {
      errors.push(`Parakeet models: ${e.message}`);
    }
    try {
      await this.diarizationManager?.deleteModels();
    } catch (e) {
      errors.push(`Diarization models: ${e.message}`);
    }
    try {
      // Language models downloaded by versions that ran them on this computer.
      fs.rmSync(path.join(os.homedir(), ".cache", "meethu", "models"), {
        recursive: true,
        force: true,
      });
    } catch (e) {
      errors.push(`LLM models: ${e.message}`);
    }

    // These caches are not owned by one account. Remove them only through
    // the explicit device-erasure path, never during normal account deletion.
    const homeCacheRoot = path.join(os.homedir(), ".cache", "meethu");
    for (const cacheName of ["embedding-models", "qdrant-data", "qdrant-data-dev", "yt-dlp"]) {
      try {
        fs.rmSync(path.join(homeCacheRoot, cacheName), { recursive: true, force: true });
      } catch (e) {
        errors.push(`${cacheName} cache: ${e.message}`);
      }
    }

    // Delete database file + WAL/SHM
    try {
      const dbPath = path.join(
        app.getPath("userData"),
        process.env.NODE_ENV === "development" ? "transcriptions-dev.db" : "transcriptions.db"
      );
      if (fs.existsSync(dbPath)) fs.unlinkSync(dbPath);
      if (fs.existsSync(dbPath + "-wal")) fs.unlinkSync(dbPath + "-wal");
      if (fs.existsSync(dbPath + "-shm")) fs.unlinkSync(dbPath + "-shm");
    } catch (e) {
      errors.push(`DB file: ${e.message}`);
    }

    // Delete device-wide settings and encrypted credentials.
    try {
      await this.environmentManager?.clearAllPersistedData();
    } catch (e) {
      errors.push(`Environment settings: ${e.message}`);
    }
    try {
      const tokenCleanup = tokenStore.clear();
      if (!tokenCleanup.success) throw new Error("Could not clear the stored bearer token");
    } catch (e) {
      errors.push(`Authentication token: ${e.message}`);
    }
    try {
      for (const fileName of [
        "workspace-policy.json", // left by older versions
        "managed-enterprise-config.json",
        "globe-preference-state.json",
        ".system-audio-permission",
        "account-scope-binding.json",
        "paid-key-checks.json",
        "meethu-account", // company sign-in
      ]) {
        fs.rmSync(path.join(app.getPath("userData"), fileName), { force: true });
      }
    } catch (e) {
      errors.push(`Device setting files: ${e.message}`);
    }
    // "connectors" holds encrypted connector logins (Slack, Gmail), all
    // revoked above.
    for (const directoryName of ["bin", "llama-cpp", "connectors"]) {
      try {
        fs.rmSync(path.join(app.getPath("userData"), directoryName), {
          recursive: true,
          force: true,
        });
      } catch (e) {
        errors.push(`${directoryName} runtime: ${e.message}`);
      }
    }
    try {
      autoStart.setAutoStartEnabled(false);
    } catch (e) {
      errors.push(`Launch at login: ${e.message}`);
    }

    // Clear browser-held account/session state, including cookies, IndexedDB,
    // Cache Storage and localStorage persisted by any app window.
    try {
      const win = BrowserWindow.fromWebContents(event.sender);
      if (win) {
        await win.webContents.session.clearStorageData();
        await win.webContents.session.clearCache();
      }
    } catch (e) {
      errors.push(`Browser data: ${e.message}`);
    }

    if (errors.length > 0) {
      debugLogger.warn("Cleanup completed with errors", { errors }, "cleanup");
    }

    return { success: errors.length === 0, message: "Cleanup completed", errors };
  });

  ipcMain.handle("set-hotkey-listening-mode", async (event, enabled) => {
    if (enabled) {
      const captureWindow = BrowserWindow.fromWebContents(event.sender);
      // Only the control panel owns editable hotkey fields. Refocusing the
      // sender before the idempotence check also repairs a stale capture-mode
      // flag after Windows has moved foreground focus to another window.
      if (captureWindow === this.windowManager.controlPanelWindow) {
        focusWindowsHotkeyCaptureWindow(captureWindow);
      }
    }
    if (this._hotkeyCaptureMode === enabled) return { success: true, skipped: true };
    this._hotkeyCaptureMode = enabled;
    this.windowManager.setHotkeyListeningMode(enabled);
    ipcMain.emit("hotkey-listening-mode-changed", null, enabled);
    const hotkeyManager = this.windowManager.hotkeyManager;

    if (enabled) {
      // Entering capture mode — unregister ALL slots so none intercept keypresses.
      const allSlots = hotkeyManager.slots;
      for (const [slot, info] of allSlots) {
        // Native-listener entries (null accelerator) are handled by stopping
        // the key listeners below.
        for (const accel of info?.accelerators || []) {
          if (!accel) continue;
          debugLogger.log(
            `[IPC] Unregistering globalShortcut "${accel}" (slot "${slot}") for capture mode`
          );
          const { globalShortcut } = require("electron");
          try {
            globalShortcut.unregister(accel);
          } catch {}
        }
      }

      // On Windows, stop the Windows key listener
      if (process.platform === "win32" && this.windowsKeyManager) {
        debugLogger.log("[IPC] Stopping Windows key listener for hotkey capture mode");
        this.windowsKeyManager.stop();
      }

      // On Linux, stop the Linux key listener
      if (process.platform === "linux" && this.linuxKeyManager) {
        debugLogger.log("[IPC] Stopping Linux key listener for hotkey capture mode");
        this.linuxKeyManager.stop();
      }

      // On GNOME, unregister all native keybindings during capture
      if (hotkeyManager.isUsingGnome() && hotkeyManager.gnomeManager) {
        await hotkeyManager.gnomeManager.unregisterPushToTalk();
        for (const slot of [...hotkeyManager.gnomeManager.registeredSlots]) {
          debugLogger.log(`[IPC] Unregistering GNOME keybinding (slot "${slot}") for capture mode`);
          await hotkeyManager.gnomeManager.unregisterKeybinding(slot).catch((err) => {
            debugLogger.warn(`[IPC] Failed to unregister GNOME slot "${slot}":`, err.message);
          });
        }
      }

      // On Hyprland Wayland, unregister the keybinding during capture
      if (hotkeyManager.isUsingHyprland() && hotkeyManager.hyprlandManager) {
        debugLogger.log("[IPC] Unregistering Hyprland keybinding for hotkey capture mode");
        const unregistered = await hotkeyManager.hyprlandManager
          .unregisterKeybinding()
          .catch((err) => {
            debugLogger.warn("[IPC] Failed to unregister Hyprland keybinding:", err.message);
            return false;
          });
        if (!unregistered) {
          debugLogger.warn("[IPC] Hyprland keybinding remained active during capture");
        }
      }
    } else {
      // Re-sync native key listeners (Windows/Linux) across all hotkey slots now
      // that capture is done. Idempotent — reads the current slot hotkeys.
      this.windowManager.reconcileNativeKeyListeners();

      // Re-register the slots (meeting, copilot) that were unregistered on capture enter
      for (const [slot, info] of hotkeyManager.slots) {
        const hotkeys = info?.hotkeys || [];
        if (slot === "dictation" || slot === "cancel" || hotkeys.length === 0 || !info?.callback)
          continue;
        debugLogger.log(
          `[IPC] Re-registering slot "${slot}" ("${hotkeys.join(", ")}") after capture mode`
        );
        const result = await hotkeyManager
          .registerSlot(slot, hotkeys, info.callback)
          .catch((err) => {
            debugLogger.warn(`[IPC] Failed to re-register slot "${slot}":`, err.message);
            return { success: false };
          });
        if (!result.success) {
          debugLogger.warn(`[IPC] Slot "${slot}" was not restored after capture`);
        }
      }
    }

    return { success: true };
  });

  ipcMain.handle("get-hotkey-mode-info", async (_event, requestedHotkey) => {
    const hotkeyManager = this.windowManager.hotkeyManager;
    const hotkey =
      typeof requestedHotkey === "string" && requestedHotkey.trim()
        ? requestedHotkey.split(",")[0].trim()
        : hotkeyManager.getCurrentHotkey();
    const isUsingNativeShortcut = this.windowManager.isUsingNativeShortcutHotkeys();
    const supportsPushToTalk = hotkeyManager.supportsPushToTalk(hotkey);

    return {
      isUsingGnome: this.windowManager.isUsingGnomeHotkeys(),
      isUsingHyprland: this.windowManager.isUsingHyprlandHotkeys(),
      isUsingKDE: this.windowManager.isUsingKDEHotkeys(),
      isUsingNativeShortcut,
      supportsPushToTalk,
      pushToTalkUnavailableReason: supportsPushToTalk
        ? null
        : hotkeyManager.getPushToTalkUnavailableReason(hotkey),
      // Lets the renderer show the setup box outside push mode, where the
      // disabled-Hold tooltip is the only other place this surfaces. Desktop
      // backends see their own hotkeys, so access matters only without one.
      linuxInputAccessDenied:
        hotkeyManager.reliesOnLinuxKeyListener() &&
        hotkeyManager.nativeListenerProbe().reason === "input_access_denied",
    };
  });

  ipcMain.handle("get-hyprland-config-status", async () => {
    if (!this.windowManager.isUsingHyprlandHotkeys()) return null;
    return this.windowManager.getHyprlandConfigStatus();
  });

  ipcMain.handle("start-control-panel-drag", async () => {
    return await this.windowManager.startControlPanelDrag();
  });

  ipcMain.handle("stop-control-panel-drag", async () => {
    return await this.windowManager.stopControlPanelDrag();
  });

  ipcMain.handle("open-external", async (event, url) => {
    try {
      const { protocol } = new URL(url);
      if (!["http:", "https:", "mailto:"].includes(protocol)) {
        return { success: false, error: `Blocked URL scheme: ${protocol}` };
      }
      await openExternalUrl(url);
      return { success: true };
    } catch (error) {
      return { success: false, error: error.message };
    }
  });
};
