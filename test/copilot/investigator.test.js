const test = require("node:test");
const assert = require("node:assert/strict");
const {
  normalizePlan,
  parseJson,
  formatTree,
  createInvestigator,
} = require("../../src/copilot/rag/investigator");
const { createRepoReader, scanOutline } = require("../../src/copilot/rag/repoReader");

test("planner: JSON is found inside a fence, invented paths and bad hashes are dropped, lists are capped", () => {
  const raw = parseJson(
    'Sure:\n```json\n{"question":" Is X done? ","needs":{"code":true,"docs":"yes"},"files":["./src/a.js","made/up.js","src/a.js","src/b.js"],"commits":["abc1234","not-a-sha"],"doc_queries":["x"]}\n```'
  );
  const p = normalizePlan(raw, { known: (f) => f.startsWith("src/") });
  assert.equal(p.question, "Is X done?");
  assert.deepEqual(p.needs, { code: true, changes: false, docs: false }, "only a real true counts");
  assert.deepEqual(p.files, ["src/a.js", "src/b.js"]);
  assert.deepEqual(p.commits, ["abc1234"]);
  assert.equal(normalizePlan({ needs: {} }), null, "no question, no plan");
  assert.equal(parseJson("no json here"), null);
});

test("planner: the call sends the tree, commits and lines, and a reply without a repo never asks for code", async () => {
  let body = null;
  const inv = createInvestigator({
    apiKey: "k",
    model: "m",
    fetchImpl: async (_url, init) => {
      body = JSON.parse(init.body);
      return new Response(
        JSON.stringify({
          choices: [
            {
              message: {
                content:
                  '{"question":"q?","needs":{"code":true,"changes":true},"files":["a.js"],"commits":["abc1234"]}',
              },
            },
          ],
        }),
        { status: 200, headers: { "content-type": "application/json" } }
      );
    },
  });
  const noRepo = await inv.plan({ lines: "USER: is it done?", repos: [] });
  assert.equal(noRepo.needs.code, false);
  assert.deepEqual(noRepo.files, []);
  await inv.plan({
    lines: "USER: is it done?",
    repos: [{ name: "app", tree: "src/: a.js", commits: "abc1234 x" }],
  });
  assert.match(body.messages[1].content, /Repository app \(files\):\nsrc\/: a.js/);
  assert.match(body.messages[1].content, /Recent commits in app/);
  assert.deepEqual(body.reasoning, { enabled: false });
});

test("tree: directories collapse to a count when the tree is too long, deepest first", () => {
  const paths = [
    "README.md",
    ...Array.from({ length: 200 }, (_, i) => `src/deep/nested/file${i}.js`),
    "src/index.js",
  ];
  const t = formatTree(paths, { maxChars: 300 });
  assert.match(t, /src\/deep\/nested\/ \(200 files\)/);
  assert.match(t, /src\/: index\.js/);
  assert.ok(t.length <= 302);
});

test("outline scan finds definitions and where each ends", () => {
  const o = scanOutline([
    "import x",
    "def a():",
    "  pass",
    "class B:",
    "  pass",
    "export const c = (x) => x",
  ]);
  assert.equal(o, "a (def): 2-3\nB (class): 4-5\nc (function): 6-6");
});

test("reader: only tracked, non-secret, non-binary files are read; long files by ranges; budget shared", async () => {
  const files = {
    "/r/src/short.js": "const a = 1;\nconst b = 2;",
    "/r/src/long.js": Array.from({ length: 500 }, (_, i) => `line ${i + 1}`).join("\n"),
    "/r/.env": "KEY=secret",
    "/r/img.bin": "a\0b",
  };
  const fsImpl = {
    statSync: (p) => ({ isFile: () => p in files, size: (files[p] ?? "").length }),
    readFileSync: (p) => Buffer.from(files[p]),
  };
  const run = async (_file, args) =>
    args[0] === "ls-files"
      ? { code: 0, stdout: ["src/short.js", "src/long.js", ".env", "img.bin"].join("\0") }
      : args[0] === "log"
        ? { code: 0, stdout: "abc1234 2026-11-30 Change" }
        : {
            code: 0,
            stdout:
              "abc1234 2026-11-30 Change\n\ndiff --git a/.env b/.env\n+KEY=x\ndiff --git a/src/short.js b/src/short.js\n+const b = 2;",
          };
  const reader = createRepoReader({ repoDir: "/r", name: "app", run, fsImpl });
  await reader.brief();
  assert.equal(reader.isTracked(".env"), false, "credential files are never offered or read");
  const asked = [];
  const res = await reader.read(
    { files: ["src/short.js", "src/long.js", "not/tracked.js", ".env"], commits: ["abc1234"] },
    { pickRanges: async (o) => (asked.push(...o), [{ file: "src/long.js", start: 300, end: 340 }]) }
  );
  assert.deepEqual(
    asked.map((o) => o.file),
    ["src/long.js"],
    "only the long file needs ranges"
  );
  assert.deepEqual(
    res.read.map((r) => `${r.file} ${r.lines}`),
    ["src/short.js L1-L2", "src/long.js L300-L340", "commit abc1234 diff"]
  );
  const all = res.sections.join("\n");
  assert.match(all, /300\| line 300/);
  assert.doesNotMatch(all, /KEY=/, "a credential file's diff is dropped");
  assert.match(all, /\+const b = 2;/);
});

test("planner: style and situation are kept; an unknown style is a plain fact; plans may read more files", () => {
  const files = Array.from({ length: 10 }, (_, i) => `src/f${i}.js`);
  const plan = normalizePlan({
    question: "How do we build it?",
    situation: "Proposing a feature.",
    style: "plan",
    files,
  });
  assert.equal(plan.style, "plan");
  assert.equal(plan.situation, "Proposing a feature.");
  assert.equal(plan.files.length, 8);
  const fact = normalizePlan({ question: "What is the limit?", style: "essay", files });
  assert.equal(fact.style, "fact");
  assert.equal(fact.files.length, 5);
});
