const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { createLocalCodeIndex } = require("../../src/copilot/rag/vectorlessCodeSearch");

function repo() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "bundle-cache-"));
  fs.mkdirSync(path.join(dir, "src"));
  fs.writeFileSync(
    path.join(dir, "src/a.js"),
    "function refund(a){ return a; }\nmodule.exports = { refund };\n"
  );
  fs.writeFileSync(path.join(dir, "package.json"), '{"name":"x"}');
  return dir;
}

test("the answer path's failOnCap:false bundle is compiled once, not per call (R3)", () => {
  const index = createLocalCodeIndex(repo());
  const a = index.getSummaryBundle({ failOnCap: false });
  const b = index.getSummaryBundle({ failOnCap: false });
  assert.strictEqual(a, b);
});

test("failOnCap true and false keep separate cache entries", () => {
  const index = createLocalCodeIndex(repo());
  const loose = index.getSummaryBundle({ failOnCap: false });
  const strict = index.getSummaryBundle();
  assert.notStrictEqual(loose, strict);
  assert.strictEqual(index.getSummaryBundle(), strict);
});

test("custom commits or budgets bypass the cache", () => {
  const index = createLocalCodeIndex(repo());
  const a = index.getSummaryBundle({ failOnCap: false });
  assert.notStrictEqual(
    index.getSummaryBundle({ failOnCap: false, budgets: { router_target: 900 } }),
    a
  );
});

test("invalidateSummaryCache drops both cached bundles and the next call recompiles", () => {
  const index = createLocalCodeIndex(repo());
  const loose = index.getSummaryBundle({ failOnCap: false });
  const strict = index.getSummaryBundle();
  index.invalidateSummaryCache();
  assert.notStrictEqual(index.getSummaryBundle({ failOnCap: false }), loose);
  assert.notStrictEqual(index.getSummaryBundle(), strict);
});
