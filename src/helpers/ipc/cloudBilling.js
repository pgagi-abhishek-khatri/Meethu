const { ipcMain } = require("electron");
const debugLogger = require("../debugLogger");

// Called with the IPCHandlers instance as `this`.
module.exports = function registerCloudBilling({
  getApiUrl,
  getAuthHeader,
  proxyFetch,
  handleCloudApiRequest,
  handleNoteRecordingConfigRequest,
}) {
  ipcMain.handle("cloud-usage", async (event) => {
    try {
      const apiUrl = getApiUrl();
      if (!apiUrl) throw new Error("Meethu API URL not configured");

      const authHeader = await getAuthHeader(event);
      if (!Object.keys(authHeader).length) throw new Error("Not authenticated");

      // Never serve entitlement from Chromium's HTTP cache: a cached
      // response can outlive the account that produced it.
      const response = await proxyFetch(`${apiUrl}/api/usage`, {
        headers: authHeader,
        cache: "no-store",
      });

      if (!response.ok) {
        if (response.status === 401) {
          return { success: false, error: "Session expired", code: "AUTH_EXPIRED" };
        }
        if (response.status === 503) {
          return { success: false, error: "Request timed out", code: "SERVER_ERROR" };
        }
        const errorData = await response.json().catch(() => ({}));
        const message = errorData.error || `API error: ${response.status}`;
        debugLogger.error(`Cloud usage fetch error: ${message}`);
        return { success: false, error: message, code: errorData.code };
      }

      const data = await response.json();
      return { success: true, ...data };
    } catch (error) {
      if (error.message !== "Meethu API URL not configured") {
        debugLogger.error("Cloud usage fetch error:", error);
      }
      return { success: false, error: error.message };
    }
  });

  const fetchStripeUrl = async (event, endpoint, errorPrefix, body) => {
    try {
      const apiUrl = getApiUrl();
      if (!apiUrl) throw new Error("Meethu API URL not configured");

      const authHeader = await getAuthHeader(event);
      if (!Object.keys(authHeader).length) throw new Error("Not authenticated");

      const headers = { ...authHeader };
      const fetchOpts = { method: "POST", headers };
      if (body) {
        headers["Content-Type"] = "application/json";
        fetchOpts.body = JSON.stringify(body);
      }

      const response = await proxyFetch(`${apiUrl}${endpoint}`, fetchOpts);

      if (!response.ok) {
        if (response.status === 401) {
          return { success: false, error: "Session expired", code: "AUTH_EXPIRED" };
        }
        if (response.status === 503) {
          return { success: false, error: "Request timed out", code: "SERVER_ERROR" };
        }
        const errorData = await response.json().catch(() => ({}));
        const message = errorData.error || `API error: ${response.status}`;
        debugLogger.error(`${errorPrefix}: ${message}`);
        return { success: false, error: message, code: errorData.code };
      }

      const data = await response.json();
      return { success: true, url: data.url };
    } catch (error) {
      debugLogger.error(`${errorPrefix}: ${error.message}`);
      return { success: false, error: error.message };
    }
  };

  ipcMain.handle("cloud-checkout", (event, opts) =>
    fetchStripeUrl(event, "/api/stripe/checkout", "Cloud checkout error", opts || undefined)
  );

  ipcMain.handle("cloud-billing-portal", (event) =>
    fetchStripeUrl(event, "/api/stripe/portal", "Cloud billing portal error")
  );

  ipcMain.handle("cloud-switch-plan", async (event, opts) => {
    try {
      const apiUrl = getApiUrl();
      if (!apiUrl) throw new Error("Meethu API URL not configured");

      const authHeader = await getAuthHeader(event);
      if (!Object.keys(authHeader).length) throw new Error("Not authenticated");

      const response = await proxyFetch(`${apiUrl}/api/stripe/switch-plan`, {
        method: "POST",
        headers: { ...authHeader, "Content-Type": "application/json" },
        body: JSON.stringify(opts),
      });

      if (response.status === 401) {
        return { success: false, error: "Session expired", code: "AUTH_EXPIRED" };
      }
      if (response.status === 503) {
        return { success: false, error: "Request timed out", code: "SERVER_ERROR" };
      }

      const data = await response.json();
      if (!response.ok) {
        return { success: false, error: data.error || "Failed to switch plan" };
      }
      return data;
    } catch (error) {
      debugLogger.error(`Cloud switch plan error: ${error.message}`);
      return { success: false, error: error.message };
    }
  });

  ipcMain.handle("cloud-preview-switch", async (event, opts) => {
    try {
      const apiUrl = getApiUrl();
      if (!apiUrl) throw new Error("Meethu API URL not configured");

      const authHeader = await getAuthHeader(event);
      if (!Object.keys(authHeader).length) throw new Error("Not authenticated");

      const response = await proxyFetch(`${apiUrl}/api/stripe/preview-switch`, {
        method: "POST",
        headers: { ...authHeader, "Content-Type": "application/json" },
        body: JSON.stringify(opts),
      });

      if (response.status === 401) {
        return { success: false, error: "Session expired", code: "AUTH_EXPIRED" };
      }
      if (response.status === 503) {
        return { success: false, error: "Request timed out", code: "SERVER_ERROR" };
      }

      const data = await response.json();
      if (!response.ok) {
        return { success: false, error: data.error || "Failed to preview plan change" };
      }
      return { success: true, ...data };
    } catch (error) {
      debugLogger.error(`Cloud preview switch error: ${error.message}`);
      return { success: false, error: error.message };
    }
  });

  ipcMain.handle("cloud-api-request", (_event, opts) => handleCloudApiRequest(opts));

  ipcMain.handle("get-note-recording-config", handleNoteRecordingConfigRequest);
};
