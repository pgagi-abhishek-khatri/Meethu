const { ipcMain, app, net, session } = require("electron");
const path = require("path");
const fs = require("fs");
const os = require("os");
const crypto = require("crypto");
const debugLogger = require("../debugLogger");
const { createResponseError, toFailure } = require("../cloudResponseError");
const { ipcErrorFields } = require("../ipcErrorFields");
const {
  PROVIDER_ERROR_CODES,
  providerHttpError,
  providerError,
  asProviderError,
  redactProviderBody,
} = require("../providerHttpErrors");
const { transcribeWithGemini } = require("../geminiTranscription");
const { providerContentType, prepareProviderUpload } = require("../providerUploadAudio");
const { createAbortError } = require("../abortError");
const { applyMeethuOriginHeader } = require("../sessionHeaders");
const {
  CLOUD_UPLOAD_TIMEOUT_MS,
  CLOUD_CHUNK_MAX_ATTEMPTS,
  CLOUD_CHUNK_GLOBAL_CONCURRENCY,
  CLOUD_CHUNK_MAX_TEARDOWN_REFUNDS,
  CLOUD_CHUNK_MAX_LOSS_RATIO,
  SILENT_CHUNK,
  FATAL_CHUNK_CODES,
  isTransientChunkError,
  isNetworkLevelFailure,
  isConnectionPoisoningFailure,
  isTeardownCollateral,
  summarizeChunkResults,
  assembleChunkTranscript,
  chunkRetryDelayMs,
  abortableSleep,
  createTeardownGate,
  createUploadSlots,
  withoutChunkAnalytics,
} = require("../cloudChunkPolicy");
const { formatTimestamp: formatDiarTime } = require("../speakerMerge");
const { timestampRequestFields, mapVerboseSegments } = require("../uploadTimestamps");

// Classified errors show the provider's display name; routes only carry its id.
const transcriptionProviderName = (id) =>
  require("../../models/modelRegistryData.json").transcriptionProviders.find((p) => p.id === id)
    ?.name || id;
// Which diarization dialect a resolved endpoint speaks, for Custom endpoints
// that front a known provider. Null when the host offers no known dialect.
const diarizationHost = (endpoint) => {
  try {
    const host = new URL(endpoint).hostname;
    if (host === "mistral.ai" || host.endsWith(".mistral.ai")) return "mistral";
    if (host === "openai.com" || host.endsWith(".openai.com")) return "openai";
  } catch {}
  return null;
};

const MISTRAL_TRANSCRIPTION_URL = "https://api.mistral.ai/v1/audio/transcriptions";

const XAI_STT_URL = "https://api.x.ai/v1/stt";

// Route caps vary by provider (Gemini's inline-base64 limit is the lowest), so
// the message reports the cap that actually applied.
const byokSizeCapError = (sizeCapBytes) =>
  `File too large. Maximum size for bring-your-own-key is ${Math.floor(sizeCapBytes / (1024 * 1024))} MB.`;

const CLOUD_INLINE_LIMIT = 4 * 1024 * 1024;
const CLOUD_CHUNK_SEGMENT_SECONDS = 240;

// Chunk retries need their own connection pool: recovering a wedged chunk pool
// must not abort an unrelated inline upload that has no collateral retry path.
const CLOUD_CHUNK_UPLOAD_SESSION_PARTITION = "ow-cloud-chunk-uploads";
const CLOUD_INLINE_UPLOAD_SESSION_PARTITION = "ow-cloud-uploads";
const cloudUploadSlots = createUploadSlots(CLOUD_CHUNK_GLOBAL_CONCURRENCY);
const shouldDropUploadPool = createTeardownGate();
const cloudUploadSessions = new Map();

function getCloudUploadSession(partition) {
  if (!cloudUploadSessions.has(partition)) {
    const uploadSession = session.fromPartition(partition);
    applyMeethuOriginHeader(uploadSession);
    cloudUploadSessions.set(partition, uploadSession);
  }
  return cloudUploadSessions.get(partition);
}

function getChunkCloudUploadSession() {
  return getCloudUploadSession(CLOUD_CHUNK_UPLOAD_SESSION_PARTITION);
}

function getInlineCloudUploadSession() {
  return getCloudUploadSession(CLOUD_INLINE_UPLOAD_SESSION_PARTITION);
}

// Counts initiated pool drops so a chunk can tell whether its failure was
// collateral from a teardown that happened while its body was on the wire.
let uploadPoolTeardowns = 0;

async function dropUploadConnections(force = false) {
  if (!shouldDropUploadPool(force)) return;
  uploadPoolTeardowns++;
  try {
    await getChunkCloudUploadSession().closeAllConnections();
  } catch {
    // pool teardown is best-effort
  }
}

function buildMultipartBody(fileBuffer, fileName, contentType, fields = {}) {
  const boundary = `----Meethu${Date.now()}`;
  const parts = [];

  parts.push(
    `--${boundary}\r\n` +
      `Content-Disposition: form-data; name="file"; filename="${fileName}"\r\n` +
      `Content-Type: ${contentType}\r\n\r\n`
  );
  parts.push(fileBuffer);
  parts.push("\r\n");

  for (const [name, value] of Object.entries(fields)) {
    if (value != null) {
      parts.push(
        `--${boundary}\r\n` +
          `Content-Disposition: form-data; name="${name}"\r\n\r\n` +
          `${value}\r\n`
      );
    }
  }

  parts.push(`--${boundary}--\r\n`);

  const bodyParts = parts.map((p) => (typeof p === "string" ? Buffer.from(p) : p));
  return { body: Buffer.concat(bodyParts), boundary };
}

async function postMultipart(
  url,
  body,
  boundary,
  headers = {},
  { signal, session: fetchSession } = {}
) {
  const response = await (fetchSession ?? net).fetch(url.toString(), {
    method: "POST",
    headers: {
      "Content-Type": `multipart/form-data; boundary=${boundary}`,
      ...headers,
    },
    body,
    useSessionCookies: false,
    signal,
  });
  const text = await response.text();
  try {
    return { statusCode: response.status, data: JSON.parse(text) };
  } catch {
    // Vercel platform errors (413 payload cap, 504 timeout) return non-JSON bodies.
    throw Object.assign(new Error(`Server error ${response.status}: ${text.slice(0, 120)}`), {
      code: "SERVER_ERROR",
      statusCode: response.status,
    });
  }
}

function interpretTranscribeResponse(data) {
  if (data.statusCode === 401) {
    throw Object.assign(new Error("Session expired"), { code: "AUTH_EXPIRED" });
  }
  if (data.statusCode === 503) {
    throw Object.assign(new Error("Request timed out"), { code: "SERVER_ERROR" });
  }
  if (data.statusCode === 429) {
    throw Object.assign(new Error("Weekly Cloud word limit reached"), {
      code: "LIMIT_REACHED",
      ...data.data,
    });
  }
  if (data.statusCode === 422 && data.data?.code === "NO_SPEECH_DETECTED") {
    throw Object.assign(new Error(data.data.error || "No speech detected in audio"), {
      code: "NO_SPEECH_DETECTED",
    });
  }
  if (data.statusCode !== 200) {
    throw createResponseError(data.statusCode, data.data, `API error: ${data.statusCode}`);
  }
  return data.data;
}

async function chunkedCloudTranscribe({
  buffer = null,
  filePath = null,
  apiUrl,
  authHeader,
  multipartFields = {},
  onProgress,
  signal,
  segmentDuration = CLOUD_CHUNK_SEGMENT_SECONDS,
}) {
  const { splitAudioFile } = require("../ffmpegUtils");

  // Aborted by the caller cancelling or by the first fatal chunk error, so a
  // doomed job stops uploading its remaining chunks immediately.
  const jobController = new AbortController();
  const { signal: jobSignal } = jobController;
  const abortJob = () => jobController.abort();
  signal?.addEventListener("abort", abortJob, { once: true });
  if (signal?.aborted) abortJob();

  const jobId = `${Date.now()}-${crypto.randomBytes(4).toString("hex")}`;
  const chunkDir = path.join(os.tmpdir(), `ow-chunks-${jobId}`);
  let tmpInputPath = null;

  let inputPath = filePath;
  if (!inputPath && buffer) {
    tmpInputPath = path.join(os.tmpdir(), `ow-audio-${jobId}.webm`);
    fs.writeFileSync(tmpInputPath, buffer);
    inputPath = tmpInputPath;
  }

  fs.mkdirSync(chunkDir, { recursive: true });

  try {
    onProgress?.({ stage: "splitting", chunksTotal: 0, chunksCompleted: 0 });

    const { chunkPaths, durationSeconds } = await splitAudioFile(inputPath, chunkDir, {
      segmentDuration,
      signal: jobSignal,
    });
    const totalChunks = chunkPaths.length;

    onProgress?.({ stage: "transcribing", chunksTotal: totalChunks, chunksCompleted: 0 });

    const url = new URL(`${apiUrl}/api/transcribe`);
    const results = new Array(totalChunks).fill(null);
    let fatalError = null;
    let completedCount = 0;

    const transcribeChunk = async (index) => {
      let attempt = 1;
      let teardownRefunds = CLOUD_CHUNK_MAX_TEARDOWN_REFUNDS;
      while (true) {
        if (jobSignal.aborted) throw createAbortError();

        // Held only while a body is on the wire, so the backoff below never
        // occupies a slot and queue time never eats the upload timeout.
        const releaseSlot = await cloudUploadSlots.acquire(jobSignal);
        const timeoutSignal = AbortSignal.timeout(CLOUD_UPLOAD_TIMEOUT_MS);
        const teardownsAtStart = uploadPoolTeardowns;
        let failure = null;
        let timedOut = false;
        let collateral = false;
        try {
          try {
            const { body, boundary } = buildMultipartBody(
              fs.readFileSync(chunkPaths[index]),
              path.basename(chunkPaths[index]),
              "audio/mpeg",
              withoutChunkAnalytics(multipartFields)
            );
            const data = await postMultipart(url, body, boundary, authHeader, {
              signal: AbortSignal.any([jobSignal, timeoutSignal]),
              session: getChunkCloudUploadSession(),
            });
            results[index] = interpretTranscribeResponse(data);
          } catch (err) {
            failure = err;
            timedOut = timeoutSignal.aborted;
            collateral = isTeardownCollateral(err, {
              timedOut,
              teardownsDuringAttempt: uploadPoolTeardowns - teardownsAtStart,
            });
            // Drop the pool while still holding the slot — released first, a
            // queued sibling is admitted onto the pool microseconds before
            // closeAllConnections() kills it and burns an attempt it never
            // owned. A fatal TLS/protocol alert proves the pool is poisoned,
            // so that drop is forced through the cooldown gate.
            if (!jobSignal.aborted && !collateral) {
              const poisoned = isConnectionPoisoningFailure(err);
              if (poisoned || isNetworkLevelFailure(err, { timedOut })) {
                await dropUploadConnections(poisoned);
              }
            }
          }
        } finally {
          releaseSlot();
        }
        if (!failure) break;

        if (failure.code === "NO_SPEECH_DETECTED") {
          results[index] = SILENT_CHUNK;
          break;
        }

        if (jobSignal.aborted) throw createAbortError();
        if (collateral && teardownRefunds > 0) {
          teardownRefunds--;
          debugLogger.warn(`Chunk ${index} attempt ${attempt} killed by pool teardown, refunded`, {
            error: failure.message,
          });
          await abortableSleep(chunkRetryDelayMs(1), jobSignal);
          continue;
        }
        if (attempt >= CLOUD_CHUNK_MAX_ATTEMPTS || !(timedOut || isTransientChunkError(failure))) {
          throw failure;
        }
        debugLogger.warn(`Chunk ${index} attempt ${attempt} failed, retrying`, {
          error: failure.message,
          timedOut,
        });
        await abortableSleep(chunkRetryDelayMs(attempt), jobSignal);
        attempt++;
      }

      completedCount++;
      onProgress?.({
        stage: "transcribing",
        chunksTotal: totalChunks,
        chunksCompleted: completedCount,
      });
    };

    await Promise.all(
      chunkPaths.map((_, index) =>
        transcribeChunk(index).catch((err) => {
          // Only aborts the job itself caused, reported once below. A chunk's
          // own upload timeout also aborts, and that is a real failure.
          if (jobSignal.aborted && err.name === "AbortError") return;
          if (FATAL_CHUNK_CODES.has(err.code)) {
            fatalError ??= err;
            abortJob();
            return;
          }
          debugLogger.warn(`Chunk ${index} failed`, { error: err.message, code: err.code });
        })
      )
    );

    if (signal?.aborted) {
      throw Object.assign(createAbortError("Upload cancelled"), { code: "UPLOAD_CANCELLED" });
    }
    if (fatalError) throw fatalError;

    const { responses, failedChunks: failed, silentChunks } = summarizeChunkResults(results);
    if (responses.length === 0) {
      if (silentChunks === totalChunks) {
        throw Object.assign(new Error("No speech detected in audio"), {
          code: "NO_SPEECH_DETECTED",
        });
      }
      throw new Error("All chunks failed to transcribe");
    }

    if (failed / totalChunks > CLOUD_CHUNK_MAX_LOSS_RATIO) {
      throw Object.assign(new Error(`${failed} of ${totalChunks} audio segments were lost`), {
        code: "CHUNK_LOSS_EXCEEDED",
      });
    }

    const text = assembleChunkTranscript(results, segmentDuration, durationSeconds);
    return {
      text,
      responses,
      lastResponse: responses[responses.length - 1],
      ...(failed > 0
        ? {
            warning: `${failed} of ${totalChunks} chunks failed`,
            failedChunks: failed,
            totalChunks,
          }
        : {}),
    };
  } finally {
    signal?.removeEventListener("abort", abortJob);
    if (tmpInputPath) {
      try {
        fs.unlinkSync(tmpInputPath);
      } catch {
        // ignore
      }
    }
    try {
      fs.rmSync(chunkDir, { recursive: true, force: true });
    } catch (cleanupErr) {
      debugLogger.warn("Failed to cleanup chunk dir", { error: cleanupErr.message });
    }
  }
}

// Called with the IPCHandlers instance as `this`.
module.exports = function registerCloudTranscription({
  resolveAllowedAudioPath,
  getApiUrl,
  getAuthHeader,
}) {
  ipcMain.handle("transcribe-audio-file-cloud", async (event, filePath, opts = {}) => {
    const requestId = typeof opts?.requestId === "string" ? opts.requestId : null;
    const { signal, release } = this._uploadCancelRegistry.register(requestId);
    let cleanupUpload = null;
    try {
      if (typeof filePath !== "string") {
        return { success: false, error: "Invalid file path" };
      }
      const realCloud = resolveAllowedAudioPath(filePath);
      if (!realCloud) return { success: false, error: "File path not allowed" };

      const apiUrl = getApiUrl();
      if (!apiUrl) throw new Error("Meethu API URL not configured");

      const authHeader = await getAuthHeader(event);
      if (!Object.keys(authHeader).length) throw new Error("Not authenticated");

      const multipartFields = {
        source: "file_upload",
        clientType: "desktop",
        appVersion: app.getVersion(),
        clientVersion: app.getVersion(),
        sessionId: this.sessionId,
      };

      const fileSize = fs.statSync(realCloud).size;

      if (fileSize > CLOUD_INLINE_LIMIT) {
        debugLogger.debug("Large file detected, using client-side chunking", {
          fileSize,
          filePath: path.basename(realCloud),
        });
        const { text, warning, failedChunks, totalChunks } = await chunkedCloudTranscribe({
          filePath: realCloud,
          apiUrl,
          authHeader,
          multipartFields,
          onProgress: (payload) => event.sender.send("upload-transcription-progress", payload),
          signal,
        });
        return {
          success: true,
          text,
          ...(warning ? { warning, failedChunks, totalChunks } : {}),
        };
      }

      const upload = await prepareProviderUpload(realCloud, { signal });
      cleanupUpload = upload.cleanup;
      const { body, boundary } = buildMultipartBody(
        fs.readFileSync(upload.path),
        path.basename(upload.path),
        providerContentType(upload.path),
        multipartFields
      );
      const url = new URL(`${apiUrl}/api/transcribe`);
      const data = await postMultipart(url, body, boundary, authHeader, {
        signal: AbortSignal.any([
          ...(signal ? [signal] : []),
          AbortSignal.timeout(CLOUD_UPLOAD_TIMEOUT_MS),
        ]),
        session: getInlineCloudUploadSession(),
      });
      const result = interpretTranscribeResponse(data);

      return { success: true, text: result.text };
    } catch (error) {
      if (signal?.aborted) {
        debugLogger.debug("Cloud audio file transcription cancelled", { requestId });
        return { success: false, error: "Cancelled", code: "UPLOAD_CANCELLED" };
      }
      debugLogger.error("Cloud audio file transcription error", { error: error.message });
      return toFailure(error);
    } finally {
      cleanupUpload?.();
      release();
    }
  });

  ipcMain.handle(
    "transcribe-audio-file-byok",
    async (
      event,
      {
        filePath,
        apiKey,
        baseUrl,
        model,
        diarize,
        timestamps,
        provider,
        language,
        environment,
        tenant,
        transcriptionMode,
        remoteTranscriptionUrl,
        remoteTranscriptionModel,
      }
    ) => {
      const fs = require("fs");
      let cleanupUpload = null;
      let providerErrorContext = null;
      try {
        if (typeof filePath !== "string") {
          return { success: false, error: "Invalid file path" };
        }
        const sourcePath = resolveAllowedAudioPath(filePath);
        if (!sourcePath) return { success: false, error: "File path not allowed" };

        // Soniox is realtime-only for dictation (the route fails it closed) but
        // has an async API for files, so uploads bypass the route.
        if (provider === "soniox" && transcriptionMode !== "self-hosted") {
          const sonioxKey = apiKey || this.environmentManager.getSonioxKey();
          const upload = await prepareProviderUpload(sourcePath);
          cleanupUpload = upload.cleanup;
          const { transcribeAudio } = require("../sonioxTranscription");
          const { text } = await transcribeAudio({
            apiKey: sonioxKey,
            audioBuffer: fs.readFileSync(upload.path),
            fileName: path.basename(upload.path),
            language,
            diarize,
          });
          return { success: true, text };
        }

        const { resolveTranscriptionRoute } = await import("../transcriptionRoute.ts");
        const route = resolveTranscriptionRoute({
          settings: {
            transcriptionMode,
            remoteTranscriptionUrl,
            remoteTranscriptionModel,
            cloudTranscriptionProvider: provider,
            cloudTranscriptionModel: model,
            cloudTranscriptionBaseUrl: baseUrl,
            cortiEnvironment: environment,
            cortiTenant: tenant,
          },
          request: { effectiveLanguage: language || undefined },
        });

        // Fail closed: a misconfigured route must never fall through to a default.
        if (route.transport === "error") {
          return {
            success: false,
            error: route.message,
            code: route.code,
            messageKey: route.messageKey,
          };
        }

        const upload = await prepareProviderUpload(sourcePath);
        cleanupUpload = upload.cleanup;
        const realByok = upload.path;

        // Every branch below calls a BYOK provider or the user's own server.
        providerErrorContext = {
          provider: transcriptionProviderName(route.provider),
          selfHosted: route.provider === "self-hosted" || route.provider === "custom",
          model: route.model,
          surface: "transcription",
        };

        if (route.transport === "http-batch" && route.provider === "self-hosted") {
          // User's own server, so the 25 MB third-party cap does not apply.
          const { body, boundary } = buildMultipartBody(
            fs.readFileSync(realByok),
            path.basename(realByok),
            providerContentType(realByok),
            { model: route.model, language: route.language }
          );
          const data = await postMultipart(new URL(route.endpoint), body, boundary);
          if (data.statusCode !== 200) {
            debugLogger.warn("Self-hosted file transcription failed", {
              status: data.statusCode,
              body: redactProviderBody(data.data),
            });
            throw providerHttpError({
              ...providerErrorContext,
              status: data.statusCode,
              body: data.data,
            });
          }
          return { success: true, text: data.data.text };
        }

        const fileSize = fs.statSync(realByok).size;
        if (route.sizeCapBytes && fileSize > route.sizeCapBytes) {
          return { success: false, error: byokSizeCapError(route.sizeCapBytes) };
        }

        if (route.transport === "proxied" && route.provider === "corti") {
          const clientId = this.environmentManager.getCortiClientId();
          const clientSecret = this.environmentManager.getCortiClientSecret();
          if (!clientId || !clientSecret) {
            throw providerError(PROVIDER_ERROR_CODES.KEY_MISSING, {
              provider: "Corti",
              surface: "transcription",
            });
          }
          const { transcribeAudio } = require("../cortiTranscription");
          const { text } = await transcribeAudio({
            environment: route.cortiEnvironment,
            tenant: route.cortiTenant,
            clientId,
            clientSecret,
            audioBuffer: fs.readFileSync(realByok),
            language: route.language,
          });
          return { success: true, text };
        }

        if (route.transport === "proxied" && route.provider === "gemini") {
          // Deliberately no language hint — same rationale as the multipart
          // branch below, and Gemini's language_codes is a hard constraint.
          const { text } = await transcribeWithGemini({
            audioBuffer: fs.readFileSync(realByok),
            model: route.model,
            contentType: providerContentType(realByok),
            apiKey: apiKey || this.environmentManager.getGeminiKey(),
          });
          return { success: true, text };
        }

        if (!apiKey && route.provider !== "custom") {
          throw providerError(PROVIDER_ERROR_CODES.KEY_MISSING, {
            provider: transcriptionProviderName(route.provider),
            surface: "transcription",
          });
        }

        const audioBuffer = fs.readFileSync(realByok);
        const contentType = providerContentType(realByok);
        const fileName = path.basename(realByok);

        // mistral/xai have no OpenAI-compatible endpoint — talk to them
        // directly; everything else consumes the route endpoint as-is.
        let transcriptionUrl;
        const multipartFields = {};
        if (route.provider === "xai") {
          transcriptionUrl = XAI_STT_URL;
          // xAI STT accepts no model field; the route pre-filters language
          if (route.language) {
            multipartFields.language = route.language;
            multipartFields.format = "true";
          }
        } else {
          transcriptionUrl =
            route.provider === "mistral" ? MISTRAL_TRANSCRIPTION_URL : route.endpoint;
          multipartFields.model = route.model;
          // No language field: an uploaded file is often not in the dictation
          // language, and a wrong hint silently mistranscribes it. Providers
          // that require one (Corti) are handled on their own branch above.
        }

        if (diarize) {
          // A Custom endpoint may front OpenAI or Mistral, so fall back to the
          // resolved host before giving up on speaker labels.
          const diarizeTarget =
            route.provider === "custom" ? diarizationHost(route.endpoint) : route.provider;
          if (diarizeTarget === "mistral") {
            multipartFields.diarize = "true";
            multipartFields.timestamp_granularities = "segment";
          } else if (diarizeTarget === "openai") {
            multipartFields.model = "gpt-4o-transcribe-diarize";
            // Speaker annotations require diarized_json; verbose_json is not supported by this model.
            multipartFields.response_format = "diarized_json";
            multipartFields.chunking_strategy = "auto";
          } else {
            // Degrade to a plain transcript, never fail the upload.
            debugLogger.warn(
              "BYOK diarization requested but provider is not OpenAI/Mistral; transcribing without speakers",
              { provider: route.provider, endpoint: route.endpoint }
            );
          }
        } else if (timestamps) {
          // Providers/models that don't support the request keep the
          // plain-text request untouched (helper returns null).
          const fields = timestampRequestFields(route.provider, route.model);
          if (fields) Object.assign(multipartFields, fields);
        }

        const { body, boundary } = buildMultipartBody(
          audioBuffer,
          fileName,
          contentType,
          multipartFields
        );

        const url = new URL(transcriptionUrl);
        // Mistral authenticates with x-api-key, not Bearer.
        const headers = apiKey
          ? route.provider === "mistral"
            ? { "x-api-key": apiKey }
            : route.transport === "http-batch" && route.auth.scheme === "azure-api-key"
              ? { "api-key": apiKey }
              : { Authorization: `Bearer ${apiKey}` }
          : undefined;
        const data = await postMultipart(url, body, boundary, headers);

        if (data.statusCode !== 200) {
          debugLogger.warn("BYOK file transcription failed", {
            provider: route.provider,
            status: data.statusCode,
            body: redactProviderBody(data.data),
          });
          throw providerHttpError({
            ...providerErrorContext,
            status: data.statusCode,
            body: data.data,
          });
        }

        if (diarize && data.data?.speakers) {
          const segments = (data.data.speakers || []).map((s) => ({
            speaker: s.id || `Speaker ${s.speaker || "?"}`,
            text: s.text || "",
            start: s.start || 0,
            end: s.end || 0,
          }));
          const formatted = segments
            .map(
              (s) =>
                `[${s.speaker}] ${formatDiarTime(s.start)} - ${formatDiarTime(s.end)}\n${s.text}`
            )
            .join("\n\n");
          return { success: true, text: formatted, diarized: true, segments };
        }

        if (diarize && data.data?.segments) {
          const segments = (data.data.segments || []).map((s) => ({
            speaker: s.speaker || "Speaker ?",
            text: s.text || "",
            start: s.start || 0,
            end: s.end || 0,
          }));
          const formatted = segments
            .map(
              (s) =>
                `[${s.speaker}] ${formatDiarTime(s.start)} - ${formatDiarTime(s.end)}\n${s.text}`
            )
            .join("\n\n");
          return { success: true, text: formatted, diarized: true, segments };
        }

        if (diarize) {
          debugLogger.warn("BYOK diarization requested but provider returned no speaker data");
        }
        const segments = timestamps ? mapVerboseSegments(data.data) : null;
        if (timestamps && !segments) {
          debugLogger.debug("BYOK transcription returned no usable segment timing", {
            provider: route.provider,
            hasSegments: Array.isArray(data.data?.segments),
          });
        }
        return { success: true, text: data.data.text, ...(segments ? { segments } : {}) };
      } catch (rawError) {
        const error = providerErrorContext
          ? asProviderError(rawError, providerErrorContext)
          : rawError;
        debugLogger.error("BYOK audio file transcription error", { error: error.message });
        return { success: false, ...ipcErrorFields(error) };
      } finally {
        cleanupUpload?.();
      }
    }
  );
};
