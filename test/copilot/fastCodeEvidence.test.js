const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const {
  createScientistSynthesizer,
} = require("../../src/copilot/core/answer/scientistSynthesizer");

function repo() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "fast-evidence-"));
  fs.mkdirSync(path.join(dir, "src"));
  for (let i = 0; i < 8; i++) {
    const body = Array.from(
      { length: 80 },
      (_, n) => `// refund policy step ${n} for module ${i}: validate the refund amount`
    ).join("\n");
    fs.writeFileSync(
      path.join(dir, `src/refund${i}.js`),
      `${body}\nfunction refund${i}(amount){ return amount; }\nmodule.exports = { refund${i} };\n`
    );
  }
  fs.writeFileSync(path.join(dir, "package.json"), '{"name":"x"}');
  return dir;
}

const maxFence = (md) =>
  Math.max(0, ...[...md.matchAll(/```markdown\n([\s\S]*?)\n```/g)].map((m) => m[1].length));

test("fast code evidence is 3 hits of at most ~600 chars", () => {
  const s = createScientistSynthesizer({ repoDir: repo(), useCache: false });
  const res = s.analyze("refund amount validation", { topK: 3, deep: false });
  assert.ok(res.evidence.codeHits.length <= 3);
  assert.ok(maxFence(res.markdown) <= 620, `a hit preview was ${maxFence(res.markdown)} chars`);
});

test("deep keeps the longer previews", () => {
  const s = createScientistSynthesizer({ repoDir: repo(), useCache: false });
  const res = s.analyze("refund amount validation", { topK: 8, deep: true });
  assert.ok(maxFence(res.markdown) > 620);
});
