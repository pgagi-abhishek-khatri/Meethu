// The project file channels: add (picker or drag and drop), preview, download, read again. Files are copied into
// the app's own storage first; only those copies are ever deleted.
const fs = require("fs");
const path = require("path");
const { checkDroppedFile } = require("../core/validation/pathPolicy");
const { PROJECT_LIMITS, MB, classify: classifyFile, checkSize } = require("../rag/config");

function registerProjectFileIpc({
  handle,
  store,
  dialog,
  BrowserWindow,
  win,
  ingestor,
  ragLog,
  dir,
  logError,
}) {
  const filesRoot = path.join(dir, "copilot-files");
  const isManagedFile = (p) => {
    if (!p) return false;
    const rel = path.relative(filesRoot, path.resolve(p));
    return !!rel && !rel.startsWith("..") && !path.isAbsolute(rel);
  };
  const deleteManagedFile = (p) => {
    if (!isManagedFile(p)) return;
    try {
      fs.rmSync(p, { force: true });
    } catch (error) {
      logError("Could not remove a project file copy", error); // best effort, but not silent
    }
  };
  handle("project-download-file", async (id) => {
    const f = store.rag.file(Number(id));
    if (!f || !f.path || !fs.existsSync(f.path)) {
      return { ok: false, error: "File is no longer available on disk." };
    }
    const parentWin = win.webContents() ? BrowserWindow.fromWebContents(win.webContents()) : null;
    const res = await dialog.showSaveDialog(parentWin, {
      defaultPath: f.name || path.basename(f.path),
    });
    if (res.canceled || !res.filePath) {
      return { ok: false, canceled: true };
    }
    try {
      fs.copyFileSync(f.path, res.filePath);
      return { ok: true, path: res.filePath };
    } catch (error) {
      return { ok: false, error: error?.message || "Failed to save file." };
    }
  });
  handle("project-preview-file", async (id) => {
    const { classify, MIME, extOf } = require("../rag/config");
    const f = store.rag.file(Number(id));
    if (!f) return { ok: false, error: "File not found." };
    const kind = f.kind || classify(f.name) || "text";
    const mime = MIME[extOf(f.name)] || "text/plain";
    const exists = Boolean(f.path && fs.existsSync(f.path));

    if (kind === "office" || !exists) {
      const chunks = store.rag.fileChunks(f.id);
      if (!chunks.length) {
        return {
          ok: false,
          error: exists
            ? "Preview is not ready yet for this document."
            : "File is no longer available on disk.",
        };
      }
      return {
        ok: true,
        kind: "text",
        name: f.name,
        mime: "text/plain",
        text: chunks.map((c) => c.text).join("\n\n---\n\n"),
        truncated: false,
      };
    }

    try {
      if (kind === "text") {
        const MAX_TEXT = 200 * 1024;
        const stat = fs.statSync(f.path);
        const buf = fs.readFileSync(f.path);
        const truncated = stat.size > MAX_TEXT;
        return {
          ok: true,
          kind: "text",
          name: f.name,
          mime,
          text: (truncated ? buf.subarray(0, MAX_TEXT) : buf).toString("utf8"),
          truncated,
        };
      }
      if (kind === "pdf" || kind === "image" || kind === "audio" || kind === "video") {
        const MAX_MEDIA = 25 * 1024 * 1024;
        const stat = fs.statSync(f.path);
        if (stat.size > MAX_MEDIA) {
          const chunks = store.rag.fileChunks(f.id);
          if (chunks.length) {
            return {
              ok: true,
              kind: "text",
              name: f.name,
              mime: "text/plain",
              text: chunks.map((c) => c.text).join("\n\n---\n\n"),
              truncated: true,
            };
          }
          return { ok: false, error: "File is too large to preview inline. Use Download instead." };
        }
        const buf = fs.readFileSync(f.path);
        return {
          ok: true,
          kind,
          name: f.name,
          mime,
          dataBase64: buf.toString("base64"),
        };
      }
      return { ok: false, error: "Preview is not supported for this file type." };
    } catch (error) {
      return { ok: false, error: error?.message || "Could not load file preview." };
    }
  });
  handle("project-add-files", async (id) => {
    const r = await dialog.showOpenDialog(
      win.webContents() ? BrowserWindow.fromWebContents(win.webContents()) : null,
      {
        properties: ["openFile", "multiSelections"],
      }
    );
    if (r.canceled) return { added: 0, skipped: [] };
    return addPaths(id, r.filePaths);
  });
  // Files dropped on the Copilot page: only existing regular files are taken and copied into local managed storage.
  // Every limit is checked before the copy, so a file that can never be read is not copied into userData.
  // -> { added, skipped: [{ name, reason }] }
  const addPaths = (id, paths) => {
    const pid = Number(id);
    const files = [];
    const skipped = [];
    const lim = PROJECT_LIMITS.files;
    let count = store.rag.projectFileCount(pid);
    let bytes = store.rag.projectBytes(pid);
    for (const p of Array.isArray(paths) ? paths : []) {
      const name = path.basename(String(p));
      const skip = (reason) => skipped.push({ name, reason });
      if (files.length >= lim.maxPerAdd) {
        skip(`Only ${lim.maxPerAdd} files can be added at once.`);
        continue;
      }
      const check = checkDroppedFile(p);
      if (!check.ok) {
        logError(`Skipped dropped file (${check.reason})`, new Error(name));
        skip("Not a readable file (secrets, links and folders are skipped).");
        continue;
      }
      if (count >= lim.maxPerProject) {
        skip(`This project already has ${lim.maxPerProject} files, the most it can hold.`);
        continue;
      }
      let size = 0;
      try {
        size = fs.statSync(check.path).size;
      } catch (error) {
        logError("Could not read a dropped file's size", error);
        skip("Could not read the file.");
        continue;
      }
      const kind = classifyFile(name);
      const fits = kind
        ? checkSize(kind, size)
        : { ok: false, reason: "This file type is not supported yet." };
      if (!fits.ok) {
        skip(fits.reason);
        continue;
      }
      if (bytes + size > lim.maxProjectMB * MB) {
        skip(`The project would pass its ${lim.maxProjectMB / 1024} GB limit.`);
        continue;
      }
      count += 1;
      bytes += size;
      files.push(check.path);
    }
    const projectDir = path.join(filesRoot, String(pid));
    if (files.length) fs.mkdirSync(projectDir, { recursive: true });
    let added = 0;
    for (const p of files) {
      const base = path.basename(p);
      const safeName = base.replace(/[^a-zA-Z0-9._-]/g, "_");
      const localPath = path.join(projectDir, `${crypto.randomUUID().slice(0, 8)}-${safeName}`);
      try {
        fs.copyFileSync(p, localPath);
      } catch (error) {
        // Never index the original location: it is outside managed storage and was not vetted beyond the drop.
        logError("Failed to copy project file to local storage; skipping it", error);
        continue;
      }
      const targetPath = localPath;
      const f = store.projects.addFileRow(pid, targetPath, base);
      added += 1;
      ingestor.ingest(f).catch((error) => {
        ragLog({ event: "background_ingest_failed", file_id: f.id, error: error?.message });
      }); // reads, splits, embeds and summarises in the background; the page shows its progress
    }
    return { added, skipped };
  };
  handle("project-add-paths", addPaths);
  // Try a failed (or changed) file again.
  handle("project-reindex", (fileId) => {
    const f = store.rag.file(Number(fileId));
    if (!f) return false;
    ingestor.ingest(f).catch((error) => {
      ragLog({ event: "background_reindex_failed", file_id: f.id, error: error?.message });
    });
    return true;
  });
  return { deleteManagedFile, filesRoot };
}

module.exports = { registerProjectFileIpc };
