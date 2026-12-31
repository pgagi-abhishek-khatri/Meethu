const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");

const root = path.join(__dirname, "../..");
const builder = require("../../electron-builder.json");
const { buildPackagedEnv } = require("../../scripts/afterPack");

test("an installer never carries a provider key", () => {
  assert.ok(!JSON.stringify([builder.files, builder.extraResources]).includes('".env"'));
  const env = buildPackagedEnv({
    OPENROUTER_API_KEY: "secret",
    SONIOX_API_KEY: "secret",
    GOOGLE_CALENDAR_CLIENT_ID: "public",
  });
  assert.equal(env, "GOOGLE_CALENDAR_CLIENT_ID=public\n");
});

test("updates come only from the repo releases are published to", () => {
  assert.equal(`${builder.publish.owner}/${builder.publish.repo}`, "pgagi-abhishek-khatri/Meethu");
  const updater = fs.readFileSync(path.join(root, "src/updater.js"), "utf8");
  assert.doesNotMatch(updater, /setFeedURL\(/);
});

test("every downloadable speech model carries a checksum", () => {
  const registry = require("../../src/models/modelRegistryData.json");
  for (const model of [
    ...Object.values(registry.whisperModels),
    ...Object.values(registry.parakeetModels),
  ]) {
    assert.match(model.sha256 ?? "", /^[a-f0-9]{64}$/, model.downloadUrl);
  }
});

// devDependencies are left out of installers, so anything required at runtime must not be one.
test("every package the main process requires ships with the app", () => {
  const { dependencies } = require("../../package.json");
  const { builtinModules } = require("node:module");
  const optional = new Set(["electron", "canvas", "AppKit"]);
  const files = ["main.js", "preload.js", "src/updater.js"];
  for (const dir of ["src/helpers", "src/copilot", "src/workers"]) {
    for (const file of fs.readdirSync(path.join(root, dir), { recursive: true })) {
      if (file.endsWith(".js")) files.push(path.join(dir, file));
    }
  }
  const missing = new Set();
  for (const file of files) {
    const source = fs.readFileSync(path.join(root, file), "utf8");
    for (const [, id] of source.matchAll(/\b(?:require|import)\(\s*["']([^."'][^"']*)["']\s*\)/g)) {
      const name = id
        .split("/")
        .slice(0, id.startsWith("@") ? 2 : 1)
        .join("/");
      if (id.startsWith("node:") || builtinModules.includes(name) || optional.has(name)) continue;
      if (!dependencies[name]) missing.add(`${name} (${file})`);
    }
  }
  assert.deepEqual([...missing], []);
});

test("installers carry licence notices, including renderer libraries", () => {
  const notices = require("../../scripts/lib/third-party-notices").buildNotices();
  for (const expected of ["OpenWhispr", "FFmpeg", "## react@", "## ws@"]) {
    assert.ok(notices.includes(expected), expected);
  }
});
