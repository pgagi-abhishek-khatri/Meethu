const { ipcMain } = require("electron");
const debugLogger = require("../debugLogger");
const { getCalendarAvailability } = require("../calendarAvailabilityService");

// Called with the IPCHandlers instance as `this`.
module.exports = function registerCalendar() {
  // Provider-neutral availability over the shared calendar cache.
  ipcMain.handle("calendar-get-availability", async (_event, request) => {
    try {
      return {
        success: true,
        availability: getCalendarAvailability({
          request,
          databaseManager: this.databaseManager,
          calendarProviders: [
            { provider: "google", manager: this.googleCalendarManager },
            { provider: "microsoft", manager: this.microsoftCalendarManager },
            { provider: "apple", manager: this.appleCalendarManager },
          ],
        }),
      };
    } catch (error) {
      debugLogger.warn(
        "Calendar availability request failed",
        { error: error instanceof Error ? error.message : String(error) },
        "calendar"
      );
      return {
        success: false,
        error: error instanceof Error ? error.message : "Failed to check calendar availability",
      };
    }
  });

  // Company sign-in (meethuAccount.js)
  const meethuAccount = require("../meethuAccount");
  ipcMain.handle("meethu-account-status", () => meethuAccount.status());
  ipcMain.handle("meethu-account-sign-out", () => meethuAccount.signOut());
  ipcMain.handle("meethu-account-sign-in", async () => {
    try {
      return await meethuAccount.signIn(async (email, tokens) => {
        // A calendar that will not sync must not fail the sign-in.
        try {
          this.googleCalendarManager.oauth.saveTokens(email, tokens);
          await this.googleCalendarManager.connect(email);
          return true;
        } catch (error) {
          debugLogger.error("Calendar connect failed", { error: error.message }, "calendar");
        }
      });
    } catch (error) {
      debugLogger.error("Company sign-in failed", { error: error.message }, "account");
      return { error: error.message };
    }
  });

  // Google Calendar
  ipcMain.handle("gcal-start-oauth", async () => {
    try {
      return await this.googleCalendarManager.startOAuth();
    } catch (error) {
      debugLogger.error("Google Calendar OAuth failed", { error: error.message }, "calendar");
      return { success: false, error: error.message };
    }
  });

  ipcMain.handle("gcal-disconnect", async (_event, email) => {
    try {
      this.googleCalendarManager.disconnect(email);
      return { success: true };
    } catch (error) {
      debugLogger.error("Google Calendar disconnect failed", { error: error.message }, "calendar");
      return { success: false, error: error.message };
    }
  });

  ipcMain.handle("gcal-set-primary-only", async (_event, value) => {
    try {
      await this.googleCalendarManager.setPrimaryOnly(value);
      return { success: true };
    } catch (error) {
      return { success: false, error: error.message };
    }
  });

  ipcMain.handle("gcal-get-upcoming-events", async (_event, windowMinutes) => {
    try {
      return {
        success: true,
        events: await this.googleCalendarManager.getUpcomingEvents(windowMinutes),
      };
    } catch (error) {
      return { success: false, events: [] };
    }
  });

  ipcMain.handle("gcal-get-event", async (_event, eventId) => {
    try {
      const event = this.databaseManager.getCalendarEventById(eventId);
      return { success: true, event };
    } catch (error) {
      return { success: false, event: null };
    }
  });

  // Microsoft Calendar
  ipcMain.handle("mcal-start-oauth", async () => {
    try {
      return await this.microsoftCalendarManager.startOAuth();
    } catch (error) {
      debugLogger.error("Microsoft Calendar OAuth failed", { error: error.message }, "calendar");
      return { success: false, error: error.message };
    }
  });

  ipcMain.handle("mcal-disconnect", async (_event, email) => {
    try {
      this.microsoftCalendarManager.disconnect(email);
      return { success: true };
    } catch (error) {
      debugLogger.error(
        "Microsoft Calendar disconnect failed",
        { error: error.message },
        "calendar"
      );
      return { success: false, error: error.message };
    }
  });

  ipcMain.handle("mcal-get-connection-status", async () => {
    try {
      return this.microsoftCalendarManager.getConnectionStatus();
    } catch (error) {
      debugLogger.error(
        "Microsoft Calendar connection status failed",
        { error: error.message },
        "calendar"
      );
      return { connected: false, accounts: [] };
    }
  });

  ipcMain.handle("mcal-set-primary-only", async (_event, value) => {
    try {
      await this.microsoftCalendarManager.setPrimaryOnly(value);
      return { success: true };
    } catch (error) {
      return { success: false, error: error.message };
    }
  });

  // Apple Calendar (macOS EventKit)
  ipcMain.handle("acal-connect", async () => {
    try {
      return await this.appleCalendarManager.connect();
    } catch (error) {
      debugLogger.error("Apple Calendar connect failed", { error: error.message }, "acal");
      return { success: false, error: error.message };
    }
  });

  ipcMain.handle("acal-disconnect", async () => {
    try {
      return this.appleCalendarManager.disconnect();
    } catch (error) {
      debugLogger.error("Apple Calendar disconnect failed", { error: error.message }, "acal");
      return { success: false, error: error.message };
    }
  });

  ipcMain.handle("acal-get-connection-status", async () => {
    try {
      return this.appleCalendarManager.getConnectionStatus();
    } catch (error) {
      debugLogger.error(
        "Apple Calendar connection status failed",
        { error: error.message },
        "acal"
      );
      return { connected: false, sourceNames: [] };
    }
  });
};
