const { fileURLToPath } = require("node:url");
const path = require("node:path");
const { isExternalOpenUrl } = require("./navigationGuard");

// What the app's own pages use. Everything else a page could ask for (location, USB, notifications…) is refused.
const PERMISSIONS = new Set([
  "media",
  "display-capture",
  "speaker-selection",
  "clipboard-sanitized-write",
  "fullscreen",
]);

// The app's page: the built index.html, or the dev server while developing.
function createIsAppPage({
  devServerUrl = null,
  distDir = path.join(__dirname, "..", "dist"),
} = {}) {
  const root = path.resolve(distDir) + path.sep;
  // Decoded paths, not URL text: Chromium and Node do not escape ~ [ ] alike.
  const insideDist = (url) => {
    try {
      // Throws for other schemes and for an encoded slash; `..` is already collapsed by the URL parser.
      return path.resolve(fileURLToPath(url)).startsWith(root);
    } catch {
      return false;
    }
  };
  return (url) => {
    if (typeof url !== "string") return false;
    if (insideDist(url)) return true;
    if (!devServerUrl) return false;
    try {
      return new URL(url).origin === new URL(devServerUrl).origin;
    } catch {
      return false;
    }
  };
}

// Defaults for every window, also one added later that forgets its own. windowManager's stricter handlers replace these.
function guardWebContents({ app, session, openExternal, isAppPage }) {
  app.on("web-contents-created", (_event, contents) => {
    contents.on("will-attach-webview", (event) => event.preventDefault());
    contents.on("will-navigate", (event, url) => {
      if (isAppPage(url) || url.startsWith("devtools://")) return;
      event.preventDefault();
    });
    contents.setWindowOpenHandler(({ url }) => {
      if (isExternalOpenUrl(url)) void openExternal(url);
      return { action: "deny" };
    });
  });
  const allowed = (permission, url) => PERMISSIONS.has(permission) && isAppPage(url);
  session.setPermissionRequestHandler((contents, permission, callback, details) =>
    callback(allowed(permission, details?.requestingUrl || contents?.getURL()))
  );
  session.setPermissionCheckHandler((contents, permission) =>
    // Chromium names a file page's origin "file:///", so the window's own address is what is judged.
    allowed(permission, contents?.getURL())
  );
}

// Every internal call must come from the app's own page, in a window's main frame.
function guardIpc({ ipcMain, isAppPage, logger }) {
  const trusted = (event, channel) => {
    // A page that is just closing has no frame any more; its window still has its address.
    const frame = event?.senderFrame;
    if (!frame?.parent && isAppPage(frame?.url ?? event?.sender?.getURL?.())) return true;
    logger?.warn("Internal call refused", { channel }, "ipc");
    return false;
  };
  const { handle, on } = ipcMain;
  ipcMain.handle = (channel, fn) =>
    handle.call(ipcMain, channel, (event, ...args) => {
      if (!trusted(event, channel)) throw new Error("Not allowed");
      return fn(event, ...args);
    });
  ipcMain.on = (channel, fn) => {
    const guarded = (event, ...args) => {
      if (trusted(event, channel)) fn(event, ...args);
    };
    guarded.listener = fn; // lets removeListener(channel, fn) find it
    on.call(ipcMain, channel, guarded);
    return ipcMain;
  };
}

module.exports = { createIsAppPage, guardWebContents, guardIpc };
