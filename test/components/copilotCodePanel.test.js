const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const React = require("react");
const { createRoot } = require("react-dom/client");
const { createRendererServer, installBrowserGlobals } = require("../lib/rendererTestHarness");
const { installInteractiveDom, findElement } = require("../lib/interactiveDom");

const DOM_GLOBALS = [
  "document",
  "navigator",
  "Node",
  "Element",
  "HTMLElement",
  "MutationObserver",
  "getComputedStyle",
  "Event",
  "CustomEvent",
  "MouseEvent",
  "PointerEvent",
  "FocusEvent",
  "KeyboardEvent",
  "HTMLInputElement",
  "ResizeObserver",
  "DOMRect",
];

let happyWindow;

test.before(async () => {
  const { Window } = await import("happy-dom");
  happyWindow = new Window();
  const define = (name, value) =>
    Object.defineProperty(globalThis, name, { value, configurable: true, writable: true });
  define("window", happyWindow);
  for (const name of DOM_GLOBALS) define(name, happyWindow[name]);
  for (const name of ["requestAnimationFrame", "cancelAnimationFrame"]) {
    define(name, happyWindow[name].bind(happyWindow));
  }
});

test.after(async () => {
  await happyWindow.happyDOM.close();
});

const DIALOG_MOCK = `
  import React from "react";
  export function ConfirmDialog({ open, title, confirmText = "Confirm", onConfirm, onOpenChange }) {
    if (!open) return null;
    return React.createElement(
      "div",
      { "data-testid": "confirm-dialog" },
      React.createElement("span", null, title),
      React.createElement(
        "button",
        {
          type: "button",
          "data-testid": "confirm-action",
          onClick: () => {
            onConfirm();
            onOpenChange(false);
          },
        },
        confirmText
      )
    );
  }
`;

function makeRepo(id, repoPath, name) {
  return {
    id,
    path: repoPath,
    name,
    activeBranch: "main",
    lastIndexedAt: 1_700_000_000_000,
    stats: {
      filesScanned: 10,
      codeModules: 5,
      indexedDocuments: 5,
      indexMs: 25,
      vectorCalls: 0,
      embeddingTokens: 0,
    },
  };
}

function makeContext(name, markdown = `# Full context for ${name}`) {
  return {
    ok: true,
    fileName: `${name}-context.md`,
    activeBranch: "main",
    summary: `Summary for ${name}`,
    markdown,
    metrics: {
      repoName: name,
      totalModules: 5,
      includedModules: 5,
      rawCodeChars: 1000,
      markdownChars: markdown.length,
      estRawTokens: 250,
      estMarkdownTokens: 50,
      compressionPct: 80,
      vectorCalls: 0,
      githubApiCalls: 0,
    },
  };
}

function makeBundle(name, overrides = {}) {
  return {
    ok: true,
    repoName: name,
    layerATokens: 120,
    routerTokens: 120,
    tokenizer: { engine: "bpe", isRealBpe: true },
    files: {
      "00_router.md": `# Router for ${name}`,
      "10_features.md": `# Features for ${name}`,
      "20_contracts.md": `# Contracts for ${name}`,
      "30_files.md": `# Files for ${name}`,
      "40_symbols.md": `# Symbols for ${name}`,
      "50_docs.md": `# Docs for ${name}`,
      "60_config.md": `# Config for ${name}`,
      "70_data.md": `# Data for ${name}`,
      "90_coverage.md": `# Coverage for ${name}`,
      ...overrides,
    },
  };
}

async function flushMicrotasks() {
  await React.act(async () => {
    await Promise.resolve();
    await Promise.resolve();
  });
}

function click(el) {
  return React.act(async () => {
    el.dispatchEvent(new happyWindow.MouseEvent("click", { bubbles: true, cancelable: true }));
  });
}

function findButtonByText(root, text) {
  return [...root.querySelectorAll("button")].find((b) => b.textContent.includes(text));
}

function findButtonByTitle(root, title) {
  return [...root.querySelectorAll("button")].find((b) => b.getAttribute("title") === title);
}

async function setupCodePanel(t, { codeApi, platform = "darwin" }) {
  globalThis.IS_REACT_ACT_ENVIRONMENT = true;
  happyWindow.copilot = { code: codeApi };
  const container = happyWindow.document.createElement("div");
  happyWindow.document.body.appendChild(container);
  const root = createRoot(container);

  t.after(async () => {
    await React.act(async () => root.unmount());
    container.remove();
    happyWindow.document.body.innerHTML = "";
    delete happyWindow.copilot;
  });

  const vite = await createRendererServer(t, {
    cachePrefix: `openwhispr-code-panel-${platform}-`,
    mockModules: {
      "/ui/useToast": "export function useToast() { return { toast() {} }; }",
      "/ui/dialog": DIALOG_MOCK,
      "/utils/platform": `export const getCachedPlatform = () => "${platform}";`,
    },
  });
  const CopilotCodePanel = (await vite.ssrLoadModule("/components/copilot/CopilotCodePanel.tsx"))
    .default;

  const render = (props = {}) =>
    React.act(async () => {
      root.render(React.createElement(CopilotCodePanel, props));
    });

  return { container, render, vite };
}

test("Bug 1: passes projectId to all code repo APIs, resets state on switch, guards stale loads, and clears bundleMap on remove", async (t) => {
  const calls = { list: [], pick: [], refresh: [], remove: [], bundles: [] };
  const pendingListResolvers = new Map();
  let bundleFetchCount = 0;

  const repo1 = makeRepo(101, "/tmp/repo-alpha", "repo-alpha");
  const repo2 = makeRepo(202, "/tmp/repo-beta", "repo-beta");

  const codeApi = {
    listRepos(projectId) {
      calls.list.push(projectId);
      if (projectId === 1) {
        return new Promise((resolve) => {
          pendingListResolvers.set(1, resolve);
        });
      }
      return Promise.resolve(projectId === 2 ? [repo2] : []);
    },
    async pickRepo(projectId) {
      calls.pick.push(projectId);
      return { ok: true, repo: repo2 };
    },
    async refreshRepo(repoDir, projectId) {
      calls.refresh.push([repoDir, projectId]);
      return { ok: true, repo: repo2 };
    },
    async removeRepo(id, projectId) {
      calls.remove.push([id, projectId]);
      return true;
    },
    async getContextFile(repoDir) {
      const name = repoDir.endsWith("alpha") ? "repo-alpha" : "repo-beta";
      return makeContext(name);
    },
    async getSummaryBundle(repoDir) {
      bundleFetchCount += 1;
      calls.bundles.push(repoDir);
      return makeBundle(repoDir.endsWith("alpha") ? "repo-alpha" : "repo-beta");
    },
  };

  const { container, render } = await setupCodePanel(t, { codeApi });

  // Mount project 1 while its listRepos(1) promise is still pending
  await render({ embedded: true, projectId: 1 });
  assert.deepEqual(calls.list, [1]);

  // Switch to project 2 before project 1 resolves
  await render({ embedded: true, projectId: 2 });
  await flushMicrotasks();
  assert.deepEqual(calls.list, [1, 2]);
  assert.match(container.textContent, /repo-beta-context\.md/);

  // Stale response for project 1 resolves late -> must NOT overwrite project 2
  await React.act(async () => {
    pendingListResolvers.get(1)([repo1]);
  });
  await flushMicrotasks();
  assert.match(container.textContent, /repo-beta-context\.md/);
  assert.doesNotMatch(container.textContent, /repo-alpha-context\.md/);

  // Pick, refresh, preview, and remove all pass projectId=2
  await click(findButtonByText(container, "Connect repository folder"));
  assert.deepEqual(calls.pick, [2]);

  await click(findButtonByTitle(container, "Rebuild context file"));
  await flushMicrotasks();
  assert.deepEqual(calls.refresh, [["/tmp/repo-beta", 2]]);
  // Refresh already re-fetched the summary bundle once
  const fetchesAfterRefresh = bundleFetchCount;
  assert.equal(fetchesAfterRefresh, 1);

  // Open preview so bundleMap[repo2.path] is populated, then close via Escape
  await click(findButtonByTitle(container, "Preview context .md"));
  await flushMicrotasks();
  assert.ok(happyWindow.document.body.querySelector('[role="dialog"]'));
  await React.act(async () => {
    happyWindow.dispatchEvent(new happyWindow.KeyboardEvent("keydown", { key: "Escape" }));
  });
  assert.equal(happyWindow.document.body.querySelector('[role="dialog"]'), null);

  // Remove repo2 in project 2 -> clears bundleMap[repo2.path]
  await click(findButtonByTitle(container, "Remove repository"));
  await click(container.querySelector('[data-testid="confirm-action"]'));
  await flushMicrotasks();
  assert.deepEqual(calls.remove, [[202, 2]]);

  // Switch to project 3 -> preview/repos reset cleanly
  await render({ embedded: true, projectId: 3 });
  await flushMicrotasks();
  assert.doesNotMatch(container.textContent, /repo-beta-context\.md/);
  assert.equal(happyWindow.document.body.querySelector('[role="dialog"]'), null);
});

test("Bug 1: CopilotProjects passes projectId={p.id} to embedded CopilotCodePanel", () => {
  const src = fs.readFileSync(
    path.resolve(__dirname, "../../src/components/copilot/CopilotProjects.tsx"),
    "utf8"
  );
  assert.match(src, /<CopilotCodePanel\s+embedded\s+projectId=\{p\.id\}\s*\/>/);
});

test("Bug 3: SingleContextPreviewModal renders via portal with no-drag, gates blur on Linux, wraps tabs, resets scrollTop, and preserves activeTab across re-renders & async bundle", async (t) => {
  let resolveBundle;
  const repo = makeRepo(1, "/tmp/demo", "demo");

  const codeApi = {
    listRepos: async () => [repo],
    getContextFile: async () => makeContext("demo", "# FULL MARKDOWN CONTENT"),
    getSummaryBundle: () =>
      new Promise((resolve) => {
        resolveBundle = resolve;
      }),
  };

  // 1) Non-Linux (darwin) keeps backdrop-blur-xs, renders in document.body portal with no-drag
  const { container, render } = await setupCodePanel(t, { codeApi, platform: "darwin" });
  await render({ embedded: false, projectId: null });
  await flushMicrotasks();

  await click(findButtonByTitle(container, "Preview context .md"));
  await flushMicrotasks();

  // Portaled to document.body, NOT inside container
  assert.equal(container.querySelector('[role="dialog"]'), null);
  const dialog = happyWindow.document.body.querySelector('[role="dialog"]');
  assert.ok(dialog, "modal dialog should be portaled into document.body");
  const overlay = dialog.parentElement;
  assert.ok(overlay.className.includes("backdrop-blur-xs"));
  const header = dialog.firstElementChild;
  assert.ok(header.className.includes("flex-wrap"));

  // While bundle is still pending, shows loading notice and Full .md
  assert.match(dialog.textContent, /Loading tiered summary sections/);
  assert.match(dialog.textContent, /# FULL MARKDOWN CONTENT/);

  // Resolve bundle before user clicks any tab -> auto-selects 00_router.md
  await React.act(async () => {
    resolveBundle(makeBundle("demo", { "50_docs.md": "" }));
  });
  await flushMicrotasks();

  const tablist = dialog.querySelector('[role="tablist"]');
  assert.ok(tablist, "tablist should render once bundle resolves");
  assert.ok(tablist.className.includes("flex-wrap"));
  assert.match(dialog.querySelector("pre").textContent, /# Router for demo/);

  // Click "Contracts" tab, simulate scroll, and verify scrollTop resets on next tab click
  const contractsTab = findButtonByText(tablist, "Contracts");
  assert.ok(contractsTab.className.includes("touch-manipulation"));
  assert.ok(contractsTab.className.includes("cursor-pointer"));
  await click(contractsTab);
  assert.equal(contractsTab.getAttribute("aria-selected"), "true");
  assert.match(dialog.querySelector("pre").textContent, /# Contracts for demo/);

  // Parent re-renders with new prop value -> activeTab must stay on Contracts
  await render({ embedded: true, projectId: null });
  await flushMicrotasks();
  const dialogAfterRerender = happyWindow.document.body.querySelector('[role="dialog"]');
  assert.equal(
    findButtonByText(dialogAfterRerender, "Contracts").getAttribute("aria-selected"),
    "true"
  );
  assert.match(dialogAfterRerender.querySelector("pre").textContent, /# Contracts for demo/);

  // Scroll container resets scrollTop to 0 on tab switch, and empty string section ("50_docs.md": "") does NOT fall back to Full .md
  const scrollBox = dialogAfterRerender.querySelector("pre").parentElement;
  scrollBox.scrollTop = 240;
  await click(findButtonByText(dialogAfterRerender, "Docs"));
  assert.equal(scrollBox.scrollTop, 0);
  assert.equal(dialogAfterRerender.querySelector("pre").textContent, "");

  // Escape closes modal
  await React.act(async () => {
    happyWindow.dispatchEvent(new happyWindow.KeyboardEvent("keydown", { key: "Escape" }));
  });
  assert.equal(happyWindow.document.body.querySelector('[role="dialog"]'), null);
});

test("Bug 3: on Linux backdrop-blur-xs is omitted, and failed getSummaryBundle shows fallback notice while keeping Full .md", async (t) => {
  const repo = makeRepo(1, "/tmp/demo-linux", "demo-linux");
  const codeApi = {
    listRepos: async () => [repo],
    getContextFile: async () => makeContext("demo-linux", "# LINUX FULL MD"),
    getSummaryBundle: async () => {
      throw new Error("bundle read failed");
    },
  };

  const { container, render } = await setupCodePanel(t, { codeApi, platform: "linux" });
  await render({ embedded: false, projectId: null });
  await flushMicrotasks();

  await click(findButtonByTitle(container, "Preview context .md"));
  await flushMicrotasks();

  const dialog = happyWindow.document.body.querySelector('[role="dialog"]');
  assert.ok(dialog);
  assert.doesNotMatch(dialog.parentElement.className, /backdrop-blur/);
  assert.match(dialog.textContent, /Tiered summary sections unavailable \(bundle read failed\)/);
  assert.match(dialog.querySelector("pre").textContent, /# LINUX FULL MD/);
});

test("Bug 3: modal overlay, dialog, header, and tab bar set WebkitAppRegion='no-drag'", async (t) => {
  const repo = makeRepo(1, "/tmp/demo-nodrag", "demo-nodrag");
  let root;
  t.after(async () => {
    if (root) await React.act(async () => root.unmount());
  });
  installBrowserGlobals(t, {
    window: {
      copilot: {
        code: {
          listRepos: async () => [repo],
          getContextFile: async () => makeContext("demo-nodrag", "# FULL"),
          getSummaryBundle: async () => makeBundle("demo-nodrag"),
        },
      },
    },
  });
  const container = installInteractiveDom(t);
  const vite = await createRendererServer(t, {
    cachePrefix: "openwhispr-code-panel-nodrag-",
    mockModules: {
      "/ui/useToast": "const t = { toast() {} }; export function useToast() { return t; }",
      "/ui/dialog": DIALOG_MOCK,
      "/utils/platform": 'export const getCachedPlatform = () => "win32";',
    },
  });
  const CopilotCodePanel = (await vite.ssrLoadModule("/components/copilot/CopilotCodePanel.tsx"))
    .default;
  root = createRoot(container);
  await React.act(async () => {
    root.render(React.createElement(CopilotCodePanel, { embedded: false, projectId: null }));
  });
  await flushMicrotasks();

  const previewBtn = findElement(
    container,
    (el) => el.tagName === "BUTTON" && el.getAttribute("title") === "Preview context .md"
  );
  assert.ok(previewBtn);
  await React.act(async () => {
    previewBtn.dispatchEvent({ type: "click", bubbles: true, button: 0, preventDefault() {} });
  });
  await flushMicrotasks();

  const dialog = findElement(container, (el) => el.getAttribute("role") === "dialog");
  assert.ok(dialog, "dialog should render");
  const overlay = dialog.parentNode;
  const header = dialog.childNodes.find((n) => n.nodeType === 1);
  const tablist = findElement(dialog, (el) => el.getAttribute("role") === "tablist");
  assert.ok(tablist, "tablist should render");

  assert.equal(overlay.style.WebkitAppRegion, "no-drag");
  assert.equal(dialog.style.WebkitAppRegion, "no-drag");
  assert.equal(header.style.WebkitAppRegion, "no-drag");
  assert.equal(tablist.style.WebkitAppRegion, "no-drag");
});
