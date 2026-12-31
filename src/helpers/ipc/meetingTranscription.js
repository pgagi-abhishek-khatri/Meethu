const { ipcMain, BrowserWindow } = require("electron");
const path = require("path");
const crypto = require("crypto");
const debugLogger = require("../debugLogger");
const { isSherpaLocalProvider } = require("../parakeetModelInfo");
const { toFailure } = require("../cloudResponseError");
const { classifyAndLog } = require("../networkErrors");
const createMeetingTranscriptionLifecycle = require("../meetingTranscriptionLifecycle");
const {
  createConnectionRecovery,
  startHeartbeat,
  isFatalConnectionError,
} = require("../meetingConnectionRecovery");
const liveSpeakerIdentifier = require("../liveSpeakerIdentifier");
const { supportsLiveSpeakerIdentification } = require("../liveSpeakerIdPolicy");
const MeetingEchoLeakDetector = require("../meetingEchoLeakDetector");
const createMeetingSystemAudioWatchdog = require("../meetingSystemAudioWatchdog");
const createMeetingSystemAudioHandover = require("../meetingSystemAudioHandover");
const {
  partitionPendingMicFinals,
  isRiskyMicDuplicateProfile,
  isDuplicateMicSegment,
  selectRacingMicEntryIndices,
  partitionOverlappingPendingMicFinals,
} = require("../meetingMicHoldback");
const {
  computeChunkStats,
  resolveMicChunkAction,
  MEETING_MIC_SILENCE_RMS,
  MEETING_MIC_SILENCE_PEAK,
} = require("../meetingMicGate");
const { resolveDiarizationInput } = require("../meetingDiarizationInput");
const { pauseCut, BYTES_PER_MS } = require("../meetingLocalChunking");
const { getPrivateTempDir } = require("../safeTempDir");
const {
  transcriptsOverlap,
  transcriptsLooselyOverlap,
  buildMergedCandidates,
} = require("../transcriptText");
const { applyConfirmedSpeaker } = require("../speakerAssignmentPolicy");
const { downsample24kTo16k, pcm16ToWav } = require("../../utils/audioUtils");
const {
  DEFAULT_EXPECTED_SPEAKER_COUNT,
  MAX_SPEAKER_COUNT,
} = require("../../constants/speakerDetection.json");
const {
  ALLOWED_MEETING_PROVIDERS,
  getMeetingStreamingClient,
} = require("../meetingStreamingProviders");
const {
  createServerTokenPoster,
  fetchRealtimeTokenForProvider,
  isSignInRefusal,
} = require("../realtimeTokenProviders");

// Meeting capture runs at 24 kHz (see meetingRecordingStore AudioContext); cloud
// streaming providers must be told the true PCM rate or they misread the audio.
const MEETING_STREAM_SAMPLE_RATE = 24000;
// Audio kept per source: 30 s while connected (a dead socket is noticed late), 10 min during an outage.
const MEETING_AUDIO_KEEP_BYTES = MEETING_STREAM_SAMPLE_RATE * 2 * 30;
const MEETING_AUDIO_OUTAGE_BYTES = MEETING_STREAM_SAMPLE_RATE * 2 * 600;
// The realtime clients default to a 0.6 server-VAD threshold, raised in #630 to
// keep mic ambient noise from opening turns. The system loopback channel's noise
// floor is digital silence, so it keeps the original, more sensitive threshold —
// at 0.6 quiet remote speech may never trip the VAD and the whole channel
// transcribes to nothing.
const MEETING_SYSTEM_VAD_THRESHOLD = 0.3;

// Called with the IPCHandlers instance as `this`.
module.exports = function registerMeetingTranscription({
  getApiUrl,
  getAuthHeader,
  proxyFetch,
  getLinuxSystemAudioAccess,
  getWindowsSystemAudioAccess,
}) {
  let meetingTranscriptionStartInProgress = false;

  const DUPLICATE_TRANSCRIPT_WINDOW_MS = 6000;
  const DUPLICATE_TRANSCRIPT_MERGE_LIMIT = 3;
  const STREAMING_RISKY_MIC_SEGMENT_HOLDBACK_MS = 3000;
  const LOCAL_MEETING_CHUNK_INTERVAL_MS = 5000;
  // Must outlast one local transcription cycle so a straddling remote
  // utterance's next-cycle system transcript can confirm buffered echo.
  const LOCAL_RISKY_MIC_SEGMENT_HOLDBACK_MS = LOCAL_MEETING_CHUNK_INTERVAL_MS + 1000;
  const RACING_MIC_RETRACT_WINDOW_MS = 4000;

  const buildNearbyTranscriptCandidates = (
    targetSource,
    timestamp,
    { extraSegment = null } = {}
  ) => {
    const relevant = meetingDiarizationSegments.filter(
      (candidate) =>
        candidate.source === targetSource && candidate.timestamp != null && candidate.text
    );

    return buildMergedCandidates({
      segments: relevant,
      timestamp,
      windowMs: DUPLICATE_TRANSCRIPT_WINDOW_MS,
      mergeLimit: DUPLICATE_TRANSCRIPT_MERGE_LIMIT,
      extraSegment,
    });
  };

  const hasNearbyTranscriptMatch = (targetSource, text, timestamp, options = {}) => {
    if (!text) return false;

    const matcher = options.relaxed ? transcriptsLooselyOverlap : transcriptsOverlap;
    const candidates = buildNearbyTranscriptCandidates(targetSource, timestamp, options);
    for (const candidateText of candidates) {
      if (matcher(text, candidateText)) {
        return true;
      }
    }

    return false;
  };

  const shouldSkipDuplicateMicSegment = (text, timestamp, suppression = null) =>
    isDuplicateMicSegment({ text, timestamp, suppression, hasNearbyTranscriptMatch });

  const isWithinMeetingStartupWarmup = () =>
    meetingStartedAt != null && Date.now() - meetingStartedAt < MEETING_STARTUP_WARMUP_MS;

  const hasRiskyMicDuplicateProfile = (suppression = null) =>
    isRiskyMicDuplicateProfile({
      suppression,
      inStartupWarmup: isWithinMeetingStartupWarmup(),
    });

  const removeRacingMicEntriesFor = (systemText, systemTimestamp) => {
    const indices = selectRacingMicEntryIndices({
      segments: meetingDiarizationSegments,
      systemText,
      systemTimestamp,
      hasNearbyTranscriptMatch,
      duplicateWindowMs: DUPLICATE_TRANSCRIPT_WINDOW_MS,
      retractWindowMs: RACING_MIC_RETRACT_WINDOW_MS,
    });
    const removed = [];
    // Indices are descending, so splicing in order never shifts a later index.
    for (const index of indices) {
      removed.push(meetingDiarizationSegments[index]);
      meetingDiarizationSegments.splice(index, 1);
    }
    // The renderer stops applying retracts once a stop begins, so the
    // diarization result must name them for its persisted copy (#2781).
    meetingRetractedMicSegments.push(...removed);
    return removed;
  };

  const appendMeetingLocalTranscript = (text) => {
    if (!text) return;
    meetingLocalTranscript += `${meetingLocalTranscript ? " " : ""}${text}`;
  };

  // Held-back mic segments are appended at release time, so insertion order
  // is not spoken order.
  const buildOrderedTranscriptText = (segments) =>
    segments
      .slice()
      .sort((left, right) => (left.timestamp ?? 0) - (right.timestamp ?? 0))
      .map((segment) => segment.text)
      .join(" ")
      .trim();

  const storeMeetingDiarizationSegment = (text, source, timestamp, micSuppression = null) => {
    meetingDiarizationSegments.push({
      text,
      source,
      timestamp,
      committedAt: Date.now(),
      suppressionReason: source === "mic" ? micSuppression?.reason || null : null,
      hasBleedEvidence: source === "mic" ? !!micSuppression?.hasBleedEvidence : false,
      likelyRenderBleed: source === "mic" ? !!micSuppression?.likelyRenderBleed : false,
    });
  };

  const sendMeetingFinalSegment = ({
    text,
    source,
    timestamp,
    micSuppression = null,
    send = null,
    includeInLocalTranscript = false,
    providerSpeaker = null,
  }) => {
    // A dev-phase copilot suggestion may be open: what the USER says after pressing Suggest goes to it, not to
    // the note or the copilot; words said before stay here.
    if (source === "mic") {
      const routed = this.copilot?.routeMicFinal?.(text);
      if (routed) {
        if (!routed.meetingText) return;
        text = routed.meetingText;
      }
    }
    if (includeInLocalTranscript) {
      appendMeetingLocalTranscript(text);
    }

    storeMeetingDiarizationSegment(text, source, timestamp, micSuppression);

    if (send) {
      // The copilot is extra: its failure must never keep a line out of the transcript.
      try {
        this.copilot?.onFinal({ text, source, timestamp, speaker: providerSpeaker });
      } catch (error) {
        debugLogger.error("Copilot could not take a transcript line", { error: error.message });
      }
      send("meeting-transcription-segment", {
        text,
        source,
        type: "final",
        timestamp,
        // Provider diarization label (Soniox only, e.g. "system:2"), kept apart
        // from the note's own speaker ids; the renderer maps it when local ID is silent.
        ...(providerSpeaker ? { providerSpeaker } : {}),
      });
    }
  };

  function flushPendingMicFinals(force = false) {
    if (meetingPendingMicFinals.length === 0) {
      if (meetingPendingMicFinalTimer) {
        clearTimeout(meetingPendingMicFinalTimer);
        meetingPendingMicFinalTimer = null;
      }
      return;
    }

    const { deferred, duplicates, releases } = partitionPendingMicFinals({
      pending: meetingPendingMicFinals,
      now: Date.now(),
      force,
      isDuplicate: (entry) =>
        shouldSkipDuplicateMicSegment(entry.text, entry.timestamp, entry.micSuppression),
    });

    meetingPendingMicFinals = deferred;
    schedulePendingMicFinalFlush();

    for (const pending of duplicates) {
      debugLogger.debug("Dropping buffered mic segment after system context confirmed duplicate", {
        text: pending.text.slice(0, 80),
        averageCorrelation: pending.micSuppression?.averageCorrelation?.toFixed(3),
        averageResidual: pending.micSuppression?.averageResidual?.toFixed(3),
      });
    }

    for (const pending of releases) {
      debugLogger.debug(
        pending.micSuppression?.hasBleedEvidence
          ? "Releasing bleed-flagged mic segment after holdback (no transcript match)"
          : "Releasing buffered mic segment after duplicate holdback",
        {
          text: pending.text.slice(0, 80),
          holdbackMs: pending.holdbackMs,
          reason: pending.micSuppression?.reason,
          averageCorrelation: pending.micSuppression?.averageCorrelation?.toFixed(3),
          averageResidual: pending.micSuppression?.averageResidual?.toFixed(3),
        }
      );
      pending.emit();
    }
  }

  const schedulePendingMicFinalFlush = () => {
    if (meetingPendingMicFinalTimer) {
      clearTimeout(meetingPendingMicFinalTimer);
      meetingPendingMicFinalTimer = null;
    }

    if (meetingPendingMicFinals.length === 0) {
      return;
    }

    const nextDelay = Math.max(0, meetingPendingMicFinals[0].releaseAt - Date.now());
    meetingPendingMicFinalTimer = setTimeout(() => {
      meetingPendingMicFinalTimer = null;
      flushPendingMicFinals();
    }, nextDelay);
  };

  const resetPendingMicFinals = () => {
    meetingPendingMicFinals = [];
    if (meetingPendingMicFinalTimer) {
      clearTimeout(meetingPendingMicFinalTimer);
      meetingPendingMicFinalTimer = null;
    }
  };

  const removePendingMicFinalsFor = (systemText, systemTimestamp) => {
    const { kept, removed } = partitionOverlappingPendingMicFinals({
      pending: meetingPendingMicFinals,
      systemText,
      systemTimestamp,
      hasNearbyTranscriptMatch,
    });
    meetingPendingMicFinals = kept;
    schedulePendingMicFinalFlush();
    return removed;
  };

  const queuePendingMicFinal = ({ text, timestamp, micSuppression, holdbackMs, emit }) => {
    meetingPendingMicFinals.push({
      text,
      timestamp,
      micSuppression,
      holdbackMs,
      releaseAt: Date.now() + holdbackMs,
      emit,
    });
    meetingPendingMicFinals.sort((left, right) => left.releaseAt - right.releaseAt);
    schedulePendingMicFinalFlush();
  };

  const captureMeetingDiarizationState = async () => {
    const systemPcmPath = meetingDiarizationPath;
    const systemStartedAt = meetingDiarizationStartedAt;
    const micPcmPath = meetingMicDiarizationPath;
    const micStartedAt = meetingMicDiarizationStartedAt;
    const systemAudioHeard = meetingSystemAudioHeard;
    const diarizationSegments = meetingDiarizationSegments;
    const retractedSegments = meetingRetractedMicSegments;
    if (meetingDiarizationStream) {
      await new Promise((resolve) => meetingDiarizationStream.end(resolve));
      meetingDiarizationStream = null;
    }
    if (meetingMicDiarizationStream) {
      await new Promise((resolve) => meetingMicDiarizationStream.end(resolve));
      meetingMicDiarizationStream = null;
    }
    meetingDiarizationPath = null;
    meetingDiarizationStartedAt = null;
    meetingMicDiarizationPath = null;
    meetingMicDiarizationStartedAt = null;
    meetingSystemAudioHeard = false;
    meetingSystemAudioHandover.reset();
    meetingDiarizationSegments = [];
    meetingRetractedMicSegments = [];
    const { pcmPath, startedAt, diarizedSource, cleanupPcmPaths } = resolveDiarizationInput({
      systemPcmPath,
      micPcmPath,
      systemAudioHeard,
      systemStartedAt,
      micStartedAt,
    });
    for (const stalePath of cleanupPcmPaths) {
      fs.unlink(stalePath, () => {});
    }
    return {
      diarizationPcmPath: pcmPath,
      diarizationSegments,
      retractedSegments,
      diarizationStartedAt: startedAt,
      diarizedSource,
    };
  };

  const attachMeetingStreamingHandlers = (streaming, win, source) => {
    const send = (channel, data) => {
      if (!win || win.isDestroyed()) {
        debugLogger.error("Meeting segment send failed: window unavailable", {
          channel,
          source,
          winExists: !!win,
        });
        return;
      }
      win.webContents.send(channel, data);
    };

    streaming.onPartialTranscript = (text) => {
      if (source === "mic" && meetingEchoLeakDetector.isMicProbablyRenderBleed()) {
        send("meeting-transcription-segment", { text: "", source, type: "partial" });
        return;
      }

      if (source === "mic" && this.copilot?.micPartial?.(text)) {
        send("meeting-transcription-segment", { text: "", source, type: "partial" });
        return;
      }
      this.copilot?.onPartial({ source, text });
      send("meeting-transcription-segment", { text, source, type: "partial" });
    };
    streaming.onFinalTranscript = (text, timestamp) => {
      const segments = streaming.completedSegments;
      const latestSegment = segments.length > 0 ? segments[segments.length - 1] : text;
      const providerSpeaker = streaming.completedSpeakers?.at(-1) ?? null;
      let micSuppression = null;
      if (source === "mic") {
        micSuppression = shouldSuppressMicTranscriptSegment(timestamp, Date.now());
        if (micSuppression.suppress) {
          debugLogger.debug("Suppressing contaminated mic segment", {
            reason: micSuppression.reason,
            averageCorrelation: micSuppression.averageCorrelation?.toFixed(3),
            averageResidual: micSuppression.averageResidual?.toFixed(3),
            text: latestSegment.slice(0, 80),
          });
          send("meeting-transcription-segment", { text: "", source, type: "partial" });
          return;
        }

        if (shouldSkipDuplicateMicSegment(latestSegment, timestamp, micSuppression)) {
          debugLogger.debug("Skipping duplicate mic segment that matches recent system audio", {
            text: latestSegment.slice(0, 80),
            averageCorrelation: micSuppression.averageCorrelation?.toFixed(3),
            averageResidual: micSuppression.averageResidual?.toFixed(3),
          });
          send("meeting-transcription-segment", { text: "", source, type: "partial" });
          return;
        }
      }

      if (source === "system") {
        const pending = removePendingMicFinalsFor(latestSegment, timestamp);
        if (pending.length > 0) {
          debugLogger.debug("Dropping buffered mic segments after system transcript arrived", {
            count: pending.length,
            text: latestSegment.slice(0, 80),
          });
        }

        const retracted = removeRacingMicEntriesFor(latestSegment, timestamp);
        for (const stale of retracted) {
          send("meeting-transcription-segment", {
            text: stale.text,
            source: "mic",
            type: "retract",
            timestamp: stale.timestamp,
          });
        }
      }

      debugLogger.debug("Meeting segment sending to renderer", {
        source,
        text: latestSegment.slice(0, 80),
        segmentCount: segments.length,
        micCorrelation: micSuppression?.averageCorrelation?.toFixed(3),
        micSuppressionReason: micSuppression?.reason,
        micHasBleedEvidence: micSuppression?.hasBleedEvidence,
        micLikelyRenderBleed: micSuppression?.likelyRenderBleed,
        systemSpeaking: micSuppression?.systemSpeaking,
      });
      if (source === "mic" && hasRiskyMicDuplicateProfile(micSuppression)) {
        debugLogger.debug("Buffering risky mic segment before renderer commit", {
          text: latestSegment.slice(0, 80),
          holdbackMs: STREAMING_RISKY_MIC_SEGMENT_HOLDBACK_MS,
          reason: micSuppression?.reason,
          hasBleedEvidence: micSuppression?.hasBleedEvidence,
        });
        send("meeting-transcription-segment", { text: "", source, type: "partial" });
        queuePendingMicFinal({
          text: latestSegment,
          timestamp,
          micSuppression,
          holdbackMs: STREAMING_RISKY_MIC_SEGMENT_HOLDBACK_MS,
          emit: () =>
            sendMeetingFinalSegment({
              text: latestSegment,
              source,
              timestamp,
              micSuppression,
              send,
              providerSpeaker,
            }),
        });
        return;
      }

      sendMeetingFinalSegment({
        text: latestSegment,
        source,
        timestamp,
        micSuppression,
        send,
        providerSpeaker,
      });
    };
    const endOnFatalError = (message) => {
      if (meetingFatalErrorSent) return;
      meetingFatalErrorSent = true;
      send(
        "meeting-transcription-fatal-error",
        message || "Meeting transcription connection could not be restored."
      );
    };
    streaming.onError = (error) => {
      if (error.fatal) endOnFatalError(error.message);
      else send("meeting-transcription-error", error.message);
    };
    streaming.onConnectionLost = async (error) => {
      // Only the meeting's own streams: a replacement that failed is the running recovery's business.
      if (streaming !== this._meetingMicStreaming && streaming !== this._meetingSystemStreaming) {
        return;
      }
      const options = meetingConnectionOptions;
      if (!options) return;
      const isCurrent = () => meetingConnectionOptions === options;
      let outcome;
      // "cancelled" while this meeting is live means it joined the last run of the meeting before it.
      do outcome = await meetingRecovery.run(isCurrent);
      while (outcome === "cancelled" && isCurrent());
      if (outcome === "failed") {
        endOnFatalError(
          isSignInRefusal(meetingRecoveryError)
            ? "signInExpired"
            : meetingRecoveryError?.message || error?.message
        );
      }
    };
    streaming.onSessionExpired = ({ proactive = false } = {}) => {
      if (!proactive) {
        void streaming.onConnectionLost(
          new Error("Meeting transcription session could not be renewed.")
        );
      } else if (!meetingRecovery.active) {
        // The old session still works: swap when the new one is up, keep it otherwise.
        void reconnectMeetingStreams();
      }
    };
  };

  const resetMeetingReconnectAudio = () => {
    meetingReconnectAudioBuffers = { mic: [], system: [] };
    meetingReconnectAudioBytes = { mic: 0, system: 0 };
  };

  const sendMeetingStreamingAudio = (streaming, buffer, capturedAt = null) => {
    const firstSampleAt = streaming.audioBytesSent === 0 ? capturedAt : null;
    const sent = streaming.sendAudio(buffer);
    if (
      sent &&
      streaming.isConnected &&
      firstSampleAt !== null &&
      streaming.sessionStartedAt != null
    ) {
      // Deepgram/Corti time segments from the first PCM sample, which can
      // precede a replacement socket's creation when replaying recovery audio.
      streaming.sessionStartedAt = firstSampleAt;
    }
    return sent;
  };

  const keepMeetingAudio = (source, buffer, capturedAt, streaming) => {
    const queue = meetingReconnectAudioBuffers[source];
    queue.push({ buffer: Buffer.from(buffer), capturedAt: capturedAt ?? Date.now() });
    meetingReconnectAudioBytes[source] += buffer.length;
    const limit = streaming.isConnected ? MEETING_AUDIO_KEEP_BYTES : MEETING_AUDIO_OUTAGE_BYTES;
    while (meetingReconnectAudioBytes[source] > limit && queue.length > 1) {
      meetingReconnectAudioBytes[source] -= queue.shift().buffer.length;
    }
  };

  // Sends the replacement stream what the lost one never received. A stream that is still up lost nothing.
  const replayMeetingAudio = (source, lost, streaming) => {
    if (!lost || lost.isConnected) return true;
    const missed = meetingReconnectAudioBuffers[source].filter(
      ({ capturedAt }) => capturedAt > (lost.lastAliveAt ?? 0)
    );
    debugLogger.info("Replaying meeting audio after reconnect", {
      source,
      chunks: missed.length,
    });
    return missed.every(({ buffer, capturedAt }) =>
      sendMeetingStreamingAudio(streaming, buffer, capturedAt)
    );
  };

  // Labels the socket for field logs and, for system, swaps in the more
  // sensitive threshold (see MEETING_SYSTEM_VAD_THRESHOLD).
  const withMeetingSourceConnectOpts = (connectOpts, source) => ({
    ...connectOpts,
    streamLabel: source,
    ...(source === "system" ? { vadThreshold: MEETING_SYSTEM_VAD_THRESHOLD } : {}),
  });

  // One try. "connected", "retry" (the lost streams stay in place, so audio keeps being kept) or "fatal".
  const reconnectMeetingStreams = async (attempt = 1) => {
    if (meetingLocalMode) return "fatal";

    const options = meetingConnectionOptions;
    const win = meetingConnectionWin;
    if (!options || !win || win.isDestroyed()) {
      debugLogger.error("Cannot reconnect meeting streams: missing connection context");
      return "fatal";
    }

    const oldMic = this._meetingMicStreaming;
    const oldSystem = this._meetingSystemStreaming;
    let newMic = null;
    let newSystem = null;

    try {
      const StreamingClass = getMeetingStreamingClient(options.provider);
      newMic = new StreamingClass();
      attachMeetingStreamingHandlers(newMic, win, "mic");
      if (oldSystem) {
        newSystem = new StreamingClass();
        attachMeetingStreamingHandlers(newSystem, win, "system");
      }

      debugLogger.info("Reconnecting meeting streams", { attempt });

      const tokenEvent = { sender: win.webContents };
      const connectOpts = {
        model: options.model,
        language: options.language,
        languages: options.languages,
        mode: options.mode,
        preconfigured: options.mode !== "byok",
        environment: options.environment,
        tenant: options.tenant,
        keyterms: this._meetingKeyterms?.(options) ?? options.keyterms,
        sampleRate: MEETING_STREAM_SAMPLE_RATE,
      };

      let pairs;
      if (newSystem) {
        const secrets = await fetchRealtimeToken(tokenEvent, options, { streams: 2 });
        pairs = [
          { streaming: newMic, secret: secrets[0], source: "mic" },
          { streaming: newSystem, secret: secrets[1], source: "system" },
        ];
      } else {
        pairs = [
          {
            streaming: newMic,
            secret: await fetchRealtimeToken(tokenEvent, options),
            source: "mic",
          },
        ];
      }

      await Promise.all(
        pairs.map(({ streaming, secret, source }) =>
          streaming.connect({
            apiKey: secret,
            token: secret,
            ...withMeetingSourceConnectOpts(connectOpts, source),
          })
        )
      );

      if (pairs.some(({ streaming }) => !streaming.isConnected)) {
        throw new Error("Meeting transcription connection closed during reconnect.");
      }

      if (meetingConnectionOptions !== options) {
        for (const { streaming } of pairs) streaming.disconnect().catch(() => {});
        return "connected";
      }

      if (
        !replayMeetingAudio("mic", oldMic, newMic) ||
        (newSystem && !replayMeetingAudio("system", oldSystem, newSystem))
      ) {
        throw new Error("Meeting audio could not be restored after reconnect.");
      }
      for (const { streaming } of pairs) startHeartbeat(streaming);
      this._meetingMicStreaming = newMic;
      this._meetingSystemStreaming = newSystem;
      resetMeetingReconnectAudio();
      oldMic?.disconnect().catch(() => {});
      oldSystem?.disconnect().catch(() => {});
      debugLogger.info("Meeting streams reconnected", { attempt });
      return "connected";
    } catch (error) {
      debugLogger.warn(
        "Meeting stream reconnect failed",
        { error: error.message, attempt },
        "meeting"
      );
      meetingRecoveryError = error;
      newMic?.disconnect().catch(() => {});
      newSystem?.disconnect().catch(() => {});
      return isFatalConnectionError(error) || isSignInRefusal(error) ? "fatal" : "retry";
    }
  };

  const meetingRecovery = createConnectionRecovery({
    attempt: reconnectMeetingStreams,
    onState: (state) => {
      const win = meetingConnectionWin;
      if (win && !win.isDestroyed()) win.webContents.send("meeting-connection-state", state);
      this.copilot?.setListening?.(state);
    },
  });

  const fetchRealtimeToken = async (event, options, { streams } = {}) => {
    const postServerToken = createServerTokenPoster({
      getApiUrl,
      getAuthHeader: () => getAuthHeader(event),
      proxyFetch,
      classifyAndLog,
    });

    return fetchRealtimeTokenForProvider(
      options.provider,
      {
        environmentManager: this.environmentManager,
        proxyFetch,
        postServerToken,
        mintCortiToken: (tokenOptions) => this._mintStoredCortiToken(tokenOptions),
      },
      options,
      { streams }
    );
  };

  const getMeetingSystemAudioCapabilityMode = () => {
    if (this.audioTapManager?.isSupported()) return "native";
    if (process.platform === "win32") return "loopback";
    if (process.platform === "linux") return "loopback";
    return "unsupported";
  };

  const getMeetingSystemAudioMode = () => getMeetingSystemAudioCapabilityMode();

  const getMeetingSystemAudioPlan = async ({ refreshWindowsCapability = false } = {}) => {
    const mode = getMeetingSystemAudioMode();
    if (mode === "unsupported") {
      return { mode, strategy: "unsupported" };
    }

    if (mode === "native") {
      return { mode, strategy: "native" };
    }

    if (process.platform === "linux") {
      const linuxAccess = await getLinuxSystemAudioAccess();
      return {
        mode: linuxAccess.mode,
        strategy: linuxAccess.strategy || "unsupported",
      };
    }

    if (process.platform === "win32") {
      const windowsAccess = await getWindowsSystemAudioAccess({
        refreshCapability: refreshWindowsCapability,
      });
      return { mode: windowsAccess.mode, strategy: windowsAccess.strategy };
    }

    // Unreachable today (loopback implies win32 or linux, both handled
    // above), but callers destructure the result, so never return undefined.
    return { mode, strategy: "unsupported" };
  };

  const connectRealtimeStreaming = async (event, options) => {
    // Read before the key is, so a save during the token fetch marks these connections stale.
    const epoch = meetingEpoch;
    const assertLive = () => {
      if (epoch !== meetingEpoch) throw new Error("Meeting start abandoned after timing out");
    };
    const StreamingClass = getMeetingStreamingClient(options.provider);
    if (this._meetingMicStreaming?.isConnected) {
      await this._meetingMicStreaming.disconnect();
    }
    if (this._meetingSystemStreaming?.isConnected) {
      await this._meetingSystemStreaming.disconnect();
    }
    this._meetingMicStreaming = null;
    this._meetingSystemStreaming = null;
    const win = BrowserWindow.fromWebContents(event.sender);

    const connectOpts = {
      model: options.model,
      language: options.language,
      languages: options.languages,
      mode: options.mode,
      preconfigured: options.mode !== "byok",
      environment: options.environment,
      tenant: options.tenant,
      keyterms: this._meetingKeyterms?.(options) ?? options.keyterms,
      sampleRate: MEETING_STREAM_SAMPLE_RATE,
    };
    const { mode: systemAudioMode } = await getMeetingSystemAudioPlan();
    let pairs;
    if (systemAudioMode !== "unsupported") {
      const secrets = await fetchRealtimeToken(event, options, { streams: 2 });
      pairs = [
        { ref: "_meetingMicStreaming", secret: secrets[0], source: "mic" },
        { ref: "_meetingSystemStreaming", secret: secrets[1], source: "system" },
      ];
    } else {
      pairs = [
        {
          ref: "_meetingMicStreaming",
          secret: await fetchRealtimeToken(event, options),
          source: "mic",
        },
      ];
    }

    assertLive();
    for (const { ref, source } of pairs) {
      this[ref] = new StreamingClass();
      attachMeetingStreamingHandlers(this[ref], win, source);
    }

    const own = pairs.map(({ ref }) => this[ref]);
    try {
      await Promise.all(
        pairs.map(({ ref, secret, source }) =>
          this[ref].connect({
            apiKey: secret,
            token: secret,
            ...withMeetingSourceConnectOpts(connectOpts, source),
          })
        )
      );
      assertLive();
      if (pairs.some(({ ref }) => !this[ref]?.isConnected)) {
        throw new Error("Meeting transcription connection closed during startup.");
      }
      for (const { ref } of pairs) startHeartbeat(this[ref]);
    } catch (error) {
      await Promise.all(own.map((stream) => stream.disconnect().catch(() => ({ text: "" }))));
      if (epoch === meetingEpoch) {
        this._meetingMicStreaming = null;
        this._meetingSystemStreaming = null;
      }
      throw error;
    }

    return win;
  };

  // System audio captured in main (the macOS tap, the Windows and Linux
  // helpers) arrives on its own schedule, unsynchronized with the renderer's
  // mic, so mic chunks wait for that reference before echo analysis. Each
  // waits only as long as its reference lags: the echo detector searches
  // 500 ms back, and every millisecond held comes out of what's left for
  // speaker latency.
  const MEETING_MIC_REFERENCE_ALIGNMENT_MS = {
    native: 320,
    "wasapi-loopback": 100,
    "pipewire-loopback": 100,
  };
  // Only a reference chunk received this recently holds the mic, so a capture
  // that stopped or went idle doesn't delay it.
  const MEETING_MIC_REFERENCE_RECENT_MS = 1000;
  const MEETING_STARTUP_WARMUP_MS = 1500;
  const MEETING_MIC_BLEED_LOOKBACK_MS = 500;
  const MEETING_MIC_STATS_LOG_LIMIT = 200;
  const MEETING_SYSTEM_AUDIO_SILENCE_WARNING_MS = 45000;
  const MEETING_SYSTEM_AUDIO_TICK_MS = 2000;
  let meetingMicStatsLogCount = 0;
  let meetingSystemAudioStrategy = null;
  let meetingSystemChunkReceivedAt = null;
  let meetingSystemAudioSilenceTimer = null;
  let meetingSystemAudioTicker = null;
  let meetingSystemAudioWatchdogWin = null;

  const meetingSystemAudioWatchdog = createMeetingSystemAudioWatchdog({
    onResumed: () => {
      const win = meetingSystemAudioWatchdogWin;
      if (win && !win.isDestroyed()) {
        win.webContents.send("meeting-system-audio-resumed");
      }
    },
    onInterrupted: (payload) => {
      // debugLogger.error flattens its arguments into one string, dropping
      // both the meta and the scope, so the give-up event would vanish from a
      // log filtered on "meeting", the one filter used to triage this bug.
      if (payload.recovering) {
        debugLogger.warn("Meeting system audio interrupted, restarting", payload, "meeting");
      } else {
        debugLogger.warn("Meeting system audio capture gave up", payload, "meeting");
      }
      const win = meetingSystemAudioWatchdogWin;
      if (win && !win.isDestroyed()) {
        win.webContents.send("meeting-system-audio-interrupted", payload);
      }
    },
  });
  let meetingStartedAt = null;
  // A start or stop that timed out keeps running. The timeout bumps the epoch, so when it wakes it
  // gives up instead of touching the next meeting; the sequence says whether a newer start exists.
  let meetingEpoch = 0;
  let meetingStartSeq = 0;
  let meetingSendCounts = { mic: 0, system: 0 };
  const meetingEchoLeakDetector = new MeetingEchoLeakDetector();
  let meetingRecoveryError = null;
  let meetingFatalErrorSent = false;
  let meetingConnectionOptions = null;
  let meetingConnectionWin = null;
  let meetingReconnectAudioBuffers = { mic: [], system: [] };
  let meetingReconnectAudioBytes = { mic: 0, system: 0 };

  const fs = require("fs");
  let meetingDiarizationStream = null;
  let meetingDiarizationPath = null;
  let meetingDiarizationStartedAt = null;
  // Parallel raw mic capture so an in-person session (no audible system
  // audio) can be diarized; dropped as soon as the session proves to be a call.
  let meetingMicDiarizationStream = null;
  let meetingMicDiarizationPath = null;
  let meetingMicDiarizationStartedAt = null;
  let meetingSystemAudioHeard = false;
  const meetingSystemAudioHandover = createMeetingSystemAudioHandover();
  let meetingDiarizationSegments = [];
  let meetingRetractedMicSegments = [];
  let meetingLiveSpeakerActive = false;
  let meetingLiveSpeakerState = null;
  let meetingLiveSpeakerStartedAt = null;
  let meetingReclusterTimer = null;

  let meetingLocalMode = false;
  let meetingLocalBuffers = { mic: [], system: [] };
  let meetingLocalTimer = null;
  let meetingLocalWin = null;
  let meetingLocalTranscript = "";
  let meetingLocalProvider = null;
  let meetingLocalModel = null;
  let meetingLocalLanguage = null;
  // The pass that is transcribing buffered audio, if any. Stop and rollback
  // await it: a pass that finished after the reset would push its finals into
  // the next session and send them to no window.
  let meetingLocalTranscribePromise = null;
  let meetingPendingMicChunks = [];
  let meetingPendingMicFinals = [];
  let meetingPendingMicFinalTimer = null;
  let meetingAecEnabled = false;
  let meetingOneOnOneAttendee = null;
  let meetingOneOnOneProfileBound = false;
  let meetingNoteId = null;
  // First speaker index this session may mint; past a resumed note's ids.
  let meetingSpeakerIndexBase = 0;

  const getLiveSpeakerProfiles = () => {
    const attendees = this._getNoteNonSelfParticipants(meetingNoteId);
    const attendeeEmails = new Set();
    for (const p of attendees) {
      const email = (p.email || "").toLowerCase().trim();
      if (email) attendeeEmails.add(email);
    }
    if (attendeeEmails.size === 0) return [];
    return this.databaseManager
      .getSpeakerProfiles(true)
      .filter((p) => p.email && attendeeEmails.has(p.email.toLowerCase()));
  };
  const shouldSuppressMicTranscriptSegment = (startedAt, endedAt = Date.now()) =>
    meetingEchoLeakDetector.shouldSuppressMicSegment(startedAt, endedAt);

  const resolveOneOnOneAttendeeForNote = (noteId) => {
    if (!noteId) return null;
    try {
      const note = this.databaseManager.getNote(noteId);
      return this._resolveOneOnOneOtherParticipant(note?.participants);
    } catch (_) {
      return null;
    }
  };

  const resolveDiarizationEnabled = () =>
    (this.activeMeetingSpeakerConfig?.enabled ?? this.speakerDiarizationEnabled) !== false;

  const resolveSessionMaxSpeakers = () => {
    const count = this.activeMeetingSpeakerConfig?.expectedCount;
    const total = count ? Math.min(count, MAX_SPEAKER_COUNT) : DEFAULT_EXPECTED_SPEAKER_COUNT;
    return Math.max(1, total - 1);
  };

  const bindOneOnOneAttendeeToSpeaker = (speakerId) => {
    if (!meetingOneOnOneAttendee || meetingOneOnOneProfileBound || !speakerId) return;
    if (!resolveDiarizationEnabled()) return;
    const embedding = liveSpeakerIdentifier.getSpeakerEmbedding(speakerId);
    if (!embedding) return;
    try {
      const buffer = Buffer.from(embedding.buffer, embedding.byteOffset, embedding.byteLength);
      const profile = this.databaseManager.upsertSpeakerProfile(
        meetingOneOnOneAttendee.displayName,
        meetingOneOnOneAttendee.email,
        buffer
      );
      liveSpeakerIdentifier.mapSpeaker(
        speakerId,
        profile.id,
        meetingOneOnOneAttendee.displayName,
        null
      );
      meetingOneOnOneProfileBound = true;
    } catch (error) {
      debugLogger.warn(
        "1-on-1 attendee profile binding failed",
        { error: error.message },
        "speaker"
      );
    }
  };

  const dispatchMeetingAudioBuffer = (buffer, source, synthetic = false, capturedAt = null) => {
    if (meetingLocalMode) {
      // Local STT timestamps each batch with wall time, not a sample cursor.
      // Large synthetic gaps would dilute speech and inflate the next batch.
      if (synthetic) return;
      const queue = meetingLocalBuffers[source];
      // Lines are stamped with when they were said, not with when the model got to them.
      queue.startedAt ??= capturedAt ?? Date.now() - buffer.length / BYTES_PER_MS;
      queue.push(buffer);
      return;
    }

    const streaming = source === "mic" ? this._meetingMicStreaming : this._meetingSystemStreaming;
    if (!streaming) {
      if (meetingSendCounts[source] === 0) {
        debugLogger.error("Meeting audio send: no streaming instance", { source });
      }
      return;
    }

    // Echo-cancelled mic and the Windows/Linux system helpers carry no capture time: the chunk
    // ends now, so it began one chunk ago.
    // ponytail: ignores the helper's own few ms of delay.
    capturedAt ??= Date.now() - buffer.length / BYTES_PER_MS;

    let outbound = buffer;
    if (source === "mic" && buffer.length >= 2) {
      const { rms, peak, sampleCount } = computeChunkStats(buffer);
      // Evaluated eagerly (as before) because the stats log reports it.
      const systemSpeaking = meetingEchoLeakDetector.isSystemSpeaking(
        Date.now() - MEETING_MIC_BLEED_LOOKBACK_MS
      );
      const verdict = resolveMicChunkAction({
        mode: "streaming",
        source,
        rms,
        peak,
        sampleCount,
        isSystemSpeaking: () => systemSpeaking,
      });
      if (verdict.action === "zero") {
        outbound = Buffer.alloc(buffer.length);
      }
      if (meetingMicStatsLogCount < MEETING_MIC_STATS_LOG_LIMIT && (systemSpeaking || rms > 0.02)) {
        meetingMicStatsLogCount += 1;
        debugLogger.debug("Meeting mic audio stats", {
          rms: rms.toFixed(4),
          peak: peak.toFixed(4),
          systemSpeaking,
          zeroed: outbound !== buffer,
        });
      }
    } else if (source === "system" && buffer.length >= 2 && !synthetic) {
      // System chunks stream verbatim (no gate), so a periodic level readout
      // is the only way field logs can tell real audio from capture silence.
      const chunkCount = meetingSendCounts.system + 1;
      if (chunkCount === 1 || chunkCount % 200 === 0) {
        const { rms, peak } = computeChunkStats(buffer);
        debugLogger.debug("Meeting system audio stats", {
          rms: rms.toFixed(4),
          peak: peak.toFixed(4),
          chunkCount,
        });
      }
    }

    if (!synthetic) this.copilot?.onLevel?.(outbound);
    keepMeetingAudio(source, outbound, capturedAt, streaming);
    const sent = sendMeetingStreamingAudio(streaming, outbound, capturedAt);
    if (synthetic) return;
    meetingSendCounts[source]++;
    if (meetingSendCounts[source] <= 5 || meetingSendCounts[source] % 100 === 0) {
      debugLogger.debug("Meeting audio send", {
        source,
        bytes: buffer.length,
        sent,
        wsReady: streaming.ws?.readyState,
        totalSent: streaming.audioBytesSent,
        count: meetingSendCounts[source],
      });
    }
  };

  const stopMeetingAec = async () => {
    meetingAecEnabled = false;
    if (this.meetingAecManager) {
      await this.meetingAecManager.stop().catch(() => {});
    }
  };

  const startMeetingAec = async (systemAudioMode) => {
    meetingAecEnabled = false;
    if (meetingConnectionOptions.aecEnabled !== true) {
      return false;
    }
    if (systemAudioMode === "unsupported" || !this.meetingAecManager?.isAvailable()) {
      return false;
    }

    const started = await this.meetingAecManager
      .start({
        onMicChunk: (chunk) => {
          dispatchMeetingAudioBuffer(chunk, "mic");
        },
        onError: (error) => {
          debugLogger.warn("Meeting AEC helper disabled", { error: error.message }, "meeting");
          meetingAecEnabled = false;
          void this.meetingAecManager.stop().catch(() => {});
        },
        onWarning: (warning) => {
          debugLogger.debug("Meeting AEC helper warning", warning, "meeting");
        },
      })
      .catch((error) => {
        debugLogger.warn("Meeting AEC helper start failed", { error: error.message }, "meeting");
        return false;
      });

    meetingAecEnabled = !!started;
    if (meetingAecEnabled) {
      debugLogger.info("Meeting AEC helper started", { systemAudioMode }, "meeting");
    }
    return meetingAecEnabled;
  };

  const flushPendingMeetingMicChunks = (force = false) => {
    if (!meetingPendingMicChunks.length) {
      return;
    }

    const now = Date.now();
    const holdMs =
      force || !meetingMicNeedsReferenceAlignment()
        ? 0
        : MEETING_MIC_REFERENCE_ALIGNMENT_MS[meetingSystemAudioStrategy];
    while (meetingPendingMicChunks.length > 0) {
      const next = meetingPendingMicChunks[0];
      if (holdMs && now - next.queuedAt < holdMs) {
        break;
      }

      meetingPendingMicChunks.shift();
      const analysis = meetingEchoLeakDetector.analyzeMicChunk(next.buffer);
      if (next.analysisOnly) {
        continue;
      }
      if (analysis?.shouldMute && !meetingAecEnabled) {
        if (!meetingLocalMode) {
          dispatchMeetingAudioBuffer(Buffer.alloc(next.buffer.length), "mic", false, next.queuedAt);
        }
        continue;
      }

      dispatchMeetingAudioBuffer(next.buffer, "mic", false, next.queuedAt);
    }
  };

  const meetingMicNeedsReferenceAlignment = () =>
    Object.hasOwn(MEETING_MIC_REFERENCE_ALIGNMENT_MS, meetingSystemAudioStrategy) &&
    meetingSystemChunkReceivedAt !== null &&
    Date.now() - meetingSystemChunkReceivedAt < MEETING_MIC_REFERENCE_RECENT_MS;

  const setMeetingSystemAudioStrategy = (strategy) => {
    meetingSystemAudioStrategy = strategy;
    // A capture that fell back no longer delivers the reference these
    // chunks are waiting for, so release them now.
    if (!meetingMicNeedsReferenceAlignment()) {
      flushPendingMeetingMicChunks(true);
    }
  };

  const processMeetingMicWithAec = (buffer) => {
    if (!meetingAecEnabled) {
      return false;
    }

    const sent = this.meetingAecManager?.processMicBuffer(buffer);
    if (sent) {
      meetingPendingMicChunks.push({
        buffer,
        queuedAt: Date.now(),
        analysisOnly: true,
      });
      flushPendingMeetingMicChunks();
      return true;
    }

    meetingAecEnabled = false;
    return false;
  };

  const stopLiveSpeakerIdentification = async () => {
    if (!meetingLiveSpeakerActive) {
      return null;
    }

    if (meetingReclusterTimer) {
      clearInterval(meetingReclusterTimer);
      meetingReclusterTimer = null;
    }

    meetingLiveSpeakerActive = false;
    meetingLiveSpeakerState = await liveSpeakerIdentifier.stop();
    return meetingLiveSpeakerState;
  };

  const startLiveSpeakerIdentification = async (win, systemAudioMode) => {
    await stopLiveSpeakerIdentification();

    if (
      !supportsLiveSpeakerIdentification(systemAudioMode) ||
      !liveSpeakerIdentifier.isAvailable()
    ) {
      return false;
    }

    const diarizationEnabled = resolveDiarizationEnabled();
    if (!diarizationEnabled) {
      return false;
    }

    meetingLiveSpeakerState = null;
    // Anchored on the first system chunk instead, in sendMeetingAudio.
    meetingLiveSpeakerStartedAt = null;
    const started = await liveSpeakerIdentifier
      .start(
        (identification) => {
          if (!win || win.isDestroyed() || meetingLiveSpeakerStartedAt == null) {
            return;
          }

          bindOneOnOneAttendeeToSpeaker(identification.speakerId);

          const displayName = meetingOneOnOneAttendee
            ? meetingOneOnOneAttendee.displayName
            : identification.displayName;

          const startTime = Math.max(
            meetingLiveSpeakerStartedAt,
            meetingLiveSpeakerStartedAt + identification.startTime * 1000
          );
          const endTime = Math.max(
            startTime,
            meetingLiveSpeakerStartedAt + identification.endTime * 1000
          );
          const enrichedIdentification = {
            ...identification,
            displayName,
            startTime,
            endTime,
          };

          win.webContents.send("meeting-speaker-identified", enrichedIdentification);

          for (const seg of meetingDiarizationSegments) {
            if (
              seg.source === "system" &&
              seg.timestamp != null &&
              seg.timestamp >= startTime &&
              seg.timestamp <= endTime &&
              (!seg.speaker || seg.speakerIsPlaceholder)
            ) {
              applyConfirmedSpeaker(seg, {
                speaker: identification.speakerId,
                speakerName: displayName || seg.speakerName,
                speakerIsPlaceholder: false,
              });
            }
          }
        },
        {
          getSpeakerProfiles: getLiveSpeakerProfiles,
          maxSpeakers: resolveSessionMaxSpeakers(),
          enabled: true,
          speakerIndexBase: meetingSpeakerIndexBase,
        }
      )
      .catch((error) => {
        // isAvailable() only stats the model file, so a corrupt model or an
        // onnxruntime binding that won't load still throws here. Speaker labels
        // are an enhancement — never let them take the recording down with them.
        debugLogger.warn(
          "Live speaker identification start failed",
          { error: error.message },
          "speaker"
        );
        return false;
      });

    if (started) {
      meetingLiveSpeakerActive = true;
      meetingReclusterTimer = setInterval(async () => {
        if (!meetingLiveSpeakerActive || !win || win.isDestroyed()) return;

        const merges = await liveSpeakerIdentifier.recluster();
        if (!merges.length) return;

        for (const { keep, remove, displayName } of merges) {
          for (const seg of meetingDiarizationSegments) {
            if (seg.speaker === remove) {
              seg.speaker = keep;
              if (displayName) seg.speakerName = displayName;
            }
          }
        }

        win.webContents.send("meeting-speakers-merged", merges);
      }, 30_000);
    } else {
      meetingLiveSpeakerStartedAt = null;
    }

    return started;
  };

  const transcribeLocalMeetingChunk = async (source) => {
    const chunks = meetingLocalBuffers[source];
    if (!chunks.length) return;

    let pcm24k = Buffer.concat(chunks);
    const startedAt = chunks.startedAt ?? Date.now() - pcm24k.length / BYTES_PER_MS;
    const rest = [];
    // The timer is cleared once the meeting is stopping: then everything goes.
    const cut = meetingLocalTimer ? pauseCut(pcm24k) : pcm24k.length;
    if (cut < pcm24k.length) {
      rest.push(pcm24k.subarray(cut));
      rest.startedAt = startedAt + cut / BYTES_PER_MS;
      pcm24k = pcm24k.subarray(0, cut);
    }
    meetingLocalBuffers[source] = rest;
    const chunkDurationMs = pcm24k.length / BYTES_PER_MS;

    const pcm16k = downsample24kTo16k(pcm24k);

    const { rms, peak, sampleCount } = computeChunkStats(pcm16k);
    const verdict = resolveMicChunkAction({
      mode: "local",
      source,
      rms,
      peak,
      sampleCount,
      isSystemSpeaking: () =>
        meetingEchoLeakDetector.isSystemSpeaking(startedAt, startedAt + chunkDurationMs),
    });
    if (verdict.action === "skip") {
      debugLogger.debug(
        verdict.reason === "silence"
          ? "Skipping silent meeting chunk"
          : "Skipping system-dominant mic chunk",
        {
          source,
          rms: rms.toFixed(4),
          peak: peak.toFixed(4),
        }
      );
      return;
    }

    const wav = pcm16ToWav(pcm16k);
    const epoch = meetingEpoch;

    try {
      let result;
      if (isSherpaLocalProvider(meetingLocalProvider)) {
        result = await this.parakeetManager.transcribeLocalParakeet(wav, {
          model: meetingLocalModel,
          language: meetingLocalLanguage,
        });
      } else {
        const vadOptions = this._resolveWhisperVadOptions("meeting");
        result = await this.whisperManager.transcribeLocalWhisper(wav, {
          model: meetingLocalModel,
          language: meetingLocalLanguage,
          // Keep whisper.cpp's default decoder thresholds on this continuous
          // load: the raised #1458 values multiply temperature-fallback
          // re-decodes, and meeting chunks already have RMS-gate, VAD, and
          // holdback/dedup hallucination protection.
          skipDecoderThresholds: true,
          ...vadOptions,
        });
      }

      // The meeting was given up on while the model worked: these words belong to no later one.
      if (epoch !== meetingEpoch) return;

      if (result?.success && result.text?.trim()) {
        const text = result.text.trim();
        const segTimestamp = Math.round(startedAt);
        let micSuppression = null;
        if (source === "mic") {
          micSuppression = shouldSuppressMicTranscriptSegment(
            segTimestamp,
            segTimestamp + chunkDurationMs
          );
          debugLogger.debug("Local meeting transcription candidate", {
            source,
            text: text.slice(0, 80),
            suppress: micSuppression.suppress,
            reason: micSuppression.reason,
            hasBleedEvidence: micSuppression.hasBleedEvidence,
            likelyRenderBleed: micSuppression.likelyRenderBleed,
            averageCorrelation: micSuppression.averageCorrelation?.toFixed(3),
            averageResidual: micSuppression.averageResidual?.toFixed(3),
          });
          if (micSuppression.suppress) {
            debugLogger.debug("Suppressing contaminated local mic segment", {
              reason: micSuppression.reason,
              averageCorrelation: micSuppression.averageCorrelation?.toFixed(3),
              averageResidual: micSuppression.averageResidual?.toFixed(3),
              text: text.slice(0, 80),
            });
            return;
          }

          if (shouldSkipDuplicateMicSegment(text, segTimestamp, micSuppression)) {
            debugLogger.debug("Skipping duplicate local mic segment that matches system audio", {
              text: text.slice(0, 80),
              averageCorrelation: micSuppression.averageCorrelation?.toFixed(3),
              averageResidual: micSuppression.averageResidual?.toFixed(3),
            });
            return;
          }
        } else {
          debugLogger.debug("Local meeting transcription candidate", {
            source,
            text: text.slice(0, 80),
          });
        }

        if (source === "system") {
          const pending = removePendingMicFinalsFor(text, segTimestamp);
          if (pending.length > 0) {
            debugLogger.debug(
              "Dropping buffered local mic segments after system transcript arrived",
              {
                count: pending.length,
                text: text.slice(0, 80),
              }
            );
          }

          const retracted = removeRacingMicEntriesFor(text, segTimestamp);
          for (const stale of retracted) {
            if (meetingLocalWin && !meetingLocalWin.isDestroyed()) {
              meetingLocalWin.webContents.send("meeting-transcription-segment", {
                text: stale.text,
                source: "mic",
                type: "retract",
                timestamp: stale.timestamp,
              });
            }
          }
        }

        const sendLocalSegment = (channel, payload) => {
          if (channel !== "meeting-transcription-segment") {
            return;
          }

          if (meetingLocalWin && !meetingLocalWin.isDestroyed()) {
            meetingLocalWin.webContents.send(channel, payload);
          }
        };

        if (source === "mic" && hasRiskyMicDuplicateProfile(micSuppression)) {
          debugLogger.debug("Buffering risky local mic segment before renderer commit", {
            text: text.slice(0, 80),
            holdbackMs: LOCAL_RISKY_MIC_SEGMENT_HOLDBACK_MS,
            reason: micSuppression?.reason,
            hasBleedEvidence: micSuppression?.hasBleedEvidence,
          });
          queuePendingMicFinal({
            text,
            timestamp: segTimestamp,
            micSuppression,
            holdbackMs: LOCAL_RISKY_MIC_SEGMENT_HOLDBACK_MS,
            emit: () =>
              sendMeetingFinalSegment({
                text,
                source,
                timestamp: segTimestamp,
                micSuppression,
                send: sendLocalSegment,
                includeInLocalTranscript: true,
              }),
          });
          return;
        }

        sendMeetingFinalSegment({
          text,
          source,
          timestamp: segTimestamp,
          micSuppression,
          send: sendLocalSegment,
          includeInLocalTranscript: true,
        });
      }
    } catch (error) {
      debugLogger.error("Local meeting transcription chunk failed", {
        source,
        error: error.message,
      });
      if (meetingLocalWin && !meetingLocalWin.isDestroyed()) {
        meetingLocalWin.webContents.send("meeting-transcription-error", error.message);
      }
    }
  };

  const transcribeAllLocalBuffers = () => {
    if (meetingLocalTranscribePromise) {
      const waiting =
        meetingLocalBuffers.system.startedAt ?? meetingLocalBuffers.mic.startedAt ?? Date.now();
      // Nothing is dropped, but the user should know why lines are late.
      if (!meetingLocalBuffers.lagWarned && Date.now() - waiting > 30_000) {
        meetingLocalBuffers.lagWarned = true;
        meetingLocalWin?.webContents.send(
          "meeting-transcription-error",
          "localTranscriptionBehind"
        );
      }
      return meetingLocalTranscribePromise;
    }
    const epoch = meetingEpoch;
    const pass = (async () => {
      try {
        await transcribeLocalMeetingChunk("system");
        // An abandoned pass must not take the next meeting's audio.
        if (epoch === meetingEpoch) await transcribeLocalMeetingChunk("mic");
      } finally {
        if (meetingLocalTranscribePromise === pass) meetingLocalTranscribePromise = null;
      }
    })();
    meetingLocalTranscribePromise = pass;
    return pass;
  };

  const settleLocalMeetingTranscription = async () => {
    if (meetingLocalTimer) {
      clearInterval(meetingLocalTimer);
      meetingLocalTimer = null;
    }
    await meetingLocalTranscribePromise?.catch(() => {});
  };

  const dropMeetingMicDiarizationCapture = () => {
    if (meetingMicDiarizationStream) {
      meetingMicDiarizationStream.end();
      meetingMicDiarizationStream = null;
    }
    if (meetingMicDiarizationPath) {
      fs.unlink(meetingMicDiarizationPath, () => {});
      meetingMicDiarizationPath = null;
    }
    meetingMicDiarizationStartedAt = null;
  };

  const resetMeetingLocalState = () => {
    if (meetingLocalTimer) {
      clearInterval(meetingLocalTimer);
      meetingLocalTimer = null;
    }
    if (meetingReclusterTimer) {
      clearInterval(meetingReclusterTimer);
      meetingReclusterTimer = null;
    }
    void stopLiveSpeakerIdentification();
    meetingLiveSpeakerState = null;
    meetingLiveSpeakerStartedAt = null;
    meetingOneOnOneAttendee = null;
    meetingOneOnOneProfileBound = false;
    meetingNoteId = null;
    meetingSpeakerIndexBase = 0;
    this._activeMeetingNoteId = null;
    meetingLocalMode = false;
    meetingLocalBuffers = { mic: [], system: [] };
    meetingLocalTranscribePromise = null;
    if (meetingDiarizationStream) {
      meetingDiarizationStream.end();
      meetingDiarizationStream = null;
    }
    if (meetingDiarizationPath) {
      fs.unlink(meetingDiarizationPath, () => {});
      meetingDiarizationPath = null;
    }
    meetingDiarizationStartedAt = null;
    dropMeetingMicDiarizationCapture();
    meetingSystemAudioHeard = false;
    meetingSystemAudioHandover.reset();
    meetingDiarizationSegments = [];
    meetingRetractedMicSegments = [];
    meetingLocalWin = null;
    meetingLocalTranscript = "";
    meetingLocalProvider = null;
    meetingLocalModel = null;
    meetingLocalLanguage = null;
    meetingPendingMicChunks = [];
    meetingSystemChunkReceivedAt = null;
    resetPendingMicFinals();
    meetingAecEnabled = false;
    meetingStartedAt = null;
    meetingEchoLeakDetector.reset();
  };

  const resetMeetingStreamingState = () => {
    this.copilot?.endSession();
    this._meetingMicStreaming = null;
    this._meetingSystemStreaming = null;
    meetingSendCounts = { mic: 0, system: 0 };
    meetingMicStatsLogCount = 0;
    meetingLiveSpeakerStartedAt = null;
    meetingPendingMicChunks = [];
    meetingSystemChunkReceivedAt = null;
    resetPendingMicFinals();
    meetingAecEnabled = false;
    meetingEchoLeakDetector.reset();
    meetingRecoveryError = null;
    meetingFatalErrorSent = false;
    meetingConnectionOptions = null;
    meetingConnectionWin = null;
    resetMeetingReconnectAudio();
  };

  const disconnectMeetingStreaming = async ({ flushPending = false } = {}) => {
    const results = await Promise.all([
      this._meetingMicStreaming
        ? this._meetingMicStreaming.disconnect().catch(() => ({ text: "" }))
        : Promise.resolve({ text: "" }),
      this._meetingSystemStreaming
        ? this._meetingSystemStreaming.disconnect().catch(() => ({ text: "" }))
        : Promise.resolve({ text: "" }),
    ]);

    if (flushPending) {
      flushPendingMicFinals(true);
    }

    resetMeetingStreamingState();
    return results;
  };

  const clearMeetingSystemAudioSilenceTimer = () => {
    if (meetingSystemAudioSilenceTimer) {
      clearTimeout(meetingSystemAudioSilenceTimer);
      meetingSystemAudioSilenceTimer = null;
    }
  };

  // One-shot: system capture is active but nothing audible has arrived by the
  // deadline, so tell the meeting window the remote side may be missing from
  // the transcript. Audio arriving before the deadline cancels it outright;
  // the toast itself is time-boxed by the renderer, not by later audio.
  const armMeetingSystemAudioSilenceTimer = (win, systemAudioStrategy) => {
    clearMeetingSystemAudioSilenceTimer();
    meetingSystemAudioSilenceTimer = setTimeout(() => {
      meetingSystemAudioSilenceTimer = null;
      if (meetingSystemAudioHeard) return;
      debugLogger.debug(
        "Meeting system audio still silent past warning window",
        { systemAudioStrategy, timeoutMs: MEETING_SYSTEM_AUDIO_SILENCE_WARNING_MS },
        "meeting"
      );
      if (win && !win.isDestroyed()) {
        win.webContents.send("meeting-system-audio-silent", { systemAudioStrategy });
      }
    }, MEETING_SYSTEM_AUDIO_SILENCE_WARNING_MS);
  };

  const clearMeetingSystemAudioTicker = () => {
    if (meetingSystemAudioTicker) {
      clearInterval(meetingSystemAudioTicker);
      meetingSystemAudioTicker = null;
    }
  };

  const stopMeetingSystemAudioWatchdog = () => {
    clearMeetingSystemAudioTicker();
    // Detaches the capture too, which strands any restart still in flight.
    meetingSystemAudioWatchdog.stop();
    meetingSystemAudioWatchdogWin = null;
  };

  // Rolling counterpart to the one-shot warning above, which only covers a
  // session that never produced audio and stops watching once any arrives.
  const startMeetingSystemAudioWatchdog = (win, systemAudioStrategy) => {
    // Deliberately not stopMeetingSystemAudioWatchdog(): capture is already
    // running and attached by this point, and detaching it here would leave a
    // watchdog that reports stalls it cannot recover from.
    clearMeetingSystemAudioTicker();
    meetingSystemAudioWatchdogWin = win;
    meetingSystemAudioWatchdog.start({
      systemAudioStrategy,
      // Only the macOS tap delivers a chunk every period regardless of what
      // is playing; a gap from the loopback helpers proves nothing.
      watchesDelivery: systemAudioStrategy === "native",
    });
    meetingSystemAudioTicker = setInterval(
      () => meetingSystemAudioWatchdog.tick(),
      MEETING_SYSTEM_AUDIO_TICK_MS
    );
  };

  const rollbackMeetingTranscriptionStart = async () => {
    clearMeetingSystemAudioSilenceTimer();
    stopMeetingSystemAudioWatchdog();
    if (this.audioTapManager) {
      await this.audioTapManager.stop().catch(() => {});
    }
    if (this.linuxPortalAudioManager) {
      await this.linuxPortalAudioManager.stop().catch(() => {});
    }
    if (this.windowsLoopbackAudioManager) {
      await this.windowsLoopbackAudioManager.stop().catch(() => {});
    }
    await stopMeetingAec();
    await stopLiveSpeakerIdentification().catch(() => {});
    // Late finals from either path must land before the reset clears them.
    await settleLocalMeetingTranscription();
    await disconnectMeetingStreaming().catch(() => {});
    resetMeetingLocalState();
    this.activeMeetingSpeakerConfig = null;
  };

  // Dev phase: the copilot's saved suggestions for a note (shown in its transcript by wall-clock time).
  ipcMain.handle(
    "get-copilot-suggestions-for-note",
    (_event, noteId) => this.copilot?.suggestionsForNote?.(noteId) ?? []
  );

  const startMeetingTranscription = async (event, options = {}) => {
    // Show the copilot window right away; its session itself starts once the audio is up (onStarted).
    try {
      this.copilot?.openForMeeting?.();
    } catch {}
    const epoch = meetingEpoch;
    const assertLive = () => {
      if (epoch !== meetingEpoch) throw new Error("Meeting start abandoned after timing out");
    };
    if (meetingTranscriptionStartInProgress) {
      debugLogger.debug("Meeting transcription start already in progress, ignoring");
      return { success: false, error: "Operation in progress" };
    }

    if (!ALLOWED_MEETING_PROVIDERS.has(options.provider)) {
      return { success: false, error: `Unsupported provider: ${options.provider}` };
    }

    meetingTranscriptionStartInProgress = true;
    const startSeq = ++meetingStartSeq;
    // The lifecycle wrapper is the only caller and always injects the same
    // sessionId it registered; re-deriving one here would silently break
    // scoped stop/auto-end matching.
    const recordingSessionId = options.sessionId;
    meetingStartedAt = Date.now();
    // Stop captures and clears the segments, but a stop that fails partway
    // (the audio tap won't stop) never gets there.
    meetingDiarizationSegments = [];
    meetingConnectionOptions = options;
    meetingConnectionWin = BrowserWindow.fromWebContents(event.sender);
    meetingFatalErrorSent = false;
    this.meetingDetectionEngine?.endRecordingSession();
    this.meetingDetectionEngine?.setUserRecording(true);

    const completeStart = async (result) => {
      assertLive();
      await this.meetingDetectionEngine?.beginRecordingSession({
        sessionId: recordingSessionId,
        autoEndEligible: options.autoEndEligible === true,
        ownerWebContents: event.sender,
        noteId: options.noteId ?? null,
        // Renderer loopback may still fail after main chooses its strategy.
        // Auto-end stays fail-safe until the renderer confirms a real source.
        systemAudioAvailable: false,
      });
      setMeetingSystemAudioStrategy(result.systemAudioStrategy);
      // Arms on any active system-audio strategy — capture follows platform
      // capability, not call detection — so the warning copy also covers
      // in-person recordings where a silent system tap is expected.
      if (result.systemAudioStrategy && result.systemAudioStrategy !== "unsupported") {
        armMeetingSystemAudioSilenceTimer(meetingConnectionWin, result.systemAudioStrategy);
        startMeetingSystemAudioWatchdog(meetingConnectionWin, result.systemAudioStrategy);
      }
      return {
        ...result,
        sessionId: recordingSessionId,
        speakerIndexBase: meetingSpeakerIndexBase,
      };
    };

    try {
      const systemAudioPlan = await getMeetingSystemAudioPlan({ refreshWindowsCapability: true });
      assertLive();
      let { mode: systemAudioMode, strategy: systemAudioStrategy } = systemAudioPlan;
      setMeetingSystemAudioStrategy(systemAudioStrategy);
      meetingEchoLeakDetector.reset();
      meetingOneOnOneAttendee = resolveOneOnOneAttendeeForNote(options.noteId);
      meetingOneOnOneProfileBound = false;
      meetingNoteId = options.noteId ?? null;
      meetingSpeakerIndexBase = this._resolveMeetingSpeakerIndexBase(
        meetingNoteId,
        options.speakerIndexBase
      );
      this._activeMeetingNoteId = meetingNoteId;

      // Seed the speaker cap from the note/calendar participants up front so live
      // identification isn't stuck at the default if the renderer never pushes a config.
      if (!this.activeMeetingSpeakerConfig) {
        this.activeMeetingSpeakerConfig = this._resolveInitialMeetingSpeakerConfig(meetingNoteId);
      }

      if (systemAudioMode === "unsupported" && this._meetingSystemStreaming?.isConnected) {
        await this._meetingSystemStreaming.disconnect().catch(() => ({ text: "" }));
        this._meetingSystemStreaming = null;
      }

      if (options.provider === "local") {
        meetingLocalMode = true;
        meetingLocalProvider = options.localProvider || "whisper";
        meetingLocalModel = options.localModel || null;
        meetingLocalLanguage = options.language || null;
        meetingLocalWin = BrowserWindow.fromWebContents(event.sender);
        meetingLocalBuffers = { mic: [], system: [] };
        meetingLocalTranscript = "";

        await startLiveSpeakerIdentification(meetingLocalWin, systemAudioMode);
        assertLive();
        await startMeetingAec(systemAudioMode);
        assertLive();

        meetingLocalTimer = setInterval(() => {
          transcribeAllLocalBuffers();
        }, LOCAL_MEETING_CHUNK_INTERVAL_MS);

        ({ systemAudioMode, systemAudioStrategy } = await startMeetingSystemAudio(
          event,
          systemAudioMode,
          systemAudioStrategy,
          "in local meeting mode"
        ));
        assertLive();

        debugLogger.debug("Meeting transcription started in local mode", {
          provider: meetingLocalProvider,
          systemAudioMode,
          systemAudioStrategy,
        });

        return await completeStart({
          success: true,
          systemAudioMode,
          systemAudioStrategy,
          oneOnOneAttendee: meetingOneOnOneAttendee,
        });
      }

      await connectRealtimeStreaming(event, options);
      assertLive();
      const realtimeWin = BrowserWindow.fromWebContents(event.sender);
      await startLiveSpeakerIdentification(realtimeWin, systemAudioMode);
      assertLive();
      await startMeetingAec(systemAudioMode);
      assertLive();
      ({ systemAudioMode, systemAudioStrategy } = await startMeetingSystemAudio(
        event,
        systemAudioMode,
        systemAudioStrategy,
        "in realtime mode"
      ));
      assertLive();
      return await completeStart({
        success: true,
        systemAudioMode,
        systemAudioStrategy,
        oneOnOneAttendee: meetingOneOnOneAttendee,
      });
    } catch (error) {
      // A newer start owns the shared capture now; otherwise clean up, late steps included.
      if (startSeq === meetingStartSeq) {
        await rollbackMeetingTranscriptionStart();
        this.meetingDetectionEngine?.endRecordingSession(recordingSessionId);
        this.meetingDetectionEngine?.setUserRecording(false);
      }
      debugLogger.error("Meeting transcription start error", { error: error.message });
      return toFailure(error);
    } finally {
      if (epoch === meetingEpoch) meetingTranscriptionStartInProgress = false;
    }
  };

  const sendMeetingAudio = (audioBuffer, source, synthetic = false, capturedAt = null) => {
    const outboundBuffer = Buffer.isBuffer(audioBuffer) ? audioBuffer : Buffer.from(audioBuffer);
    // Auto-end judges "is anyone audible" from the raw chunk of either
    // channel, before AEC/holdback/muting can swallow it.
    if (!synthetic) {
      this.meetingDetectionEngine?.recordMeetingAudioChunk(source, outboundBuffer);
    }

    if (source === "system") {
      const receivedAt = Date.now();
      // Recovery silence repairs sample clocks, but is not current capture
      // evidence or an AEC reference for the mic arriving now.
      if (!synthetic) {
        meetingEchoLeakDetector.recordSystemChunk(outboundBuffer, receivedAt);
        meetingSystemChunkReceivedAt = receivedAt;
        if (meetingAecEnabled && !this.meetingAecManager?.processSystemBuffer(outboundBuffer)) {
          meetingAecEnabled = false;
        }
        flushPendingMeetingMicChunks();
      }

      if (meetingLiveSpeakerActive) {
        // identification.startTime counts samples from the first chunk the
        // identifier sees, so the wall-clock anchor has to be the arrival of
        // that chunk. Stamping it when identification starts is only correct
        // when capture is already running (the macOS tap); the Windows
        // loopback helper can take seconds to hand over its first buffer, and
        // a stale anchor shifts every label earlier by that gap.
        meetingLiveSpeakerStartedAt ??= receivedAt;
        void liveSpeakerIdentifier.feedAudio(outboundBuffer);
      }

      // Kept only to tell the speakers apart afterwards: not written at all when that is off.
      if (resolveDiarizationEnabled()) {
        if (!meetingDiarizationStream) {
          meetingDiarizationPath = path.join(
            getPrivateTempDir(),
            `ow-diarize-raw-${Date.now()}.pcm`
          );
          meetingDiarizationStream = fs.createWriteStream(meetingDiarizationPath, {
            mode: 0o600,
          });
          meetingDiarizationStartedAt = receivedAt;
        }
        meetingDiarizationStream.write(outboundBuffer);
      }

      if (!synthetic) {
        // Every real chunk feeds the watchdog, including actual silence.
        const { rms, peak } = computeChunkStats(outboundBuffer);
        const audible = rms >= MEETING_MIC_SILENCE_RMS || peak >= MEETING_MIC_SILENCE_PEAK;
        meetingSystemAudioWatchdog.recordChunk(audible);
        if (audible && !meetingSystemAudioHeard) {
          // A call is audibly underway, so stop paying the mic capture's disk cost.
          meetingSystemAudioHeard = true;
          dropMeetingMicDiarizationCapture();
        }
      }

      dispatchMeetingAudioBuffer(outboundBuffer, "system", synthetic, capturedAt);
      return;
    }

    if (source === "mic") {
      // Until the session proves to be a call (audible system audio), keep a
      // raw mic capture so an in-person recording can be diarized. Written
      // pre-AEC/pre-gate so the timeline stays continuous, like the system
      // capture above.
      if (!meetingSystemAudioHeard && resolveDiarizationEnabled()) {
        if (!meetingMicDiarizationStream) {
          const receivedAt = Date.now();
          meetingMicDiarizationPath = path.join(
            getPrivateTempDir(),
            `ow-diarize-raw-mic-${receivedAt}.pcm`
          );
          meetingMicDiarizationStream = fs.createWriteStream(meetingMicDiarizationPath, {
            mode: 0o600,
          });
          meetingMicDiarizationStartedAt = receivedAt;
        }
        meetingMicDiarizationStream.write(outboundBuffer);
      }

      if (processMeetingMicWithAec(outboundBuffer)) {
        return;
      }

      meetingPendingMicChunks.push({
        buffer: outboundBuffer,
        queuedAt: Date.now(),
      });
      flushPendingMeetingMicChunks();
      return;
    }
  };

  // The Windows helper reports capture_silent when its own stream is silent
  // while a render endpoint is playing, which activation success cannot
  // detect. Start renderer loopback beside it; the handover decides whether
  // it takes the channel.
  const degradeMeetingSystemAudioToLoopback = (event) => {
    if (!meetingSystemAudioHandover.begin()) return;
    debugLogger.warn(
      "Windows system audio helper captured only silence, starting renderer loopback beside it",
      {},
      "meeting"
    );
    const win = BrowserWindow.fromWebContents(event.sender);
    if (win && !win.isDestroyed()) {
      win.webContents.send("meeting-system-audio-degraded");
    }
  };

  const completeMeetingSystemAudioHandover = () => {
    debugLogger.info("Renderer loopback took over system audio capture", {}, "meeting");
    meetingSystemAudioWatchdog.detachCapture();
    // Renderer loopback runs on the mic's clock, so the mic stops waiting.
    setMeetingSystemAudioStrategy("loopback");
    void this.windowsLoopbackAudioManager?.stop().catch(() => {});
  };

  const startManagedMeetingSystemAudio = (event, manager, warningLabel, onWarningCode) => {
    const win = BrowserWindow.fromWebContents(event.sender);
    const timeline = manager === this.audioTapManager ? require("../meetingAudioTimeline")() : null;
    let captureStarted = false;
    const startCapture = () => {
      if (captureStarted) timeline?.markRestart();
      captureStarted = true;
      return manager.start({
        onChunk: (chunk) => {
          if (!meetingSystemAudioHandover.acceptNativeChunk(chunk)) return;
          if (timeline) {
            timeline.write(chunk, (buffer, synthetic, capturedAt) =>
              sendMeetingAudio(buffer, "system", synthetic, capturedAt)
            );
          } else {
            sendMeetingAudio(chunk, "system");
          }
        },
        // The helper stopped by itself: the watchdog starts it again, tells the user, and gives up after a few tries.
        onError: (error) => {
          debugLogger.warn("System audio helper stopped", { error: error.message }, "meeting");
          meetingSystemAudioWatchdog.reportDeviceInvalidated();
        },
        onWarning: (warning) => {
          debugLogger.warn(
            warningLabel,
            { code: warning.code, message: warning.message },
            "meeting"
          );
          onWarningCode?.(warning.code);
        },
      });
    };

    // Keep the native sample timeline through recovery, including the stall
    // before detection and the helper restart. New sessions get a new timeline.
    meetingSystemAudioWatchdog.attachCapture({
      stop: () => manager.stop(),
      start: startCapture,
    });

    return startCapture();
  };

  const fallBackToMicOnly = async (context) => {
    if (this._meetingSystemStreaming?.isConnected) {
      await this._meetingSystemStreaming.disconnect().catch((disconnectError) => {
        debugLogger.debug(
          `System streaming disconnect during ${context} fallback failed`,
          { error: disconnectError.message },
          "meeting"
        );
      });
    }
    this._meetingSystemStreaming = null;
    // No system capture left to recover, so drop the restart hook with it.
    stopMeetingSystemAudioWatchdog();
    await stopLiveSpeakerIdentification().catch(() => {});
  };

  const startMeetingSystemAudio = async (event, systemAudioMode, systemAudioStrategy, context) => {
    if (systemAudioMode === "native") {
      try {
        await startManagedMeetingSystemAudio(
          event,
          this.audioTapManager,
          "macOS system audio tap warning",
          (code) => {
            // The tap is pinned to the devices it saw at creation, so a route
            // change can strand it. Restart before the stall window elapses.
            if (code === "device_invalidated") {
              meetingSystemAudioWatchdog.reportDeviceInvalidated();
            }
          }
        );
        return { systemAudioMode, systemAudioStrategy };
      } catch (error) {
        debugLogger.warn(
          `Native system audio tap failed ${context}, falling back to mic-only`,
          { error: error.message },
          "meeting"
        );
        await fallBackToMicOnly("native");
        return { systemAudioMode: "unsupported", systemAudioStrategy: "unsupported" };
      }
    }

    if (systemAudioStrategy === "wasapi-loopback") {
      try {
        await startManagedMeetingSystemAudio(
          event,
          this.windowsLoopbackAudioManager,
          "Windows system audio warning",
          (code) => {
            if (code === "capture_silent") {
              degradeMeetingSystemAudioToLoopback(event);
            }
          }
        );
        return { systemAudioMode, systemAudioStrategy };
      } catch (error) {
        debugLogger.warn(
          `Windows system audio helper failed ${context}, falling back to renderer loopback`,
          { error: error.message },
          "meeting"
        );
        // The renderer captures via Chromium's display-media loopback when
        // it sees the downgraded strategy in the start result.
        return { systemAudioMode, systemAudioStrategy: "loopback" };
      }
    }

    if (systemAudioStrategy !== "pipewire-loopback") {
      return { systemAudioMode, systemAudioStrategy };
    }

    try {
      await startManagedMeetingSystemAudio(
        event,
        this.linuxPortalAudioManager,
        "Linux PipeWire system audio warning"
      );
      return { systemAudioMode, systemAudioStrategy };
    } catch (error) {
      debugLogger.warn(
        `Linux PipeWire helper failed ${context}, falling back to mic-only`,
        { error: error.message },
        "meeting"
      );
      await fallBackToMicOnly("PipeWire");
      return { systemAudioMode: "unsupported", systemAudioStrategy: "unsupported" };
    }
  };

  ipcMain.on("meeting-transcription-send", (_event, audioBuffer, source) => {
    const buffer = Buffer.isBuffer(audioBuffer) ? audioBuffer : Buffer.from(audioBuffer);
    if (source === "system") {
      const route = meetingSystemAudioHandover.acceptRendererChunk(buffer);
      if (route === "drop") return;
      if (route === "takeover") completeMeetingSystemAudioHandover();
    }
    sendMeetingAudio(buffer, source);
  });

  const stopMeetingTranscription = async (expectedSessionId) => {
    const epoch = meetingEpoch;
    const assertLive = () => {
      if (epoch !== meetingEpoch) throw new Error("Meeting stop abandoned after timing out");
    };
    // Only a *different* live session blocks teardown — it owns the shared
    // capture now. With no engine session (e.g. after quit-path engine stop)
    // the streams below must still be torn down.
    if (this.meetingDetectionEngine?.endRecordingSession(expectedSessionId) === false) {
      return { success: false, reason: "stale-session" };
    }
    this.meetingDetectionEngine?.setUserRecording(false);
    clearMeetingSystemAudioSilenceTimer();
    stopMeetingSystemAudioWatchdog();
    try {
      if (this.audioTapManager) {
        await this.audioTapManager.stop();
        assertLive();
      }
      if (this.linuxPortalAudioManager) {
        await this.linuxPortalAudioManager.stop().catch(() => {});
        assertLive();
      }
      if (this.windowsLoopbackAudioManager) {
        await this.windowsLoopbackAudioManager.stop().catch(() => {});
        assertLive();
      }

      flushPendingMeetingMicChunks(true);
      await stopMeetingAec();
      assertLive();

      // Speaker labels are a nicety: a backed-up identifier never holds the stop (and the next meeting).
      const liveSpeakerState = await Promise.race([
        stopLiveSpeakerIdentification().catch(() => null),
        new Promise((resolve) => setTimeout(() => resolve(null), 8000)),
      ]);
      assertLive();

      const diarizationSessionId = `diar-${Date.now()}`;
      const diarizationWin = meetingLocalWin || this.windowManager.controlPanelWindow;

      if (meetingLocalMode) {
        try {
          await settleLocalMeetingTranscription();
          await transcribeAllLocalBuffers();
        } catch (err) {
          debugLogger.error("Local meeting final transcription failed", { error: err.message });
        }
        assertLive();
        flushPendingMicFinals(true);
        const {
          diarizationPcmPath,
          diarizationSegments,
          retractedSegments,
          diarizationStartedAt,
          diarizedSource,
        } = await captureMeetingDiarizationState();
        assertLive();
        const transcript =
          buildOrderedTranscriptText(diarizationSegments) || meetingLocalTranscript;
        const sessionSpeakerConfigSnapshot = this.activeMeetingSpeakerConfig;
        const noteIdSnapshot = meetingNoteId;
        const speakerIndexBaseSnapshot = meetingSpeakerIndexBase;
        this.activeMeetingSpeakerConfig = null;
        resetMeetingLocalState();

        // Fire-and-forget background diarization (or notify skip)
        this._startOrSkipDiarization(
          diarizationSessionId,
          diarizationPcmPath,
          diarizationStartedAt,
          diarizationSegments,
          diarizationWin,
          liveSpeakerState,
          sessionSpeakerConfigSnapshot,
          noteIdSnapshot,
          diarizedSource,
          speakerIndexBaseSnapshot,
          retractedSegments
        );

        return { success: true, transcript, diarizationSessionId };
      }

      const results = await disconnectMeetingStreaming({ flushPending: true });
      assertLive();
      const {
        diarizationPcmPath,
        diarizationSegments,
        retractedSegments,
        diarizationStartedAt,
        diarizedSource,
      } = await captureMeetingDiarizationState();
      assertLive();
      const transcript =
        buildOrderedTranscriptText(diarizationSegments) ||
        [results[0]?.text, results[1]?.text].filter(Boolean).join(" ");

      const sessionSpeakerConfigSnapshot = this.activeMeetingSpeakerConfig;
      const noteIdSnapshot = meetingNoteId;
      const speakerIndexBaseSnapshot = meetingSpeakerIndexBase;
      this.activeMeetingSpeakerConfig = null;

      // Fire-and-forget background diarization (or notify skip)
      this._startOrSkipDiarization(
        diarizationSessionId,
        diarizationPcmPath,
        diarizationStartedAt,
        diarizationSegments,
        diarizationWin,
        liveSpeakerState,
        sessionSpeakerConfigSnapshot,
        noteIdSnapshot,
        diarizedSource,
        speakerIndexBaseSnapshot,
        retractedSegments
      );

      return { success: true, transcript, diarizationSessionId };
    } catch (error) {
      debugLogger.error("Meeting transcription stop error", { error: error.message });
      return { success: false, error: error.message };
    } finally {
      // Every way out of a stop ends the copilot's meeting (the local mode and a failed teardown skip
      // resetMeetingStreamingState), or its window would wait for a meeting that is over.
      if (epoch === meetingEpoch) {
        this.copilot?.endSession();
        this.windowManager?.setMeetingAudioActive?.(false);
      }
    }
  };

  const abandonMeetingStop = () => {
    const streams = [this._meetingMicStreaming, this._meetingSystemStreaming];
    resetMeetingStreamingState();
    // Everything the stop had not reached yet: local mode, buffers, speaker-audio files.
    resetMeetingLocalState();
    this.activeMeetingSpeakerConfig = null;
    for (const stream of streams) void stream?.disconnect().catch(() => {});
  };

  const meetingTranscriptionLifecycle = createMeetingTranscriptionLifecycle({
    start: ({ sessionId, ownerWebContents, options }) => {
      this.windowManager?.setMeetingAudioActive?.(true); // here, not on the call: it runs after a queued stop
      return startMeetingTranscription({ sender: ownerWebContents }, { ...options, sessionId });
    },
    // The copilot begins only once the recording really started: a failed start (no Soniox key,
    // an unreachable service) must not leave its window showing "Listening" on nothing.
    onStarted: () => this.copilot?.begin(),
    stop: (sessionId) => stopMeetingTranscription(sessionId),
    // A local stop still has its backlog to write out, which a slow machine does slowly.
    stopTimeoutMs: () => (meetingLocalMode ? 120_000 : 25_000),
    // A start or stop that never settled would hold the queue (and every later meeting) for good.
    // Release what it held so the next start works.
    onTimeout: async (kind, sessionId) => {
      debugLogger.warn("Meeting transcription operation timed out", { kind, sessionId }, "meeting");
      meetingEpoch += 1;
      meetingTranscriptionStartInProgress = false;
      if (kind === "start") await rollbackMeetingTranscriptionStart().catch(() => {});
      else abandonMeetingStop();
      this.meetingDetectionEngine?.endRecordingSession(sessionId);
      this.meetingDetectionEngine?.setUserRecording(false);
      this.copilot?.endSession();
      this.windowManager?.setMeetingAudioActive?.(false);
    },
    onError: (error, sessionId) => {
      debugLogger.error(
        "Meeting transcription owner-loss teardown failed",
        { error: error?.message, sessionId },
        "meeting"
      );
    },
  });

  this.checkMeetingConnections = () => {
    this._meetingMicStreaming?.checkAlive?.();
    this._meetingSystemStreaming?.checkAlive?.();
  };

  ipcMain.handle("meeting-transcription-start", (event, options = {}) => {
    const sessionId =
      typeof options.sessionId === "string" && options.sessionId.length > 0
        ? options.sessionId
        : crypto.randomUUID();
    return meetingTranscriptionLifecycle.startSession({
      sessionId,
      ownerWebContents: event.sender,
      options,
    });
  });

  ipcMain.handle("meeting-transcription-stop", (_event, expectedSessionId) =>
    meetingTranscriptionLifecycle.stopSession(expectedSessionId)
  );

  ipcMain.handle(
    "meeting-transcription-set-system-audio-available",
    async (event, sessionId, available) => {
      const updated = await this.meetingDetectionEngine?.setRecordingSystemAudioAvailable(
        sessionId,
        available === true,
        event.sender
      );
      return updated === true ? { success: true } : { success: false, reason: "stale-session" };
    }
  );
};
