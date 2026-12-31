const test = require("node:test");
const assert = require("node:assert/strict");
const { EventEmitter } = require("node:events");
const { pathToFileURL } = require("node:url");
const { createIsAppPage, guardIpc } = require("../../src/helpers/webGuard");

test("only the app's own page, in its main frame, may make internal calls", () => {
  const isAppPage = createIsAppPage({ distDir: "/app/dist" });
  const page = `${pathToFileURL("/app/dist/index.html").href}?panel=true`;
  assert.equal(isAppPage(page), true);
  assert.equal(isAppPage("file:///app/dist-evil/index.html"), false);
  assert.equal(isAppPage("https://example.com/app/dist/index.html"), false);

  const handlers = {};
  const ipcMain = new EventEmitter();
  ipcMain.handle = (channel, fn) => (handlers[channel] = fn);
  guardIpc({ ipcMain, isAppPage });
  ipcMain.handle("get-key", (_e, name) => `key ${name}`);
  const from = (url, parent = null) => ({ senderFrame: { url, parent } });
  assert.equal(handlers["get-key"](from(page), "a"), "key a");
  assert.throws(() => handlers["get-key"](from("https://example.com"), "a"), /Not allowed/);
  assert.throws(() => handlers["get-key"](from(page, {}), "a"), /Not allowed/);

  const heard = [];
  const listener = (_e, x) => heard.push(x);
  ipcMain.on("save", listener);
  ipcMain.emit("save", { senderFrame: null, sender: { getURL: () => page } }, 1); // a closing page
  ipcMain.emit("save", from("https://example.com"), 2);
  ipcMain.removeListener("save", listener);
  ipcMain.emit("save", from(page), 3);
  assert.deepEqual(heard, [1]);
});

test("an install path with ~ [ ] is accepted however the page escapes it, and nothing outside dist", () => {
  const isAppPage = createIsAppPage({ distDir: "/a~b/[x] y/dist" });
  assert.equal(isAppPage("file:///a~b/[x]%20y/dist/index.html?panel=true#x"), true);
  assert.equal(isAppPage("file:///a%7Eb/%5Bx%5D%20y/dist/index.html"), true);
  for (const bad of ["../evil.html", "%2e%2e/evil.html", "..%2fevil.html"])
    assert.equal(isAppPage(`file:///a~b/[x]%20y/dist/${bad}`), false, bad);
});
