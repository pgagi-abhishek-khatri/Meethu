const { clipboard } = require("electron");
const { spawnSync } = require("child_process");
const { getLinuxSessionInfo } = require("./linuxSession");

const WL_COPY_TIMEOUT_MS = 200;
// Linux refuses a single argument of 128 KiB or more (MAX_ARG_STRLEN); longer text goes by stdin.
const MAX_ARG_BYTES = 128 * 1024;

function spawnWlCopy(text) {
  if (Buffer.byteLength(text) < MAX_ARG_BYTES) {
    return spawnSync("wl-copy", ["--", text], { timeout: WL_COPY_TIMEOUT_MS });
  }
  return spawnSync("wl-copy", ["--type", "text/plain"], {
    input: text,
    timeout: WL_COPY_TIMEOUT_MS,
  });
}

class ClipboardManager {
  async readClipboard() {
    return clipboard.readText();
  }

  // On Wayland, Electron's write reaches only XWayland apps, so wl-copy goes first and the
  // renderer's own write is the fallback when it is missing or fails.
  // `xwaylandOnly`: where wl-copy is required (#2621), a write it didn't make reaches native
  // Wayland apps only while a Meethu window has focus.
  async writeClipboard(text, webContents = null) {
    const session = process.platform === "linux" ? getLinuxSessionInfo() : null;
    if (!session?.isWayland) {
      clipboard.writeText(text);
      return { success: true };
    }
    const wrote = spawnWlCopy(text).status === 0;
    if (!wrote && webContents && !webContents.isDestroyed()) {
      webContents
        .executeJavaScript(`navigator.clipboard.writeText(${JSON.stringify(text)})`)
        .catch(() => {});
    }
    clipboard.writeText(text);
    return { success: true, xwaylandOnly: !wrote && session.requiresWlCopy };
  }
}

module.exports = ClipboardManager;
