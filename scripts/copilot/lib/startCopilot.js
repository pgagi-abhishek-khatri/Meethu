// The copilot service wired like the app (src/copilot/main/index.js), on a throwaway profile, for scripts that run
// inside Electron (desktop-e2e.js, meeting-sim.js). Returns the service, `invoke(name, ...args)` to call its IPC
// handlers as the window does, and the `ipcMain.on` listeners.
const path = require("path");

const root = path.join(__dirname, "..", "..", "..");

function ffmpegPath() {
  try {
    return require("ffmpeg-static");
  } catch {
    return "ffmpeg";
  }
}

function startCopilot({ electron, dir, logDir, ui, env = process.env, engineOptions = {}, settings = {} }) {
  const { app, BrowserWindow, screen, ipcMain, dialog, safeStorage } = electron;
  const { createCopilot } = require(path.join(root, "src/copilot/main/service"));
  // The built renderer, as a packaged app loads it.
  const loadRenderer = (win, flag) =>
    win.loadFile(path.join(root, "src", "dist", "index.html"), { query: { [flag]: "true" } });
  const handlers = new Map();
  const listeners = new Map();
  const ipc = {
    handle: (name, fn) => {
      handlers.set(name, fn);
      ipcMain.handle(name, fn);
    },
    on: (name, fn) => {
      listeners.set(name, fn);
      ipcMain.on(name, fn);
    },
  };
  const copilot = createCopilot({
    dir,
    logDir,
    env,
    electron: { app, BrowserWindow, screen, ipcMain: ipc, dialog, safeStorage },
    loadRenderer: ui ? loadRenderer : () => Promise.resolve(),
    setupAlwaysOnTop: (w) => w.setAlwaysOnTop?.(true, "floating"),
    ffmpegPath: ffmpegPath(),
    engineOptions,
  });
  copilot.settings.update({ autoOpen: !!ui, ...settings });
  const invoke = (name, ...a) => handlers.get(`copilot:${name}`)({}, ...a);
  return { copilot, invoke, listeners };
}

module.exports = { startCopilot, ffmpegPath, root };
