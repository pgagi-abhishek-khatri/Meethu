// The `copilot:code-*` channels: connect, refresh and read the meeting project's local code repositories.
const fs = require("fs");
const path = require("path");
const gitLocalAdapter = require("../rag/gitLocalAdapter");
const { resolveRegisteredRepo } = require("../core/validation/pathPolicy");
const { PROJECT_LIMITS } = require("../rag/config");

function registerCodeIpc({ handle, store, dialog, BrowserWindow, win, logError, str, codeRepos }) {
  const { freshSynth, registeredRepoDir, normalizeProjectId, evictUnusedRepoCaches, enrichRepo } =
    codeRepos;
  handle("code-repos-list", (projectId = null) => {
    const pid = normalizeProjectId(projectId);
    if (pid !== null && !Number.isFinite(pid)) return [];
    return store.codeRepos.list(pid).map(enrichRepo);
  });
  handle("code-repo-pick", async (projectId = null) => {
    const pid = normalizeProjectId(projectId);
    if (pid !== null && !Number.isFinite(pid)) return { ok: false, error: "Invalid project id." };
    const r = await dialog.showOpenDialog(
      win.webContents() ? BrowserWindow.fromWebContents(win.webContents()) : null,
      { properties: ["openDirectory"] }
    );
    if (r.canceled || !r.filePaths?.length) return { ok: false, canceled: true };
    const repoPath = r.filePaths[0];
    const existing = store.codeRepos.list(pid);
    const maxRepos = PROJECT_LIMITS.repos.maxPerProject;
    if (
      existing.length >= maxRepos &&
      !existing.some((x) => path.resolve(x.path) === path.resolve(repoPath))
    )
      return {
        ok: false,
        error: `A project can hold ${maxRepos} repositories. Remove one to connect another.`,
      };
    const synth = await freshSynth(repoPath, { force: true });
    if (!synth) return { ok: false, error: "Could not read selected folder." };
    const saved = store.codeRepos.upsert(
      synth.repoDir,
      path.basename(synth.repoDir),
      synth.codeIndex.stats,
      pid
    );
    return { ok: true, repo: saved ? enrichRepo(saved) : null };
  });
  handle("code-repo-refresh", async (repoDir, projectId = null) => {
    const pid = normalizeProjectId(projectId);
    if (pid !== null && !Number.isFinite(pid)) return { ok: false, error: "Invalid project id." };
    const root = resolveRegisteredRepo(repoDir, store.codeRepos.list(pid));
    const synth = root ? await freshSynth(root, { force: true }) : null;
    if (!synth) return { ok: false, error: "Repository folder not found." };
    const saved = store.codeRepos.upsert(
      synth.repoDir,
      path.basename(synth.repoDir),
      synth.codeIndex.stats,
      pid
    );
    return { ok: true, repo: saved ? enrichRepo(saved) : null };
  });
  handle("code-repo-remove", (id, projectId = undefined) => {
    const scoped = projectId !== undefined;
    const pid = scoped ? normalizeProjectId(projectId) : undefined;
    if (scoped && pid !== null && !Number.isFinite(pid)) return false;
    const target = store.codeRepos.list(pid).find((r) => String(r.id) === String(id));
    if (!target) return false;
    const res = store.codeRepos.remove(target.id, pid);
    if (!res?.changes) return false;
    evictUnusedRepoCaches([target.path]);
    return true;
  });
  handle("code-analyze", async (repoDir, query, topK = 6) => {
    const root = registeredRepoDir(repoDir);
    const synth = root ? await freshSynth(root) : null;
    if (!synth) return { ok: false, error: "Repository folder not found." };
    const res = synth.analyze(str(query, 1000), { topK: Math.min(Number(topK) || 6, 15) });
    return { ok: true, ...res };
  });
  handle("code-branches", (repoDir) => {
    const abs = registeredRepoDir(repoDir);
    if (!abs || !fs.existsSync(abs)) return { ok: false, branches: [] };
    return {
      ok: true,
      current: gitLocalAdapter.getCurrentBranch({ cwd: abs }),
      branches: gitLocalAdapter.listLocalBranches({ cwd: abs }),
    };
  });
  handle("code-diff", (repoDir, base, head) => {
    const abs = registeredRepoDir(repoDir);
    if (!abs || !fs.existsSync(abs)) return { ok: false, error: "Repository folder not found." };
    return {
      ok: true,
      ...gitLocalAdapter.getLocalDiff(str(base, 120) || "main", str(head, 120) || "HEAD", {
        cwd: abs,
        maxChars: 30000,
      }),
    };
  });
  handle("code-modules", async (repoDir) => {
    const root = registeredRepoDir(repoDir);
    const synth = root ? await freshSynth(root) : null;
    if (!synth) return { ok: false, modules: [] };
    return {
      ok: true,
      stats: synth.codeIndex.stats,
      modules: synth.codeIndex.modules.map((m) => ({
        relPath: m.relPath,
        language: m.language,
        totalLines: m.structure.totalLines,
        classes: m.structure.classes.map((c) => c.name),
        functions: m.structure.functions.map((f) => f.name),
        markdown: m.markdown,
      })),
    };
  });
  handle("code-context", async (repoDir) => {
    try {
      const root = registeredRepoDir(repoDir);
      const synth = root ? await freshSynth(root) : null;
      if (!synth) return { ok: false, error: "Repository folder not found." };
      const compiled = synth.compileContextFile({ maxModules: 500, maxChars: 240000 });
      const repoName = path.basename(synth.repoDir) || "repository";
      const fileName = `${repoName}-context.md`;
      const activeBranch = synth.gitRegistry.activeBranch;
      const summary = `Unified offline Code-to-MD context for ${repoName} (${activeBranch}) covering ${compiled.metrics.includedModules} modules (${compiled.metrics.compressionPct}% compressed).`;
      return {
        ok: true,
        fileName,
        activeBranch,
        summary,
        markdown: compiled.markdown,
        metrics: compiled.metrics,
      };
    } catch (error) {
      logError("Failed to compile single repository context file", error);
      return { ok: false, error: error?.message || "Failed to compile context file." };
    }
  });
  handle("code-context-download", async (repoDir) => {
    try {
      const root = registeredRepoDir(repoDir);
      const synth = root ? await freshSynth(root) : null;
      if (!synth) return { ok: false, error: "Repository folder not found." };
      const compiled = synth.compileContextFile({ maxModules: 500, maxChars: 240000 });
      const repoName = path.basename(synth.repoDir) || "repository";
      const defaultName = `${repoName}-context.md`;
      const targetWin = win.webContents() ? BrowserWindow.fromWebContents(win.webContents()) : null;
      const r = await dialog.showSaveDialog(targetWin, {
        defaultPath: defaultName,
        filters: [{ name: "Markdown", extensions: ["md"] }],
      });
      if (r.canceled || !r.filePath) return { ok: false, canceled: true };
      fs.writeFileSync(r.filePath, compiled.markdown, "utf8");
      return { ok: true, path: r.filePath };
    } catch (error) {
      logError("Failed to download repository context file", error);
      return { ok: false, error: error?.message || "Could not save file." };
    }
  });
  handle("code-summary-bundle", async (repoDir) => {
    try {
      const root = registeredRepoDir(repoDir);
      const synth = root ? await freshSynth(root) : null;
      if (!synth) return { ok: false, error: "Repository folder not found." };
      const bundle = synth.compileSummaryBundle({ failOnCap: false });
      return {
        ok: true,
        repoName: bundle.manifest.repoName,
        files: bundle.files,
        manifest: bundle.manifest,
        router: bundle.router,
        routerTokens: bundle.routerTokens,
        tokenizer: bundle.tokenizer,
        layerA: bundle.layerA,
        layerATokens: bundle.layerATokens,
        capExceeded: Boolean(bundle.manifest?.routerMetrics?.capExceeded),
      };
    } catch (error) {
      logError("Failed to build tiered repository summary bundle", error);
      return { ok: false, error: error?.message || "Failed to build summary bundle." };
    }
  });
  handle("code-tool-query", async (repoDir, toolName, ...args) => {
    try {
      const root = registeredRepoDir(repoDir);
      const synth = root ? await freshSynth(root) : null;
      const tools = synth?.codeIndex?.tools;
      if (!tools || typeof tools[toolName] !== "function") {
        return { ok: false, error: `Unknown summary lookup tool: ${String(toolName || "")}` };
      }
      return { ok: true, result: tools[toolName](...args) };
    } catch (error) {
      logError("Summary lookup tool failed", error);
      return { ok: false, error: error?.message || "Lookup failed." };
    }
  });
  handle("code-summary-export", async (repoDir) => {
    try {
      const root = registeredRepoDir(repoDir);
      const synth = root ? await freshSynth(root) : null;
      if (!synth) return { ok: false, error: "Repository folder not found." };
      const targetWin = win.webContents() ? BrowserWindow.fromWebContents(win.webContents()) : null;
      const r = await dialog.showOpenDialog(targetWin, {
        title: "Choose folder to export summary/",
        properties: ["openDirectory", "createDirectory"],
      });
      if (r.canceled || !r.filePaths?.length) return { ok: false, canceled: true };
      const outDir = path.join(r.filePaths[0], `${path.basename(synth.repoDir)}-summary`);
      const commits = gitLocalAdapter.getGitLog({ count: 15 }, { cwd: synth.repoDir });
      synth.codeIndex.writeSummaryBundle(outDir, { recentCommits: commits });
      return { ok: true, path: outDir };
    } catch (error) {
      logError("Failed to export tiered repository summary", error);
      return { ok: false, error: error?.message || "Could not export summary folder." };
    }
  });
  handle("code-read-slices", async (repoDir, sliceRequests = []) => {
    const root = registeredRepoDir(repoDir);
    const synth = root ? await freshSynth(root) : null;
    if (!synth?.codeIndex?.readFileSlices) return { ok: false, slices: [] };
    const safeReqs = Array.isArray(sliceRequests) ? sliceRequests.slice(0, 12) : [];
    return { ok: true, slices: synth.codeIndex.readFileSlices(safeReqs, { maxTokens: 4000 }) };
  });
}

module.exports = { registerCodeIpc };
