const test = require("node:test");
const assert = require("node:assert/strict");
const React = require("react");
const { createRoot } = require("react-dom/client");
const { createRendererServer, installBrowserGlobals } = require("../lib/rendererTestHarness");

const DOM_GLOBALS = ["document", "navigator", "Node", "Element", "HTMLElement", "HTMLTextAreaElement", "HTMLSelectElement", "MutationObserver", "getComputedStyle", "Event", "CustomEvent", "MouseEvent", "PointerEvent", "FocusEvent", "KeyboardEvent", "HTMLInputElement", "ResizeObserver", "DOMRect"];
let happyWindow;
test.before(async () => {
  const { Window } = await import("happy-dom");
  happyWindow = new Window();
  const define = (name, value) => Object.defineProperty(globalThis, name, { value, configurable: true, writable: true });
  define("window", happyWindow);
  for (const name of DOM_GLOBALS) define(name, happyWindow[name]);
  for (const name of ["requestAnimationFrame", "cancelAnimationFrame"]) define(name, happyWindow[name].bind(happyWindow));
});
test.after(async () => {
  await happyWindow.happyDOM.close();
});

const fire = (el, event) => React.act(async () => el.dispatchEvent(event));
const click = (el) => fire(el, new happyWindow.MouseEvent("click", { bubbles: true, cancelable: true }));
// React tracks the value itself; set it through the native setter, then fire the input event it listens for.
// happy-dom does not report native "input" support, so React would ignore a dispatched input event here; the
// textarea's own React onChange handler is called with the value instead, which is what a keystroke leads to.
const typeInto = (el, value) =>
  React.act(async () => {
    const propsKey = Object.keys(el).find((k) => k.startsWith("__reactProps"));
    el[propsKey].onChange({ target: { value } });
  });
const choose = (el, value) =>
  React.act(async () => {
    Object.getOwnPropertyDescriptor(happyWindow.HTMLSelectElement.prototype, "value").set.call(el, value);
    el.dispatchEvent(new happyWindow.Event("change", { bubbles: true }));
  });

async function mount(t, onSend) {
  let root;
  installBrowserGlobals(t, { window: { copilot: {} } });
  Object.defineProperty(globalThis, "window", { value: happyWindow, configurable: true, writable: true });
  happyWindow.copilot = {};
  const container = happyWindow.document.createElement("div");
  happyWindow.document.body.appendChild(container);
  t.after(async () => {
    if (root) await React.act(async () => root.unmount());
    container.remove();
  });
  const vite = await createRendererServer(t, { cachePrefix: "openwhispr-copilot-composer-" });
  const Composer = (await vite.ssrLoadModule("/components/copilot/Composer.tsx")).default;
  root = createRoot(container);
  await React.act(async () => root.render(React.createElement(Composer, { placeholder: "Ask", target: "", quote: "", onClearQuote() {}, onSend })));
  return container;
}

test("the composer offers four scopes, defaulting to auto", async (t) => {
  const c = await mount(t, () => {});
  const select = c.querySelector("select");
  assert.ok(select, "a scope selector");
  assert.deepEqual([...select.options].map((o) => o.value), ["auto", "docs", "meetings", "code"]);
  assert.equal(select.value, "auto");
  assert.ok(select.getAttribute("aria-label"));
});

test("a question is sent with the chosen scope", async (t) => {
  const sent = [];
  const c = await mount(t, (text, doc, scope) => sent.push({ text, scope }));
  await choose(c.querySelector("select"), "meetings");
  await typeInto(c.querySelector("textarea"), "What did we decide about the pricing last time?");
  await click([...c.querySelectorAll("button")].find((b) => b.getAttribute("title") === "Send"));
  assert.equal(sent.length, 1);
  assert.equal(sent[0].scope, "meetings");
  assert.match(sent[0].text, /decide about the pricing/);
});

test("without touching the selector the scope sent is auto", async (t) => {
  const sent = [];
  const c = await mount(t, (text, doc, scope) => sent.push(scope));
  await typeInto(c.querySelector("textarea"), "What is the refund period in the contract?");
  await click([...c.querySelectorAll("button")].find((b) => b.getAttribute("title") === "Send"));
  assert.deepEqual(sent, ["auto"]);
});
