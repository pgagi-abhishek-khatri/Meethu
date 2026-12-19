// Wires the copilot together inside the app: engine (decisions + cards), storage, settings, the window
// and the IPC the window uses. The app calls only the hooks returned here (see src/copilot/main/index.js).
const crypto = require("crypto");
const fs = require("fs");
const path = require("path");
const { createEngine } = require("./engine");
const {
  captureActiveDisplay,
  isWaylandSession,
  requestAccess: requestScreenAccess,
} = require("../../helpers/screenContextCapture");
const { createPortalScreenCast } = require("./portalScreenCast");
const { createSettings } = require("./settings");
const { openStore } = require("./store");
const { createCopilotWindow } = require("./window");
const { readReference } = require("./reference");
const { startMemProbe } = require("./memProbe");
const { matchProject, rulesFromEvent, matchFromTranscript } = require("./projectMatch");
const { createEmbedClient } = require("../rag/embedClient");
const { createAnalyzer } = require("../rag/analyzeClient");
const { createMedia } = require("../rag/media");
const { createIngestor, friendly } = require("../rag/ingest");
const { createRetriever } = require("../rag/retrieve");
const { createRagLog } = require("../rag/ragLog");
const { createAuthoritativeLookup } = require("../rag/authoritativeLookup");
const { createDeltaIngest } = require("../rag/deltaIngest");
const { createBehavior } = require("./behavior");
const { createOpenRouterLlm, DEFAULT_SUMMARY_MODEL } = require("../core/summary/rollingSummary");
const { createOkfRegistry } = require("../core/okf/registry");
const { createOkfRouter } = require("../core/okf/router");
const { createTemporalRouter } = require("../core/okf/temporalRouter");
const { createRepoReader } = require("../rag/repoReader");
const { createScientistSynthesizerAsync } = require("../core/answer/scientistSynthesizer");
const gitLocalAdapter = require("../../helpers/connectors/gitLocalAdapter");
const { backfillProfiles } = require("../rag/profileBackfill");
const { repoFingerprint } = require("../rag/repoFingerprint");
const { resolveRegisteredRepo, checkDroppedFile } = require("../core/validation/pathPolicy");
const { recentChangeEvidence } = require("../rag/historyLookup");
const { createMeetingMemory } = require("./meetingMemory");
const { isRecentChangeQuery } = require("../core/trigger/recentChange");
const { getCopilotAiConfig } = require("../config/aiDefaults");
const { PROJECT_LIMITS, MB, classify: classifyFile, checkSize } = require("../rag/config");

const NOT_REPLAYED = new Set([
  "screen",
  "partial",
  "stats",
  "defer",
  "activity",
  "mode",
  "card_update",
  "level",
]);
const MAX_HISTORY = 1500;

// The app's debug log when the copilot runs inside it; plain console in tests and scripts.
function defaultLogError(message, error) {
  try {
    require("../../helpers/debugLogger").error(message, { error: error?.message }, "copilot");
  } catch {
    console.error(message, error);
  }
}

function createCopilot({
  dir, // userData
  logDir = null,
  env = process.env,
  electron, // { app, BrowserWindow, screen, ipcMain, dialog, safeStorage }
  loadRenderer,
  setupAlwaysOnTop,
  getActiveEvents = () => [], // calendar events happening now (the app's database), to pick the project
  ffmpegPath = null, // bundled ffmpeg, for audio/video project files
  transcribeAudio = null, // optional host STT callback: (buffer, mimeType) => Promise<{ ok, text, error }>
  onStartMeeting = null, // optional host callback: start a meeting note (the app's manual meeting)
  onStopMeeting = null, // optional host callback: end the live meeting note
  onSuggestionEvent = null, // optional host callback: a dev-phase suggestion changed (for the note view)
  onMeetingNoteContext = null, // optional host callback: ({ projectName, title }) => files and names the live note
  getMeetingNoteTitle = null, // optional host callback: () => the live meeting note's current title
  getMeetingNoteId = null, // optional host callback: () => the live meeting note's id, saved on the session
  onOpenReference = null, // optional host callback: ({ fileId, projectId, name, page, snippet }) => void
  onOpenSettings = null, // optional host callback: (section?: string) => void
  engineOptions = {}, // tests
  Database,
  logError = defaultLogError,
}) {
  const { BrowserWindow, screen, ipcMain, dialog, safeStorage } = electron;
  const settings = createSettings({ dir, safeStorage, env });
  const store = openStore({
    dbPath: path.join(dir, "copilot.db"),
    ...(Database ? { Database } : {}),
  });
  store.closeOpenSessions();
  store.prune(settings.view().retentionDays);

  const broadcast = (channel, payload) => {
    for (const w of BrowserWindow.getAllWindows?.() ?? []) {
      if (!w.isDestroyed?.() && !w.webContents?.isDestroyed?.()) {
        w.webContents.send(channel, payload);
      }
    }
  };

  const win = createCopilotWindow({
    BrowserWindow,
    screen,
    loadRenderer,
    setupAlwaysOnTop,
    getWindowState: () => settings.view().window,
    saveWindowState: (window) => settings.update({ window }),
    onVisibilityChange: (open) => broadcast("copilot:window-state", open),
  });

  let sessionId = null;
  let projectId = null; // the project of the meeting on now (null = none picked: the ticked projects apply)
  let calendarEvent = null; // the event this meeting is linked to
  let meetingLive = false; // a window opened after the meeting ended starts blank, not on its cards
  let history = []; // the current meeting's events, replayed when the window (re)loads
  let lastScreenEvent = null; // only the newest screen state is replayed (one per look would crowd the history)
  let lastStats = null;
  const jobs = new Map(); // job id -> the card as started (its session, thread, focus ...)
  const finishedCards = new Map(); // the last finished cards, so an update can mark the one it replaced

  const push = (e) => win.send("copilot:event", e);

  // Loudness of the meeting audio for the orb's bars: the loudest chunk of each ~80 ms, from either side.
  let levelPeak = 0;
  let levelAt = 0;
  const onLevel = (pcm16) => {
    if (!pcm16 || pcm16.length < 2 || !win.isOpen() || engine.isPaused()) return;
    let sum = 0;
    const n = pcm16.length >> 1;
    for (let i = 0; i < n; i++) {
      const x = pcm16.readInt16LE(i << 1) / 32768;
      sum += x * x;
    }
    levelPeak = Math.max(levelPeak, Math.sqrt(sum / n));
    const t = Date.now();
    if (t - levelAt < 80) return;
    levelAt = t;
    // rms of speech is ~0.01..0.2: a square root spreads it over the bars
    push({ type: "level", v: Math.min(1, Math.sqrt(levelPeak * 6)) });
    levelPeak = 0;
  };

  // Everything the engine reports passes here: remember it, save it, show it.
  const sink = {
    open() {
      const s = settings.view();
      // Opens without a key too: the window then shows the transcript and says the key is missing,
      // instead of the meeting going by with no sign of the copilot at all.
      if (!s.autoOpen) return;
      // A window that fails to open must never break the meeting itself.
      try {
        // Focus moves to the popup: the meeting just started, so the next keystroke or click belongs to it,
        // not to the note the dashboard opened.
        win.open({ focus: true, startMode: s.idleMode });
      } catch (error) {
        logError("Copilot window failed to open", error);
      }
    },
    send(e) {
      const started = e.type === "session" && e.state === "start";
      if (e.type === "session") meetingLive = started;
      if (started) {
        history = [];
        lastScreenEvent = null;
      }
      if (e.type === "screen") lastScreenEvent = e;
      try {
        persist(e);
      } catch (error) {
        ragLog({ event: "persist_failed", type: e.type, error: error.message });
      }
      if (started) e = { ...e, sessionId };
      if (e.type === "stats") lastStats = e;
      if (!NOT_REPLAYED.has(e.type)) {
        // The notes list is a whole snapshot each time: a reloaded window needs only the newest one.
        if (e.type === "ledger") {
          const i = history.findLastIndex((x) => x.type === "ledger");
          if (i >= 0) history.splice(i, 1);
        }
        history.push(e);
        if (history.length > MAX_HISTORY) history.splice(0, history.length - MAX_HISTORY);
      }
      push(e);
      if (started) {
        announceMeeting();
        if (!settings.view().hasKey) {
          const problem = { type: "problem", kind: "no_key" };
          history.push(problem);
          push(problem);
        }
      }
    },
  };

  // The project of this meeting: from the calendar event now on (rules the user made), else none.
  const projectView = () => {
    const p = projectId != null ? store.projects.get(projectId) : null;
    return {
      type: "project",
      projectId: p ? p.id : null,
      name: p?.name ?? null,
      event: calendarEvent
        ? { title: calendarEvent.summary ?? "", endsAt: Date.parse(calendarEvent.end_time) || null }
        : null,
    };
  };
  function announceProject() {
    const v = projectView();
    history = history.filter((h) => h.type !== "project");
    history.push(v);
    push(v);
    syncMeetingNote();
  }
  // The meeting's note in the dashboard: filed under the project's folder and named
  // "<project> · <first topics>" (the titles of the first answered cards). The host keeps a title the user edited.
  let noteTopics = [];
  function syncMeetingNote() {
    if (typeof onMeetingNoteContext !== "function" || !sessionId) return adoptNoteTitle();
    const projectName = projectView().name;
    const title = [projectName, noteTopics.join(", ")].filter(Boolean).join(" · ");
    if (projectName || title) {
      try {
        onMeetingNoteContext({ projectName, title: title.slice(0, 100) });
      } catch (error) {
        logError("Meeting note update failed", error);
      }
    }
    adoptNoteTitle();
  }
  // The meeting carries the same name as its note in the Notes section, never a generic "Live meeting".
  let adoptedTitle = null;
  // The note is made with the recording; if it was not known at the start, it is picked up with its title.
  let noteLinked = false;
  function linkNote() {
    noteLinked = false;
    if (!sessionId || typeof getMeetingNoteId !== "function") return;
    try {
      const noteId = getMeetingNoteId();
      if (noteId == null) return;
      store.setSessionNote(sessionId, noteId);
      noteLinked = true;
    } catch (error) {
      logError("Could not link the meeting to its note", error);
    }
  }
  function adoptNoteTitle(given) {
    if (!sessionId) return;
    if (!noteLinked) linkNote();
    let title = given;
    if (title == null && typeof getMeetingNoteTitle === "function") {
      try {
        title = getMeetingNoteTitle();
      } catch (error) {
        logError("Could not read the meeting note's title", error);
        title = null;
      }
    }
    title = typeof title === "string" ? title.trim() : "";
    if (!title || title === adoptedTitle) return;
    adoptedTitle = title;
    store.setSessionTitle(sessionId, title);
    engine.setMeeting({ title });
  }
  function pickProject() {
    try {
      const events = getActiveEvents() ?? [];
      // the event that started most recently is the call you are in
      calendarEvent =
        [...events].sort((a, b) => Date.parse(b.start_time) - Date.parse(a.start_time))[0] ?? null;
    } catch {
      calendarEvent = null;
    }
    if (calendarEvent?.summary && sessionId)
      store.setSessionTitle(sessionId, calendarEvent.summary);
    if (settings.view().autoProject && calendarEvent && projectId == null)
      projectId = matchProject(calendarEvent, store.projects.rules());
    if (sessionId) store.setSessionProject(sessionId, projectId);
  }
  // No project after 90 s and 20 lines: guess one from the talk and offer it (never used until confirmed).
  let transcriptLines = [];
  let suggestedProject = false;
  function maybeSuggestProject() {
    if (projectId != null || suggestedProject || !sessionId) return;
    const lines = transcriptLines;
    if (lines.length < 20) return;
    const first = lines[0]?.at ?? 0;
    if (Date.now() - first < 90000) return;
    suggestedProject = true;
    const projects = store.projects
      .list()
      .map((p) => ({ id: p.id, name: p.name, files: store.projects.files(p.id) }));
    const hit = matchFromTranscript(lines, projects);
    if (hit) {
      const v = { type: "project_suggest", projectId: hit.id, name: hit.name };
      history.push(v);
      push(v);
    }
  }
  // After the window has been told the meeting started (its state resets on that event).
  function announceMeeting() {
    if (calendarEvent)
      engine.setMeeting({
        title: calendarEvent.summary,
        endsAt: Date.parse(calendarEvent.end_time) || undefined,
      });
    announceProject();
  }
  // The files and notes the engine reads: the meeting's project, else every ticked project.
  const projectFiles = () =>
    projectId != null ? store.projects.files(projectId) : store.projects.activeFiles();
  const engineSettings = () => {
    const st = settings.engine();
    const p = projectId != null ? store.projects.get(projectId) : null;
    if (!p) return st;
    const join = (a, b) =>
      [a, b]
        .map((x) => (x ?? "").trim())
        .filter(Boolean)
        .join("\n\n");
    return {
      ...st,
      instructions: join(st.instructions, p.instructions),
      plan: join(st.plan, p.plan),
    };
  };

  // ---- project files: indexing and search (src/copilot/rag, docs/copilot/RAG_PLAN.md)
  const ragLog = createRagLog({ dir: logDir ?? dir, echo: env.COPILOT_LOG === "1" });
  let clientCache = null;
  const ragClients = () => {
    const st = settings.engine();
    if (!st.apiKey || st.ragEnabled === false) return null;
    const sig = [st.apiKey, st.embedModel, st.analysisModel].join("|");
    if (clientCache?.sig !== sig)
      clientCache = {
        sig,
        embed: createEmbedClient({
          apiKey: st.apiKey,
          ...(st.embedModel ? { model: st.embedModel } : {}),
        }),
        analyze: createAnalyzer({
          apiKey: st.apiKey,
          ...(st.analysisModel ? { model: st.analysisModel } : {}),
        }),
      };
    return clientCache;
  };
  // ---- OKF canonical registry & bi-temporal routing (graceful fallback if OKF bundle is missing/invalid)
  let okfRegistry = null;
  let okfRouter = null;
  let authoritativeLookup = null;
  let temporalRouter = null;
  let deltaIngest = null;
  try {
    okfRegistry = createOkfRegistry({
      okfDir: path.resolve(__dirname, "../../../OKF"),
      log: ragLog,
    });
    okfRouter = createOkfRouter();
    // Check every document against the manifest now, so a tampered or stale bundle shows up in the log at launch
    // (each failing document is also refused at lookup, see registry.getDocument).
    okfRegistry.verifyAll();
    ragLog({
      event: "okf_status",
      ...okfRegistry.getLoadStatus(),
      documents: okfRegistry.getDocuments().length,
    });
    const featReg = okfRegistry?.featureRegistry;
    if (featReg && featReg.hasRegistry() && store.rag?.temporal) {
      store.rag.temporal.configure({ featureRegistry: featReg, log: ragLog });
      store.rag.configure?.({ log: ragLog });
      authoritativeLookup =
        typeof store.rag.createAuthoritativeLookup === "function"
          ? store.rag.createAuthoritativeLookup({ featureRegistry: featReg, log: ragLog })
          : createAuthoritativeLookup({
              ragStore: store.rag,
              temporalStore: store.rag.temporal,
              featureRegistry: featReg,
              log: ragLog,
            });
      temporalRouter = createTemporalRouter({
        log: ragLog,
        featureRegistry: featReg,
        temporalStore: store.rag.temporal,
        authoritativeLookup,
      });
      deltaIngest =
        typeof store.rag.createDeltaIngest === "function"
          ? store.rag.createDeltaIngest({
              featureRegistry: featReg,
              log: ragLog,
              options: { autoIndexUnmatched: true },
            })
          : createDeltaIngest({
              ragStore: store.rag,
              temporalStore: store.rag.temporal,
              featureRegistry: featReg,
              log: ragLog,
              options: { autoIndexUnmatched: true },
            });
    }
  } catch (err) {
    ragLog({ event: "okf_init_fallback", error: err.message });
  }

  const ingestor = createIngestor({
    rag: store.rag,
    clients: ragClients,
    media: createMedia({ ffmpegPath }),
    deltaIngest,
    log: ragLog,
    getCfg: () => ({ mediaEmbedMinutes: settings.engine().mediaEmbedMinutes }),
  });
  const retriever = createRetriever({
    rag: store.rag,
    clients: ragClients,
    log: ragLog,
    catalogMode: env.COPILOT_CATALOG || undefined, // "profile" | "summary" (RAG.catalogMode)
    als: authoritativeLookup,
    temporalRouter,
  });
  const projectIds = () => (projectId != null ? [projectId] : store.projects.activeIds());
  // One project per meeting: picking one (before or during the meeting) makes it the only ticked project.
  function selectProject(id) {
    for (const other of store.projects.activeIds())
      if (other !== id) store.projects.setActive(other, false);
    if (id != null) store.projects.setActive(id, true);
    projectId = id;
    announceProject();
  }
  {
    // Older builds let several projects be ticked at once; keep only the first.
    const [first, ...rest] = store.projects.activeIds();
    for (const extra of rest) store.projects.setActive(extra, false);
    if (first != null) projectId = first;
  }

  let lastHelpPress = 0;
  let persistSuggestionsFile = () => {};
  let finishSuggestion = () => {};
  let lastMicPartial = ""; // the USER's in-flight words, so a suggestion can start on a clean line
  let suggestion = null; // dev-phase suggestion being recorded (see "record suggestion" below)
  function persist(e) {
    switch (e.type) {
      case "session":
        if (e.state === "start") {
          sessionId = crypto.randomUUID();
          store.startSession(sessionId, "Meeting");
          linkNote();
          adoptedTitle = null;
          noteTopics = [];
          // The project picked before the meeting (Context tab or the window's dropdown) carries into it.
          projectId = store.projects.activeIds()[0] ?? null;
          transcriptLines = [];
          suggestedProject = false;
          calendarEvent = null;
          pickProject();
        } else if (sessionId) {
          if (suggestion) finishSuggestion(); // the meeting ended mid-suggestion: keep what was said
          store.endSession(sessionId, e.summary);
          if (store.listSuggestions(sessionId).length) persistSuggestionsFile(sessionId);
          const ended = sessionId;
          meetingMemory
            .record(ended)
            .catch((error) => logError("Could not save the meeting's memory", error));
          void behavior.maybeUpdate(); // a meeting just ended: a good time, if enough feedback has piled up
        }
        break;
      case "segment":
        transcriptLines.push({ text: e.text, at: e.at });
        maybeSuggestProject();
        if (sessionId)
          store.addSegment(sessionId, {
            id: e.id,
            source: e.source,
            speaker: e.label,
            text: e.text,
            at: e.at,
          });
        break;
      case "summary":
        if (sessionId) store.setSummary(sessionId, e.text);
        break;
      case "thread":
        if (sessionId && e.action !== "close") store.saveThread(sessionId, e.thread);
        if (sessionId && e.action === "close")
          store.saveThread(sessionId, { id: e.thread.id, title: "" }, true);
        break;
      case "card_queued":
      case "card_start": {
        // An update took this card's place: the meeting's history keeps only the newer answer.
        if (e.type === "card_start" && e.replaces) {
          const replaced = jobs.get(e.replaces) ?? finishedCards.get(e.replaces);
          if (replaced) {
            store.saveCard(replaced.sessionId, { ...replaced, status: "replaced" });
            jobs.delete(e.replaces);
          }
        }
        const card = {
          ...(jobs.get(e.id) ?? {}),
          ...e,
          sessionId: jobs.get(e.id)?.sessionId ?? sessionId,
          createdAt: Date.now(),
        };
        jobs.set(e.id, card);
        store.saveCard(card.sessionId, {
          ...card,
          status: e.type === "card_queued" ? "queued" : "running",
        });
        break;
      }
      case "card_done":
      case "card_error":
      case "card_skip":
      case "card_cancel": {
        const card = jobs.get(e.id);
        if (!card) break;
        if (
          e.type === "card_done" &&
          e.title &&
          card.label !== "Meeting recap" &&
          noteTopics.length < 2 &&
          !noteTopics.includes(e.title)
        ) {
          noteTopics.push(String(e.title).slice(0, 50));
          syncMeetingNote();
        }
        const status = {
          card_done: "done",
          card_error: "error",
          card_skip: "skipped",
          card_cancel: "cancelled",
        }[e.type];
        store.saveCard(card.sessionId, {
          ...card,
          ...(e.type === "card_done" ? e : {}),
          // a failed card keeps why, so the Meetings page can show it
          ...(e.type === "card_error" ? { timing: { error: e.code, message: e.message } } : {}),
          status,
          createdAt: card.createdAt,
        });
        if (e.type === "card_done") {
          finishedCards.set(e.id, { ...card, ...e, status: "done", createdAt: card.createdAt });
          if (finishedCards.size > 20) finishedCards.delete(finishedCards.keys().next().value);
        }
        // An update cancelled it: the update's card_start marks it replaced, so it is not "cancelled" in history.
        if (e.type === "card_cancel" && e.replacedBy) break;
        jobs.delete(e.id);
        break;
      }
      default:
    }
  }

  // The global behaviour guide: learned rarely from feedback, never from stored samples.
  const behavior = createBehavior({
    dir,
    settings,
    llm: () => {
      const st = settings.engine();
      return st.apiKey
        ? createOpenRouterLlm({
            apiKey: st.apiKey,
            model: st.summaryModel || DEFAULT_SUMMARY_MODEL,
            timeoutMs: 30000,
          })
        : null;
    },
  });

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
  // borrows another product's repo (an OYaara call got "this is an investment fund app" from the only global repo).
  const localCodeRepos = () => store.codeRepos.listForProjects(projectIds());
  const enrichRepo = (r) => {
    const abs = path.resolve(r.path);
    const activeBranch = fs.existsSync(abs) ? gitLocalAdapter.getCurrentBranch({ cwd: abs }) : null;
    return { ...r, activeBranch };
  };

  // Past meetings: a ledger per ended meeting (a model writes it when a key is set, rules otherwise) and the block a
  // question about earlier meetings is given. Reads and writes copilot.db only.
  const meetingMemory = createMeetingMemory({
    store,
    getLlm: () => {
      const st = settings.engine();
      return st.apiKey
        ? createOpenRouterLlm({
            apiKey: st.apiKey,
            model: st.summaryModel || DEFAULT_SUMMARY_MODEL,
            timeoutMs: 30000,
          })
        : null;
    },
    log: (record) => ragLog(record),
  });

  // Meetings recorded before memory existed get their ledger in the background, once.
  meetingMemory.backfill().catch((error) => logError("Could not backfill meeting memory", error));

  // ---- screen: the engine's scout (main/screenScout.js) decides when to look; this only takes the pictures.
  // Wayland: Electron's capturer cannot see the screen from XWayland, so frames come from the desktop's ScreenCast
  // portal (asks once, then the saved grant reopens it silently: main/portalScreenCast.js). No fallback: when it is
  // declined or unavailable, the copilot goes without screen vision.
  const wayland = isWaylandSession();
  const screenCast = wayland
    ? createPortalScreenCast({
        loadDbus: () => require("@homebridge/dbus-native"),
        fs,
        spawn: require("child_process").spawn,
        tokenFile: path.join(dir, "copilot-screencast.json"),
        tmpDir: require("os").tmpdir(),
        onError: (what, error) => logError(`Screen share: ${what}`, error),
      })
    : null;
  // A 64x36 grey copy, so the scout can tell a changed screen from the same one without a model call.
  const thumbOf = (img) => {
    const bgra = img.resize({ width: 64, height: 36, quality: "good" }).toBitmap();
    const grey = new Uint8Array(bgra.length >> 2);
    for (let i = 0; i < grey.length; i++)
      grey[i] = (bgra[i * 4] * 29 + bgra[i * 4 + 1] * 150 + bgra[i * 4 + 2] * 77) >> 8;
    return grey;
  };
  let screenProblem = null; // why the last capture failed, for the card's honest "no screenshot" note
  const captureViaPortal = async () => {
    let file;
    try {
      file = await screenCast.frameFile();
      screenProblem = null;
    } catch (error) {
      screenProblem =
        error.code === "not_setup" || error.code === "denied"
          ? "screen sharing is not allowed yet"
          : "the capture failed";
      throw error;
    }
    try {
      const img = electron.nativeImage.createFromPath(file);
      if (img.isEmpty()) return null;
      const { width, height } = img.getSize();
      const scale = Math.min(1, 1568 / Math.max(width, height));
      const small =
        scale < 1 ? img.resize({ width: Math.round(width * scale), quality: "good" }) : img;
      return {
        dataUrl: `data:image/jpeg;base64,${small.toJPEG(70).toString("base64")}`,
        thumb: thumbOf(small),
        cursor: null,
      };
    } finally {
      fs.rm(file, { force: true }, () => {});
    }
  };
  let accessAsked = false;
  const captureScreen = async () => {
    if (wayland) return captureViaPortal();
    if (!accessAsked) {
      accessAsked = true;
      requestScreenAccess().catch((error) => logError("Screen access request failed", error));
    }
    const shot = await captureActiveDisplay();
    if (!shot) return null;
    const p = screen.getCursorScreenPoint?.();
    const b = p ? screen.getDisplayNearestPoint(p)?.bounds : null;
    const cursor =
      b && b.width && b.height
        ? {
            fx: Math.min(1, Math.max(0, (p.x - b.x) / b.width)),
            fy: Math.min(1, Math.max(0, (p.y - b.y) / b.height)),
          }
        : null;
    const img = electron.nativeImage.createFromBuffer(Buffer.from(shot.data, "base64"));
    return {
      dataUrl: `data:${shot.mediaType};base64,${shot.data}`,
      thumb: img.isEmpty() ? null : thumbOf(img),
      cursor,
    };
  };
  const screenApi = {
    enabled: () => {
      const st = settings.engine();
      return (
        st.screenWatch !== false &&
        !!st.apiKey &&
        env.COPILOT_SCREEN !== "0" &&
        !screenCast?.declined()
      );
    },
    capture: captureScreen,
    problem: () => screenProblem,
  };

  let localCodeApi = null; // the engine's code lane, also read by query-intelligence
  const engine = createEngine({
    env,
    logDir,
    panel: sink,
    getSettings: () => engineSettings(),
    screen: screenApi,
    memory: {
      // The meeting on now is left out: it is the one being asked about.
      recall: async ({ query }) =>
        meetingMemory.recall({ query, projectId, excludeSessionId: sessionId }),
    },
    // Files the search has not read yet (still indexing, or it failed) are inlined the old way.
    onSignal: (kind, line) => {
      behavior.note(kind, line);
      void behavior.maybeUpdate();
    },
    getReference: () => readReference(projectFiles().filter((f) => f.status !== "ready")),
    rag: {
      hasIndex: () => retriever.hasIndex(projectIds()),
      catalog: () => retriever.catalog(projectIds()),
      catalogLines: () => retriever.catalogLines(projectIds()),
      writerCatalog: () => retriever.writerCatalog(projectIds()),
      catalogMode: () => retriever.catalogMode(),
      prefetch: (query) => retriever.prefetch(query, projectIds()),
      retrieve: (o) => retriever.retrieve({ ...o, projectIds: projectIds() }),
      log: (record) => ragLog(record), // the engine's sufficiency verdict joins the search's own records
    },
    localCode: (localCodeApi = {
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
          if (!files.length && !(plan.commits ?? []).length) continue;
          const synth = cachedSynth(r.path);
          const res = await reader.read(
            { files, commits: plan.commits ?? [] },
            { deep, pickRanges, outlineOf: (rel) => outlineOf(synth, rel) }
          );
          sections.push(...res.sections);
          read.push(...res.read);
          commitsRead += res.commitsRead;
        }
        return sections.length
          ? {
              passages: `[CODE READ FROM THE REPOSITORY: the source as it is now, with line numbers; it shows what is really built. When a document says otherwise, say both and which is which.]\n\n${sections.join("\n\n")}`,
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
    }),
    okf:
      okfRegistry && okfRouter
        ? {
            registry: okfRegistry,
            router: okfRouter,
          }
        : null,
    ...engineOptions,
  });

  // ---- IPC for the window ----
  const str = (v, max = 4000) => (typeof v === "string" ? v.slice(0, max) : "");
  const handle = (name, fn) => ipcMain.handle(`copilot:${name}`, (_e, ...args) => fn(...args));
  ipcMain.on("copilot:ready", () => {
    if (!meetingLive) {
      // A window opened between meetings starts blank, with nothing left over from the last one.
      history = [];
      calendarEvent = null;
      lastStats = null;
    }
    push({ type: "replay", active: true });
    if (lastScreenEvent) push(lastScreenEvent);
    for (const e of history) push(e);
    // Before any meeting the window still shows (and can change) the project picked for the next one.
    if (!history.some((h) => h.type === "project")) push(projectView());
    if (lastStats) push(lastStats);
    push({ type: "mode", mode: win.mode() });
    push({ type: "replay", active: false });
  });
  // The Help button (orb click / hotkey): { cover?: boolean, focus?: string }
  handle("help", (o = {}) => engine.help({ cover: !!o.cover, focus: str(o.focus, 700) }));
  handle("ask", (q = {}) =>
    engine.ask({
      text: str(q.text),
      web: !!q.web,
      threadId: str(q.threadId, 40) || "main",
      quote: str(q.quote, 1200),
      scope: str(q.scope, 12) || "auto", // auto | docs | meetings | code (anything else is auto)
      skippedId: str(q.skippedId, 20),
      attachment: q.attachment
        ? {
            name: str(q.attachment.name, 120),
            content: str(q.attachment.content, 100000),
            size: Number(q.attachment.size) || 0,
            type: str(q.attachment.type, 50),
          }
        : null,
    })
  );
  handle("pause", (paused) => {
    const isPaused = paused != null ? !!paused : true;
    const res = engine.setPaused(isPaused);
    if (isPaused) push({ type: "level", v: 0 });
    return res;
  });
  handle("resume", () => engine.resume());
  handle("speaker-role", (label, role) =>
    engine.setRole(str(label, 20), role == null ? null : str(role, 10))
  );
  handle("pause-toggle", () => {
    const next = !engine.isPaused();
    const res = engine.setPaused(next);
    if (next) push({ type: "level", v: 0 });
    return res;
  });
  handle("cancel", (id) => engine.cancel(str(id, 40)));
  handle("rerun", (id) => engine.rerun(str(id, 40)));
  // The last 10 meetings' ledgers (decisions, commitments, requirements, open issues), newest first.
  handle("intelligence-get", () => ({ ledgers: store.memory.recent({ limit: 10, projectId }) }));
  // Read-only lookup for the main app's chat: documents, past meetings and the connected repo, nothing written.
  const INTEL_MAX_CHARS = 8000;
  handle("query-intelligence", async (q = {}) => {
    const query = str(q.query, 500).trim();
    if (!query) return { ok: false, error: "empty_query" };
    const scope = ["docs", "meetings", "code"].includes(q.scope) ? q.scope : "auto";
    const parts = [];
    const sources = [];
    try {
      if ((scope === "auto" || scope === "docs") && retriever.hasIndex(projectIds())) {
        const r = await retriever.retrieve({
          query,
          projectIds: projectIds(),
          deep: false,
          why: "chat",
          minScore: 0,
        });
        if (r?.text) {
          parts.push(r.text);
          for (const u of r.used ?? [])
            if (u.file) sources.push({ kind: "docs", name: u.file, where: u.where ?? null });
        }
      }
      if (scope === "auto" || scope === "meetings") {
        const block = meetingMemory.recall({ query, projectId });
        if (block) {
          parts.push(block);
          sources.push({ kind: "meetings", name: "Last 10 meetings" });
        }
      }
      if ((scope === "auto" || scope === "code") && localCodeApi?.hasRepos()) {
        const res = await localCodeApi.search(query, { deep: false });
        if (res?.passages) {
          parts.push(res.passages);
          for (const f of res.files ?? []) sources.push({ kind: "code", name: f });
        }
      }
    } catch (error) {
      logError("Intelligence lookup failed", error);
      return { ok: false, error: "lookup_failed" };
    }
    return {
      ok: true,
      scope,
      text: parts.join("\n\n").slice(0, INTEL_MAX_CHARS),
      sources: sources.slice(0, 20),
    };
  });
  handle("transcribe-audio", async (audioData, mimeType = "audio/webm") => {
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
    if (!st.apiKey) {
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
        apiKey: st.apiKey,
        ...(st.analysisModel ? { model: st.analysisModel } : {}),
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
  });
  handle("thread-create", (title) => engine.createThread({ title: str(title, 40) }));
  handle("thread-rename", (id, title) => engine.renameThread(str(id, 40), str(title, 40)));
  handle("thread-close", (id) => engine.closeThread(str(id, 40)));
  handle("feedback", (sid, jobId, value) => {
    const v = ["up", "down", "dismissed"].includes(value) ? value : null;
    engine.noteFeedback(str(jobId, 40), v);
    return store.setFeedback(str(sid, 80), str(jobId, 40), v);
  });
  // ---- Dev phase: live "record suggestion" ----
  // Press = a row with the time; while it is open the USER's mic transcript is diverted here (ipcHandlers asks
  // `routeMicFinal` / `micPartial` first), so those words reach neither the copilot nor the
  // note transcript. The engine is paused meanwhile. Stop keeps taking finals for a short grace, since the
  // last words arrive ~1-2 s late. The file merges transcript, cards and suggestions by time.
  const SUGGESTION_GRACE_MS = 2500;
  const SUGGESTION_MAX_MS = 3 * 60 * 1000; // the mic is never diverted forever if the window dies
  // suggestion: { id, sessionId, at, parts, partial, state: "recording" | "saving", wasPaused, timer }
  const suggestionText = () =>
    [...suggestion.parts, suggestion.partial].filter(Boolean).join(" ").trim();
  const emitSuggestion = (state, text) => {
    const e = { type: "suggestion", id: suggestion.id, at: suggestion.at, state, text };
    const i = history.findIndex((h) => h.type === "suggestion" && h.id === e.id);
    if (i >= 0) history[i] = e;
    else history.push(e);
    push(e);
    if (typeof onSuggestionEvent === "function") {
      try {
        onSuggestionEvent(e);
      } catch (error) {
        logError("Copilot suggestion event failed", error);
      }
    }
  };
  const writeSuggestionsFile = (sid) => {
    try {
      const data = store.getSession(sid);
      if (!data) return;
      const items = [
        ...data.segments.map((x) => ({
          at: x.at,
          line: `${x.speaker ?? x.source ?? "?"}: ${x.text}`,
        })),
        ...data.cards.map((c) => ({
          at: c.createdAt,
          line: `CARD [${c.label ?? ""}] ${c.title ?? ""}: ${String(c.body ?? "").replace(/\n/g, " / ")}${c.feedback ? ` (feedback: ${c.feedback})` : ""}`,
        })),
        ...store
          .listSuggestions(sid)
          .map((x) => ({ at: x.at, line: `>>> SUGGESTION: ${x.text || "(no text)"}` })),
      ]
        .filter((x) => x.at)
        .sort((x, y) => x.at - y.at);
      const dirOut = path.join(dir, "copilot-suggestions");
      fs.mkdirSync(dirOut, { recursive: true });
      const out = items.map((x) => `[${new Date(x.at).toLocaleTimeString()}] ${x.line}`);
      fs.writeFileSync(path.join(dirOut, `${sid}.txt`), `Session ${sid}\n\n${out.join("\n")}\n`);
    } catch (error) {
      logError("Copilot suggestions file failed", error);
    }
  };
  persistSuggestionsFile = writeSuggestionsFile;
  finishSuggestion = () => {
    if (!suggestion) return;
    clearTimeout(suggestion.timer);
    suggestion.partial = "";
    const text = suggestionText();
    const sid = suggestion.sessionId;
    store.setSuggestionText(suggestion.id, text);
    emitSuggestion("saved", text);
    if (!suggestion.wasPaused) {
      engine.setPaused(false);
      push({ type: "pause", paused: false });
    }
    suggestion = null;
    writeSuggestionsFile(sid);
  };
  const stopSuggestion = () => {
    if (!suggestion || suggestion.state !== "recording") return false;
    suggestion.state = "saving";
    clearTimeout(suggestion.timer);
    suggestion.timer = setTimeout(finishSuggestion, SUGGESTION_GRACE_MS);
    emitSuggestion("saving", suggestionText());
    return true;
  };
  handle("suggestion-start", () => {
    if (!sessionId) return { ok: false, error: "No meeting is live." };
    if (suggestion) return { ok: true, id: suggestion.id };
    const wasPaused = engine.isPaused();
    suggestion = {
      id: store.addSuggestion(sessionId),
      sessionId,
      at: Date.now(),
      parts: [],
      partial: "",
      carry: lastMicPartial,
      state: "recording",
      wasPaused,
      timer: setTimeout(stopSuggestion, SUGGESTION_MAX_MS),
    };
    if (!wasPaused) {
      engine.setPaused(true);
      push({ type: "pause", paused: true });
      push({ type: "level", v: 0 });
    }
    emitSuggestion("recording", "");
    return { ok: true, id: suggestion.id };
  });
  handle("suggestion-stop", () => stopSuggestion());
  handle("settings-get", () => withError(settings.view()));
  // The "high effort" model and the copilot's OpenRouter key, for the Notes folder chat that answers across
  // meetings with the same model as "Rerun with high effort". -> { model, apiKey, baseUrl } or null without a key.
  handle("deep-model-access", () => {
    const st = settings.engine();
    const ai = getCopilotAiConfig({
      OPENROUTER_API_KEY: st.apiKey || "",
      COPILOT_DEEP_MODEL: st.deepModel || process.env.COPILOT_DEEP_MODEL || "",
    });
    return ai.apiKey ? { model: ai.deepModel, apiKey: ai.apiKey, baseUrl: ai.baseUrl } : null;
  });
  // The window toggle key. The app registers it (main.js gives us the registrar); a key the desktop refuses is not saved.
  let registrar = null;
  let hotkeyError = "";
  const bindHotkey = async (key) => {
    if (!registrar) return true;
    try {
      const r = await registrar(key);
      hotkeyError = r?.success === false ? r.error || "That key could not be registered." : "";
    } catch (error) {
      hotkeyError = error?.message || "That key could not be registered.";
    }
    return !hotkeyError;
  };
  const withError = (view) => ({ ...view, hotkeyError });
  // One update at a time: each may wait on the hotkey registrar, and two keys pressed quickly must not
  // interleave (the first key's late answer would save it while the second one is registered).
  let settingsQueue = Promise.resolve();
  handle("settings-update", (patch) => {
    const run = settingsQueue.then(() => applySettings(patch));
    settingsQueue = run.catch(() => {});
    return run;
  });
  async function applySettings(patch) {
    patch = patch && typeof patch === "object" ? { ...patch } : {};
    if (typeof patch.hotkey === "string" && patch.hotkey !== settings.view().hotkey) {
      if (!(await bindHotkey(patch.hotkey.slice(0, 80)))) {
        delete patch.hotkey;
        await bindHotkey(settings.view().hotkey); // put the old key back
        hotkeyError = "That key could not be registered (already in use?).";
      }
    }
    const view = withError(settings.update(patch));
    push({ type: "settings", settings: view });
    broadcast("copilot:settings-updated", view);
    return view;
  }
  handle("projects-list", () => store.projects.list());
  handle("project-create", (name) => store.projects.create(str(name, 80)));
  handle("project-rename", (id, name) => store.projects.rename(Number(id), str(name, 80)));
  handle("project-update", (id, patch = {}) =>
    store.projects.update(Number(id), {
      name: str(patch.name, 80) || undefined,
      instructions:
        typeof patch.instructions === "string" ? str(patch.instructions, 8000) : undefined,
      plan: typeof patch.plan === "string" ? str(patch.plan, 8000) : undefined,
    })
  );
  handle("project-rule-add", (id, kind, pattern) =>
    store.projects.addRule(Number(id), str(kind, 20), str(pattern, 200))
  );
  handle("project-rule-remove", (id) => store.projects.removeRule(Number(id)));
  // The user picks (or clears) the project of the meeting on now; "remember" teaches the calendar rule.
  handle("session-project", (id, remember) => {
    selectProject(id == null ? null : Number(id));
    if (sessionId) store.setSessionProject(sessionId, projectId);
    if (remember && projectId != null)
      for (const r of rulesFromEvent(calendarEvent))
        store.projects.addRule(projectId, r.kind, r.pattern);
    announceProject();
    return projectView();
  });
  handle("session-project-get", () => projectView());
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
  handle("project-remove", (id) => {
    const pid = Number(id);
    for (const f of store.projects.files(pid)) deleteManagedFile(f.path);
    try {
      fs.rmSync(path.join(filesRoot, String(pid)), { recursive: true, force: true });
    } catch (error) {
      logError("Could not remove a project's file folder", error); // best effort, but not silent
    }
    const repoPaths = store.codeRepos.list(pid).map((r) => r.path);
    const res = store.projects.remove(pid);
    evictUnusedRepoCaches(repoPaths);
    return res;
  });
  handle("project-active", (id, active) => {
    selectProject(active ? Number(id) : null);
    return projectView();
  });
  handle("project-remove-file", (id) => {
    const f = store.rag.file(Number(id));
    if (f) deleteManagedFile(f.path);
    return store.projects.removeFile(Number(id));
  });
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
  handle("open-reference", (ref = {}) => {
    const requestedId = ref?.fileId != null ? Number(ref.fileId) : null;
    const requestedName = str(ref?.name, 260);
    let file =
      requestedId != null && Number.isFinite(requestedId) ? store.rag.file(requestedId) : null;
    if (!file && requestedName) {
      const candidates = store.projects
        .list()
        .flatMap((p) => p.files.map((f) => ({ ...f, project_id: p.id })));
      file =
        candidates.find(
          (f) => projectId != null && f.project_id === projectId && f.name === requestedName
        ) ||
        candidates.find((f) => f.name === requestedName) ||
        null;
    }
    if (!file) return { ok: false, error: "Referenced file not found in Copilot projects." };
    const payload = {
      fileId: file.id,
      projectId: file.project_id,
      name: file.name,
      page: ref?.page != null && Number.isFinite(Number(ref.page)) ? Number(ref.page) : null,
      where: str(ref?.where, 120) || null,
      snippet: str(ref?.snippet, 300) || null,
    };
    if (typeof onOpenReference === "function") {
      onOpenReference(payload);
    }
    return { ok: true, ...payload };
  });
  handle("sessions-list", () => store.listSessions());
  handle("sessions-count", () => store.countSessions());
  // Dashboard: give the one-time screen-share permission before any meeting (Wayland only).
  handle("screen-share-status", () => ({
    supported: !!screenCast,
    ready: !!screenCast?.hasGrant(),
  }));
  handle("screen-share-setup", () =>
    screenCast ? screenCast.setup() : { ok: false, error: "Not needed on this system." }
  );
  handle("screen-share-forget", () => {
    screenCast?.forget();
    return true;
  });
  handle("sessions-get", (id) => store.getSession(str(id, 80)));
  handle("sessions-by-note", (noteId) => {
    const id = Number.isInteger(noteId) ? store.sessionIdForNote(noteId) : null;
    return id ? store.getSession(id) : null;
  });
  handle("sessions-remove", (id) => store.deleteSession(str(id, 80)));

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
  handle("start-meeting", () => {
    if (typeof onStartMeeting === "function") void onStartMeeting();
  });
  handle("open-settings", (section) => {
    if (typeof onOpenSettings === "function") {
      void onOpenSettings(typeof section === "string" && section ? section : "copilot");
    }
  });
  handle("stop-meeting", () => {
    if (typeof onStopMeeting === "function") onStopMeeting();
  });
  handle("window-is-open", () => win.isOpen());
  handle("window", (action, value) => {
    if (action === "expand") win.expand(!!value);
    else if (action === "mode") win.setMode(String(value));
    else if (action === "hide") win.hide();
    else if (action === "close") win.close();
    else if (action === "open") win.open({ focus: true, startMode: "full" });
    else if (action === "drag-start") win.startDrag(value);
    else if (action === "drag-move") win.dragMove(value);
    else if (action === "drag-stop") win.stopDrag();
  });

  const probe = startMemProbe({
    dir: logDir ?? dir,
    engine,
    metrics: () =>
      electron.app?.getAppMetrics?.().map((m) => ({
        type: m.type,
        pid: m.pid,
        workingSetMB: Math.round((m.memory?.workingSetSize ?? 0) / 1024),
      })) ?? null,
  });

  // Files that were mid-index when the app closed, or were added before indexing existed. Without a key (or
  // with file search off) they cannot be read now: they are marked failed with the reason, so the page stops
  // showing them as in progress and offers "Read again".
  const resumeIndexing = () => {
    const files = store.rag.unfinished();
    if (files.length) {
      if (ragClients()) {
        for (const f of files) {
          ingestor.ingest(f).catch((error) => {
            ragLog({ event: "resume_ingest_failed", file_id: f.id, error: error?.message });
          });
        }
      } else {
        const error = settings.engine().apiKey
          ? "Project file search is off in the Copilot settings. Turn it on, then read the file again."
          : friendly({ code: "no_key" });
        for (const f of files) store.rag.setFile(f.id, { status: "error", stage: null, error });
      }
    }
    // Background profile backfill for stale files when catalogMode is profile
    if (retriever.catalogMode?.() === "profile" && ragClients()) {
      const ask = (parts, opts) => ragClients()?.analyze?.ask(parts, opts);
      backfillProfiles({
        rag: store.rag,
        ask,
        log: ragLog,
        now: Date.now,
      }).catch((error) => {
        ragLog({ event: "profile_backfill_failed", error: error?.message });
      });
    }
    return files.length;
  };
  // Pre-build the window hidden once the app has settled, so opening it later is instant.
  setTimeout(() => {
    try {
      win.preload?.();
    } catch (error) {
      logError("Copilot window preload failed", error);
    }
  }, 5000).unref?.();
  setTimeout(() => {
    try {
      resumeIndexing();
    } catch (error) {
      ragLog({ event: "resume_indexing_failed", error: error.message });
    }
  }, 4000).unref?.();

  return {
    // hooks for the meeting pipeline (same shape as the engine)
    onFinal: (x) => !engine.isPaused() && engine.onFinal(x),
    onPartial: (x) => !engine.isPaused() && engine.onPartial(x),
    begin() {
      try {
        screenCast?.reset();
        screenCast?.prepare();
        engine.begin();
      } catch (error) {
        logError("Copilot failed to begin", error);
      }
    },
    onLevel,
    // The meeting pipeline offers every mic (the USER's) partial and final here first. Words already in flight
    // when Suggest was pressed (`carry`) stay in the meeting; only what is said after goes to the suggestion.
    micPartial(text) {
      const t = String(text ?? "").trim();
      if (!suggestion || suggestion.state !== "recording") {
        lastMicPartial = suggestion ? lastMicPartial : t;
        return !!suggestion;
      }
      if (suggestion.carry) {
        if (t.startsWith(suggestion.carry))
          suggestion.partial = t.slice(suggestion.carry.length).trim();
        else if (suggestion.carry.startsWith(t)) suggestion.partial = "";
        else {
          suggestion.carry = "";
          suggestion.partial = t;
        }
      } else suggestion.partial = t;
      emitSuggestion("recording", suggestionText());
      return true;
    },
    // null = the whole final is meeting text; else { meetingText } is what still belongs to the meeting ("" = none).
    routeMicFinal(text) {
      lastMicPartial = "";
      if (!suggestion) return null;
      const t = String(text ?? "").trim();
      let meetingText = "";
      let mine = t;
      if (suggestion.carry) {
        if (t.startsWith(suggestion.carry)) {
          meetingText = suggestion.carry;
          mine = t.slice(suggestion.carry.length).trim();
          suggestion.carry = "";
        } else if (suggestion.carry.startsWith(t)) {
          meetingText = t;
          suggestion.carry = suggestion.carry.slice(t.length).trim();
          mine = "";
        } else suggestion.carry = "";
      }
      if (mine) {
        suggestion.parts.push(mine);
        suggestion.partial = "";
        emitSuggestion(suggestion.state, suggestionText());
      }
      return { meetingText };
    },
    suggestionsForNote(noteId) {
      const sid = Number.isInteger(noteId) ? store.sessionIdForNote(noteId) : null;
      return sid ? store.listSuggestions(sid).filter((x) => x.text) : [];
    },
    // The host tells us when the user renames the live meeting's note.
    onNoteTitle: (title) => adoptNoteTitle(title),
    endSession: () => {
      screenCast?.close();
      return engine.endSession();
    },
    // for the hotkey / menus
    toggleWindow: () => win.toggle(),
    // The hotkey during a meeting is the Help button; two presses within 600 ms are "cover me". Outside a meeting
    // it shows / hides the window as before. Returns what it did.
    pressHelp() {
      if (!meetingLive) {
        win.toggle();
        return "toggle";
      }
      const t = Date.now();
      const cover = t - lastHelpPress < 600;
      lastHelpPress = t;
      if (!engine.help({ cover })) {
        win.toggle();
        return "toggle";
      }
      if (win.isOpen()) win.setMode("peek");
      else win.open({ focus: false, startMode: "peek" });
      return cover ? "cover" : "help";
    },
    // A meeting start was requested: show the window now, not after the audio pipeline is up (begin()).
    openForMeeting: () => sink.open(),
    setHotkeyRegistrar(fn) {
      registrar = fn;
      void bindHotkey(settings.view().hotkey);
    },
    openWindow: (opts) => win.open(opts),
    resumeIndexing, // runs 4 s after launch; exposed for tests
    engine,
    store,
    settings,
    window: win,
    close() {
      probe.stop();
      engine.endSession();
      screenCast?.close();
      store.close();
    },
  };
}

module.exports = { createCopilot };
