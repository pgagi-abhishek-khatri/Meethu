// On-demand recent-change lookup: last commits, one commit, a file's or symbol's history, open or merged PRs.
// Nothing here is put in the always-on repo card; the answer path asks for it when a question is about what changed.
//
// Safety, in order: (1) only `git log`/`git show` and `gh pr list|view` / `gh auth status` can run, and the runner
// refuses anything else; (2) arguments are an array handed to execFile, never a shell string; (3) every caller-supplied
// value is validated first (sha, relative non-secret path, identifier, clamped count); (4) the output is redacted and
// cut to a token cap before it is returned. Electron-free; `run` is injectable so tests need no git or gh.
const path = require("path");
const { execFile, execFileSync } = require("child_process");
const { countTokens } = require("./tokenizer");
const { redactSecrets } = require("./secretScan");
const { isSecretPath } = require("../core/validation/pathPolicy");
const { PR_CUE } = require("../core/trigger/recentChange");

const CAPS = { recent: 450, commit: 700, file: 600, symbol: 900, prs: 450 }; // tokens returned per call
const GIT_SUBCOMMANDS = new Set(["log", "show", "ls-files"]); // read-only
const GH_COMMANDS = [
  ["pr", "list"],
  ["pr", "view"],
  ["auth", "status"],
];
// Options that write files, run programs or read arbitrary paths, even under an allowed subcommand.
const FORBIDDEN_OPTION =
  /^(--output|--exec|--ext-diff|--textconv|--upload-pack|--receive-pack|--work-tree|--git-dir|--open-files-in-pager|-O)/;
const SHA = /^[0-9a-f]{7,40}$/i;
const IDENT = /^[A-Za-z_$][\w$.]{0,79}$/;
const TIMEOUT_MS = 5000;
const MAX_BUFFER = 1024 * 1024;

function allowed(file, args) {
  if (!Array.isArray(args) || args.some((a) => typeof a !== "string")) return false;
  if (file === "git")
    return GIT_SUBCOMMANDS.has(args[0]) && !args.some((a) => FORBIDDEN_OPTION.test(a));
  if (file === "gh") return GH_COMMANDS.some(([a, b]) => args[0] === a && args[1] === b);
  return false;
}

// run(file, args, { cwd }) -> { code, stdout, stderr, error? }. Never rejects.
function createRunner({ execFile: exec = execFile } = {}) {
  return (file, args, { cwd = process.cwd(), timeoutMs = TIMEOUT_MS } = {}) =>
    new Promise((resolve) => {
      if (!allowed(file, args)) {
        resolve({
          code: -1,
          stdout: "",
          stderr: "",
          error: `${file} ${(args || []).slice(0, 2).join(" ")} is not allowed`,
        });
        return;
      }
      exec(
        file,
        args,
        {
          cwd,
          timeout: timeoutMs,
          maxBuffer: MAX_BUFFER,
          windowsHide: true,
          shell: false,
          encoding: "utf8",
          env: {
            ...process.env,
            GIT_PAGER: "cat",
            GIT_TERMINAL_PROMPT: "0",
            GH_PROMPT_DISABLED: "1",
            NO_COLOR: "1",
          },
        },
        (err, stdout, stderr) =>
          resolve({
            code: err ? (typeof err.code === "number" ? err.code : -1) : 0,
            stdout: String(stdout ?? ""),
            stderr: String(stderr ?? ""),
            ...(err
              ? { error: err.code === "ENOENT" ? "ENOENT" : String(err.message).slice(0, 200) }
              : {}),
          })
      );
    });
}

const clampCount = (n, def, max) => Math.max(1, Math.min(Number(n) || def, max));

// A path inside the repo that is not a credential file; it goes after `--` so it can never be read as an option.
function safeRelPath(p) {
  if (typeof p !== "string" || !p || p.includes("\0") || p.startsWith("-")) return null;
  if (path.isAbsolute(p) || /^[a-zA-Z]:/.test(p)) return null;
  const segs = p.split(/[\\/]+/);
  if (segs.includes("..") || isSecretPath(p)) return null;
  return p;
}

const STAT = /(\d+) files? changed(?:, (\d+) insertions?\(\+\))?(?:, (\d+) deletions?\(-\))?/;
const compactStat = (m) => `(${m[1]} files${m[2] ? ` +${m[2]}` : ""}${m[3] ? ` -${m[3]}` : ""})`;
const tabs = (s) => s.replace(/\t/g, " ");
// "src/a.js | 4 ++--" for a credential file is dropped, so a stat never names one.
const statPath = /^\s*(\S.*?)\s+\|\s+\S/;
const hiddenStatLine = (line) => {
  const m = statPath.exec(line);
  return Boolean(m && isSecretPath(m[1].trim()));
};

// Redacts, then keeps whole lines until the cap, with the "+N more" marker counted inside it. A first line longer than
// the cap is cut by characters.
function fit(kind, lines, cap) {
  const joined = redactSecrets(lines.join("\n"));
  const all = joined.text.split("\n");
  const result = (text, truncated) => ({
    found: true,
    kind,
    text,
    tokens: countTokens(text),
    truncated,
    redactedCount: joined.count,
  });
  if (countTokens(all.join("\n")) <= cap) return result(all.join("\n"), false);
  const marker = (left) => `… +${left} more lines`;
  const kept = [];
  for (let i = 0; i < all.length; i++) {
    if (countTokens([...kept, all[i]].join("\n") + "\n" + marker(all.length - i - 1)) > cap) break;
    kept.push(all[i]);
  }
  if (!kept.length) kept.push(all[0].slice(0, cap * 3));
  return result(`${kept.join("\n")}\n${marker(all.length - kept.length)}`, true);
}

function parseLog(stdout) {
  const out = [];
  for (const raw of stdout.split("\n")) {
    const line = raw.trim();
    if (!line) continue;
    const stat = STAT.exec(line);
    if (stat && out.length) {
      out[out.length - 1] += ` ${compactStat(stat)}`;
      continue;
    }
    out.push(tabs(line));
  }
  return out;
}

function createHistoryLookup({ repoDir, run = createRunner(), caps = CAPS } = {}) {
  const git = (args) => run("git", args, { cwd: repoDir });
  const none = (reason) => ({ found: false, reason });
  const guard =
    (fn) =>
    async (opts = {}) => {
      try {
        return await fn(opts || {});
      } catch (error) {
        return none(`history_error: ${String(error?.message ?? error).slice(0, 120)}`);
      }
    };
  const PRETTY = "--pretty=format:%h%x09%ad%x09%s";

  const recent = guard(async ({ count = 10 } = {}) => {
    const n = clampCount(count, 10, 30);
    const r = await git([
      "log",
      "-n",
      String(n),
      "--no-color",
      "--no-merges",
      "--date=short",
      PRETTY,
      "--shortstat",
      "--",
    ]);
    if (r.code !== 0) return none("not_a_git_repo_or_no_commits");
    return fit("recent", parseLog(r.stdout), caps.recent);
  });

  const commit = guard(async ({ sha } = {}) => {
    if (typeof sha !== "string" || !SHA.test(sha)) return none("invalid_sha");
    const r = await git([
      "show",
      "--no-color",
      "--stat",
      "--stat-width=100",
      "--date=short",
      "--pretty=format:%h%x09%ad%x09%s%n%b",
      sha,
      "--",
    ]);
    if (r.code !== 0) return none("commit_not_found");
    const lines = r.stdout
      .split("\n")
      .filter((l) => l.trim() && !hiddenStatLine(l))
      .map((l) => tabs(l).slice(0, 200));
    return fit("commit", lines, caps.commit);
  });

  const file = guard(async ({ path: p, count = 5 } = {}) => {
    const rel = safeRelPath(p);
    if (!rel) return none("invalid_path");
    const n = clampCount(count, 5, 15);
    const r = await git([
      "log",
      "-n",
      String(n),
      "--no-color",
      "--date=short",
      PRETTY,
      "--shortstat",
      "--follow",
      "--",
      rel,
    ]);
    if (r.code !== 0 || !r.stdout.trim()) return none("no_history_for_path");
    return fit("file", parseLog(r.stdout), caps.file);
  });

  const symbol = guard(async ({ name, path: p, count = 3 } = {}) => {
    if (typeof name !== "string" || !IDENT.test(name)) return none("invalid_symbol");
    const n = clampCount(count, 3, 5);
    const base = ["log", "-n", String(n), "--no-color", "--date=short", PRETTY];
    if (p !== undefined && p !== "") {
      const rel = safeRelPath(p);
      if (!rel) return none("invalid_path");
      // -L follows one function through its history and prints only the hunks that touch it.
      const r = await git([...base, `-L:${name}:${rel}`]);
      if (r.code !== 0 || !r.stdout.trim()) return none("symbol_not_found_in_file");
      const lines = r.stdout
        .split("\n")
        .filter((l) => !/^(diff --git|index |--- |\+\+\+ )/.test(l));
      return fit("symbol", lines.map(tabs), caps.symbol);
    }
    const r = await git([...base, `-G${name.replace(/[.$]/g, "\\$&")}`, "--"]);
    if (r.code !== 0 || !r.stdout.trim()) return none("symbol_not_in_history");
    return fit("symbol", parseLog(r.stdout), caps.symbol);
  });

  const prs = guard(async ({ state = "all", limit = 10 } = {}) => {
    const auth = await run("gh", ["auth", "status"], { cwd: repoDir });
    if (auth.error === "ENOENT")
      return { found: false, available: false, reason: "gh_not_installed" };
    if (auth.code !== 0) return { found: false, available: false, reason: "gh_not_authenticated" };
    const st = ["open", "closed", "merged", "all"].includes(state) ? state : "all";
    const r = await run(
      "gh",
      [
        "pr",
        "list",
        "--state",
        st,
        "--limit",
        String(clampCount(limit, 10, 20)),
        "--json",
        "number,title,state,mergedAt,author",
      ],
      { cwd: repoDir }
    );
    if (r.code !== 0) return { found: false, available: true, reason: "gh_error" };
    let list;
    try {
      list = JSON.parse(r.stdout);
    } catch {
      return { found: false, available: true, reason: "gh_bad_output" };
    }
    const lines = (Array.isArray(list) ? list : []).map(
      (p) =>
        `#${p.number} ${p.title} [${p.state}${p.mergedAt ? ` ${String(p.mergedAt).slice(0, 10)}` : ""}]${p.author?.login ? ` @${p.author.login}` : ""}`
    );
    return {
      available: true,
      ...fit("prs", lines.length ? lines : ["No pull requests."], caps.prs),
    };
  });

  return { recent, commit, file, symbol, prs };
}

// "abc1234 Subject" of HEAD for the card's one volatile line. Synchronous, fixed arguments, empty when there is no repo.
function readHeadLine(repoDir) {
  try {
    const out = execFileSync("git", ["log", "-1", "--no-color", "--format=%h %s"], {
      cwd: repoDir,
      timeout: 3000,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
      shell: false,
    }).trim();
    return redactSecrets(out).text.slice(0, 120);
  } catch {
    return "";
  }
}

// The evidence block for a "what changed recently" question: recent commits, plus PRs when the question names them and gh
// is usable. Returns "" when there is nothing to add. `tools` is summaryTools (history()).
async function recentChangeEvidence(tools, query) {
  if (!tools || typeof tools.history !== "function") return "";
  const parts = [];
  const commits = await tools.history({ kind: "recent", count: 10 });
  if (commits.found) parts.push(`### Recent commits (read from git on demand)\n${commits.text}`);
  if (PR_CUE.test(String(query ?? ""))) {
    const prs = await tools.history({ kind: "prs", limit: 10 });
    parts.push(
      prs.found
        ? `### Pull requests (read through gh)\n${prs.text}`
        : `### Pull requests\nNot available here (${prs.reason ?? "unknown"}); say so instead of guessing.`
    );
  }
  return parts.length ? `## Recent changes\n${parts.join("\n\n")}` : "";
}

module.exports = { createHistoryLookup, createRunner, readHeadLine, recentChangeEvidence, CAPS };
