// Wires the copilot together inside the app: engine (decisions + cards), storage, settings, the window
// and the IPC the window uses. The app calls only the hooks returned here (see src/copilot/main/index.js).
const crypto = require("crypto");
const fs = require("fs");
const path = require("path");
const { createEngine } = require("./engine");
const { keepConnections } = require("./keepAlive");
const { createSettings, isOpenRouterKey } = require("./settings");
const { checkOpenRouterKey } = require("./checkKey");
const { connectionFor } = require("../config/connections");
const { testConnections } = require("./testConnection");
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
const { createBehavior } = require("./behavior");
const { createOpenRouterLlm, DEFAULT_SUMMARY_MODEL } = require("../core/summary/rollingSummary");
const { backfillProfiles } = require("../rag/profileBackfill");

const { createMeetingMemory } = require("./meetingMemory");
const { createPgagi } = require("../pgagi");
const { getCopilotAiConfig } = require("../config/aiDefaults");
const { createScreenCapture } = require("./screenCapture");
const { createVoiceInput } = require("./voiceInput");
const { createSuggestions } = require("./suggestions");
const { registerProjectFileIpc } = require("./projectFilesIpc");
const { createCodeRepos } = require("./codeRepos");
const { registerCodeIpc } = require("./codeIpc");
const { createNoteModel } = require("./noteModel");
const { RAG } = require("../rag/config");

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
  checkKey = checkOpenRouterKey, // (key) => "" when it works, else what is wrong with it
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
  store.prune(settings.view().retentionDays, forgetSession);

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
        win.open({ focus: false, startMode: "orb" }); // a small dot: the meeting keeps the focus and the screen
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
  // Everything about one meeting, the readable copy of its suggestions included.
  const forgetLater = new Set();
  function forgetSession(sid) {
    store.deleteSession(sid);
    if (/^[\w-]+$/.test(sid))
      fs.rmSync(path.join(dir, "copilot-suggestions", `${sid}.txt`), { force: true });
  }
  const forgetDue = () => {
    for (const sid of forgetLater) forgetSession(sid);
    forgetLater.clear();
  };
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
    // Today's calendar event says more about this call than the project left ticked from the last one.
    if (settings.view().autoProject && calendarEvent && !pickedForNext)
      projectId = matchProject(calendarEvent, store.projects.rules()) ?? projectId;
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
  // Stored vectors are searched only under the model that wrote them (rag/ragStore.js).
  const syncEmbedModel = () => {
    const st = settings.engine();
    const own = st.embedVia === "custom";
    store.rag.setEmbedModel(own ? st.customEmbedModel.trim() : st.embedModel || RAG.embedModel);
  };
  syncEmbedModel();
  // A background text call (meeting memory, behaviour guide) on whatever answers: null when nothing can.
  const textLlm = () => {
    const st = settings.engine();
    const conn = connectionFor(st, "answer");
    return conn
      ? createOpenRouterLlm({
          model: st.summaryModel || DEFAULT_SUMMARY_MODEL,
          ...conn,
          timeoutMs: 30000,
        })
      : null;
  };
  const ragClients = () => {
    const st = settings.engine();
    const embed = connectionFor(st, "embed");
    const files = connectionFor(st, "files");
    if ((!embed && !files) || st.ragEnabled === false) return null;
    syncEmbedModel();
    const sig = JSON.stringify([embed, files, st.embedModel, st.analysisModel]);
    if (clientCache?.sig !== sig)
      clientCache = {
        sig,
        // A job without a provider gets a client without a key, which fails with "no_key" when used.
        embed: createEmbedClient({
          ...(st.embedModel ? { model: st.embedModel } : {}),
          ...embed, // the own server brings its model
        }),
        analyze: createAnalyzer({
          ...(st.analysisModel ? { model: st.analysisModel } : {}),
          ...files,
        }),
      };
    return clientCache;
  };
  const ingestor = createIngestor({
    rag: store.rag,
    clients: ragClients,
    media: createMedia({ ffmpegPath }),
    log: ragLog,
    getCfg: () => ({ mediaEmbedMinutes: settings.engine().mediaEmbedMinutes }),
  });
  const retriever = createRetriever({
    rag: store.rag,
    clients: ragClients,
    log: ragLog,
    catalogMode: env.COPILOT_CATALOG || undefined, // "profile" | "summary" (RAG.catalogMode)
  });
  const projectIds = () => (projectId != null ? [projectId] : store.projects.activeIds());
  // One project per meeting: picking one (before or during the meeting) makes it the only ticked project.
  let pickedForNext = false; // chosen by hand before a meeting: the calendar does not change it
  function selectProject(id) {
    for (const other of store.projects.activeIds())
      if (other !== id) store.projects.setActive(other, false);
    if (id != null) store.projects.setActive(id, true);
    projectId = id;
    if (!meetingLive) pickedForNext = id != null; // wherever it was picked from
    announceProject();
  }
  {
    // Older builds let several projects be ticked at once; keep only the first.
    const [first, ...rest] = store.projects.activeIds();
    for (const extra of rest) store.projects.setActive(extra, false);
    if (first != null) projectId = first;
  }

  let persistSuggestionsFile = () => {};
  let finishSuggestion = () => {};
  let suggestions = null; // dev-phase "record suggestion" (suggestions.js)
  function persist(e) {
    switch (e.type) {
      case "session":
        if (e.state === "start") {
          forgetDue();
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
          pickedForNext = false;
        } else if (sessionId) {
          finishSuggestion(); // (no-op without one) the meeting ended mid-suggestion: keep what was said
          store.endSession(sessionId, e.summary);
          if (store.listSuggestions(sessionId).length) persistSuggestionsFile(sessionId);
          const ended = sessionId;
          forgetDue(); // a note deleted during its meeting: forget it now, a quit may come next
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
    llm: textLlm,
  });

  const codeRepos = createCodeRepos({ dir, store, projectIds, ragLog, logError });
  const { evictUnusedRepoCaches } = codeRepos;

  // Past meetings: a ledger per ended meeting (a model writes it when a key is set, rules otherwise) and the block a
  // question about earlier meetings is given. Reads and writes copilot.db only.
  const meetingMemory = createMeetingMemory({
    store,
    getLlm: textLlm,
    log: (record) => ragLog(record),
  });

  // Meetings recorded before memory existed get their ledger in the background, once.
  meetingMemory.backfill().catch((error) => logError("Could not backfill meeting memory", error));

  const { screenApi, screenCast } = createScreenCapture({
    dir,
    electron,
    env,
    settings,
    logError,
  });

  // PGAGI Workspace (read-only): its own sign-in, no Meethu account or org policy involved.
  const pgagi = createPgagi({
    dir,
    safeStorage,
    fetchImpl: (url, init) =>
      (electron.net?.fetch ?? fetch)(url, { ...init, useSessionCookies: false }),
    ...require("../../helpers/oauthLoopbackFlow"),
    logger: { warn: (message, extra) => logError(message, extra) },
    onStatusChanged: (status) => broadcast("copilot:pgagi-status", status),
  });

  let localCodeApi = null; // the engine's code lane, also read by query-intelligence
  void keepConnections();
  const engine = createEngine({
    env,
    logDir,
    panel: sink,
    workspace: { ...pgagi, lookup: (o) => pgagi.lookup({ ...o, projectName: projectView().name }) },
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
      // One indexed file by name, for the gatherer's read_doc.
      readDoc: (name) => {
        const want = String(name ?? "")
          .trim()
          .toLowerCase();
        const f = projectFiles().find((x) => x.status === "ready" && x.name.toLowerCase() === want);
        return f ? { id: f.id, name: f.name, chunks: store.rag.fileChunks(f.id) } : null;
      },
      // Every indexed file, when together they are small enough to simply be read; else null.
      whole: () => {
        const read = [];
        let size = 0;
        for (const f of projectFiles()) {
          if (f.status !== "ready") continue;
          const chunks = store.rag.fileChunks(f.id);
          size += chunks.reduce((m, c) => m + c.text.length, 0);
          if (size > RAG.wholeChars) return null; // asked on every question: a big project stops at its first files
          read.push({ id: f.id, name: f.name, chunks });
        }
        return size ? read : null;
      },
      retrieve: (o) => retriever.retrieve({ ...o, projectIds: projectIds() }),
      log: (record) => ragLog(record), // the engine's sufficiency verdict joins the search's own records
    },
    localCode: (localCodeApi = codeRepos.localCode),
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
  // The Help button (dot chip / panel button / hotkey): { focus?: string }
  handle("help", (o = {}) => engine.help({ focus: str(o.focus, 700) }));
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
  handle(
    "transcribe-audio",
    createVoiceInput({ settings, ffmpegPath, transcribeAudio, str, logError })
  );
  handle("thread-create", (title) => engine.createThread({ title: str(title, 40) }));
  handle("thread-rename", (id, title) => engine.renameThread(str(id, 40), str(title, 40)));
  handle("thread-close", (id) => engine.closeThread(str(id, 40)));
  handle("feedback", (sid, jobId, value) => {
    const v = ["up", "down", "dismissed"].includes(value) ? value : null;
    engine.noteFeedback(str(jobId, 40), v);
    return store.setFeedback(str(sid, 80), str(jobId, 40), v);
  });
  suggestions = createSuggestions({
    store,
    engine,
    handle,
    push,
    dir,
    logError,
    onSuggestionEvent,
    getSessionId: () => sessionId,
    getHistory: () => history,
  });
  persistSuggestionsFile = suggestions.writeFile;
  finishSuggestion = suggestions.finish;

  const viewWithFiles = () => ({ ...settings.view(), staleFiles: store.rag.otherModelFiles() });
  handle("settings-get", () => withError(viewWithFiles()));
  // Only the jobs set to the user's own server are tried, with the saved settings.
  handle("connection-test", () => testConnections(settings.engine()));
  handle("pgagi-status", () => pgagi.status());
  handle("pgagi-connect", () => pgagi.connect());
  handle("pgagi-cancel-connect", () => pgagi.cancelConnect());
  handle("pgagi-disconnect", () => pgagi.disconnect());
  handle("pgagi-my-work", () => pgagi.myWork());
  handle("pgagi-projects", () => pgagi.projects());
  // The notes screens' model calls: the key stays here, the window sends only the request (noteModel.js).
  const noteModel = createNoteModel({
    access: () => {
      const st = settings.engine();
      if (st.answerVia === "custom") return connectionFor(st, "answer") ?? {};
      const ai = getCopilotAiConfig({
        OPENROUTER_API_KEY: st.apiKey || "",
        COPILOT_AI_MODEL: st.mainModel || process.env.COPILOT_AI_MODEL || "",
      });
      return { apiKey: ai.apiKey, model: ai.model, baseUrl: ai.baseUrl };
    },
  });
  ipcMain.handle("copilot:note-model", (event, request) =>
    noteModel.start(request, (part) => {
      if (event.sender.isDestroyed()) noteModel.cancel(part.id);
      else event.sender.send("copilot:note-model-part", part);
    })
  );
  handle("note-model-cancel", (id) => noteModel.cancel(id));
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
    // A key counts as saved only after OpenRouter accepted it: "Ready" must mean ready.
    const newKey = typeof patch.apiKey === "string" ? patch.apiKey.trim() : "";
    let refused = "";
    if (isOpenRouterKey(newKey)) {
      refused = await checkKey(newKey);
      if (refused) delete patch.apiKey;
    }
    const before = JSON.stringify(settings.engine());
    let view = settings.update(patch);
    syncEmbedModel();
    if (JSON.stringify(settings.engine()) !== before) engine.refreshClients?.();
    if (refused) view = settings.refuseKey(refused);
    view = withError({ ...view, staleFiles: store.rag.otherModelFiles() });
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
  const { deleteManagedFile, filesRoot } = registerProjectFileIpc({
    handle,
    store,
    dialog,
    BrowserWindow,
    win,
    ingestor,
    ragLog,
    dir,
    logError,
  });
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
  handle("sessions-remove", (id) => forgetSession(str(id, 80)));

  registerCodeIpc({ handle, store, dialog, BrowserWindow, win, logError, str, codeRepos });
  // The recorder lives in the dashboard; when it cannot start or stops with an error, this window says so too.
  handle("meeting-error", (text, section) => {
    if (typeof text === "string" && text)
      push({ type: "meeting_error", text: str(text, 300), section: str(section, 20) });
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
        const error = settings.view().hasKey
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
  // Builds the window hidden, so opening it is instant. Done when a meeting is near, not at every launch: it is a whole
  // second page in memory.
  const warm = () => {
    try {
      win.preload?.();
    } catch (error) {
      logError("Copilot window preload failed", error);
    }
  };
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
    warm,
    begin() {
      warm();
      try {
        screenCast?.reset();
        screenCast?.prepare();
        engine.begin();
      } catch (error) {
        logError("Copilot failed to begin", error);
      }
    },
    onLevel,
    micPartial: (text) => suggestions.micPartial(text),
    routeMicFinal: (text) => suggestions.routeMicFinal(text),
    suggestionsForNote(noteId) {
      const sid = Number.isInteger(noteId) ? store.sessionIdForNote(noteId) : null;
      return sid ? store.listSuggestions(sid).filter((x) => x.text) : [];
    },
    // "reconnecting" | "connected": the connection to the speech service.
    setListening: (state) => push({ type: "listening", state }),
    // Names and terms of the project this meeting is about, for the speech recogniser. Asked before the meeting starts.
    speechTerms() {
      const event = [...(getActiveEvents() ?? [])].sort(
        (a, b) => Date.parse(b.start_time) - Date.parse(a.start_time)
      )[0];
      // Same order as pickProject: a project picked by hand is not replaced by the calendar's match.
      const byCalendar = !pickedForNext && !meetingLive && settings.view().autoProject && event;
      const id =
        (meetingLive && projectId) ||
        (byCalendar && matchProject(event, store.projects.rules())) ||
        store.projects.activeIds()[0];
      if (id == null) return [];
      // One or two words each: a long phrase helps the recogniser little and uses up its room.
      const terms = store.rag.catalog(id).flatMap((f) => f.profile?.terms?.slice(0, 15) ?? []);
      return [
        store.projects.get(id)?.name,
        ...terms.filter((t) => t.length > 2 && t.split(/\s+/).length <= 3 && !/[/\\_(){}]/.test(t)),
      ].filter(Boolean);
    },
    // The user deleted the note of a meeting: forget the meeting too. The one still running is forgotten when it ends.
    forgetNote(noteId) {
      if (!Number.isInteger(noteId)) return;
      for (const sid of store.sessionIdsForNote(noteId)) {
        if (meetingLive && sid === sessionId) forgetLater.add(sid);
        else forgetSession(sid);
      }
    },
    // The host tells us when the user renames the live meeting's note.
    onNoteTitle: (title) => adoptNoteTitle(title),
    endSession: () => {
      screenCast?.close();
      return engine.endSession();
    },
    // for the hotkey / menus
    toggleWindow: () => win.toggle(),
    // The hotkey during a meeting is the Help button. Outside a meeting
    // it shows / hides the window as before. Returns what it did.
    pressHelp() {
      if (!meetingLive) {
        win.toggle();
        return "toggle";
      }
      if (!engine.help()) {
        win.toggle();
        return "toggle";
      }
      if (win.isOpen()) win.setMode("full");
      else win.open({ focus: false, startMode: "full" });
      return "help";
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
      forgetDue();
      store.close();
    },
  };
}

module.exports = { createCopilot };
