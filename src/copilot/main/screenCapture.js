// Takes the pictures for the engine's screen scout (main/screenScout.js decides when to look).
const fs = require("fs");
const path = require("path");
const {
  captureActiveDisplay,
  isWaylandSession,
  requestAccess: requestScreenAccess,
} = require("../../helpers/screenContextCapture");
const { createPortalScreenCast } = require("./portalScreenCast");
const { connectionFor } = require("../config/connections");

function createScreenCapture({ dir, electron, env, settings, logError }) {
  const { screen } = electron;
  // ---- screen: the engine's scout (main/screenScout.js) decides when to look; this only takes the pictures.
  // Wayland: Electron's capturer cannot see the screen from XWayland, so frames come from the desktop's ScreenCast
  // portal (asks once, then the saved grant reopens it silently: main/portalScreenCast.js). No fallback: when it is
  // declined or unavailable, the copilot goes without screen vision.
  const wayland = isWaylandSession();
  const screenCast = wayland
    ? createPortalScreenCast({
        loadDbus: () => require("@homebridge/dbus-native"),
        fs,
        spawn: require("child_process").spawn,
        tokenFile: path.join(dir, "copilot-screencast.json"),
        tmpDir: require("os").tmpdir(),
        onError: (what, error) => logError(`Screen share: ${what}`, error),
      })
    : null;
  // A 64x36 grey copy, so the scout can tell a changed screen from the same one without a model call.
  const thumbOf = (img) => {
    const bgra = img.resize({ width: 64, height: 36, quality: "good" }).toBitmap();
    const grey = new Uint8Array(bgra.length >> 2);
    for (let i = 0; i < grey.length; i++)
      grey[i] = (bgra[i * 4] * 29 + bgra[i * 4 + 1] * 150 + bgra[i * 4 + 2] * 77) >> 8;
    return grey;
  };
  let screenProblem = null; // why the last capture failed, for the card's honest "no screenshot" note
  const captureViaPortal = async () => {
    let file;
    try {
      file = await screenCast.frameFile();
      screenProblem = null;
    } catch (error) {
      screenProblem =
        error.code === "not_setup" || error.code === "denied"
          ? "screen sharing is not allowed yet"
          : "the capture failed";
      throw error;
    }
    try {
      const img = electron.nativeImage.createFromPath(file);
      if (img.isEmpty()) return null;
      const { width, height } = img.getSize();
      const scale = Math.min(1, 1568 / Math.max(width, height));
      const small =
        scale < 1 ? img.resize({ width: Math.round(width * scale), quality: "good" }) : img;
      return {
        dataUrl: `data:image/jpeg;base64,${small.toJPEG(70).toString("base64")}`,
        thumb: thumbOf(small),
        cursor: null,
      };
    } finally {
      fs.rm(file, { force: true }, () => {});
    }
  };
  let accessAsked = false;
  const captureScreen = async () => {
    if (wayland) return captureViaPortal();
    if (!accessAsked) {
      accessAsked = true;
      requestScreenAccess().catch((error) => logError("Screen access request failed", error));
    }
    const shot = await captureActiveDisplay();
    if (!shot) return null;
    const p = screen.getCursorScreenPoint?.();
    const b = p ? screen.getDisplayNearestPoint(p)?.bounds : null;
    const cursor =
      b && b.width && b.height
        ? {
            fx: Math.min(1, Math.max(0, (p.x - b.x) / b.width)),
            fy: Math.min(1, Math.max(0, (p.y - b.y) / b.height)),
          }
        : null;
    const img = electron.nativeImage.createFromBuffer(Buffer.from(shot.data, "base64"));
    return {
      dataUrl: `data:${shot.mediaType};base64,${shot.data}`,
      thumb: img.isEmpty() ? null : thumbOf(img),
      cursor,
    };
  };
  const screenApi = {
    enabled: () => {
      const st = settings.engine();
      return (
        st.screenWatch !== false &&
        !!connectionFor(st, "decide") && // the decider also judges each shot
        env.COPILOT_SCREEN !== "0" &&
        !screenCast?.declined()
      );
    },
    capture: captureScreen,
    problem: () => screenProblem,
  };

  return { screenApi, screenCast };
}

module.exports = { createScreenCapture };
