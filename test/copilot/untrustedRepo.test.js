const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { execFileSync } = require("node:child_process");
const { createRepoReader } = require("../../src/copilot/rag/repoReader");
const { repoFingerprint } = require("../../src/copilot/rag/repoFingerprint");
const { createRunner } = require("../../src/copilot/rag/historyLookup");
const { redactSecrets } = require("../../src/copilot/rag/secretScan");
const { isSecretPath } = require("../../src/copilot/core/validation/pathPolicy");

test(
  "a connected folder cannot run programs or lead outside itself",
  { skip: process.platform === "win32" },
  async (t) => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "untrusted-"));
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    const repo = path.join(dir, "repo");
    fs.mkdirSync(repo);
    const git = (...args) => execFileSync("git", args, { cwd: repo, stdio: "pipe" });
    fs.writeFileSync(path.join(dir, "private.txt"), "outside");
    fs.writeFileSync(path.join(repo, "f.txt"), "one\n");
    fs.writeFileSync(path.join(repo, ".gitattributes"), "*.txt filter=x diff=x\n");
    fs.symlinkSync(path.join(dir, "private.txt"), path.join(repo, "link.md"));
    git("init", "-q");
    git("add", "-A");
    git("-c", "user.name=a", "-c", "user.email=a@b", "commit", "-qm", "one");
    fs.writeFileSync(path.join(repo, "f.txt"), "two\n");
    const marker = path.join(dir, "ran");
    for (const key of ["core.fsmonitor", "filter.x.clean", "diff.x.textconv", "diff.external"])
      git("config", key, `sh -c 'echo ${key} >> ${marker}; cat'`);

    const run = createRunner();
    await repoFingerprint(repo);
    for (const args of [
      ["show", "--no-color", "--patch", "HEAD", "--"],
      ["log", "-n", "1", "--shortstat", "--"],
      ["ls-files", "-z"],
    ])
      assert.equal((await run("git", args, { cwd: repo })).code, 0, args[0]);
    assert.equal(fs.existsSync(marker), false, "nothing the folder configured was run");

    const reader = createRepoReader({ repoDir: repo });
    await reader.brief();
    assert.match(JSON.stringify(await reader.read({ files: ["f.txt"] })), /two/);
    assert.doesNotMatch(JSON.stringify(await reader.read({ files: ["link.md"] })), /outside/);
  }
);

test("secrets without quotes and secret files by name are held back; code is not", () => {
  assert.match(redactSecrets("DB_PASSWORD=hunter2hunter2").text, /REDACTED/);
  assert.match(redactSecrets("  api_key: abc123def456 # live").text, /REDACTED/);
  for (const code of [
    "const token = readToken2();",
    "maxTokens: 12000",
    "apiKey: process.env.KEY_2",
  ])
    assert.equal(redactSecrets(code).text, code);
  for (const f of ["prod.tfvars", "my-service-account-1.json", ".htpasswd"])
    assert.equal(isSecretPath(f), true, f);
});
