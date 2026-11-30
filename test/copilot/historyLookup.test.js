const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { execFileSync } = require("node:child_process");
const {
  createHistoryLookup,
  createRunner,
  readHeadLine,
} = require("../../src/copilot/rag/historyLookup");
const { createSummaryTools } = require("../../src/copilot/rag/summaryTools");
const { buildTier0RouterCard } = require("../../src/copilot/rag/tier0Router");
const { countTokens } = require("../../src/copilot/rag/tokenizer");

const ok = (stdout) => ({ code: 0, stdout, stderr: "" });
const fake = (handler) => {
  const calls = [];
  const run = async (file, args) => (calls.push([file, ...args]), handler(file, args));
  return { run, calls };
};
const lookup = (handler, opts = {}) => {
  const f = fake(handler);
  return { ...f, h: createHistoryLookup({ repoDir: "/repo", run: f.run, ...opts }) };
};

const LOG_LINE = (i) =>
  `abc${String(i).padStart(4, "0")}\t2026-11-${String((i % 28) + 1).padStart(2, "0")}\tFix thing number ${i} in the billing flow`;

test("the runner never uses a shell and only runs allowlisted git and gh subcommands", async () => {
  const seen = [];
  const run = createRunner({
    execFile: (file, args, opts, cb) => (seen.push({ file, args, opts }), cb(null, "x", "")),
  });
  assert.equal((await run("git", ["log", "-n", "3"], { cwd: "/r" })).code, 0);
  assert.notEqual(seen[0].opts.shell, true);
  for (const bad of [
    ["git", ["push", "origin", "main"]],
    ["git", ["-c", "core.pager=sh", "log"]],
    ["git", ["log", "--output=/tmp/x"]],
    ["git", ["log", "--exec=rm"]],
    ["git", ["checkout", "main"]],
    ["rm", ["-rf", "/"]],
    ["sh", ["-c", "id"]],
    ["gh", ["pr", "merge", "1"]],
    ["gh", ["api", "-X", "DELETE", "/repos/x"]],
  ]) {
    const r = await run(...bad, { cwd: "/r" });
    assert.equal(r.code, -1, `${bad[0]} ${bad[1].join(" ")} must be refused`);
    assert.match(r.error, /not allowed/);
  }
  assert.equal(seen.length, 1, "refused commands never reach execFile");
});

test("recent(): subjects only, capped near 450 tokens, marked when cut", async () => {
  const lines = Array.from({ length: 200 }, (_, i) => LOG_LINE(i)).join("\n");
  const { h } = lookup(() => ok(lines));
  const r = await h.recent({ count: 200 });
  assert.equal(r.found, true);
  assert.ok(r.tokens <= 480, `${r.tokens} tokens`);
  assert.equal(r.truncated, true);
  assert.match(r.text, /abc0000/);
  assert.match(r.text, /more/);
});

test("recent(): clamps count and builds fixed arguments", async () => {
  const { h, calls } = lookup(() => ok(LOG_LINE(1)));
  await h.recent({ count: 9999 });
  const args = calls[0];
  assert.equal(args[0], "git");
  assert.ok(Number(args[args.indexOf("-n") + 1]) <= 30);
  assert.ok(args.includes("--no-color"));
});

test("commit(): validates the sha, and drops stat lines for secret files", async () => {
  const { h, calls } = lookup(() =>
    ok(
      "abc1234\tAdd payments\n src/pay.js | 4 ++--\n .env | 2 +-\n config/server.pem | 9 +++\n 3 files changed, 15 insertions(+), 2 deletions(-)"
    )
  );
  for (const bad of ["", "HEAD~1;rm -rf", "--output=x", "zzzz", "abc"]) {
    assert.equal((await h.commit({ sha: bad })).found, false, bad);
  }
  assert.equal(calls.length, 0, "an invalid sha never reaches git");
  const r = await h.commit({ sha: "abc1234" });
  assert.equal(r.found, true);
  assert.match(r.text, /src\/pay\.js/);
  assert.doesNotMatch(r.text, /\.env|server\.pem/);
});

test("file(): rejects traversal, absolute, option-like and secret paths", async () => {
  const { h, calls } = lookup(() => ok(LOG_LINE(1)));
  for (const bad of [
    "../etc/passwd",
    "/etc/passwd",
    "-n1",
    ".env",
    "config/.env.production",
    "keys/id_rsa",
    "a/../../b",
    "",
  ]) {
    assert.equal((await h.file({ path: bad })).found, false, bad);
  }
  assert.equal(calls.length, 0);
  const r = await h.file({ path: "src/billing.js" });
  assert.equal(r.found, true);
  assert.deepEqual(calls[0].slice(-2), ["--", "src/billing.js"]);
});

test("symbol(): needs a safe identifier; with a file it returns function-scoped hunks within the cap", async () => {
  const big = Array.from(
    { length: 400 },
    (_, i) => `+  line ${i} of the changed function body`
  ).join("\n");
  const { h, calls } = lookup(() => ok(`abc1234\tChange refund\n@@ -1,3 +1,400 @@\n${big}`));
  for (const bad of ["foo;rm", "a b", "$(id)", "", "x".repeat(200)]) {
    assert.equal((await h.symbol({ name: bad, path: "src/a.js" })).found, false, bad);
  }
  const r = await h.symbol({ name: "refund", path: "src/a.js" });
  assert.equal(r.found, true);
  assert.ok(r.tokens <= 940, `${r.tokens} tokens`);
  assert.equal(r.truncated, true);
  assert.ok(calls[0].includes("-L:refund:src/a.js"));
});

test("symbol() without a file lists the commits whose diff touched it", async () => {
  const { h, calls } = lookup(() => ok(LOG_LINE(1)));
  const r = await h.symbol({ name: "refund" });
  assert.equal(r.found, true);
  assert.ok(calls[0].some((a) => a === "-Grefund" || a === "-G"));
});

test("everything returned is redacted", async () => {
  const token = "ghp_" + "a1B2c3D4e5F6g7H8i9J0k1L2m3N4o5P6q7R8";
  const { h } = lookup(() => ok(`abc1234\t2026-11-01\tRotate token ${token} for deploy`));
  const r = await h.recent({});
  assert.doesNotMatch(r.text, /ghp_a1B2/);
  assert.ok(r.redactedCount >= 1);
});

test("prs(): reports gh missing or signed out instead of failing", async () => {
  const missing = lookup((file) =>
    file === "gh" ? { code: -1, stdout: "", stderr: "", error: "ENOENT" } : ok("")
  );
  assert.deepEqual((({ available, reason }) => ({ available, reason }))(await missing.h.prs({})), {
    available: false,
    reason: "gh_not_installed",
  });
  const out = lookup((file, args) =>
    args[0] === "auth"
      ? {
          code: 1,
          stdout: "",
          stderr: "You are not logged into any GitHub hosts. Run gh auth login",
        }
      : ok("")
  );
  assert.equal((await out.h.prs({})).reason, "gh_not_authenticated");
});

test("prs(): a compact list when gh works", async () => {
  const { h, calls } = lookup((file, args) =>
    args[0] === "auth"
      ? ok("")
      : ok(
          JSON.stringify([
            {
              number: 12,
              title: "Fix refunds",
              state: "MERGED",
              mergedAt: "2026-11-20T10:00:00Z",
              author: { login: "dev" },
            },
          ])
        )
  );
  const r = await h.prs({ state: "merged", limit: 5 });
  assert.equal(r.available, true);
  assert.match(r.text, /#12 .*Fix refunds/);
  assert.ok(calls.some((c) => c[0] === "gh" && c[1] === "pr" && c[2] === "list"));
});

test("summary tools expose history() and route to the lookup by kind", async () => {
  const { h } = lookup(() => ok(LOG_LINE(1)));
  const tools = createSummaryTools({ history: h });
  assert.equal((await tools.history({ kind: "recent" })).found, true);
  assert.equal((await tools.history({ kind: "nonsense" })).found, false);
  assert.equal(typeof createSummaryTools({}).history, "function");
  assert.equal((await createSummaryTools({}).history({ kind: "recent" })).found, false);
});

test("real git: recent, one commit, and file history on a temp repo", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "hist-"));
  const git = (...a) => execFileSync("git", a, { cwd: dir, stdio: "pipe" });
  git("init", "-q");
  git("config", "user.email", "t@t.t");
  git("config", "user.name", "T");
  fs.writeFileSync(path.join(dir, "a.js"), "function refund(a){ return a; }\n");
  git("add", ".");
  git("commit", "-qm", "Add refund");
  fs.writeFileSync(path.join(dir, "a.js"), "function refund(a){ return a * 2; }\n");
  git("commit", "-qam", "Double the refund");
  const h = createHistoryLookup({ repoDir: dir });
  const recent = await h.recent({ count: 5 });
  assert.match(recent.text, /Double the refund/);
  assert.match(recent.text, /Add refund/);
  const sha = execFileSync("git", ["rev-parse", "--short", "HEAD"], { cwd: dir }).toString().trim();
  assert.match((await h.commit({ sha })).text, /a\.js/);
  assert.match((await h.file({ path: "a.js" })).text, /Add refund/);
  assert.match((await h.symbol({ name: "refund", path: "a.js" })).text, /a \* 2/);
  assert.equal(readHeadLine(dir), `${sha} Double the refund`);
});

const cardArgs = (extra) => ({
  repoName: "r",
  components: [{ id: "c1", name: "api", primaryStack: "node" }],
  compIdMap: new Map([["c1", "C1"]]),
  features: [],
  accountedTotal: 1,
  totalDiscovered: 1,
  failOnCap: false,
  ...extra,
});

test("the card carries one HEAD line in its volatile suffix, not in the static prefix", () => {
  const card = buildTier0RouterCard(cardArgs({ headLine: "abc1234 Fix refund rounding" }));
  assert.match(card.volatileSuffix, /HEAD abc1234 Fix refund rounding/);
  assert.doesNotMatch(card.staticPrefix, /abc1234/);
  assert.ok(countTokens(card.volatileSuffix) <= 40);
  assert.equal(buildTier0RouterCard(cardArgs({})).volatileSuffix, "");
});

test("recentChangeEvidence: commits always, PRs only when asked, and a clear note when gh is unusable", async () => {
  const { recentChangeEvidence } = require("../../src/copilot/rag/historyLookup");
  const { h } = lookup((file, args) =>
    file === "gh" ? { code: -1, stdout: "", stderr: "", error: "ENOENT" } : ok(LOG_LINE(1))
  );
  const tools = createSummaryTools({ history: h });
  const plain = await recentChangeEvidence(tools, "what changed recently");
  assert.match(plain, /Recent commits/);
  assert.doesNotMatch(plain, /Pull requests/);
  const withPr = await recentChangeEvidence(tools, "what PRs merged recently?");
  assert.match(withPr, /Pull requests\n.*not_installed|Not available here \(gh_not_installed\)/s);
  assert.equal(await recentChangeEvidence(null, "x"), "");
});

test("the card and a repo summary bundle hold no commit or PR text beyond the HEAD line", async () => {
  const { createLocalCodeIndex } = require("../../src/copilot/rag/vectorlessCodeSearch");
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "hist-card-"));
  const git = (...a) => execFileSync("git", a, { cwd: dir, stdio: "pipe" });
  git("init", "-q");
  git("config", "user.email", "t@t.t");
  git("config", "user.name", "T");
  fs.mkdirSync(path.join(dir, "src"));
  fs.writeFileSync(
    path.join(dir, "src/a.js"),
    "function a(){ return 1; }\nmodule.exports = { a };\n"
  );
  fs.writeFileSync(path.join(dir, "package.json"), '{"name":"x"}');
  git("add", ".");
  git("commit", "-qm", "Initial import of billing");
  fs.writeFileSync(
    path.join(dir, "src/a.js"),
    "function a(){ return 2; }\nmodule.exports = { a };\n"
  );
  git("commit", "-qam", "UNIQUE_SECOND_COMMIT_SUBJECT");
  const bundle = createLocalCodeIndex(dir).getSummaryBundle({ failOnCap: false });
  assert.match(bundle.routerVolatile, /HEAD [0-9a-f]{7,} UNIQUE_SECOND_COMMIT_SUBJECT/);
  assert.doesNotMatch(bundle.routerStatic, /UNIQUE_SECOND_COMMIT_SUBJECT|Initial import/);
  assert.doesNotMatch(bundle.router.replace(bundle.routerVolatile, ""), /Initial import/);
});
