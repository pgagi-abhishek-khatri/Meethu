// Reads what the lookup plan (investigator.js) chose from a connected repository: whole files or line ranges, and
// recent commits with their diffs. Also gives the planner its view of the repository: the tracked files as a tree and
// the recent commit subjects.
//
// Safety: only files git tracks are read (an invented or ignored path is refused), never a credential file
// (pathPolicy), never a binary; text is redacted (secretScan) and capped. Git runs through historyLookup's runner
// (log/show/ls-files only, argument arrays, no shell). Electron-free; `run` and `fsImpl` are injectable for tests.
const fs = require("fs");
const path = require("path");
const { createRunner } = require("./historyLookup");
const { redactSecrets } = require("./secretScan");
const { isSecretPath } = require("../core/validation/pathPolicy");
const { formatTree } = require("./investigator");

const SKIP_EXT =
  /\.(png|jpe?g|gif|webp|ico|icns|svg|pdf|zip|gz|tgz|bz2|xz|7z|rar|jar|woff2?|ttf|otf|eot|mp[34]|wav|webm|mov|avi|bin|exe|dll|so|dylib|o|a|class|pyc|db|sqlite3?|parquet|pkl|onnx|gguf|lock)$/i;
const SKIP_NAME =
  /(^|\/)(package-lock\.json|yarn\.lock|pnpm-lock\.yaml|poetry\.lock|Cargo\.lock)$/i;
const MAX_FILE_BYTES = 600 * 1024;
const WHOLE_FILE_LINES = 220; // shorter files are read whole; longer ones by ranges
const BUDGET = {
  fast: { chars: 10000, commitChars: 3000, commits: 2 },
  deep: { chars: 22000, commitChars: 3500, commits: 3 },
};
const BRIEF_TTL_MS = 30000;

// Definitions found by their opening line, for a file the code index has no outline of: "name (kind): start-end",
// each ending where the next one starts.
const DEF =
  /^\s*(?:export\s+)?(?:default\s+)?(?:async\s+)?(?:(def|class|function|func|fn|struct|interface|enum|type)\s+([A-Za-z_$][\w$]*)|(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*=\s*(?:async\s*)?(?:\([^)]*\)|[A-Za-z_$][\w$]*)\s*=>)/;
function scanOutline(lines) {
  const defs = [];
  lines.forEach((l, i) => {
    const m = DEF.exec(l);
    if (m) defs.push({ name: m[2] || m[3], kind: m[1] || "function", line: i + 1 });
  });
  return defs
    .slice(0, 120)
    .map(
      (d, i) => `${d.name} (${d.kind}): ${d.line}-${(defs[i + 1]?.line ?? lines.length + 1) - 1}`
    )
    .join("\n");
}

const numbered = (lines, start) => lines.map((l, i) => `${start + i}| ${l}`).join("\n");

function createRepoReader({
  repoDir,
  name = path.basename(repoDir),
  run = createRunner(),
  fsImpl = fs,
  now = Date.now,
}) {
  const git = (args) => run("git", args, { cwd: repoDir });
  let brief = null; // { at, head, tracked:Set, tree, commits }

  async function getBrief() {
    if (brief && now() - brief.at < BRIEF_TTL_MS) return brief;
    const [ls, log] = await Promise.all([
      git(["ls-files", "-z"]),
      git([
        "log",
        "-n",
        "15",
        "--no-color",
        "--no-merges",
        "--date=short",
        "--pretty=format:%h %ad %s",
      ]),
    ]);
    if (ls.code !== 0) return (brief = { at: now(), tracked: new Set(), tree: "", commits: "" });
    const tracked = new Set(
      ls.stdout
        .split("\0")
        .filter((p) => p && !SKIP_EXT.test(p) && !SKIP_NAME.test(p) && !isSecretPath(p))
    );
    return (brief = {
      at: now(),
      tracked,
      tree: formatTree([...tracked]),
      commits:
        log.code === 0
          ? redactSecrets(
              log.stdout
                .split("\n")
                .map((l) => l.slice(0, 160))
                .join("\n")
            ).text
          : "",
    });
  }

  const isTracked = (rel) => !!brief?.tracked.has(rel);

  function readText(rel) {
    if (!isTracked(rel)) return null;
    const abs = path.join(repoDir, rel);
    try {
      const st = fsImpl.statSync(abs);
      if (!st.isFile() || st.size > MAX_FILE_BYTES) return null;
      const buf = fsImpl.readFileSync(abs);
      if (buf.includes(0)) return null; // binary
      return redactSecrets(buf.toString("utf8")).text.split("\n");
    } catch {
      return null;
    }
  }

  // Diffs of one commit, without credential files' hunks, cut to `cap` characters.
  async function readCommit(sha, cap) {
    const r = await git([
      "show",
      "--no-color",
      "--stat",
      "--patch",
      "--unified=2",
      "--date=short",
      "--pretty=format:%h %ad %s%n%b",
      sha,
      "--",
    ]);
    if (r.code !== 0) return null;
    const parts = r.stdout.split(/\n(?=diff --git )/);
    const kept = parts.filter((p) => {
      const m = /^diff --git a\/(\S+)/.exec(p);
      return !m || (!isSecretPath(m[1]) && !SKIP_EXT.test(m[1]) && !SKIP_NAME.test(m[1]));
    });
    const text = redactSecrets(kept.join("\n")).text;
    return text.length > cap ? `${text.slice(0, cap)}\n… (diff cut)` : text;
  }

  // plan: { files, commits }; pickRanges(outlines) -> [{file,start,end}] for files too long to read whole;
  // outlineOf(rel) -> "name (kind): start-end" lines from the code index, or "".
  async function read(plan, { deep = false, pickRanges = null, outlineOf = () => "" } = {}) {
    await getBrief();
    const budget = deep ? BUDGET.deep : BUDGET.fast;
    const sections = [];
    const readLog = [];
    let used = 0;

    const texts = new Map();
    for (const rel of plan.files ?? []) {
      const lines = readText(rel);
      if (lines) texts.set(rel, lines);
    }
    // Long files: read the ranges the planner picks from their outlines (the code index's, else a scan of the file's
    // definitions); without an answer, their opening lines.
    const long = [...texts].filter(([, l]) => l.length > WHOLE_FILE_LINES);
    let ranges = [];
    if (long.length && pickRanges) {
      try {
        ranges = await pickRanges(
          long.map(([file, l]) => ({
            file,
            lines: l.length,
            outline: outlineOf(file) || scanOutline(l),
          }))
        );
      } catch {
        ranges = [];
      }
    }
    // The budget is shared in plan order: each file gets an even share of what is left, so one long file never
    // crowds out the rest, and a short file's unused share passes on to the next.
    let left = texts.size;
    for (const [rel, lines] of texts) {
      let allowance = Math.max(1500, Math.floor((budget.chars - used) / left--));
      if (budget.chars - used < 600) break;
      const picked = ranges.filter((r) => r.file === rel);
      const spans =
        lines.length <= WHOLE_FILE_LINES
          ? [{ start: 1, end: lines.length }]
          : picked.length
            ? picked
            : [{ start: 1, end: Math.min(lines.length, 120) }];
      for (const sp of spans) {
        if (allowance < 300) break;
        let end = sp.end;
        let body = numbered(lines.slice(sp.start - 1, end), sp.start);
        while (body.length > allowance && end > sp.start) {
          end = sp.start + Math.floor((end - sp.start) * 0.8);
          body = numbered(lines.slice(sp.start - 1, end), sp.start);
        }
        allowance -= body.length;
        used += body.length;
        sections.push(`[${name}/${rel} · L${sp.start}-L${end}]\n${body}`);
        readLog.push({ repo: name, file: rel, lines: `L${sp.start}-L${end}` });
      }
    }

    let commitsRead = 0;
    for (const sha of (plan.commits ?? []).slice(0, budget.commits)) {
      const diff = await readCommit(sha, budget.commitChars);
      if (!diff) continue;
      commitsRead++;
      const subject = diff.split("\n")[0].slice(0, 120);
      sections.push(`[commit ${subject}]\n${diff}`);
      readLog.push({ repo: name, file: `commit ${sha}`, lines: "diff" });
    }
    return { sections, read: readLog, commitsRead, recentList: brief?.commits ?? "" };
  }

  return {
    name,
    brief: getBrief,
    isTracked,
    read,
  };
}

module.exports = { createRepoReader, scanOutline, WHOLE_FILE_LINES };
