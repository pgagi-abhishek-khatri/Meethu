const test = require("node:test");
const assert = require("node:assert/strict");
const React = require("react");
const { createRoot } = require("react-dom/client");
const { createRendererServer, installBrowserGlobals } = require("../lib/rendererTestHarness");

const DOM_GLOBALS = ["document", "navigator", "Node", "Element", "HTMLElement", "MutationObserver", "getComputedStyle", "Event", "CustomEvent", "MouseEvent", "PointerEvent", "FocusEvent", "KeyboardEvent", "HTMLInputElement", "ResizeObserver", "DOMRect"];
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

const textOf = (node) => node.textContent ?? "";
const buttons = (root) => [...root.querySelectorAll("button")];
const click = (el) => React.act(async () => el.dispatchEvent(new happyWindow.MouseEvent("click", { bubbles: true, cancelable: true })));

const base = {
  id: "j1",
  threadId: "main",
  status: "done",
  title: "Refunds",
  body: "- Refunds within **14 days**.\n- Gold costs $99.",
  confidence: "high",
  followups: [],
  gaps: [],
};
const grounding = {
  route: "rag",
  lanes: { docs: true, meetings: true, code: false, okf: false },
  files: ["plans.md", "other.md"],
  sufficiency: "thin",
  crag: { retried: true, adopted: true },
};

async function mount(t, card, props = {}) {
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
  const vite = await createRendererServer(t, {
    cachePrefix: "openwhispr-copilot-card-",
    mockModules: { "/ui/MarkdownRenderer": "export default function M({ content }) { return content; }" },
  });
  const Card = (await vite.ssrLoadModule("/components/copilot/Card.tsx")).default;
  root = createRoot(container);
  await React.act(async () => root.render(React.createElement(Card, { card, onAsk() {}, onDeeper: props.onDeeper ?? (() => {}), onFeedback() {} })));
  return container;
}

test("a grounded card shows which places it used as small badges", async (t) => {
  const c = await mount(t, { ...base, grounding });
  const text = textOf(c);
  assert.match(text, /Docs/);
  assert.match(text, /Meetings/);
  assert.doesNotMatch(text, /\bCode\b/);
  assert.doesNotMatch(text, /\bOKF\b/);
});

test("the evidence drawer is closed until asked, then shows route, search quality, second search and files", async (t) => {
  const c = await mount(t, { ...base, grounding, passageRefs: { S1: "plans.md · p.1" }, bulletSources: [["S1"], []] });
  assert.doesNotMatch(textOf(c), /Second search/);
  const toggle = buttons(c).find((b) => /Evidence/i.test(textOf(b)));
  assert.ok(toggle, "there is an evidence button");
  await click(toggle);
  const text = textOf(c);
  assert.match(text, /Second search/);
  assert.match(text, /thin/i);
  assert.match(text, /plans\.md/);
  assert.match(text, /other\.md/);
  assert.match(text, /S1/);
  assert.match(text, /“Refunds within 14 days\./, "the drawer quotes the bullet as plain text");
  assert.doesNotMatch(text, /“Refunds within \*\*/, "not as raw markdown");
});

test("a card with no grounding has no badges and no evidence button", async (t) => {
  const c = await mount(t, base);
  assert.equal(buttons(c).some((b) => /Evidence/i.test(textOf(b))), false);
});

test("a card that asked for a deeper pass says what it needs and offers it", async (t) => {
  let deeper = 0;
  const c = await mount(t, { ...base, need: { kind: "deep", reason: "upload limit per file" } }, { onDeeper: () => deeper++ });
  assert.match(textOf(c), /upload limit per file/);
  const btn = buttons(c).find((b) => /Look closer|Go deeper/i.test(textOf(b)));
  assert.ok(btn);
  await click(btn);
  assert.equal(deeper, 1);
});
