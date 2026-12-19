// The copilot window: always on top, never takes focus away from the call when it opens, remembers its
// size and spot. Renderer = the app's own React bundle at ?copilot=true (see src/AppRouter.jsx).
//
// One frameless, transparent window with three modes, so a call keeps its screen:
//   orb   a small round button (draggable, remembers where it sits); pulses when something new is ready
//   peek  a small card next to the orb: the newest card; it goes back to the orb by itself
//   full  the whole panel (compact or expanded)
// The renderer draws what each mode looks like and asks for the mode it wants (`setMode`); this file
// only owns the bounds. Transparent corners need a compositing window manager; where there is none the
// window looks like a dark rectangle, which is why the panel and the orb both paint their own background.
const path = require("path");
const { resolveOverlayWindowType, linuxSession } = require("../../helpers/windowConfig");

// Compact fits over Google Meet's People panel (~360px) beside the call; expanded is opt-in.
const SIZES = { compact: { width: 440, height: 700 }, expanded: { width: 1180, height: 700 } };
const ORB = { width: 64, height: 64 };
const PEEK = { width: 380, height: 230 };
const MODES = new Set(["orb", "peek", "full"]);

const delay = (ms) => new Promise((r) => setTimeout(r, ms));
// A frame, or 50 ms when the page gets no frames (hidden or occluded).
const FRAME = "()=>new Promise(r=>{requestAnimationFrame(r);setTimeout(r,50)})";
const BLANK_JS = `(async()=>{const f=${FRAME};document.documentElement.classList.add("copilot-resizing");await f();await f()})()`;
const revealJs = (w, h) =>
  `(async()=>{const f=${FRAME},t=performance.now();while((innerWidth!==${w}||innerHeight!==${h})&&performance.now()-t<400)await f();await f();await f();document.documentElement.classList.remove("copilot-resizing")})()`;
const screenPoint = (p) =>
  p && Number.isFinite(Number(p.x)) && Number.isFinite(Number(p.y))
    ? { x: Math.round(Number(p.x)), y: Math.round(Number(p.y)) }
    : null;

function createCopilotWindow({
  BrowserWindow,
  screen,
  loadRenderer,
  setupAlwaysOnTop: platformAlwaysOnTop,
  getWindowState,
  saveWindowState,
  onVisibilityChange = () => {},
}) {
  let win = null;
  let mode = "full";
  let orbAt = null; // top-left of the orb; peek grows from its corner
  // Linux: plain always-on-top only (no screen-saver level, no sticky workspaces) so the WM treats it as a normal window.
  const setupAlwaysOnTop = (w) =>
    process.platform === "linux" ? undefined : platformAlwaysOnTop(w);
  // Dragging follows the renderer's own mousemove screen points: X11's implicit pointer grab keeps those coming
  // even when the cursor outruns the window, whereas screen.getCursorScreenPoint() goes stale under XWayland as
  // soon as the pointer is over a native Wayland window.
  let dragOffset = null; // non-null while dragging
  let resizeSeq = 0;
  let pendingShow = false;
  let explicitlyHidden = false;
  let lastReportedOpen = false;

  const notifyVisibility = (open) => {
    const next = !!open;
    if (next === lastReportedOpen) return;
    lastReportedOpen = next;
    onVisibilityChange(next);
  };

  // Electron needs a whole rectangle of integers; the saved orb spot is only { x, y }.
  const areaOf = (b) =>
    screen.getDisplayMatching({
      x: Math.round(Number(b.x)) || 0,
      y: Math.round(Number(b.y)) || 0,
      width: Math.max(1, Math.round(Number(b.width)) || 1),
      height: Math.max(1, Math.round(Number(b.height)) || 1),
    }).workArea;
  // A saved rectangle from an older build or a hand-edited state file: only whole, finite numbers are kept,
  // anything else falls back to the default spot and size (Electron throws on NaN bounds).
  const savedRect = (b) =>
    b &&
    Number.isFinite(b.x) &&
    Number.isFinite(b.y) &&
    Number.isFinite(b.width) &&
    Number.isFinite(b.height) &&
    b.width > 0 &&
    b.height > 0
      ? b
      : null;
  const clampToScreen = (b) => {
    if (!b || !Number.isFinite(b.x) || !Number.isFinite(b.y)) return b;
    const area = areaOf(b);
    const x = Math.min(Math.max(b.x, area.x), area.x + area.width - 120);
    const y = Math.min(Math.max(b.y, area.y), area.y + area.height - 80);
    return { ...b, x, y };
  };
  const fit = (b) => {
    const area = areaOf(b);
    const width = Math.min(b.width, area.width);
    const height = Math.min(b.height, area.height);
    return {
      width,
      height,
      x: Math.min(Math.max(b.x, area.x), area.x + area.width - width),
      y: Math.min(Math.max(b.y, area.y), area.y + area.height - height),
    };
  };
  const defaultOrbAt = () => {
    const d = screen.getPrimaryDisplay().workArea;
    return { x: d.x + d.width - ORB.width - 24, y: d.y + 96 };
  };

  function create({ focus, startMode }) {
    const state = getWindowState();
    const expanded = !!state.expanded;
    const saved = clampToScreen(savedRect(expanded ? state.expandedBounds : state.compact));
    const size = expanded ? SIZES.expanded : SIZES.compact;
    const display = screen.getPrimaryDisplay().workArea;
    const orb = clampToScreen(state.orb);
    orbAt = Number.isFinite(orb?.x) && Number.isFinite(orb?.y) ? orb : defaultOrbAt();
    mode = MODES.has(startMode) ? startMode : "full";
    const fullBounds = {
      width: saved?.width ?? size.width,
      height: saved?.height ?? size.height,
      // Default spot: right edge of the screen, out of the way of the call's own controls.
      x: saved?.x ?? display.x + display.width - size.width - 16,
      y: saved?.y ?? display.y + 48,
    };
    const first =
      mode === "orb" ? { ...ORB, ...orbAt } : mode === "peek" ? fit(peekBounds()) : fullBounds;
    win = new BrowserWindow({
      ...first,
      minWidth: mode === "full" ? 340 : 0,
      minHeight: mode === "full" ? 360 : 0,
      title: "Copilot",
      show: false,
      frame: false,
      transparent: true,
      hasShadow: false,
      backgroundColor: "#00000000",
      alwaysOnTop: true,
      // Linux: no window type and not sticky, so compiz/mutter manage it like the dashboard window.
      ...(process.platform === "linux"
        ? {}
        : {
            type: resolveOverlayWindowType({
              role: "copilot",
              platform: process.platform,
              linuxSession,
            }),
            visibleOnAllWorkspaces: process.platform !== "win32",
          }),
      fullScreenable: false,
      acceptFirstMouse: true,
      resizable: mode === "full",
      // Linux: listed in the dock and Alt+Tab like any other window, so it can be found again once covered.
      skipTaskbar: process.platform !== "linux",
      autoHideMenuBar: true,
      webPreferences: {
        preload: path.join(__dirname, "preload.js"),
        contextIsolation: true,
        nodeIntegration: false,
        sandbox: true,
        // Keep timers active when occluded or unfocused so live events and state transitions apply promptly.
        backgroundThrottling: false,
      },
    });
    const w = win;
    const enforceAlwaysOnTop = () => {
      // Re-asserting always-on-top/all-workspaces on every focus/blur spams the WM (compiz, mutter)
      // and fights an in-progress drag; only repair it when it actually drifted.
      if (
        !w.isDestroyed() &&
        w.isVisible() &&
        !explicitlyHidden &&
        !dragOffset &&
        w.isAlwaysOnTop?.() !== true
      ) {
        setupAlwaysOnTop(w);
      }
    };
    w.setMenuBarVisibility(false);
    setupAlwaysOnTop(w);
    w.once("ready-to-show", () => {
      if (explicitlyHidden || !pendingShow || w.isDestroyed()) return;
      focus ? w.show() : w.showInactive();
      setupAlwaysOnTop(w);
    });
    w.on("show", () => {
      pendingShow = false;
      explicitlyHidden = false;
      notifyVisibility(true);
      enforceAlwaysOnTop();
    });
    w.on("focus", enforceAlwaysOnTop);
    w.on("blur", enforceAlwaysOnTop);
    w.on("hide", () => {
      if (explicitlyHidden || !w.isVisible()) {
        pendingShow = false;
        notifyVisibility(false);
      }
    });
    const saveBounds = () => {
      if (w.isDestroyed() || w.isMinimized()) return;
      const b = w.getBounds();
      if (mode === "orb") {
        orbAt = { x: b.x, y: b.y };
        saveWindowState({ orb: orbAt });
      } else if (mode === "full") {
        saveWindowState(
          b.width > 800 ? { expanded: true, expandedBounds: b } : { expanded: false, compact: b }
        );
      }
    };
    let t = null;
    const later = () => (clearTimeout(t), (t = setTimeout(saveBounds, 400)));
    w.on("resize", later);
    w.on("move", later);
    w.on("closed", () => {
      dragOffset = null;
      clearTimeout(t);
      if (win === w) {
        win = null;
        pendingShow = false;
        notifyVisibility(false);
      }
    });
    loadRenderer(w, "copilot").catch(() => {});
    return w;
  }

  // The peek hangs from the orb's corner nearest the screen edge, so it never leaves the screen.
  function peekBounds() {
    const o = orbAt ?? defaultOrbAt();
    const area = areaOf({ ...o, ...ORB });
    const right = o.x + ORB.width / 2 > area.x + area.width / 2;
    const below = o.y + ORB.height / 2 < area.y + area.height / 2;
    return {
      ...PEEK,
      x: right ? o.x + ORB.width - PEEK.width : o.x,
      y: below ? o.y : o.y + ORB.height - PEEK.height,
    };
  }

  const alive = () => !!(win && !win.isDestroyed());

  function stopDrag() {
    if (!dragOffset) return;
    dragOffset = null;
    if (alive() && mode === "orb") {
      const b = win.getBounds();
      orbAt = { x: b.x, y: b.y };
      saveWindowState({ orb: orbAt });
    }
  }

  // `point` is the screen point (DIP) the drag starts from; the window keeps that offset to the cursor.
  function startDrag(point) {
    if (!alive()) return;
    const p = screenPoint(point) ?? screen.getCursorScreenPoint();
    const [wx, wy] = win.getPosition();
    dragOffset = { x: p.x - wx, y: p.y - wy };
  }

  function dragMove(point) {
    const p = screenPoint(point);
    if (!alive() || !dragOffset || !p) return;
    const b = win.getBounds();
    const rawX = p.x - dragOffset.x;
    const rawY = p.y - dragOffset.y;
    const area = areaOf({ x: rawX, y: rawY, width: b.width, height: b.height });
    const x = Math.min(Math.max(rawX, area.x), area.x + area.width - b.width);
    const y = Math.min(Math.max(rawY, area.y), area.y + area.height - b.height);
    win.setPosition(Math.round(x), Math.round(y));
  }

  // Resizing a transparent window paints a frame of the old texture inside the new bounds before the renderer
  // catches up (see WINDOW_SIZES in helpers/windowConfig.js). So: blank the page, resize, and show it again only
  // once the renderer has laid out at the new size. Each step has a time limit, so a busy or unloaded page can
  // never stay blank.
  async function resizeBlanked(bounds, afterResize = () => {}) {
    const seq = ++resizeSeq;
    const wc = win.webContents;
    const run = (code, ms) =>
      Promise.race([
        Promise.resolve()
          .then(() => wc.executeJavaScript(code, true))
          .catch((error) => console.warn("[copilot window] page script failed:", error?.message)),
        delay(ms),
      ]);
    if (win.isVisible()) await run(BLANK_JS, 120);
    if (!alive() || seq !== resizeSeq) return;
    win.setBounds(bounds);
    afterResize();
    const { width, height } = win.getContentBounds();
    void run(revealJs(width, height), 600);
  }

  function setMode(next) {
    if (!alive() || !MODES.has(next) || next === mode) return;
    stopDrag();
    const prev = mode;
    // Leaving the orb: remember where it was dropped.
    if (mode === "orb") orbAt = { x: win.getBounds().x, y: win.getBounds().y };
    mode = next;
    const state = getWindowState();
    let bounds;
    if (next === "orb") bounds = { ...ORB, ...(orbAt ?? defaultOrbAt()) };
    else if (next === "peek") bounds = fit(peekBounds());
    else {
      const target = state.expanded
        ? (state.expandedBounds ?? SIZES.expanded)
        : (state.compact ?? SIZES.compact);
      const b = win.getBounds();
      bounds = fit({ x: target.x ?? b.x, y: target.y ?? b.y, ...pickSize(target) });
    }
    // Size limits change before the resize except the full panel's minimum, which would grow the small window
    // straight away, before the page is blanked.
    win.setResizable(next === "full");
    if (prev === "full") win.setMinimumSize(0, 0);
    // A window closed mid-resize must not leave an unhandled rejection in the main process.
    return resizeBlanked(bounds, () => {
      if (!alive() || mode !== next) return;
      if (next === "full") win.setMinimumSize(340, 360);
      send("copilot:event", { type: "mode", mode: next });
    }).catch((error) => console.warn("[copilot window] resize failed:", error?.message));
  }
  const pickSize = (t) => ({ width: t.width, height: t.height });

  function send(channel, payload) {
    if (alive() && !win.webContents.isDestroyed()) win.webContents.send(channel, payload);
  }

  return {
    isOpen: () => alive() && (win.isVisible() || pendingShow),
    mode: () => mode,
    open({ focus = false, startMode } = {}) {
      explicitlyHidden = false;
      if (!alive()) {
        pendingShow = true;
        notifyVisibility(true);
        return create({ focus, startMode });
      }
      if (MODES.has(startMode) && mode !== startMode) setMode(startMode);
      const wasMinimized = win.isMinimized();
      if (wasMinimized) win.restore();
      if (!win.isVisible()) {
        pendingShow = true;
        notifyVisibility(true);
        focus ? win.show() : win.showInactive();
        setupAlwaysOnTop(win);
      } else if (focus) {
        win.focus();
        setupAlwaysOnTop(win);
      } else if (wasMinimized) {
        setupAlwaysOnTop(win);
      }
      return win;
    },
    // Build the window hidden ahead of time, so the first open is a show() instead of a cold renderer load.
    preload() {
      if (alive()) return;
      pendingShow = false;
      create({ focus: false });
    },
    // The hotkey: show it without stealing focus, or hide it ("presenting mode": events keep flowing, it is only hidden).
    toggle() {
      if (alive() && (win.isVisible() || pendingShow)) this.hide();
      else this.open({ focus: false });
    },
    hide() {
      explicitlyHidden = true;
      pendingShow = false;
      if (alive()) win.hide();
      notifyVisibility(false);
    },
    // Hidden, not destroyed: the next meeting shows it at once instead of loading the renderer again.
    close() {
      this.hide();
    },
    send,
    webContents: () => (alive() ? win.webContents : null),
    setMode,
    startDrag,
    dragMove,
    stopDrag,
    // Full mode only: switch between the compact panel and the three-pane one.
    expand(on) {
      if (!alive() || mode !== "full") return;
      const state = getWindowState();
      const target = on
        ? (savedRect(state.expandedBounds) ?? SIZES.expanded)
        : (savedRect(state.compact) ?? SIZES.compact);
      const b = win.getBounds();
      return resizeBlanked(
        fit({ x: target.x ?? b.x, y: target.y ?? b.y, width: target.width, height: target.height })
      );
    },
  };
}

module.exports = { createCopilotWindow, SIZES, ORB, PEEK };
