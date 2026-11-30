const test = require("node:test");
const assert = require("node:assert/strict");

const loadTool = () => import("../../src/services/tools/copilotIntelligenceTool.ts");
const loadRegistry = () => import("../../src/services/tools/index.ts");

const withBridge = (queryIntelligence) => {
  global.window = { copilot: queryIntelligence ? { queryIntelligence } : {}, electronAPI: {} };
};

test("the tool is read-only, named for what it searches, and takes a query and an optional scope", async () => {
  const { searchProjectIntelligenceTool: tool } = await loadTool();
  assert.equal(tool.name, "search_project_intelligence");
  assert.equal(tool.readOnly, true);
  assert.deepEqual(tool.parameters.required, ["query"]);
  assert.deepEqual(tool.parameters.properties.scope.enum, ["auto", "docs", "meetings", "code"]);
});

test("it asks the copilot for the query and scope, and returns the text and its sources as untrusted data", async () => {
  const { searchProjectIntelligenceTool: tool } = await loadTool();
  const calls = [];
  withBridge(async (q) => (calls.push(q), { ok: true, scope: "meetings", text: "Past meetings\n- Go with the annual plan", sources: [{ kind: "meetings", name: "Last 10 meetings" }, { kind: "docs", name: "plans.md", where: "p.1" }] }));
  const r = await tool.execute({ query: "what did we decide about pricing", scope: "meetings" });
  assert.deepEqual(calls, [{ query: "what did we decide about pricing", scope: "meetings" }]);
  assert.equal(r.success, true);
  assert.match(r.data.text, /annual plan/);
  assert.equal(r.data.untrusted, true);
  assert.deepEqual(r.data.sources.map((s) => s.name), ["Last 10 meetings", "plans.md"]);
  assert.match(r.displayText, /2 sources/);
});

test("an unknown scope falls back to auto, and a missing query is refused without calling the copilot", async () => {
  const { searchProjectIntelligenceTool: tool } = await loadTool();
  const calls = [];
  withBridge(async (q) => (calls.push(q), { ok: true, text: "", sources: [] }));
  await tool.execute({ query: "refund policy", scope: "everything" });
  assert.equal(calls[0].scope, "auto");
  const bad = await tool.execute({ query: "   " });
  assert.equal(bad.success, false);
  assert.equal(calls.length, 1);
});

test("nothing found is a success that says so; a copilot error and a missing bridge are failures that say why", async () => {
  const { searchProjectIntelligenceTool: tool } = await loadTool();
  withBridge(async () => ({ ok: true, text: "", sources: [] }));
  const none = await tool.execute({ query: "x y z" });
  assert.equal(none.success, true);
  assert.match(none.displayText, /Nothing found/);
  withBridge(async () => ({ ok: false, error: "lookup_failed" }));
  const failed = await tool.execute({ query: "x y z" });
  assert.equal(failed.success, false);
  assert.match(failed.displayText, /lookup_failed|could not/i);
  withBridge(null);
  const missing = await tool.execute({ query: "x y z" });
  assert.equal(missing.success, false);
  assert.match(missing.displayText, /not available/i);
});

test("the registry offers it only when the copilot bridge is there", async () => {
  const { createToolRegistry } = await loadRegistry();
  const settings = { isSignedIn: false, calendarConnected: false, cloudBackupEnabled: false, webSearchEnabled: false, productHelpEnabled: false };
  const names = (r) => r.getAll?.().map((t) => t.name) ?? r.list?.().map((t) => t.name) ?? [...(r.tools?.keys?.() ?? [])];
  assert.ok(names(createToolRegistry({ ...settings, projectIntelligence: true })).includes("search_project_intelligence"));
  assert.ok(!names(createToolRegistry({ ...settings })).includes("search_project_intelligence"));
});
