const { ipcMain, shell, BrowserWindow, systemPreferences } = require("electron");
const debugLogger = require("../debugLogger");
const tokenStore = require("../tokenStore");
const { resolveSystemDefaultMicrophone } = require("../systemDefaultMicrophone");
const { i18nMain } = require("../i18nMain");
const screenContextCapture = require("../screenContextCapture");

// Called with the IPCHandlers instance as `this`.
module.exports = function registerSystemPermissions() {
  const SYSTEM_SETTINGS_URLS = {
    darwin: {
      microphone: "x-apple.systempreferences:com.apple.preference.security?Privacy_Microphone",
      sound: "x-apple.systempreferences:com.apple.preference.sound?input",
      accessibility:
        "x-apple.systempreferences:com.apple.preference.security?Privacy_Accessibility",
      systemAudio: "x-apple.systempreferences:com.apple.preference.security?Privacy_ScreenCapture",
      screenRecording:
        "x-apple.systempreferences:com.apple.preference.security?Privacy_ScreenCapture",
      calendars: "x-apple.systempreferences:com.apple.preference.security?Privacy_Calendars",
      loginItems: "x-apple.systempreferences:com.apple.LoginItems-Settings.extension",
    },
    win32: {
      microphone: "ms-settings:privacy-microphone",
      sound: "ms-settings:sound",
      loginItems: "ms-settings:startupapps",
    },
  };

  const openSystemSettings = async (settingType) => {
    const platform = process.platform;
    const urls = SYSTEM_SETTINGS_URLS[platform];
    const url = urls?.[settingType];

    if (!url) {
      // Platform doesn't support this settings URL
      const messages = {
        microphone: i18nMain.t("systemSettings.microphone"),
        sound: i18nMain.t("systemSettings.sound"),
        accessibility: i18nMain.t("systemSettings.accessibility"),
        systemAudio: i18nMain.t("systemSettings.systemAudio"),
        screenRecording: i18nMain.t("systemSettings.screenRecording"),
        loginItems: i18nMain.t("systemSettings.loginItems"),
      };
      return {
        success: false,
        error:
          messages[settingType] || `${settingType} settings are not available on this platform.`,
      };
    }

    try {
      await shell.openExternal(url);
      return { success: true };
    } catch (error) {
      debugLogger.error(`Failed to open ${settingType} settings:`, error);
      return { success: false, error: error.message };
    }
  };

  ipcMain.handle("open-microphone-settings", () => openSystemSettings("microphone"));
  ipcMain.handle("open-sound-input-settings", () => openSystemSettings("sound"));
  ipcMain.handle("get-system-default-microphone", (_event, options = {}) =>
    resolveSystemDefaultMicrophone({ refresh: options?.refresh === true })
  );
  ipcMain.handle("open-accessibility-settings", () => openSystemSettings("accessibility"));
  ipcMain.handle("open-system-audio-settings", () => openSystemSettings("systemAudio"));
  ipcMain.handle("open-login-items-settings", () => openSystemSettings("loginItems"));

  // Snapshot the launch-time TCC status so a mid-session grant (which macOS
  // only honors after a relaunch) is detectable even if the renderer never
  // checked before the user granted.
  screenContextCapture.getAccessStatus();

  ipcMain.handle("check-screen-recording-access", () => screenContextCapture.getAccessResult());

  ipcMain.handle("request-screen-recording-access", async () => {
    const status = await screenContextCapture.requestAccess();
    if (process.platform === "darwin" && status !== "granted") {
      await openSystemSettings("screenRecording");
    }
    return screenContextCapture.getAccessResult();
  });

  ipcMain.handle("open-calendar-privacy-settings", () => openSystemSettings("calendars"));

  ipcMain.handle("request-microphone-access", async () => {
    if (process.platform !== "darwin") {
      return { granted: true, status: "granted" };
    }
    const granted = await systemPreferences.askForMediaAccess("microphone");
    return { granted };
  });

  ipcMain.handle("check-microphone-access", () => {
    if (process.platform !== "darwin") {
      return { granted: true, status: "granted" };
    }
    const status = systemPreferences.getMediaAccessStatus("microphone");
    return { granted: status === "granted", status };
  });

  const buildSystemAudioAccess = (partial = {}) => ({
    granted: false,
    status: "unsupported",
    mode: "unsupported",
    supportsPersistentGrant: false,
    supportsPersistentPortalGrant: false,
    supportsNativeCapture: false,
    supportsOnboardingGrant: false,
    requiresRuntimeSharePrompt: false,
    strategy: "unsupported",
    restoreTokenAvailable: false,
    portalVersion: null,
    ...partial,
  });

  const getLinuxSystemAudioAccess = async () => {
    const capability = await this.linuxPortalAudioManager?.getCapability().catch((error) => ({
      available: false,
      supportsPersistentGrant: false,
      supportsPersistentPortalGrant: false,
      supportsSystemAudio: false,
      supportsNativeCapture: false,
      portalVersion: null,
      error: error.message,
    }));
    const available = !!capability?.available;
    const supportsSystemAudio = !!capability?.supportsSystemAudio;
    const supportsNativeCapture = !!capability?.supportsNativeCapture;
    const granted = available && supportsSystemAudio && supportsNativeCapture;
    const helperError =
      typeof capability?.error === "string" && !capability.error.includes("helper binary not found")
        ? capability.error
        : undefined;

    return buildSystemAudioAccess({
      granted,
      status: granted ? "granted" : "unknown",
      mode: granted ? "loopback" : "unsupported",
      supportsNativeCapture,
      strategy: granted ? "pipewire-loopback" : "unsupported",
      portalVersion: capability?.portalVersion ?? null,
      error: helperError,
    });
  };

  // System audio is always capturable on Windows: via the native WASAPI
  // process-loopback helper when available (hears every output device),
  // otherwise via Chromium's default-device loopback in the renderer.
  const getWindowsSystemAudioAccess = async ({ refreshCapability = false } = {}) => {
    const capability = await this.windowsLoopbackAudioManager
      ?.getCapability({ force: refreshCapability })
      .catch(() => ({
        available: false,
      }));
    const helperAvailable = !!capability?.available;

    return buildSystemAudioAccess({
      granted: true,
      status: "granted",
      mode: "loopback",
      supportsNativeCapture: helperAvailable,
      strategy: helperAvailable ? "wasapi-loopback" : "loopback",
    });
  };

  const getSystemAudioAccess = async () => {
    if (process.platform === "win32") {
      return getWindowsSystemAudioAccess();
    }

    if (process.platform === "linux") {
      return getLinuxSystemAudioAccess();
    }

    if (!this.audioTapManager?.isSupported()) {
      return buildSystemAudioAccess();
    }

    const result = this.audioTapManager.checkAccess();
    return buildSystemAudioAccess({
      granted: result.granted,
      status: result.status,
      mode: "native",
      strategy: "native",
    });
  };

  ipcMain.handle("check-system-audio-access", () => getSystemAudioAccess());

  ipcMain.handle("request-system-audio-access", async () => {
    if (process.platform === "win32") {
      return getWindowsSystemAudioAccess();
    }

    if (process.platform === "linux") {
      return getLinuxSystemAudioAccess();
    }

    if (!this.audioTapManager?.isSupported()) {
      return buildSystemAudioAccess();
    }

    try {
      const result = await this.audioTapManager.requestAccess();
      if (result.granted) {
        return buildSystemAudioAccess({
          granted: true,
          status: "granted",
          mode: "native",
          strategy: "native",
        });
      }
    } catch {
      // Falls through to opening System Settings
    }

    await openSystemSettings("systemAudio");
    const status = this.audioTapManager.getPermissionStatus();
    return buildSystemAudioAccess({
      granted: false,
      status,
      mode: "native",
      strategy: "native",
    });
  });

  ipcMain.handle("auth-clear-session", async (event) => {
    try {
      const tokenState = tokenStore.clear();
      const win = BrowserWindow.fromWebContents(event.sender);
      if (win) {
        await win.webContents.session.clearStorageData({ storages: ["cookies"] });
      }
      return {
        success: tokenState.success,
        tokenState,
        ...(tokenState.success ? {} : { error: "Could not clear persisted bearer token" }),
      };
    } catch (error) {
      debugLogger.error("Failed to clear auth session:", error);
      return { success: false, error: error.message };
    }
  });

  ipcMain.handle("auth-get-token-state", () => tokenStore.getState());
  ipcMain.handle("auth-set-token", (_event, token, expectedGeneration) => {
    if (typeof token !== "string" || !token) {
      // Surface silent rotation-to-empty so we can spot regressions where the
      // renderer thinks it's persisting a token but the value never lands.
      debugLogger.debug("auth-set-token ignored: empty or non-string token", {
        type: typeof token,
      });
      return {
        success: false,
        code: "AUTH_CONTEXT_UNVALIDATED",
        ...tokenStore.getState(),
      };
    }
    return tokenStore.setIfGeneration(token, expectedGeneration);
  });

  return { getLinuxSystemAudioAccess, getWindowsSystemAudioAccess };
};
