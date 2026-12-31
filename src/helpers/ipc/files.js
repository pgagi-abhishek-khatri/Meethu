const { ipcMain } = require("electron");
const path = require("path");
const fs = require("fs");
const os = require("os");
const crypto = require("crypto");
const debugLogger = require("../debugLogger");

// Called with the IPCHandlers instance as `this`.
module.exports = function registerFiles({ resolveAllowedAudioPath }) {
  ipcMain.handle("export-note", async (event, noteId, format) => {
    try {
      const note = this.databaseManager.getNote(noteId);
      if (!note) return { success: false, error: "Note not found" };

      const { dialog } = require("electron");
      const fs = require("fs");
      const exportFormat =
        format === "txt"
          ? { name: "Text", extension: "txt" }
          : { name: "Markdown", extension: "md" };
      const safeName = (note.title || "Untitled").replace(/[/\\?%*:|"<>]/g, "-");

      const result = await dialog.showSaveDialog({
        defaultPath: `${safeName}.${exportFormat.extension}`,
        filters: [{ name: exportFormat.name, extensions: [exportFormat.extension] }],
      });

      if (result.canceled || !result.filePath) return { success: false };

      let exportContent;
      if (format === "txt") {
        const { markdownToPlainText } = await import("../markdownToPlainText.ts");
        exportContent = markdownToPlainText(note.content || "");
      } else {
        exportContent = note.enhanced_content || note.content;
      }

      fs.writeFileSync(result.filePath, exportContent, "utf-8");
      return { success: true };
    } catch (error) {
      debugLogger.error("Error exporting note", { error: error.message }, "notes");
      return { success: false, error: error.message };
    }
  });

  ipcMain.handle("export-transcript", async (event, noteId, format) => {
    try {
      const note = this.databaseManager.getNote(noteId);
      if (!note) return { success: false, error: "Note not found" };

      const segments = JSON.parse(note.transcript || "[]");
      if (!segments.length) return { success: false, error: "No transcript available" };

      const speakerMappings = this._buildSpeakerMappings(noteId);

      const { dialog } = require("electron");
      const fs = require("fs");
      const exportFormats = {
        txt: { name: "Text", extension: "txt" },
        srt: { name: "SubRip Subtitles", extension: "srt" },
        json: { name: "JSON", extension: "json" },
        md: { name: "Markdown", extension: "md" },
      };
      const exportFormat = exportFormats[format] || exportFormats.txt;
      const safeName = (note.title || "Untitled").replace(/[/\\?%*:|"<>]/g, "-");

      const result = await dialog.showSaveDialog({
        defaultPath: `${safeName}.${exportFormat.extension}`,
        filters: [{ name: exportFormat.name, extensions: [exportFormat.extension] }],
      });

      if (result.canceled || !result.filePath) return { success: false };

      const transcriptFormatter = require("../transcriptFormatter");
      let exportContent;
      if (format === "txt") {
        exportContent = transcriptFormatter.formatTxt(note, segments, speakerMappings);
      } else if (format === "srt") {
        exportContent = transcriptFormatter.formatSrt(segments, speakerMappings, note);
      } else if (format === "md") {
        exportContent = transcriptFormatter.formatMd(note, segments, speakerMappings);
      } else {
        exportContent = transcriptFormatter.formatJson(note, segments, speakerMappings);
      }

      fs.writeFileSync(result.filePath, exportContent, "utf-8");
      return { success: true };
    } catch (error) {
      debugLogger.error("Error exporting transcript", { error: error.message }, "notes");
      return { success: false, error: error.message };
    }
  });

  // Sweep ow-diarize-* orphans (a day old) left by crashes mid-diarization.
  try {
    const { getSafeTempDir, getPrivateTempDir } = require("../safeTempDir");
    const cutoff = Date.now() - 24 * 60 * 60 * 1000;
    for (const tempDir of new Set([getSafeTempDir(), getPrivateTempDir()])) {
      for (const f of fs.readdirSync(tempDir)) {
        if (!f.startsWith("ow-diarize-")) continue;
        try {
          if (fs.statSync(path.join(tempDir, f)).mtimeMs < cutoff)
            fs.unlinkSync(path.join(tempDir, f));
        } catch {}
      }
    }
  } catch {}

  ipcMain.handle("transcribe-audio-file", async (event, filePath, options = {}) => {
    // Uploads pass a requestId so cancel-upload-transcription can abort the
    // local decode; flows without one (voice drafts) register nothing.
    const { signal, release } = this._uploadCancelRegistry.register(options.requestId);
    try {
      if (typeof filePath !== "string") {
        return { success: false, error: "Invalid file path" };
      }
      const real = resolveAllowedAudioPath(filePath);
      if (!real) return { success: false, error: "File path not allowed" };
      return await this.transcribeLocalFile(real, { ...options, signal });
    } catch (error) {
      if (error?.name === "AbortError" || signal?.aborted) {
        debugLogger.debug("Local audio file transcription cancelled", {
          requestId: options.requestId,
        });
        return { success: false, error: "Cancelled", code: "UPLOAD_CANCELLED" };
      }
      debugLogger.error("Audio file transcription error", { error: error.message });
      return { success: false, error: error.message };
    } finally {
      release();
    }
  });

  ipcMain.handle("read-clipboard", async (event) => {
    return this.clipboardManager.readClipboard();
  });

  ipcMain.handle("write-clipboard", async (event, text) => {
    return this.clipboardManager.writeClipboard(text, event.sender);
  });

  // Voice drafts (chat input): persist a recorded buffer so the file-based
  // transcription pipeline (all providers) can consume it, then delete it.
  ipcMain.handle("save-temp-audio", async (_event, buffer) => {
    const tempPath = path.join(
      os.tmpdir(),
      `ow-voice-draft-${Date.now()}-${crypto.randomBytes(4).toString("hex")}.webm`
    );
    fs.writeFileSync(tempPath, Buffer.from(buffer));
    return { success: true, path: tempPath };
  });

  ipcMain.handle("delete-temp-audio", async (_event, tempPath) => {
    // Only files this handler family created are deletable.
    const resolved = path.resolve(tempPath);
    const validPrefix = path.join(os.tmpdir(), "ow-voice-draft-");
    if (!resolved.startsWith(validPrefix)) {
      return { success: false, error: "Invalid temp path" };
    }
    try {
      fs.unlinkSync(resolved);
    } catch {
      // Already gone — fine.
    }
    return { success: true };
  });
};
