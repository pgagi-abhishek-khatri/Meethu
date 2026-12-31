const { ipcMain } = require("electron");
const crypto = require("crypto");
const liveSpeakerIdentifier = require("../liveSpeakerIdentifier");
const { deriveDetectorPreferences } = require("../meetingDetectionPreferencePolicy");
const {
  DEFAULT_EXPECTED_SPEAKER_COUNT,
  MAX_SPEAKER_COUNT,
} = require("../../constants/speakerDetection.json");

// Called with the IPCHandlers instance as `this`.
module.exports = function registerNotifications() {
  ipcMain.handle("search-contacts", async (_event, query) => {
    try {
      const contacts = this.databaseManager.searchContacts(query);
      return { success: true, contacts };
    } catch (error) {
      return { success: false, contacts: [] };
    }
  });

  ipcMain.handle("get-md5-hash", (_event, text) => {
    return crypto.createHash("md5").update(text.toLowerCase().trim()).digest("hex");
  });

  const NOTIFICATION_PREF_KEYS = new Set([
    "notificationsEnabled",
    "notifyMeetingDetection",
    "notifyCalendarReminders",
    "autoStartOnDetection",
  ]);

  ipcMain.handle("sync-notification-preferences", async (_event, prefs) => {
    try {
      if (!prefs || typeof prefs !== "object") {
        return { success: false, error: "Invalid preferences" };
      }
      for (const [key, value] of Object.entries(prefs)) {
        if (NOTIFICATION_PREF_KEYS.has(key)) {
          this.windowManager.notificationPrefs[key] = !!value;
        }
      }
      if (typeof prefs.meetingProcessDetection === "boolean") {
        this.meetingProcessDetection = prefs.meetingProcessDetection;
      }
      if (typeof prefs.autoStartOnDetection === "boolean") {
        this.autoStartOnDetection = prefs.autoStartOnDetection;
      }
      const { notificationsEnabled, notifyMeetingDetection } = this.windowManager.notificationPrefs;
      this.meetingDetectionEngine?.setPreferences(
        deriveDetectorPreferences({
          notificationsEnabled,
          notifyMeetingDetection,
          meetingProcessDetection: this.meetingProcessDetection,
          autoStartOnDetection: this.autoStartOnDetection,
        })
      );
      return { success: true };
    } catch (error) {
      return { success: false, error: error.message };
    }
  });

  ipcMain.handle("meeting-set-speaker-diarization-enabled", async (_event, payload) => {
    try {
      this.speakerDiarizationEnabled = payload?.enabled !== false;
      return { success: true };
    } catch (error) {
      return { success: false, error: error.message };
    }
  });

  ipcMain.handle("whisper-vad-set-config", async (_event, payload) => {
    try {
      const config = this._setWhisperVadSettings(payload || {});
      return { success: true, config };
    } catch (error) {
      return { success: false, error: error.message };
    }
  });

  ipcMain.handle("meeting-set-session-speaker-config", async (_event, payload) => {
    try {
      const enabled = payload?.enabled !== false;
      const expectedCount = Math.max(
        1,
        Math.min(
          MAX_SPEAKER_COUNT,
          Number(payload?.expectedCount) || DEFAULT_EXPECTED_SPEAKER_COUNT
        )
      );
      // Only a stepper-set count is explicit; the diarization toggle reuses this
      // channel and must not freeze the count against roster-driven refreshes.
      this.activeMeetingSpeakerConfig = {
        enabled,
        expectedCount,
        explicit: payload?.countIsExplicit === true,
      };
      liveSpeakerIdentifier.setEnabled(enabled);
      // Live identification only labels other speakers (the mic track is "you"),
      // so cap at expectedCount - 1 to match resolveSessionMaxSpeakers().
      liveSpeakerIdentifier.setMaxSpeakers(Math.max(1, expectedCount - 1));
      return { success: true };
    } catch (error) {
      return { success: false, error: error.message };
    }
  });

  ipcMain.handle("get-meeting-notification-destination", (event) =>
    this.getMeetingNotificationDestination(
      this.windowManager.captureMeetingNotificationOwner(event.sender)
    )
  );
  ipcMain.handle("select-meeting-notification-folder", (event, ref) =>
    this.selectMeetingNotificationFolder(
      this.windowManager.captureMeetingNotificationOwner(event.sender),
      ref
    )
  );
  ipcMain.handle("create-meeting-notification-folder", (event, request) =>
    this.createMeetingNotificationFolder(
      this.windowManager.captureMeetingNotificationOwner(event.sender),
      request
    )
  );

  ipcMain.handle("set-meeting-notification-surface", (event, state) => {
    const owner = this.windowManager.captureMeetingNotificationOwner(event.sender);
    return this.windowManager.setMeetingNotificationSurface(owner, state);
  });

  ipcMain.handle("meeting-notification-respond", (event, detectionId, action, options) => {
    const owner = this.windowManager.captureMeetingNotificationOwner(event.sender);
    if (!owner || owner.prompt.detectionId !== detectionId)
      return { success: false, code: "STALE_NOTIFICATION" };
    return this.meetingDetectionEngine.handleNotificationResponse(
      detectionId,
      action,
      options,
      owner
    );
  });
  ipcMain.handle("confirm-meeting-note-navigation", (event, navigationId, status) =>
    this.windowManager.confirmMeetingNoteNavigation(event.sender, navigationId, status)
  );

  ipcMain.handle("join-calendar-meeting", async (_event, eventId) => {
    try {
      // Sent from the open panel, which may have just opened the meeting
      // link: leave the meeting in front rather than pulling the panel back.
      await this.meetingDetectionEngine.joinCalendarMeeting(eventId, "calendar-join", {
        activate: false,
      });
      return { success: true };
    } catch (error) {
      return { success: false, error: error.message };
    }
  });

  ipcMain.handle("start-manual-meeting", () => this.windowManager.startManualMeeting());

  ipcMain.handle("get-meeting-notification-data", async (event) => {
    if (this.windowManager?.notificationWindow?.webContents !== event.sender) return null;
    return this.windowManager?._pendingNotificationData ?? null;
  });

  ipcMain.handle("get-pending-meeting-note-navigation", async (event) => {
    return this.windowManager?.consumePendingMeetingNoteNavigation(event.sender) ?? null;
  });

  ipcMain.handle("get-pending-note-navigation", async () => {
    return this.windowManager?.consumePendingNoteNavigation() ?? null;
  });

  ipcMain.handle("get-pending-settings-section", async () => {
    return this.windowManager?.consumePendingSettingsSection() ?? null;
  });

  ipcMain.handle("meeting-notification-ready", async (event) => {
    this.windowManager?.showNotificationWindow(event.sender);
  });
};
