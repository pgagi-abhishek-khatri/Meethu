const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const {
  createScientistSynthesizer,
  extractExplicitIdentifiers,
} = require("../../src/copilot/core/answer/scientistSynthesizer");

function repo() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "zero-match-"));
  fs.mkdirSync(path.join(dir, "src"));
  fs.writeFileSync(
    path.join(dir, "src/billing.js"),
    "function computeRefund(amount){ return amount; }\nmodule.exports = { computeRefund };\n"
  );
  fs.writeFileSync(path.join(dir, "package.json"), '{"name":"x"}');
  return path.join(dir);
}

test("explicit identifiers are picked out of a question; plain words are not", () => {
  assert.deepEqual(
    extractExplicitIdentifiers(
      "where is freshSynth used and what about compute_refund in src/billing.js?"
    ).sort(),
    ["compute_refund", "freshSynth", "src/billing.js"].sort()
  );
  assert.deepEqual(extractExplicitIdentifiers("how does refund validation work"), []);
});

test("a symbol that is not in the repo is reported, not papered over with unrelated hits", () => {
  const s = createScientistSynthesizer({ repoDir: repo(), useCache: false });
  const res = s.analyze("where is freshSynth defined and how does it refund");
  assert.deepEqual(res.evidence.missingSymbols, ["freshSynth"]);
  assert.match(
    res.markdown,
    /No matching symbol or file 'freshSynth' found in connected repository '/
  );
});

test("a symbol that exists is not reported", () => {
  const s = createScientistSynthesizer({ repoDir: repo(), useCache: false });
  const res = s.analyze("how does computeRefund work in src/billing.js");
  assert.deepEqual(res.evidence.missingSymbols, []);
  assert.doesNotMatch(res.markdown, /No matching symbol/);
});
