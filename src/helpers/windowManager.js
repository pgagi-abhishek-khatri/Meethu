const { app, screen, BrowserWindow, dialog, ipcMain } = require("electron");
const debugLogger = require("./debugLogger");
const tokenStore = require("./tokenStore");
const accountScopeBinding = require("./accountScopeBinding");
const {
  describeMeetingNote,
  meetingDestinationContext,
} = require("./meetingNotificationDestination");
// Aliased: this class has an openExternalUrl method wrapping the helper.
const { openExternalUrl: openUrlInExternalBrowser } = require("./externalUrlOpener");
const HotkeyManager = require("./hotkeyManager");
const DragManager = require("./dragManager");
const MenuManager = require("./menuManager");
const DevServerManager = require("./devServerManager");
const {
  isAllowedAppNavigation,
  isExternalBrowserUrl,
  isExternalOpenUrl,
} = require("./navigationGuard");
const { pathToFileURL } = require("url");
const dockManager = require("./dockManager");
const { i18nMain } = require("./i18nMain");
const { NotificationDismissTimer, getNotificationTimeoutMs } = require("./notificationTimer");
const {
  CONTROL_PANEL_CONFIG,
  ONBOARDING_WINDOW_SIZES,
  NOTIFICATION_WINDOW_CONFIG,
  fitMeetingNotificationWindow,
  WindowPositionUtil,
} = require("./windowConfig");
// The collapsed prompt card, inset 4px inside the notification window.
const MEETING_NOTIFICATION_CARD_REGION = Object.freeze({
  x: 4,
  y: 4,
  width: NOTIFICATION_WINDOW_CONFIG.width - 8,
  height: NOTIFICATION_WINDOW_CONFIG.height - 8,
});
const { centeredBounds, clampedBounds } = require("./onboardingWindowBounds");

class WindowManager {
  constructor() {
    this.controlPanelWindow = null;
    this._controlPanelVisibilityTimer = null;
    this._onboardingRestoreBounds = null;
    this._onboardingWindowMode = null;
    this._onboardingWindowState = null;
    // Fail closed until AppRouter has resolved persisted onboarding state and
    // committed the normal app. This covers the startup gap before React mounts.
    this._onboardingActive = true;
    // Set by main.js: an app started to the tray creates no control panel.
    this.startedMinimized = false;
    this.notificationWindow = null;
    this._meetingNotificationOwner = null;
    this.meetingRecentDestinations = [];
    this._notificationDismissTimer = new NotificationDismissTimer(() => {
      // Dismiss first: a prompt raised from the timeout handler must not be
      // closed by this dismissal. The engine is not told the card closed either —
      // handleNotificationTimeout below settles this expiry, and a close report
      // here would flush the queue into a card that handler is about to clear.
      this.dismissMeetingNotification({ notifyEngine: false });
      this.meetingDetectionEngine?.handleNotificationTimeout();
    });
    this.notificationPrefs = {
      notificationsEnabled: true,
      notifyMeetingDetection: true,
      notifyCalendarReminders: true,
    };
    this.tray = null;
    this.hotkeyManager = new HotkeyManager();
    this.dragManager = new DragManager();
    this.isQuitting = false;
    this.loadErrorShown = false;
    this._cachedActivationMode = "tap";
    this._pendingMeetingNoteNavigation = null;
    this._pendingNoteNavigation = null;
    this._pendingSettingsSection = null;

    app.on("before-quit", () => {
      this.isQuitting = true;
      this.hotkeyManager.unregisterAll();
    });
  }

  // Every token or account change retires the prompt first, so only the
  // current binding has to agree with the database's account.
  hasMeetingNotificationScope() {
    const database = this.meetingDetectionEngine?.databaseManager;
    if (!database) return false;
    const state = tokenStore.getState();
    // A token without a valid binding scopes like no token (signed out).
    const boundAccountId = state.token
      ? (accountScopeBinding.resolveActiveAccountScope({
          ...state,
          binding: accountScopeBinding.read(),
        })?.accountId ?? null)
      : null;
    return boundAccountId === database.activeAccountId;
  }

  captureMeetingNotificationOwner(sender) {
    const owner = this._meetingNotificationOwner;
    return owner && owner.window.webContents === sender && this.isMeetingNotificationOwner(owner)
      ? owner
      : null;
  }

  isMeetingNotificationOwner(owner) {
    return Boolean(
      owner &&
      owner === this._meetingNotificationOwner &&
      !owner.window.isDestroyed() &&
      !this._onboardingActive &&
      owner.detection &&
      this.meetingDetectionEngine?.activeDetections?.get(owner.prompt.detectionId) ===
        owner.detection &&
      this.hasMeetingNotificationScope()
    );
  }

  retireMeetingNotificationScope() {
    this.meetingRecentDestinations = [];
    this._pendingMeetingNoteNavigation = null;
    this._cancelMeetingNavigation("STALE_NOTIFICATION");
    if (this.meetingDetectionEngine) {
      this.meetingDetectionEngine._notificationQueue = [];
      this.meetingDetectionEngine.activeDetections.clear();
    }
    this.dismissMeetingNotification({ notifyEngine: false });
  }

  updateMeetingNotificationPause(owner) {
    if (owner !== this._meetingNotificationOwner) return;
    if (owner.pointerInside || owner.mode !== "closed" || owner.responseInFlight) {
      this._notificationDismissTimer.pause();
    } else this._notificationDismissTimer.resume();
  }

  setNotificationInteractivity(sender, interactive) {
    const win = this.notificationWindow;
    if (!win || win.isDestroyed() || sender !== win.webContents) return;
    if (process.platform !== "linux") win.setIgnoreMouseEvents(!interactive, { forward: true });
    const owner = this._meetingNotificationOwner;
    owner.pointerInside = interactive;
    this.updateMeetingNotificationPause(owner);
  }

  setMeetingNotificationSurface(owner, state) {
    if (!this.isMeetingNotificationOwner(owner))
      return { success: false, code: "STALE_NOTIFICATION" };
    if (
      !state ||
      !Number.isSafeInteger(state.revision) ||
      state.revision <= owner.layoutRevision ||
      !["closed", "list", "form"].includes(state.mode) ||
      !["request", "release", "keep"].includes(state.focus) ||
      !Number.isFinite(state.contentHeight) ||
      state.contentHeight <= 0 ||
      state.contentHeight > 4096 ||
      !Array.isArray(state.regions) ||
      !state.regions.length ||
      state.regions.length > 16 ||
      state.regions.some(
        (r) =>
          !r ||
          ![r.x, r.y, r.width, r.height].every(Number.isFinite) ||
          r.x < 0 ||
          r.y < 0 ||
          r.width <= 0 ||
          r.height <= 0 ||
          r.x + r.width > NOTIFICATION_WINDOW_CONFIG.width ||
          r.y + r.height > 4096
      )
    ) {
      return { success: false, code: "INVALID_REQUEST" };
    }
    const win = owner.window;
    const display = screen.getDisplayMatching(win.getBounds());
    const bounds = fitMeetingNotificationWindow(
      state.contentHeight,
      display.workArea || display.bounds
    );
    const regions = state.regions
      .map((r) => ({
        x: Math.min(Math.round(r.x), bounds.width),
        y: Math.min(Math.round(r.y), bounds.height),
        width: Math.max(0, Math.min(Math.ceil(r.width), bounds.width - Math.round(r.x))),
        height: Math.max(0, Math.min(Math.ceil(r.height), bounds.height - Math.round(r.y))),
      }))
      .filter((r) => r.width > 0 && r.height > 0);
    if (!regions.length) return { success: false, code: "INVALID_REQUEST" };
    owner.layoutRevision = state.revision;
    owner.mode = state.mode;
    owner.surface = state;
    const previousBounds = win.getBounds();
    if (Object.keys(bounds).some((key) => bounds[key] !== previousBounds[key]))
      win.setBounds(bounds);
    if (process.platform === "linux") win.setShape(regions);
    if (state.focus === "request" && state.mode !== "closed") {
      if (process.platform !== "linux") win.setFocusable(true);
      // macOS panels need show() to activate after becoming focusable. Only an
      // explicit chooser action reaches here; measurement never raises them.
      win.show();
      win.focus();
    } else if (state.focus === "release") {
      // macOS blur orders the window out and back, blinking the whole card.
      // Match the assistant panel: keep it visible while disabling input focus.
      if (process.platform !== "darwin") win.blur();
      if (process.platform !== "linux") win.setFocusable(false);
    }
    const cursor = screen.getCursorScreenPoint();
    owner.pointerInside = regions.some(
      (r) =>
        cursor.x >= bounds.x + r.x &&
        cursor.x < bounds.x + r.x + r.width &&
        cursor.y >= bounds.y + r.y &&
        cursor.y < bounds.y + r.y + r.height
    );
    if (process.platform !== "linux")
      win.setIgnoreMouseEvents(!owner.pointerInside, { forward: true });
    this.updateMeetingNotificationPause(owner);
    return {
      success: true,
      value: {
        width: bounds.width,
        height: bounds.height,
        maxHeight: fitMeetingNotificationWindow(512, display.workArea || display.bounds).height,
      },
    };
  }

  async loadWindowContent(window, isControlPanel = false) {
    if (process.env.NODE_ENV === "development") {
      const appUrl = DevServerManager.getAppUrl(isControlPanel);
      await DevServerManager.waitForDevServer();
      await window.loadURL(appUrl);
    } else {
      const fileInfo = DevServerManager.getAppFilePath(isControlPanel);
      if (!fileInfo) {
        throw new Error("Failed to get app file path");
      }

      const fs = require("fs");
      if (!fs.existsSync(fileInfo.path)) {
        throw new Error(`HTML file not found: ${fileInfo.path}`);
      }

      await window.loadFile(fileInfo.path, { query: fileInfo.query });
    }
  }

  isMeetingInputAllowed() {
    return !this._onboardingActive;
  }

  // The one entry for starting a meeting by hand: the meeting hotkey and the tray. Fails closed during onboarding and while a
  // hotkey is being captured, like every hotkey slot.
  async startManualMeeting(options) {
    if (this.hotkeyManager.isInListeningMode() || !this.isMeetingInputAllowed()) return;
    try {
      await this.meetingDetectionEngine?.startManualMeeting(options);
    } catch (error) {
      debugLogger.error("Failed to start manual meeting", { error: error.message }, "meeting");
    }
  }

  getActivationMode() {
    return this._cachedActivationMode;
  }

  /**
   * Sync the native low-level key listeners (Windows/Linux) so every hotkey slot
   * that needs one is watched. Call after any change to a slot hotkey or the
   * activation mode. No-op during hotkey capture (listeners are stopped then).
   */
  reconcileNativeKeyListeners() {
    if (this.hotkeyManager.isInListeningMode()) return;
    const activationMode = this.getActivationMode();
    const nativeListenerKeys = this.hotkeyManager.getNativeListenerKeys(activationMode);
    // Native desktop shortcuts replace the low-level listener in tap mode. In
    // push mode, keep the dictation listener as a release-event fallback; the
    // push state machine makes duplicate backend and low-level phases harmless.
    const keys = this.hotkeyManager.isUsingNativeShortcut()
      ? activationMode === "push"
        ? nativeListenerKeys.filter((key) => this.hotkeyManager.slotHasHotkey("dictation", key))
        : []
      : nativeListenerKeys;
    if (process.platform === "win32" && this.windowsKeyManager) {
      this.windowsKeyManager.setKeys(keys);
    } else if (process.platform === "linux" && this.linuxKeyManager) {
      this.linuxKeyManager.setKeys(keys);
    }
  }

  setHotkeyListeningMode(enabled) {
    this.hotkeyManager.setListeningMode(enabled);
  }

  // No dictation window: the meeting and copilot hotkeys need only the desktop
  // backends, and the app menu still has to exist.
  async initializeHotkeyBackends() {
    await this.hotkeyManager.initializeBackends();
    MenuManager.setupMainMenu(() => this.openSettings());
  }

  isUsingGnomeHotkeys() {
    return this.hotkeyManager.isUsingGnome();
  }

  isUsingHyprlandHotkeys() {
    return this.hotkeyManager.isUsingHyprland();
  }

  getHyprlandConfigStatus() {
    return this.hotkeyManager.getHyprlandConfigStatus();
  }

  isUsingKDEHotkeys() {
    return this.hotkeyManager.isUsingKDE();
  }

  isUsingNativeShortcutHotkeys() {
    return this.hotkeyManager.isUsingNativeShortcut();
  }

  // The control panel is transparent on macOS, where Electron ignores
  // `-webkit-app-region: drag` entirely — the renderer recreates its titlebar
  // drag through the shared DragManager instead (useControlPanelWindowDrag).
  // No pill bookkeeping: position ownership below is main-window-only.
  async startControlPanelDrag() {
    if (!this.controlPanelWindow || this.controlPanelWindow.isDestroyed()) {
      return { success: false, message: "Window not available" };
    }
    return await this.dragManager.startWindowDrag(this.controlPanelWindow);
  }

  async stopControlPanelDrag() {
    return await this.dragManager.stopWindowDrag();
  }

  openExternalUrl(url, showError = true) {
    openUrlInExternalBrowser(url).catch((error) => {
      if (showError) {
        dialog.showErrorBox(
          i18nMain.t("dialog.openLink.title"),
          i18nMain.t("dialog.openLink.message", { url, error: error.message })
        );
      }
    });
  }

  // Links in either window open in the default browser, never in an in-app
  // window or by navigating the app away from itself.
  registerExternalLinkHandlers(window, isControlPanel) {
    window.webContents.on("will-navigate", (event, url) => {
      // getAppUrl() is null in packaged builds; exactly one of the two is set.
      const appUrl =
        DevServerManager.getAppUrl(isControlPanel) ??
        pathToFileURL(DevServerManager.getAppFilePath(isControlPanel).path).href;

      if (isAllowedAppNavigation(url, appUrl)) {
        return;
      }

      event.preventDefault();
      if (isExternalBrowserUrl(url)) {
        this.openExternalUrl(url);
      } else {
        debugLogger.debug("Blocked untrusted navigation", { url }, "window");
      }
    });

    window.webContents.setWindowOpenHandler(({ url }) => {
      if (isExternalOpenUrl(url)) {
        this.openExternalUrl(url);
      } else {
        debugLogger.debug("Blocked untrusted window open", { url }, "window");
      }
      return { action: "deny" };
    });

    window.webContents.on("did-create-window", (childWindow, details) => {
      childWindow.close();
      if (details.url && isExternalOpenUrl(details.url)) {
        this.openExternalUrl(details.url, false);
      }
    });
  }

  async createControlPanelWindow(options) {
    if (this.controlPanelWindow && !this.controlPanelWindow.isDestroyed()) {
      this.showControlPanel(options);
      return;
    }

    this.controlPanelWindow = new BrowserWindow(CONTROL_PANEL_CONFIG);
    this._onboardingRestoreBounds = null;
    this._onboardingWindowMode = null;
    this._onboardingWindowState = null;

    this.registerExternalLinkHandlers(this.controlPanelWindow, true);

    // Nothing else shows this window: ready-to-show deliberately doesn't, so the
    // renderer can pick the onboarding size first and avoid a visible
    // expanded → compact flash on fresh installs. That makes this the only
    // backstop if the renderer never gets that far — it loads but throws, a lazy
    // chunk fails, or auth/policy resolution never settles — so it must outlive
    // did-finish-load. Only a real show cancels it.
    this._controlPanelVisibilityTimer = setTimeout(() => {
      this._showControlPanel();
    }, 10000);

    this.controlPanelWindow.on("close", (event) => {
      if (!this.isQuitting) {
        event.preventDefault();
        this.hideControlPanelToTray();
      }
    });

    const tellMaximized = () =>
      this.controlPanelWindow?.webContents.send(
        "window-maximized-changed",
        this.controlPanelWindow.isMaximized()
      );
    this.controlPanelWindow.on("maximize", tellMaximized);
    this.controlPanelWindow.on("unmaximize", tellMaximized);

    this.controlPanelWindow.on("closed", () => {
      this._clearControlPanelVisibilityTimer();
      this.controlPanelWindow = null;
      this._onboardingActive = true;
      this.dismissMeetingNotification({ flushQueued: false });
      this._onboardingRestoreBounds = null;
      this._onboardingWindowMode = null;
      this._onboardingWindowState = null;
      dockManager.setControlPanelVisible(false);
    });

    MenuManager.setupControlPanelMenu(this.controlPanelWindow, () => this.openSettings());

    this.controlPanelWindow.webContents.on("did-finish-load", () => {
      // Every fresh document starts unresolved. AppRouter releases the gate
      // only after it commits the normal app, so OAuth/onboarding reloads cannot
      // expose hotkeys or popup surfaces in between.
      this.setOnboardingActive(true);
      this.controlPanelWindow.setTitle(i18nMain.t("window.controlPanelTitle"));
    });

    this.controlPanelWindow.webContents.on(
      "did-fail-load",
      (_event, errorCode, errorDescription, validatedURL, isMainFrame) => {
        if (!isMainFrame) {
          return;
        }
        if (process.env.NODE_ENV !== "development") {
          this.showLoadFailureDialog("Control panel", errorCode, errorDescription, validatedURL);
        }
        // Show it regardless: a failed load can't reach the renderer path that
        // normally does, and a hidden window leaves the failure invisible.
        this._showControlPanel();
      }
    );

    this.controlPanelWindow.webContents.on("render-process-gone", (_event, details) => {
      if (details.reason === "crashed" || details.reason === "killed" || details.reason === "oom") {
        debugLogger.error(
          "Control panel renderer process gone",
          { reason: details.reason, exitCode: details.exitCode },
          "window"
        );
        setTimeout(() => this.loadControlPanel(), 1000);
      }
    });

    this.controlPanelWindow.on("show", () => {
      if (this.controlPanelWindow.webContents.isCrashed()) {
        debugLogger.error("Control panel crashed, reloading on show", undefined, "window");
        this.loadControlPanel();
      }
    });

    await this.loadControlPanel();
  }

  // The control panel page carries a meeting's audio, so it must not be slowed down while hidden then. Outside meetings
  // a hidden window may sleep.
  setMeetingAudioActive(active) {
    const contents = this.controlPanelWindow?.webContents;
    if (contents && !contents.isDestroyed()) contents.setBackgroundThrottling(!active);
  }

  async loadControlPanel() {
    await this.loadWindowContent(this.controlPanelWindow, true);
  }

  setOnboardingActive(active) {
    this._onboardingActive = active === true;
    if (this._onboardingActive) this.dismissMeetingNotification({ flushQueued: false });
    else this.permissionGuide?.close();
    return true;
  }

  _clearControlPanelVisibilityTimer() {
    clearTimeout(this._controlPanelVisibilityTimer);
    this._controlPanelVisibilityTimer = null;
  }

  _showControlPanel({ onlyBeforeFirstShow = false } = {}) {
    const win = this.controlPanelWindow;
    if (!win || win.isDestroyed()) return;
    // onlyBeforeFirstShow reveals a new panel only while its visibility timer is pending;
    // after that, a hidden or minimized panel stays as the user left it.
    if (onlyBeforeFirstShow && this._controlPanelVisibilityTimer === null) return;
    // Cancel the backstop either way: once the window has been shown on purpose,
    // a later timer firing could pull it back out of the tray.
    this._clearControlPanelVisibilityTimer();
    if (win.isVisible()) return;
    this.showControlPanel();
  }

  // Every path that opens the control panel comes through here. The Dock is
  // reported first: on an active app dock.show() activates the Dock and then
  // re-activates the app, which macOS does not honour, so a window surfaced
  // before it is left behind the previously frontmost app. show() runs even
  // for a visible window, since on macOS it activates the app while another
  // app is active and focus() does not. `activate: false` skips that for an
  // open panel, for openers that send the user to another app (joining a
  // meeting, the meeting hotkey mid-call): the panel updates behind it.
  showControlPanel({ activate = true } = {}) {
    const win = this.controlPanelWindow;
    if (!win || win.isDestroyed()) return;
    this._clearControlPanelVisibilityTimer();
    dockManager.setControlPanelVisible(true);
    if (win.isMinimized()) win.restore();
    const wasVisible = win.isVisible();
    if (activate || !wasVisible) win.show();
    // `activate: false` on an open panel must not take focus either (the meeting popup owns it).
    if (activate || !wasVisible) win.focus();
  }

  // Compact onboarding starts at smaller bounds, but both modes expose the
  // complete window-control contract so a frameless window never traps the
  // user in setup.
  _applyOnboardingWindowChrome(win, mode) {
    const expanded = mode === "expanded";
    win.setResizable(true);
    win.setMinimizable(true);
    win.setMaximizable(true);
    win.setClosable(true);
    win.setFullScreenable(false);
    // Floor at the mode's canonical size so no step renders below the bounds
    // it was designed for — clamped to the work area, or a 1366x768-class
    // display could never fit (and setContentBounds would fight the minimum).
    const floor = expanded ? ONBOARDING_WINDOW_SIZES.EXPANDED : ONBOARDING_WINDOW_SIZES.COMPACT;
    const { workArea } = screen.getDisplayMatching(win.getBounds());
    win.setMinimumSize(
      Math.min(floor.width, workArea.width),
      Math.min(floor.height, workArea.height)
    );
    if (process.platform === "darwin" && typeof win.setWindowButtonVisibility === "function") {
      win.setWindowButtonVisibility(true);
    }
  }

  setOnboardingWindowMode(mode) {
    const win = this.controlPanelWindow;
    if (!win || win.isDestroyed()) return false;
    if (!new Set(["compact", "expanded", "restore"]).has(mode)) return false;
    if (mode !== "restore" && (win.isFullScreen() || win.isMaximized())) {
      // Entering onboarding from a maximized/fullscreen control panel must not
      // refuse: each mode is applied at its canonical centered bounds, which
      // only take effect from a normal window state. Both modes stay
      // maximizable, so the user can simply maximize again afterwards.
      if (win.isFullScreen()) win.setFullScreen(false);
      if (win.isMaximized()) win.unmaximize();
    }

    const current = win.getContentBounds();
    const { workArea } = screen.getDisplayMatching(win.getBounds());

    if (mode === "restore") {
      // A maximized/fullscreen window the user made keeps its bounds, but the
      // chrome state below must still be restored and the tracking cleared —
      // refusing outright left setFullScreenable(false) and onboarding's
      // minimum-size floor on the control panel for the rest of its life.
      if (!win.isFullScreen() && !win.isMaximized() && this._onboardingRestoreBounds) {
        win.setContentBounds(clampedBounds(this._onboardingRestoreBounds, workArea), true);
      }
      const state = this._onboardingWindowState;
      if (state) {
        win.setResizable(state.resizable);
        win.setMinimizable(state.minimizable);
        win.setMaximizable(state.maximizable);
        win.setClosable(state.closable);
        win.setFullScreenable(state.fullscreenable);
        if (state.minimumSize) win.setMinimumSize(...state.minimumSize);
      }
      if (process.platform === "darwin" && typeof win.setWindowButtonVisibility === "function") {
        win.setWindowButtonVisibility(true);
      }
      this._onboardingRestoreBounds = null;
      this._onboardingWindowMode = null;
      this._onboardingWindowState = null;
      this._showControlPanel({ onlyBeforeFirstShow: true });
      return true;
    }

    if (!this._onboardingRestoreBounds) {
      this._onboardingRestoreBounds = current;
      this._onboardingWindowState = {
        resizable: win.isResizable(),
        minimizable: win.isMinimizable(),
        maximizable: win.isMaximizable(),
        closable: win.isClosable(),
        fullscreenable: win.isFullScreenable(),
        minimumSize: win.getMinimumSize(),
      };
    }

    this._applyOnboardingWindowChrome(win, mode);

    if (this._onboardingWindowMode === mode) {
      this._showControlPanel({ onlyBeforeFirstShow: true });
      return true;
    }

    const target =
      mode === "compact" ? ONBOARDING_WINDOW_SIZES.COMPACT : ONBOARDING_WINDOW_SIZES.EXPANDED;
    const next = centeredBounds(current, target, workArea);
    if (
      current.x === next.x &&
      current.y === next.y &&
      current.width === next.width &&
      current.height === next.height
    ) {
      this._onboardingWindowMode = mode;
      this._showControlPanel({ onlyBeforeFirstShow: true });
      return true;
    }

    win.setContentBounds(next, true);
    this._onboardingWindowMode = mode;
    this._showControlPanel({ onlyBeforeFirstShow: true });
    return true;
  }

  hideControlPanelToTray() {
    if (!this.controlPanelWindow || this.controlPanelWindow.isDestroyed()) {
      return;
    }

    // An explicit hide is authoritative: the visibility backstop exists to
    // rescue a window that never got shown, and letting it fire now would
    // pull the panel (and the Dock icon) back out of the tray.
    this._clearControlPanelVisibilityTimer();
    // The guide cannot watch the panel's hide event (occlusion fires it too),
    // so the one real hide path tells it.
    this.permissionGuide?.close(false, true);
    this.controlPanelWindow.hide();
    dockManager.setControlPanelVisible(false);
  }

  async showMeetingNotification(promptData, { autoDismiss = true } = {}) {
    this.onMeetingNear?.();
    if (this._onboardingActive) {
      // No card will settle this detection, and while it stays active the
      // engine skips every repeat of it.
      if (promptData?.detectionId) {
        this.meetingDetectionEngine?.handleDetectionNotificationClosed?.(promptData.detectionId, {
          flushQueued: false,
        });
      }
      return false;
    }
    this._cancelMeetingNavigation("STALE_NOTIFICATION");
    const previousOwner = this._meetingNotificationOwner;
    if (
      previousOwner?.detection &&
      previousOwner.prompt.detectionId !== promptData.detectionId &&
      this.meetingDetectionEngine?.activeDetections?.get(previousOwner.prompt.detectionId) ===
        previousOwner.detection
    ) {
      this.meetingDetectionEngine.activeDetections.delete(previousOwner.prompt.detectionId);
    }
    this._meetingNotificationOwner = null;
    if (this.notificationWindow && !this.notificationWindow.isDestroyed()) {
      const previousWindow = this.notificationWindow;
      this.notificationWindow = null;
      this._pendingNotificationData = null;
      previousWindow.close();
    }
    this._notificationDismissTimer.cancel();
    if (this._notificationReadyFallback) {
      clearTimeout(this._notificationReadyFallback);
      this._notificationReadyFallback = null;
    }

    const display = screen.getPrimaryDisplay();
    const position = WindowPositionUtil.getNotificationPosition(display);

    const win = new BrowserWindow({
      ...NOTIFICATION_WINDOW_CONFIG,
      // Linux has no setFocusable, so the picker's typing needs this from creation.
      ...(process.platform === "linux" && { focusable: true, type: "normal" }),
      ...position,
    });
    this.notificationWindow = win;

    // "closed" fires asynchronously, so a replaced prompt's window emits it
    // after the replacement already took over the reference and the countdown.
    win.on("closed", () => {
      if (this.notificationWindow !== win) return;
      const closedDetectionId = this._pendingNotificationData?.detectionId ?? null;
      this.notificationWindow = null;
      this._meetingNotificationOwner = null;
      this._pendingNotificationData = null;
      this._notificationDismissTimer.cancel();
      if (this._notificationReadyFallback) {
        clearTimeout(this._notificationReadyFallback);
        this._notificationReadyFallback = null;
      }
      if (closedDetectionId) {
        this.meetingDetectionEngine?.handleDetectionNotificationClosed?.(closedDetectionId);
      }
    });

    win.setContentProtection(true);

    if (process.platform === "darwin") {
      win.setIgnoreMouseEvents(true, { forward: true });
    }

    // Notifications must clear every other window, including our own floating
    // dictation panel and assistant pill.
    WindowPositionUtil.setupAlwaysOnTop(win, { level: "screen-saver" });

    this._pendingNotificationData = promptData;
    const owner = {
      prompt: promptData,
      window: win,
      detection: this.meetingDetectionEngine?.activeDetections?.get(promptData.detectionId),
      selectedDestination: null,
      createRequests: new Map(),
      layoutRevision: 0,
      mode: "closed",
      pointerInside: false,
    };
    this._meetingNotificationOwner = owner;
    const retireRenderer = () => {
      if (this._meetingNotificationOwner !== owner) return;
      this.dismissMeetingNotification();
    };
    const notificationContents = win.webContents;
    notificationContents.once("render-process-gone", retireRenderer);
    win.on("closed", () => {
      notificationContents.removeListener("render-process-gone", retireRenderer);
    });
    if (process.platform === "linux") win.setShape([MEETING_NOTIFICATION_CARD_REGION]);
    win.on("blur", () => {
      if (!this.isMeetingNotificationOwner(owner) || owner.mode === "closed") return;
      this.setMeetingNotificationSurface(owner, {
        revision: owner.layoutRevision + 1,
        mode: "closed",
        contentHeight: NOTIFICATION_WINDOW_CONFIG.height,
        regions: [MEETING_NOTIFICATION_CARD_REGION],
        focus: "release",
      });
      win.webContents.send("meeting-notification-surface-closed", {
        revision: owner.layoutRevision,
      });
    });
    const refit = () => {
      if (!this.isMeetingNotificationOwner(owner) || !owner.surface) return;
      this.setMeetingNotificationSurface(owner, {
        ...owner.surface,
        revision: owner.layoutRevision + 1,
        focus: "keep",
      });
      win.webContents.send("meeting-notification-surface-resized", {
        revision: owner.layoutRevision,
      });
    };
    for (const event of ["display-metrics-changed", "display-removed", "display-added"])
      screen.on(event, refit);
    win.on("closed", () => {
      for (const event of ["display-metrics-changed", "display-removed", "display-added"])
        screen.removeListener(event, refit);
    });

    // Everything past the load addresses `win` directly: a replacement taking
    // over mid-load must not have this prompt's data, countdown or force-show
    // applied to its window.
    try {
      if (process.env.NODE_ENV === "development") {
        await DevServerManager.waitForDevServer();
        if (this.notificationWindow !== win) return false;
        await win.loadURL(`${DevServerManager.DEV_SERVER_URL}?meeting-notification=true`);
      } else {
        const fileInfo = DevServerManager.getAppFilePath(false);
        await win.loadFile(fileInfo.path, {
          query: { ...fileInfo.query, "meeting-notification": "true" },
        });
      }
    } catch (error) {
      // A load aborted by our own replacement or dismissal is not a failure —
      // but the caller must still learn the notification never appeared.
      if (this.notificationWindow !== win) return false;
      this.dismissMeetingNotification();
      throw error;
    }
    if (this.notificationWindow !== win) return false;
    if (this._onboardingActive) {
      // Queued prompts would only reach the same closed gate.
      this.dismissMeetingNotification({ flushQueued: false });
      return false;
    }

    const readyFallback = setTimeout(() => {
      if (this._notificationReadyFallback !== readyFallback) return;
      this._notificationReadyFallback = null;
      if (this._onboardingActive || this.notificationWindow !== win || win.isDestroyed()) return;
      debugLogger.warn("Notification renderer did not signal ready, force-showing", {}, "meeting");
      win.webContents.send("meeting-notification-data", promptData);
      win.showInactive();
    }, 3000);
    this._notificationReadyFallback = readyFallback;

    if (autoDismiss) {
      this._notificationDismissTimer.start(getNotificationTimeoutMs(promptData.source));
    }
    return true;
  }

  // Only the window that loaded the prompt may reveal it: a stale window's late
  // "ready" must not clear the fallback that would force-show its replacement.
  showNotificationWindow(ownerWebContents) {
    if (this._onboardingActive) {
      this.dismissMeetingNotification({ flushQueued: false });
      return;
    }
    const win = this.notificationWindow;
    if (!win || win.isDestroyed() || (ownerWebContents && win.webContents !== ownerWebContents)) {
      return;
    }

    if (this._notificationReadyFallback) {
      clearTimeout(this._notificationReadyFallback);
      this._notificationReadyFallback = null;
    }
    win.showInactive();
  }

  dismissMeetingNotification({ notifyEngine = true, flushQueued = true } = {}) {
    const notification = this._pendingNotificationData;
    this._meetingNotificationOwner = null;
    this._pendingNotificationData = null;
    if (this._notificationReadyFallback) {
      clearTimeout(this._notificationReadyFallback);
      this._notificationReadyFallback = null;
    }
    this._notificationDismissTimer.cancel();
    const win = this.notificationWindow;
    this.notificationWindow = null;
    if (win && !win.isDestroyed()) win.close();
    if (notifyEngine && notification?.detectionId) {
      this.meetingDetectionEngine?.handleDetectionNotificationClosed?.(notification.detectionId, {
        flushQueued,
      });
    }
  }

  sendToControlPanel(channel, data) {
    const win = this.controlPanelWindow;
    if (!win || win.isDestroyed()) return;
    if (win.webContents.isLoading()) {
      win.webContents.once("did-finish-load", () => {
        if (!win.isDestroyed()) win.webContents.send(channel, data);
      });
    } else {
      win.webContents.send(channel, data);
    }
  }

  async queueMeetingNoteNavigation(payload, options) {
    if (!payload.navigationId) {
      this._pendingMeetingNoteNavigation = payload;
      await this.createControlPanelWindow(options);
      this.sendToControlPanel("meeting-note-navigation-pending");
      return;
    }
    if (!this.isMeetingNotificationOwner(options.owner))
      return { success: false, code: "STALE_NOTIFICATION" };
    this._cancelMeetingNavigation("STALE_NOTIFICATION");
    let resolve;
    const result = new Promise((done) => {
      resolve = done;
    });
    const operation = {
      payload,
      owner: options.owner,
      resolve,
      consumed: false,
      panel: null,
    };
    this._meetingNavigationOperation = operation;
    // Bound panel creation as well as the renderer handshake; reset at delivery.
    operation.timer = setTimeout(
      () => this._settleMeetingNavigation(operation, { success: false, code: "START_FAILED" }),
      15000
    );
    void (async () => {
      try {
        await this.createControlPanelWindow({ activate: options.activate });
        if (this._meetingNavigationOperation !== operation) return;
        const panel = this.controlPanelWindow;
        if (!panel || panel.isDestroyed()) throw new Error("Panel unavailable");
        operation.panel = panel;
        operation.contents = panel.webContents;
        operation.onClose = () =>
          this._settleMeetingNavigation(operation, { success: false, code: "START_FAILED" });
        panel.once("closed", operation.onClose);
        panel.webContents.once("render-process-gone", operation.onClose);
        const deliver = () => {
          if (this._meetingNavigationOperation !== operation) return;
          if (this.controlPanelWindow !== panel || panel.isDestroyed()) {
            this._settleMeetingNavigation(operation, {
              success: false,
              code: "STALE_NOTIFICATION",
            });
            return;
          }
          clearTimeout(operation.timer);
          operation.timer = setTimeout(
            () =>
              this._settleMeetingNavigation(operation, { success: false, code: "START_FAILED" }),
            15000
          );
          this._pendingMeetingNoteNavigation = payload;
          panel.webContents.send("meeting-note-navigation-pending");
        };
        operation.deliver = deliver;
        // Not did-finish-load: creating a panel resolves inside it, with isLoading() still true.
        // Waiting keeps a reloading panel's outgoing document from taking the navigation.
        if (panel.webContents.isLoading()) panel.webContents.once("did-stop-loading", deliver);
        else deliver();
      } catch {
        this._settleMeetingNavigation(operation, { success: false, code: "START_FAILED" });
      }
    })();
    return result;
  }

  _settleMeetingNavigation(operation, result) {
    if (this._meetingNavigationOperation !== operation) return;
    this._meetingNavigationOperation = null;
    clearTimeout(operation.timer);
    operation.panel?.removeListener("closed", operation.onClose);
    operation.contents?.removeListener("render-process-gone", operation.onClose);
    if (operation.deliver) operation.contents.removeListener("did-stop-loading", operation.deliver);
    if (this._pendingMeetingNoteNavigation === operation.payload)
      this._pendingMeetingNoteNavigation = null;
    operation.resolve(result);
  }

  _cancelMeetingNavigation(code) {
    const operation = this._meetingNavigationOperation;
    if (operation) this._settleMeetingNavigation(operation, { success: false, code });
  }

  consumePendingMeetingNoteNavigation(sender) {
    const payload = this._pendingMeetingNoteNavigation;
    if (payload?.navigationId) {
      const operation = this._meetingNavigationOperation;
      if (
        !operation ||
        operation.payload !== payload ||
        operation.panel !== this.controlPanelWindow ||
        operation.contents !== sender
      )
        return null;
      operation.consumed = true;
    }
    this._pendingMeetingNoteNavigation = null;
    return payload;
  }

  confirmMeetingNoteNavigation(sender, navigationId, status = "ready") {
    const operation = this._meetingNavigationOperation;
    if (
      !operation ||
      operation.payload.navigationId !== navigationId ||
      !operation.consumed ||
      operation.panel !== this.controlPanelWindow ||
      operation.contents !== sender
    ) {
      return { success: false, code: "STALE_NOTIFICATION" };
    }
    let result;
    if (status === "cancel") result = { success: false, code: "START_FAILED" };
    else if (status !== "ready") return { success: false, code: "INVALID_REQUEST" };
    else {
      try {
        const db = this.meetingDetectionEngine.databaseManager;
        const note = db.getNote(operation.payload.noteId);
        if (!describeMeetingNote(db, note)) result = { success: false, code: "NOTE_UNAVAILABLE" };
        else if (
          note.space_id !== operation.payload.spaceId ||
          note.folder_id !== operation.payload.folderId
        ) {
          result = {
            success: false,
            code: "LINKED_NOTE_CHANGED",
            context: meetingDestinationContext(db, operation.owner, this.meetingRecentDestinations),
          };
        } else result = { success: true, value: note };
      } catch {
        result = { success: false, code: "NOTE_UNAVAILABLE" };
      }
    }
    this._settleMeetingNavigation(operation, result);
    return result;
  }

  async queueNoteNavigation(payload, options) {
    this._pendingNoteNavigation = payload;
    await this.createControlPanelWindow(options);
    this.sendToControlPanel("note-navigation-pending");
  }

  consumePendingNoteNavigation() {
    const payload = this._pendingNoteNavigation;
    this._pendingNoteNavigation = null;
    return payload;
  }

  snapControlPanelToMeetingMode() {
    const win = this.controlPanelWindow;
    if (!win || win.isDestroyed()) return;
    this._preMeetingBounds = win.getBounds();
    const display = screen.getPrimaryDisplay();
    const workArea = display.workArea;
    const width = Math.round(workArea.width / 3);
    win.setBounds({
      x: workArea.x + workArea.width - width,
      y: workArea.y,
      width,
      height: workArea.height,
    });
    win.focus();
  }

  restoreControlPanelFromMeetingMode() {
    const win = this.controlPanelWindow;
    if (!win || win.isDestroyed()) return;
    if (this._preMeetingBounds) {
      win.setBounds(this._preMeetingBounds);
      this._preMeetingBounds = null;
    } else {
      const { width, height } = CONTROL_PANEL_CONFIG;
      win.setSize(width, height);
      win.center();
    }
  }

  refreshLocalizedUi() {
    MenuManager.setupMainMenu(() => this.openSettings());

    if (this.controlPanelWindow && !this.controlPanelWindow.isDestroyed()) {
      MenuManager.setupControlPanelMenu(this.controlPanelWindow, () => this.openSettings());
      this.controlPanelWindow.setTitle(i18nMain.t("window.controlPanelTitle"));
    }
  }

  // A named section waits here like a note navigation: a control panel created
  // by this call registers its show-settings listener only after the event.
  async openSettings(section) {
    if (section) this._pendingSettingsSection = section;
    await this.createControlPanelWindow();
    if (this.controlPanelWindow && !this.controlPanelWindow.isDestroyed()) {
      this.controlPanelWindow.webContents.send("show-settings");
    }
  }

  consumePendingSettingsSection() {
    const section = this._pendingSettingsSection;
    this._pendingSettingsSection = null;
    return section;
  }

  showLoadFailureDialog(windowName, errorCode, errorDescription, validatedURL) {
    if (this.loadErrorShown) {
      return;
    }
    this.loadErrorShown = true;
    const detailLines = [
      i18nMain.t("dialog.loadFailure.detail.window", { windowName }),
      i18nMain.t("dialog.loadFailure.detail.error", { errorCode, errorDescription }),
      validatedURL ? i18nMain.t("dialog.loadFailure.detail.url", { url: validatedURL }) : null,
      i18nMain.t("dialog.loadFailure.detail.hint"),
    ].filter(Boolean);
    dialog.showMessageBox({
      type: "error",
      title: i18nMain.t("dialog.loadFailure.title"),
      message: i18nMain.t("dialog.loadFailure.message"),
      detail: detailLines.join("\n"),
    });
  }
}

module.exports = WindowManager;
