const test = require("node:test");
const assert = require("node:assert/strict");
const { createCopilotWindow, SIZES } = require("../../src/copilot/main/window");
const {
  WindowPositionUtil,
  resolveOverlayWindowType,
  linuxSession,
} = require("../../src/helpers/windowConfig");

const AREA = { x: 0, y: 0, width: 1920, height: 1080 };

function fakeElectron({ visibleOnCreate = true } = {}) {
  const created = [];
  class BrowserWindow {
    constructor(opts) {
      for (const k of ["x", "y", "width", "height"])
        if (opts[k] != null && !Number.isFinite(opts[k]))
          throw new TypeError(`bad ${k}: ${opts[k]}`);
      this.opts = opts;
      this.bounds = { x: opts.x, y: opts.y, width: opts.width, height: opts.height };
      this.visible = visibleOnCreate;
      this.minimized = false;
      this.restoreCalls = 0;
      this.focusCalls = 0;
      this.destroyed = false;
      this.handlers = new Map();
      this.scripts = [];
      this.webContents = {
        isDestroyed: () => false,
        send() {},
        on() {},
        once() {},
        executeJavaScript: (code) => (this.scripts.push(code), Promise.resolve()),
      };
      created.push(this);
    }
    setMenuBarVisibility() {}
    setResizable() {}
    setMinimumSize() {}
    emit(event, ...args) {
      for (const fn of this.handlers.get(event) ?? []) fn(...args);
    }
    once(event, fn) {
      const wrap = (...args) => {
        this.handlers.set(
          event,
          (this.handlers.get(event) ?? []).filter((h) => h !== wrap)
        );
        fn(...args);
      };
      this.on(event, wrap);
    }
    on(event, fn) {
      const list = this.handlers.get(event) ?? [];
      list.push(fn);
      this.handlers.set(event, list);
    }
    show() {
      this.visible = true;
      this.emit("show");
    }
    showInactive() {
      this.visible = true;
      this.emit("show");
    }
    hide() {
      this.visible = false;
      this.emit("hide");
    }
    close() {
      this.visible = false;
      this.destroyed = true;
      this.emit("closed");
    }
    focus() {
      this.focusCalls += 1;
    }
    restore() {
      this.minimized = false;
      this.restoreCalls += 1;
    }
    isDestroyed() {
      return this.destroyed;
    }
    isVisible() {
      return this.visible;
    }
    isMinimized() {
      return this.minimized;
    }
    getBounds() {
      return this.bounds;
    }
    getContentBounds() {
      return this.bounds;
    }
    getPosition() {
      return [this.bounds.x, this.bounds.y];
    }
    setPosition(x, y) {
      this.bounds = { ...this.bounds, x, y };
    }
    setBounds(b) {
      for (const k of ["x", "y", "width", "height"])
        if (!Number.isFinite(b[k])) throw new TypeError(`bad ${k}: ${b[k]}`);
      this.bounds = b;
    }
    loadURL() {}
  }
  const screen = {
    getDisplayMatching: () => ({ workArea: AREA }),
    getPrimaryDisplay: () => ({ workArea: AREA }),
  };
  return { BrowserWindow, screen, created };
}

const open = (state) => {
  const e = fakeElectron();
  let saved = state;
  const w = createCopilotWindow({
    BrowserWindow: e.BrowserWindow,
    screen: e.screen,
    loadRenderer: () => Promise.resolve(),
    setupAlwaysOnTop: () => {},
    getWindowState: () => saved,
    saveWindowState: (p) => (saved = { ...saved, ...p }),
  });
  w.open({ startMode: "full" });
  return { w, win: e.created[0] };
};

test("window: saved bounds with bad numbers fall back to the default size and spot", () => {
  for (const compact of [
    { x: Number.NaN, y: 10, width: 400, height: 600 },
    { x: "100", y: 10, width: 400, height: 600 },
    { x: 10, y: 10, width: 0, height: 600 },
    { x: 10, y: 10 },
  ]) {
    const { win } = open({ expanded: false, compact, orb: { x: Number.NaN, y: 1 } });
    assert.equal(win.opts.width, SIZES.compact.width, JSON.stringify(compact));
    assert.ok(Number.isFinite(win.opts.x) && Number.isFinite(win.opts.y));
  }
});

test("window: good saved bounds are kept, and expand ignores a broken saved rectangle", async () => {
  const { w, win } = open({
    expanded: false,
    compact: { x: 100, y: 50, width: 420, height: 650 },
    expandedBounds: { x: Number.NaN, y: 0, width: 1200, height: 700 },
  });
  assert.deepEqual([win.opts.x, win.opts.y, win.opts.width, win.opts.height], [100, 50, 420, 650]);
  await w.expand(true);
  assert.equal(win.bounds.width, SIZES.expanded.width);
});

test("window: a mode change blanks the page before resizing and reveals it after", async () => {
  const { w, win } = open({ expanded: false });
  await w.setMode("orb");
  assert.deepEqual([win.bounds.width, win.bounds.height], [64, 64]);
  assert.equal(win.scripts.length, 2);
  assert.match(win.scripts[0], /classList\.add\("copilot-resizing"\)/);
  assert.match(win.scripts[1], /innerWidth!==64/);
  assert.match(win.scripts[1], /classList\.remove\("copilot-resizing"\)/);
});

test("window: dragging follows the renderer's screen points and keeps the grab offset", () => {
  const { w, win } = open({ expanded: false, compact: { x: 100, y: 50, width: 420, height: 650 } });
  w.startDrag({ x: 110, y: 60 });
  w.dragMove({ x: 310, y: 160 });
  assert.deepEqual([win.bounds.x, win.bounds.y], [300, 150]);
  w.dragMove({ x: 5000, y: 5000 }); // clamped to the work area
  assert.deepEqual([win.bounds.x, win.bounds.y], [1500, 430]);
  w.stopDrag();
  w.dragMove({ x: 0, y: 0 }); // no drag in progress: ignored
  assert.deepEqual([win.bounds.x, win.bounds.y], [1500, 430]);
});

test("window: isOpen stays true before ready-to-show and notifies on open, hide, and closed", () => {
  const e = fakeElectron({ visibleOnCreate: false });
  const events = [];
  const w = createCopilotWindow({
    BrowserWindow: e.BrowserWindow,
    screen: e.screen,
    loadRenderer: () => Promise.resolve(),
    setupAlwaysOnTop: () => {},
    getWindowState: () => ({ expanded: false }),
    saveWindowState: () => {},
    onVisibilityChange: (open) => events.push(open),
  });

  const win = w.open({ focus: true, startMode: "full" });
  assert.equal(win.isVisible(), false);
  assert.equal(w.isOpen(), true);
  assert.deepEqual(events, [true]);

  win.emit("ready-to-show");
  assert.equal(win.isVisible(), true);
  assert.equal(w.isOpen(), true);

  w.hide();
  assert.equal(w.isOpen(), false);
  assert.deepEqual(events, [true, false]);

  w.open({ focus: true, startMode: "full" });
  assert.equal(w.isOpen(), true);
  assert.deepEqual(events, [true, false, true]);

  win.close();
  assert.equal(w.isOpen(), false);
  assert.deepEqual(events, [true, false, true, false]);
});

test("window: open with startMode=full restores from orb mode after hide", () => {
  const e = fakeElectron({ visibleOnCreate: false });
  const w = createCopilotWindow({
    BrowserWindow: e.BrowserWindow,
    screen: e.screen,
    loadRenderer: () => Promise.resolve(),
    setupAlwaysOnTop: () => {},
    getWindowState: () => ({ expanded: false }),
    saveWindowState: () => {},
  });

  const win = w.open({ focus: true, startMode: "orb" });
  win.emit("ready-to-show");
  assert.equal(w.mode(), "orb");

  w.hide();
  w.open({ focus: true, startMode: "full" });
  assert.equal(w.mode(), "full");
  assert.equal(win.bounds.width, SIZES.compact.width);
  win.close();
});

test(
  "window: BrowserWindow uses floating overlay options and disables background throttling",
  { skip: process.platform === "linux" },
  () => {
    const { w, win } = open({ expanded: false });
    assert.equal(win.opts.alwaysOnTop, true);
    assert.equal(
      win.opts.type,
      resolveOverlayWindowType({ role: "copilot", platform: process.platform, linuxSession })
    );
    assert.equal(win.opts.visibleOnAllWorkspaces, process.platform !== "win32");
    assert.equal(win.opts.fullScreenable, false);
    assert.equal(win.opts.acceptFirstMouse, true);
    assert.equal(win.opts.webPreferences.backgroundThrottling, false);
    w.close();
  }
);

test(
  "window: re-enforces setupAlwaysOnTop on ready-to-show, show, focus, and blur when visible",
  { skip: process.platform === "linux" },
  () => {
    const e = fakeElectron({ visibleOnCreate: false });
    let onTopCalls = 0;
    const w = createCopilotWindow({
      BrowserWindow: e.BrowserWindow,
      screen: e.screen,
      loadRenderer: () => Promise.resolve(),
      setupAlwaysOnTop: () => {
        onTopCalls += 1;
      },
      getWindowState: () => ({ expanded: false }),
      saveWindowState: () => {},
    });

    const win = w.open({ focus: false, startMode: "full" });
    assert.equal(onTopCalls, 1);

    win.emit("ready-to-show");
    assert.equal(win.isVisible(), true);
    const afterReady = onTopCalls;
    assert.ok(afterReady >= 2);

    win.emit("focus");
    assert.equal(onTopCalls, afterReady + 1);

    win.emit("blur");
    assert.equal(onTopCalls, afterReady + 2);

    w.hide();
    const afterHide = onTopCalls;
    win.emit("focus");
    win.emit("blur");
    assert.equal(onTopCalls, afterHide);

    win.close();
  }
);

test(
  "window: hide() before ready-to-show prevents showing when ready-to-show fires",
  { skip: process.platform === "linux" },
  () => {
    const e = fakeElectron({ visibleOnCreate: false });
    let onTopCalls = 0;
    const w = createCopilotWindow({
      BrowserWindow: e.BrowserWindow,
      screen: e.screen,
      loadRenderer: () => Promise.resolve(),
      setupAlwaysOnTop: () => {
        onTopCalls += 1;
      },
      getWindowState: () => ({ expanded: false }),
      saveWindowState: () => {},
    });

    const win = w.open({ focus: true, startMode: "full" });
    w.hide();
    const beforeReady = onTopCalls;
    win.emit("ready-to-show");
    assert.equal(win.isVisible(), false);
    assert.equal(onTopCalls, beforeReady);

    w.open({ focus: false, startMode: "full" });
    assert.equal(win.isVisible(), true);
    assert.ok(onTopCalls > beforeReady);
    win.close();
  }
);

test(
  "window: open() restores a minimized window and re-applies setupAlwaysOnTop",
  { skip: process.platform === "linux" },
  () => {
    const e = fakeElectron({ visibleOnCreate: true });
    let onTopCalls = 0;
    const w = createCopilotWindow({
      BrowserWindow: e.BrowserWindow,
      screen: e.screen,
      loadRenderer: () => Promise.resolve(),
      setupAlwaysOnTop: () => {
        onTopCalls += 1;
      },
      getWindowState: () => ({ expanded: false }),
      saveWindowState: () => {},
    });

    const win = w.open({ focus: true, startMode: "full" });
    win.minimized = true;
    const beforeOpen = onTopCalls;

    w.open({ focus: true, startMode: "full" });
    assert.equal(win.restoreCalls, 1);
    assert.equal(win.minimized, false);
    assert.equal(win.focusCalls, 1);
    assert.equal(onTopCalls, beforeOpen + 1);

    win.minimized = true;
    w.open({ focus: false, startMode: "full" });
    assert.equal(win.restoreCalls, 2);
    assert.equal(onTopCalls, beforeOpen + 2);

    win.close();
  }
);

test("window: ignores occlusion hide events when not explicitly hidden", () => {
  const e = fakeElectron({ visibleOnCreate: false });
  const events = [];
  const w = createCopilotWindow({
    BrowserWindow: e.BrowserWindow,
    screen: e.screen,
    loadRenderer: () => Promise.resolve(),
    setupAlwaysOnTop: () => {},
    getWindowState: () => ({ expanded: false }),
    saveWindowState: () => {},
    onVisibilityChange: (open) => events.push(open),
  });

  const win = w.open({ focus: true, startMode: "full" });
  win.emit("ready-to-show");
  assert.deepEqual(events, [true]);

  // Simulate macOS/compositor occlusion "hide" while the window itself was not hidden via hide()
  win.emit("hide");
  assert.equal(w.isOpen(), true);
  assert.deepEqual(events, [true]);

  // Explicit hide() still flips state to false
  w.hide();
  assert.equal(w.isOpen(), false);
  assert.deepEqual(events, [true, false]);

  // Re-opening clears explicitlyHidden
  w.open({ focus: false, startMode: "full" });
  assert.equal(w.isOpen(), true);
  assert.deepEqual(events, [true, false, true]);

  win.close();
});

test("windowConfig: setupAlwaysOnTop sets visibleOnAllWorkspaces on Linux", () => {
  const originalPlatform = Object.getOwnPropertyDescriptor(process, "platform");
  Object.defineProperty(process, "platform", { value: "linux", configurable: true });
  try {
    const calls = [];
    WindowPositionUtil.setupAlwaysOnTop({
      setAlwaysOnTop: (flag, level) => calls.push(["top", flag, level]),
      setVisibleOnAllWorkspaces: (flag) => calls.push(["workspaces", flag]),
    });
    assert.ok(calls.some(([k, flag]) => k === "top" && flag === true));
    assert.deepEqual(
      calls.filter(([k]) => k === "workspaces"),
      [["workspaces", true]]
    );
  } finally {
    Object.defineProperty(process, "platform", originalPlatform);
  }
});

test(
  "window: on Linux it is a plain window (no overlay type, not sticky)",
  { skip: process.platform !== "linux" },
  () => {
    const { w, win } = open({ expanded: false });
    assert.equal(win.opts.type, undefined);
    assert.equal(win.opts.visibleOnAllWorkspaces, undefined);
    w.close();
  }
);
