// The connected local code repositories: a cached offline index per repo (rebuilt when the repo moves) and the
// `localCode` lane the engine reads. 100% local: 0 vectors, 0 GitHub API.
const crypto = require("crypto");
const fs = require("fs");
const path = require("path");
const { createRepoReader } = require("../rag/repoReader");
const { createScientistSynthesizerAsync } = require("../core/answer/scientistSynthesizer");
const gitLocalAdapter = require("../rag/gitLocalAdapter");
const { repoFingerprint } = require("../rag/repoFingerprint");
const { resolveRegisteredRepo } = require("../core/validation/pathPolicy");
const { recentChangeEvidence } = require("../rag/historyLookup");
const { isRecentChangeQuery } = require("../core/trigger/recentChange");

function createCodeRepos({ dir, store, projectIds, ragLog, logError }) {
  // ---- Local Vectorless Code Intelligence (100% offline, 0 vectors, 0 GitHub API) ----
  const MAX_CODE_SYNTHS = 8;
  const codeSynths = new Map(); // absRepoPath -> ScientistSynthesizer (insertion order = least recently built first)
  const codeFingerprints = new Map(); // absRepoPath -> fingerprint the cached index was built from
  const codeBuilds = new Map(); // absRepoPath -> in-flight freshSynth promise, so concurrent questions share one check
  const cachedSynth = (repoDir) => codeSynths.get(path.resolve(String(repoDir || ""))) || null;
  const repoReaders = new Map(); // absRepoPath -> repoReader (tree, commits, safe file reads for the lookup plan)
  const repoReader = (r) => {
    const abs = path.resolve(r.path);
    if (!repoReaders.has(abs))
      repoReaders.set(abs, createRepoReader({ repoDir: abs, name: r.name }));
    return repoReaders.get(abs);
  };
  // "name (function): 10-42" lines from the code index, so the planner can pick ranges of a long file.
  const outlineOf = (synth, rel) => {
    const st = synth?.codeIndex?.modules?.find((m) => m.relPath === rel)?.structure;
    if (!st) return "";
    const items = [
      ...(st.classes ?? []).map((x) => ({ ...x, kind: "class" })),
      ...(st.functions ?? []).map((x) => ({ ...x, kind: "function" })),
      ...(st.constants ?? []).map((x) => ({ ...x, kind: "const" })),
    ]
      .filter((x) => x.name && x.line)
      .sort((a, b) => a.line - b.line)
      .slice(0, 80);
    return items.map((x) => `${x.name} (${x.kind}): ${x.line}-${x.endLine ?? x.line}`).join("\n");
  };
  const remember = (abs, synth) => {
    codeSynths.delete(abs);
    codeSynths.set(abs, synth);
    while (codeSynths.size > MAX_CODE_SYNTHS) {
      const oldest = codeSynths.keys().next().value;
      codeSynths.delete(oldest);
      codeFingerprints.delete(oldest);
    }
  };
  const summaryDirFor = (abs) =>
    path.join(
      dir,
      "copilot-code-summaries",
      crypto.createHash("sha256").update(abs).digest("hex").slice(0, 16)
    );
  // The index follows the repo: compare a cheap fingerprint first and rebuild (in time slices) only when it moved.
  const freshSynth = (repoDir, { force = false } = {}) => {
    const abs = path.resolve(String(repoDir || ""));
    if (!abs || !fs.existsSync(abs)) return Promise.resolve(null);
    if (codeBuilds.has(abs)) {
      if (!force) return codeBuilds.get(abs);
      return codeBuilds
        .get(abs)
        .catch(() => null)
        .then(() => freshSynth(abs, { force: true }));
    }
    const job = (async () => {
      const fp = await repoFingerprint(abs);
      const stale =
        force || !codeSynths.has(abs) || (fp !== null && codeFingerprints.get(abs) !== fp);
      if (!stale) return codeSynths.get(abs);
      const synth = await createScientistSynthesizerAsync({
        repoDir: abs,
        maxFiles: 4000,
        db: store.db || null,
        log: ragLog,
      });
      try {
        if (typeof synth.codeIndex?.writeSummaryBundle === "function") {
          const commits = gitLocalAdapter.getGitLog({ count: 15 }, { cwd: abs });
          synth.codeIndex.writeSummaryBundle(summaryDirFor(abs), { recentCommits: commits });
        }
      } catch (error) {
        logError("Failed to persist tiered summary bundle", error);
      }
      remember(abs, synth);
      codeFingerprints.set(abs, fp);
      return synth;
    })().finally(() => codeBuilds.delete(abs));
    codeBuilds.set(abs, job);
    return job;
  };
  // Renderer-supplied repo paths are honoured only for repos the user added through the folder picker.
  const registeredRepoDir = (repoDir) => resolveRegisteredRepo(repoDir, store.codeRepos.listAll());
  const normalizeProjectId = (value) => {
    if (value == null) return null;
    const pid = Number(value);
    return Number.isFinite(pid) ? pid : Number.NaN;
  };
  const evictUnusedRepoCaches = (paths) => {
    const remaining = new Set(store.codeRepos.listAll().map((r) => path.resolve(r.path)));
    for (const p of paths) {
      const abs = path.resolve(p);
      if (!remaining.has(abs)) {
        codeSynths.delete(abs);
        codeFingerprints.delete(abs);
      }
    }
  };
  // Code repos are scoped to the meeting's project (or the ticked ones). With no project, none: a meeting never
  // borrows another product's repo (an Kivara call got "this is an investment fund app" from the only global repo).
  const localCodeRepos = () => store.codeRepos.listForProjects(projectIds());
  const enrichRepo = (r) => {
    const abs = path.resolve(r.path);
    const activeBranch = fs.existsSync(abs) ? gitLocalAdapter.getCurrentBranch({ cwd: abs }) : null;
    return { ...r, activeBranch };
  };

  const localCode = {
    hasRepos: () => localCodeRepos().length > 0,
    catalogPrefix: () => {
      const repos = localCodeRepos();
      if (!repos.length) return "";
      const sections = [
        "Connected local code repositories (Tier 0 Static Router Prefix — for more detail, ask for a deeper pass with NEED: deep(...)):",
      ];
      for (const r of repos) {
        const exists = fs.existsSync(r.path);
        const header = `- ${r.name} (${r.path})`;
        sections.push(header);
        if (exists) {
          freshSynth(r.path).catch((error) => logError("Background repo refresh failed", error));
          const synth = cachedSynth(r.path);
          if (synth?.codeIndex) {
            const bundle =
              typeof synth.compileSummaryBundle === "function"
                ? synth.compileSummaryBundle({ failOnCap: false })
                : null;
            sections.push(
              bundle?.routerStatic ||
                bundle?.router ||
                bundle?.layerA ||
                synth.codeIndex.generateRepoMapMarkdown({ maxModules: 25 })
            );
          }
        }
      }
      return sections.join("\n");
    },
    catalogVolatile: () => {
      const repos = localCodeRepos();
      if (!repos.length) return "";
      const out = [];
      for (const r of repos) {
        const synth = cachedSynth(r.path);
        const bundle =
          typeof synth?.compileSummaryBundle === "function"
            ? synth.compileSummaryBundle({ failOnCap: false })
            : null;
        if (bundle?.routerVolatile) out.push(`${r.name}: ${bundle.routerVolatile}`);
      }
      return out.join("\n");
    },
    deciderCatalogLines: () => {
      const repos = localCodeRepos();
      const lines = [];
      for (const r of repos.slice(0, 3)) {
        const synth = cachedSynth(r.path);
        const feats = (synth?.codeIndex?.features || [])
          .slice(0, 8)
          .map((f) => `${f.fid || f.id}:${f.name}`)
          .join(", ");
        lines.push(`code:${r.name} [${feats || `${r.stats?.codeModules ?? 0} modules`}]`);
      }
      return lines;
    },
    catalog: () => {
      const repos = localCodeRepos();
      if (!repos.length) return "";
      const sections = [
        "Connected local code repositories (Tier 0 Router Card — always-loaded fast index; for more detail, ask for a deeper pass with NEED: deep(...)):",
      ];
      for (const r of repos) {
        const exists = fs.existsSync(r.path);
        const branch = exists ? gitLocalAdapter.getCurrentBranch({ cwd: r.path }) : "unknown";
        const header = `- ${r.name} (${r.path}, branch: ${branch}, ${r.stats?.codeModules ?? 0} modules)`;
        sections.push(header);
        if (exists) {
          // The catalog is built synchronously from the cached index; refresh in the background for the next one.
          freshSynth(r.path).catch((error) => logError("Background repo refresh failed", error));
          const synth = cachedSynth(r.path);
          if (synth?.codeIndex) {
            const bundle =
              typeof synth.compileSummaryBundle === "function"
                ? synth.compileSummaryBundle({ failOnCap: false })
                : null;
            const routerMd =
              bundle?.router ||
              bundle?.layerA ||
              synth.codeIndex.generateRepoMapMarkdown({ maxModules: 25 });
            sections.push(routerMd);
          }
        }
      }
      return sections.join("\n");
    },
    search: async (query, { deep = false, recent = false } = {}) => {
      const repos = localCodeRepos();
      if (!repos.length) return null;
      const sections = [];
      const files = [];
      const read = [];
      let commits = false;
      for (const r of repos) {
        const synth = await freshSynth(r.path);
        if (!synth) continue;
        const res = synth.analyze(query, { topK: deep ? 8 : 3, deep });
        // Commit and PR text is never on the card: it is read from git (and gh) only for a question about changes.
        const recentBlock =
          recent || isRecentChangeQuery(query)
            ? await recentChangeEvidence(synth.codeIndex?.tools, query)
            : "";
        if (recentBlock) commits = true;
        if (res?.markdown) {
          sections.push(recentBlock ? `${res.markdown}\n\n${recentBlock}` : res.markdown);
          for (const hit of res.evidence?.codeHits || []) {
            if (hit.relPath && !files.includes(hit.relPath)) files.push(hit.relPath);
          }
          // What was actually read from disk, for the card's evidence drawer.
          for (const sl of res.evidence?.deepSlices || []) {
            read.push({
              repo: r.name,
              file: sl.relPath,
              lines: `L${sl.lineStart}-L${sl.lineEnd}`,
            });
          }
        }
      }
      return sections.length
        ? {
            passages: sections.join("\n\n---\n\n").slice(0, deep ? 16000 : 12000),
            files,
            read,
            commits,
          }
        : null;
    },
    // The lookup planner's view of each connected repository: tracked files as a tree, recent commit subjects.
    brief: async () => {
      const out = [];
      for (const r of localCodeRepos()) {
        if (!fs.existsSync(r.path)) continue;
        const b = await repoReader(r).brief();
        if (b.tree) out.push({ name: r.name, tree: b.tree, commits: b.commits });
      }
      return out;
    },
    // Is this path a readable file of a connected repository (as of the last brief)?
    known: (rel) =>
      localCodeRepos().some((r) => repoReaders.get(path.resolve(r.path))?.isTracked(rel)),
    // Reads what the plan chose, from whichever connected repository has each file / commit.
    readPlanned: async (plan, { deep = false, pickRanges = null } = {}) => {
      const sections = [];
      const read = [];
      let commitsRead = 0;
      for (const r of localCodeRepos()) {
        if (!fs.existsSync(r.path)) continue;
        const reader = repoReader(r);
        await reader.brief();
        const files = (plan.files ?? []).filter((f) => reader.isTracked(f));
        if (!files.length && !(plan.commits ?? []).length && !plan.terms?.length) continue;
        const synth = cachedSynth(r.path);
        const res = await reader.read(
          { files, commits: plan.commits ?? [], terms: plan.terms ?? [] },
          { deep, pickRanges, outlineOf: (rel) => outlineOf(synth, rel) }
        );
        sections.push(...res.sections);
        read.push(...res.read);
        commitsRead += res.commitsRead;
      }
      return sections.length
        ? {
            passages: `[READ FROM THE REPOSITORY as it is now, with line numbers. Source code shows what is really built. A piece marked PROJECT NOTES (README, plan, rules file) only says what is intended: say the product does something only when source code shows it, and when notes and code differ, say both and which is which.]\n\n${sections.join("\n\n")}`,
            read,
            commits: commitsRead > 0,
          }
        : null;
    },
    readSlices: async (repoDir, sliceRequests) => {
      const root = registeredRepoDir(repoDir);
      const synth = root ? await freshSynth(root) : null;
      if (!synth?.codeIndex?.readFileSlices) return [];
      return synth.codeIndex.readFileSlices(sliceRequests);
    },
  };
  return {
    localCode,
    freshSynth,
    registeredRepoDir,
    normalizeProjectId,
    evictUnusedRepoCaches,
    enrichRepo,
  };
}

module.exports = { createCodeRepos };
