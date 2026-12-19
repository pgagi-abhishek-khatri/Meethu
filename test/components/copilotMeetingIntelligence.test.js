const test = require("node:test");
const assert = require("node:assert/strict");
const React = require("react");
const { createRoot } = require("react-dom/client");
const { createRendererServer, installBrowserGlobals, installHostDom } = require("../lib/rendererTestHarness");

const textOf = (node) => (node.nodeType === 3 ? node.nodeValue : [...node.childNodes].map(textOf).join(""));

const ledger = (title, extra = {}) => ({
  sessionId: `s-${title}`,
  title,
  startedAt: Date.UTC(2026, 10, 24, 10),
  projectId: null,
  sameProject: true,
  summary: "Agreed on annual billing.",
  decisions: [{ text: "Go with the annual plan" }],
  commitments: [{ text: "Send the revised contract by Friday" }],
  requirements: [{ text: "Single sign on with Google" }],
  openIssues: [{ text: "Who owns the data migration" }],
  topics: ["Billing"],
  ...extra,
});

async function mount(t, getIntelligence, tone) {
  let root;
  // Registered before the globals so it runs first: React needs `window` to unmount.
  t.after(async () => {
    if (root) await React.act(async () => root.unmount());
  });
  installBrowserGlobals(t, { window: { copilot: { getIntelligence } } });
  const container = installHostDom(t);
  const vite = await createRendererServer(t, { cachePrefix: "openwhispr-copilot-intel-" });
  const View = (await vite.ssrLoadModule("/components/copilot/MeetingIntelligence.tsx")).default;
  root = createRoot(container);
  await React.act(async () => root.render(React.createElement(View, { tone })));
  await React.act(async () => {
    await Promise.resolve();
    await Promise.resolve();
  });
  return container;
}

test("each past meeting shows its requirements, decisions, commitments and open issues", async (t) => {
  const c = await mount(t, async () => ({ ledgers: [ledger("Acme kickoff"), ledger("Acme sync")] }));
  const text = textOf(c);
  for (const want of ["Acme kickoff", "Acme sync", "Single sign on with Google", "Go with the annual plan", "Send the revised contract by Friday", "Who owns the data migration", "Requirements", "Decisions", "Commitments", "Open issues"]) {
    assert.ok(text.includes(want), `missing: ${want}`);
  }
});

test("a meeting from another project is marked, and an empty section is not drawn", async (t) => {
  const c = await mount(t, async () => ({ ledgers: [ledger("Other client call", { sameProject: false, openIssues: [], commitments: [] })] }));
  const text = textOf(c);
  assert.match(text, /another project/i);
  assert.doesNotMatch(text, /Open issues/);
  assert.doesNotMatch(text, /Commitments/);
});

test("no past meetings gives a plain empty state", async (t) => {
  const c = await mount(t, async () => ({ ledgers: [] }));
  assert.match(textOf(c), /No past meetings yet/);
});

test("a failing lookup says so instead of showing nothing", async (t) => {
  const c = await mount(t, async () => {
    throw new Error("boom");
  });
  assert.match(textOf(c), /Could not load/);
});

test("a bridge without getIntelligence (older build) shows the empty state, not a crash", async (t) => {
  const c = await mount(t, undefined);
  assert.match(textOf(c), /No past meetings yet/);
});
