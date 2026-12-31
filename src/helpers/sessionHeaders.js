function meethuHostPatterns() {
  const configured = [process.env.VITE_AUTH_URL, process.env.VITE_MEETHU_API_URL]
    .filter(Boolean)
    .map((url) => `${url.replace(/\/+$/, "")}/*`);
  return [...configured, "http://localhost:3000/*", "http://127.0.0.1:3000/*"];
}

// Electron's file:// renderer sends Origin: null, which Better Auth's
// trustedOrigins check rejects. Spoof Origin to the request's own URL so calls
// to Meethu's auth and API hosts are treated as same-origin. Every session
// that talks to those hosts needs this — webRequest hooks are per-session, so
// an isolated partition gets none of the default session's.
function applyMeethuOriginHeader(targetSession) {
  targetSession.webRequest.onBeforeSendHeaders(
    { urls: meethuHostPatterns() },
    (details, callback) => {
      try {
        details.requestHeaders["Origin"] = new URL(details.url).origin;
      } catch {
        // malformed URL — leave Origin as-is
      }
      callback({ requestHeaders: details.requestHeaders });
    }
  );
}

module.exports = { applyMeethuOriginHeader };
