// `copilot:transcribe-audio`: voice typing in the copilot window. The host's speech-to-text first, then the
// OpenRouter analysis model.
const fs = require("fs");
const path = require("path");
const { createMedia } = require("../rag/media");
const { createAnalyzer } = require("../rag/analyzeClient");
const { connectionFor } = require("../config/connections");

function createVoiceInput({ settings, ffmpegPath, transcribeAudio, str, logError }) {
  return async (audioData, mimeType = "audio/webm") => {
    const MAX_AUDIO_BYTES = 25 * 1024 * 1024;
    let buffer = null;
    if (Buffer.isBuffer(audioData)) buffer = audioData;
    else if (audioData instanceof ArrayBuffer) buffer = Buffer.from(audioData);
    else if (ArrayBuffer.isView(audioData)) {
      buffer = Buffer.from(audioData.buffer, audioData.byteOffset, audioData.byteLength);
    }
    if (!buffer || buffer.length === 0) {
      return { ok: false, error: "No audio was recorded." };
    }
    if (buffer.length > MAX_AUDIO_BYTES) {
      return { ok: false, error: "Audio recording is too large (max 25 MB)." };
    }

    const mime = str(mimeType, 80) || "audio/webm";

    // 1. Try host app's local/configured transcription if provided.
    if (typeof transcribeAudio === "function") {
      try {
        const res = await transcribeAudio(buffer, mime);
        const text = typeof res?.text === "string" ? res.text.trim() : "";
        if (res?.ok && text) return { ok: true, text };
      } catch (err) {
        logError("Copilot host audio transcription failed; checking OpenRouter fallback", err);
      }
    }

    // 2. Fallback to Copilot's OpenRouter key + analysis model (supports input_audio).
    const st = settings.engine();
    const conn = connectionFor(st, "files");
    if (!conn) {
      return {
        ok: false,
        error: "Add your OpenRouter key in Settings to use voice input.",
      };
    }

    const voiceMedia = createMedia({ ffmpegPath });
    let tmpDir = null;
    try {
      let payloadBuf = buffer;
      let format = mime.includes("wav")
        ? "wav"
        : mime.includes("mpeg") || mime.includes("mp3")
          ? "mp3"
          : null;
      if (!format) {
        if (!voiceMedia.available()) {
          return {
            ok: false,
            error: "Audio converter (ffmpeg) is unavailable for voice input.",
          };
        }
        tmpDir = voiceMedia.makeDir();
        const ext = mime.includes("ogg") ? "ogg" : mime.includes("mp4") ? "m4a" : "webm";
        const rawPath = path.join(tmpDir, `voice.${ext}`);
        fs.writeFileSync(rawPath, buffer);
        const mp3Path = await voiceMedia.workingCopy("audio", rawPath, tmpDir);
        payloadBuf = fs.readFileSync(mp3Path);
        format = "mp3";
      }

      const analyzer = createAnalyzer({
        ...(st.analysisModel ? { model: st.analysisModel } : {}),
        ...conn,
      });
      const result = await analyzer.ask(
        [
          {
            type: "text",
            text: "Transcribe the spoken words in this audio accurately and verbatim. Output only the transcribed text, with no timestamps, labels, or commentary.",
          },
          {
            type: "input_audio",
            input_audio: {
              data: payloadBuf.toString("base64"),
              format,
            },
          },
        ],
        { maxTokens: 2000 }
      );
      const text = String(result?.text ?? "").trim();
      if (!text) {
        return { ok: false, error: "No speech was detected in the recording." };
      }
      return { ok: true, text };
    } catch (err) {
      logError("Copilot voice transcription failed", err);
      return {
        ok: false,
        error: err?.message || "Voice transcription failed.",
      };
    } finally {
      if (tmpDir) {
        try {
          fs.rmSync(tmpDir, { recursive: true, force: true });
        } catch (error) {
          logError("Could not remove the temporary voice folder", error); // best effort, but not silent
        }
      }
    }
  };
}

module.exports = { createVoiceInput };
