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

// READMEs, plans, agent rules: somebody's words about the product, not the product.
const PROSE_EXT = /\.(mdx?|markdown|txt|rst|adoc|org)$/i;
const NOT_PROOF = " · PROJECT NOTES: says what is intended or wanted, NOT proof that it is built";
const labelOf = (rel) => (PROSE_EXT.test(rel) ? NOT_PROOF : "");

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

const definedIn = (lines, start, end) =>
  lines
    .slice(start - 1, end)
    .map((l) => DEF.exec(l))
    .filter(Boolean)
    .map((m) => m[2] || m[3])
    .slice(0, 40)
    .join(", ");

// Files that contain the plan's words, read around those words: what the file tree could not show.
const FOUND = {
  files: 4,
  windows: 2,
  rest: 8,
  around: 10,
  chars: 6000,
  windowChars: 1500,
  nearChars: 1800,
};
const SIDE_FILE =
  /(^|\/)(tests?|__tests__|e2e|locales?|lang|i18n|messages|fixtures)\/|\.(test|spec)\.\w+$/i;
// "doNotTrack" also finds "data-do-not-track" and "Do Not Track".
const termPattern = (term) =>
  String(term)
    .replace(/([a-z0-9])([A-Z])/g, "$1 $2")
    .match(/[A-Za-z0-9]+/g)
    ?.join("[^A-Za-z0-9]{0,3}") ?? "";

// Where most of the words stand together, not the import at the top of the file.
function byDensity(hits) {
  const all = hits.flatMap((h) => h.lines.slice(0, 40).map((line) => ({ line, weight: h.weight })));
  const near = (line) =>
    all.reduce((sum, h) => sum + (Math.abs(h.line - line) <= FOUND.around ? h.weight : 0), 0);
  return [...new Set(all.map((h) => h.line))]
    .map((line) => ({ line, score: near(line) }))
    .sort((a, b) => b.score - a.score || a.line - b.line)
    .map((h) => h.line);
}

// The repository's own files that these lines import (JS/TS and Python), matched by the end of their path.
const IMPORT =
  /\b(?:from|require\(|import\(?)\s*["']([^"'\n]+)["']|^\s*(?:from\s+([\w.]+)\s+import\b|import\s+([\w.]+)\s*$)/gm;
function importedFiles(texts, tracked) {
  const wanted = new Set();
  for (const lines of texts)
    for (const m of lines.join("\n").matchAll(IMPORT)) {
      const spec = (m[1] ?? (m[2] ?? m[3]).replace(/^\.+/, "").replace(/\./g, "/"))
        .replace(/^(?:@\/|~\/|(?:\.{1,2}\/)+)/, "")
        .replace(/\.\w{1,4}$/, "");
      if (spec) wanted.add(spec);
    }
  return new Set(
    [...tracked].filter((file) => {
      const parts = file.replace(/(?:\/(?:index|__init__))?\.\w+$/, "").split("/");
      return parts.some((_, i) => wanted.has(parts.slice(i).join("/")));
    })
  );
}

const tagIn = (refs) => /\btag: ([^,\s]+)/.exec(refs ?? "")?.[1] ?? "";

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
        "--pretty=format:%h %ad %s%x09%D",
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
                .map((l) => {
                  const [line, refs] = l.split("\t");
                  const tag = tagIn(refs);
                  return `${line.slice(0, 160)}${tag ? ` [released as ${tag}]` : ""}`;
                })
                .join("\n")
            ).text
          : "",
    });
  }

  const isTracked = (rel) => !!brief?.tracked.has(rel);

  function readText(rel) {
    if (!isTracked(rel)) return null;
    try {
      // A tracked link may point anywhere on this computer: only what really lies in the repo is read.
      const root = fsImpl.realpathSync(repoDir);
      const abs = fsImpl.realpathSync(path.join(repoDir, rel));
      if (!abs.startsWith(root + path.sep) || isSecretPath(path.relative(root, abs))) return null;
      const st = fsImpl.statSync(abs);
      if (!st.isFile() || st.size > MAX_FILE_BYTES) return null;
      const buf = fsImpl.readFileSync(abs);
      if (buf.includes(0)) return null; // binary
      return redactSecrets(buf.toString("utf8")).text.split("\n");
    } catch {
      return null;
    }
  }

  // "first released as v8.7.6", "not in any release yet", or "" in a repository that tags no releases.
  async function releaseOf(sha) {
    const refs = (args) => git(["log", "--simplify-by-decoration", "--pretty=%D", ...args]);
    const [own, later, any] = await Promise.all([
      git(["log", "-n", "1", "--pretty=%D", sha]),
      refs(["--ancestry-path", `${sha}..HEAD`]),
      refs(["-n", "1", "--tags"]),
    ]);
    if ([own, later, any].some((r) => r.code !== 0) || !tagIn(any.stdout)) return "";
    // newest first: the last tag is the first release that has it
    const tag =
      tagIn(own.stdout) || later.stdout.split("\n").map(tagIn).filter(Boolean).at(-1) || "";
    return tag ? `first released as ${tag}` : "not in any release yet";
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

  // [{ file, lines: [hit line numbers, the densest spot first] }], best file first. A word few files have says most.
  async function findTerms(terms) {
    const files = new Map();
    await Promise.all(
      terms.map(async (term) => {
        const pattern = termPattern(term);
        if (pattern.length < 3) return;
        const r = await git(["grep", "-n", "-I", "-i", "-E", "--no-color", "-e", pattern]);
        const hits = r.code === 0 ? r.stdout.split("\n") : [];
        const byFile = new Map();
        for (const h of hits) {
          const m = /^(.+?):(\d+):/.exec(h);
          if (m && isTracked(m[1])) byFile.set(m[1], [...(byFile.get(m[1]) ?? []), Number(m[2])]);
        }
        for (const [file, lines] of byFile) {
          const f = files.get(file) ?? { file, score: 0, hits: [] };
          const weight = (SIDE_FILE.test(file) ? 0.3 : 1) / Math.sqrt(byFile.size);
          f.score += weight;
          f.hits.push({ weight, lines });
          files.set(file, f);
        }
      })
    );
    return [...files.values()]
      .sort((a, b) => b.score - a.score || a.file.length - b.file.length)
      .map((f) => ({
        file: f.file,
        lines: byDensity(f.hits),
      }));
  }

  // plan: { files, commits, terms }; pickRanges(outlines) -> [{file,start,end}] for files too long to read whole;
  // outlineOf(rel) -> "name (kind): start-end" lines from the code index, or "".
  async function read(plan, { deep = false, pickRanges = null, outlineOf = () => "" } = {}) {
    await getBrief();
    const budget = deep ? BUDGET.deep : BUDGET.fast;
    const sections = [];
    const readLog = [];
    let used = 0;
    // The word search and the commits do not need the ranges the planner is asked for below: all start together.
    const foundP = findTerms(plan.terms ?? []).catch(() => []);
    const commitsP = (plan.commits ?? [])
      .slice(0, budget.commits)
      .map((sha) =>
        Promise.all([readCommit(sha, budget.commitChars), releaseOf(sha)]).catch(() => [null, null])
      );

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
        // Cut for room: name what the hidden part defines, or the model says "there is no test for that".
        const hidden = end < sp.end ? definedIn(lines, end + 1, sp.end) : "";
        if (hidden) body += `\n… L${end + 1}-L${sp.end} not shown here, they define: ${hidden}`;
        sections.push(`[${name}/${rel} · L${sp.start}-L${end}${labelOf(rel)}]\n${body}`);
        readLog.push({ repo: name, file: rel, lines: `L${sp.start}-L${end}` });
      }
    }

    // The words themselves, wherever they are and not shown above yet.
    let room = FOUND.chars;
    const found = await foundP;
    const best = found.slice(0, FOUND.files);
    // The answer is often one call away (the route hands the IP to a helper in another file): the best file that the
    // plan's own files import is read too.
    const near = importedFiles(texts.values(), brief.tracked);
    const next = found.find(
      (f) => near.has(f.file) && !best.includes(f) && !texts.has(f.file) && !SIDE_FILE.test(f.file)
    );
    if (next) {
      best.splice(2, 0, next);
      room += FOUND.nearChars;
    }
    for (const { file, lines: hits } of best) {
      const lines = readText(file);
      if (!lines) continue;
      const shown = readLog
        .filter((r) => r.file === file)
        .map((r) => r.lines.match(/\d+/g).map(Number));
      let windows = 0;
      for (const hit of hits) {
        if (windows >= FOUND.windows || room < 300) break;
        if (shown.some(([a, b]) => hit >= a && hit <= b)) continue;
        const start = Math.max(1, hit - FOUND.around);
        const end = Math.min(lines.length, hit + FOUND.around);
        // very long lines (generated files) are cut, so the hit itself always fits
        const body = numbered(
          lines.slice(start - 1, end).map((l) => l.slice(0, 200)),
          start
        ).slice(0, Math.min(FOUND.windowChars, room));
        shown.push([start, end]);
        windows++;
        room -= body.length;
        sections.push(`[${name}/${file} · L${start}-L${end}${labelOf(file)}]\n${body}`);
        readLog.push({ repo: name, file, lines: `L${start}-L${end}` });
      }
      // One line each for the rest: a setting is often read in one place and used in another.
      const rest = [...new Set(hits)]
        .filter((h) => !shown.some(([a, b]) => h >= a && h <= b))
        .slice(0, FOUND.rest)
        .sort((a, b) => a - b)
        .map((h) => `${h}| ${(lines[h - 1] ?? "").trim().slice(0, 160)}`)
        .join("\n");
      if (rest && room > rest.length) {
        room -= rest.length;
        sections.push(`[${name}/${file} · other lines with these words${labelOf(file)}]\n${rest}`);
      }
    }

    let commitsRead = 0;
    for (const [i, sha] of (plan.commits ?? []).slice(0, budget.commits).entries()) {
      const [diff, release] = await commitsP[i];
      if (!diff) continue;
      commitsRead++;
      const subject = diff.split("\n")[0].slice(0, 120);
      sections.push(`[commit ${subject}${release ? ` · ${release}` : ""}]\n${diff}`);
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
