// The copilot engine. It listens to the live meeting transcript, decides WHEN to ask D1 (scheduler),
// keeps a rolling summary so D1 reads little, asks D1 what the moment needs and, when something is
// worth a card, runs the main model (answerRunner) and reports card events. Cards live in threads:
// "main" (D1's cards and the user's questions) and custom threads the user opens (typed questions only,
// run in parallel up to a cap). Electron-free: the sink (`panel`), settings and clock are injected, so it
// is tested and simulated headless. Without an API key it only keeps the transcript.
const {
  createLiquidClient,
  getDecisionEnv,
  DEFAULT_DECISION_CONFIG,
  DEFAULT_SETTINGS,
} = require("../core/decision");
const { createEngineScreen } = require("./engineScreen");
const { createEngineHelp } = require("./engineHelp");
const { createEngineLookup } = require("./engineLookup");
const { createEngineEvidence } = require("./engineEvidence");
const { createEngineDecision } = require("./engineDecision");
const { speakerLabel, clip, oneLine } = require("../core/decision/buildState");
const { isDuplicate } = require("../core/decision/duplicateGuard");
const { createScheduler, DEFAULT_TRIGGER_CONFIG } = require("../core/trigger/scheduler");
const { getCopilotAiConfig } = require("../config/aiDefaults");
const { createMainModel } = require("./mainCall");
const { connectionFor } = require("../config/connections");
const { createChatDecider } = require("../core/decision/chatDecider");
const { createAnswerRunner } = require("./answerRunner");
const { validateUserInput } = require("../core/validation/inputValidation");
const { questionish } = require("../core/transcript/utterances");
const { isCandidate, mentionsName, questionLike } = require("../core/transcript/addressed");
const { createLiveLedger } = require("../core/memory/liveLedger");
const { findUserVoice } = require("../core/transcript/userVoice");
const { createRoleDetector } = require("../core/speakerRoles/detector");
const {
  createRollingSummary,
  createOpenRouterLlm,
  DEFAULT_SUMMARY_CONFIG,
  DEFAULT_SUMMARY_MODEL,
  extrasBlocks,
} = require("../core/summary/rollingSummary");
const { createQueryWriter } = require("../rag/queryWriter");
const { createInvestigator } = require("../rag/investigator");
const { createGatherer } = require("../agent/gather");
const { RAG } = require("../rag/config");

const {
  MAX_TRANSCRIPT,
  MAX_SPECS,
  MAX_ASKED,
  MAX_THREAD_ANSWERS,
  MAX_CARD_MEMORY,
  LIVE,
  MAX_SKIPPED,
  SKIPPED_TTL_MS,
  MODEL_TRANSCRIPT,
  PARTIAL_EMIT_MS,
  norm,
  CLOSING_CUE,
  CLOSING_MIN_SEGMENTS,
  CLOSING_GAP_MS,
  CLOSING_BEFORE_END_MS,
  DEFAULT_CLOSING,
  pctile,
  MAIN,
  SCREEN_CUE,
  capSet,
} = require("./engineShared");
const { createEngineTrace } = require("./engineTrace");

function createEngine({
  env = process.env,
  logDir,
  panel = null,
  now = Date.now,
  setTimer = setTimeout,
  clearTimer = clearTimeout,
  client = null,
  llm = null,
  queryWriter = null, // injected in tests; otherwise google/gemma (settings.queryModel); COPILOT_QUERY_WRITER=0 turns it off
  investigator = null, // injected in tests; otherwise the lookup planner on the fast main model (COPILOT_PLANNER=0 turns it off)
  gatherer = null, // injected in tests; otherwise Help's tool loop (agent/gather.js), on with COPILOT_AGENT=1
  mainModel = null, // injected in tests; otherwise built from the settings / .env (COPILOT_MAIN=0 keeps the simulated jobs)
  getSettings = () => ({}), // live: { apiKey, mainModel, summaryModel, quiet, instructions, plan, startPrompt, endPrompt, endRecap, maxParallel }
  getReference = () => "", // text of the project files not indexed yet (small text files are inlined as before)
  onSignal = () => {}, // feedback for the behaviour guide: ("down" | "wanted", the moment's words)
  rag = null, // project search: { hasIndex(), catalog(), prefetch(query), retrieve({query, deep, why, expand}) }
  localCode = null, // offline vectorless local code repos: { hasRepos(), catalog(), search(query) }
  okf = null, // OKF knowledge router: { registry, router }
  screen = null, // the USER's screen: { enabled(), capture() -> { dataUrl, thumb, cursor }, config? } (main/screenScout.js decides when)
  workspace = null, // PGAGI Workspace, read-only: { ready(), wants(text), lookup({ query, signal }) -> { text } }; added to a question about work items or chat
  memory = null, // past meetings: { recall({ query }) -> text }; added only to a question about earlier meetings (core/memory)
  decisionCfg = DEFAULT_DECISION_CONFIG,
  triggerCfg = DEFAULT_TRIGGER_CONFIG,
  summaryCfg = DEFAULT_SUMMARY_CONFIG,
} = {}) {
  // COPILOT_RAG_TRIGGER=twoCall: D1 judges the card, a second D1 call the files (core/decision/config.js).
  if (env.COPILOT_RAG_TRIGGER)
    decisionCfg = { ...decisionCfg, ragTrigger: env.COPILOT_RAG_TRIGGER };
  // The clients depend on the settings (key, models), so they are built when a meeting starts:
  // a changed setting applies to the next meeting.
  let baseD1 = null;
  let summaryLlm = null;
  let ledgerLlm = null; // the live notes list (COPILOT_LEDGER_MODEL / ledgerModel; default: the summary model)
  let writer = null;
  let planner = null; // frames the question and picks the files / commits / doc queries (rag/investigator.js)
  let gather = null; // Help looks things up with tools instead of the fixed lanes (agent/gather.js)
  let model = null;
  let active = false;
  let decideOff = false; // no decider: cards only when asked
  let deepModelId = null;
  let helpModelId = null;
  const liveSettings = () => getSettings() ?? {};
  const hasIndex = () => {
    try {
      return !!rag?.hasIndex();
    } catch {
      return false;
    }
  };
  const hasFiles = () => hasIndex() || hasLocalCode();
  const hasLocalCode = () => {
    try {
      return !!localCode?.hasRepos?.();
    } catch {
      return false;
    }
  };
  const screenOn = () => {
    try {
      return !!screen?.enabled?.();
    } catch {
      return false;
    }
  };
  const decisionSettings = () => ({
    ...DEFAULT_SETTINGS,
    screenshot: screenOn(), // D1 may say "something on the USER's screen is essential" only when a screen is being watched
    projectFiles: hasIndex(), // the decider asks "does it need the USER's project documents?" only when there are some
    quiet: liveSettings().quiet || env.COPILOT_QUIET || "normal",
  });
  const webOn = () => liveSettings().web !== false; // cards may search the web: on unless the user turned it off
  const DEFAULT_START =
    "Remind me, from my notes for this meeting, of the goals and the points I wanted to cover, as a short checklist.";
  const DEFAULT_END =
    "Wrap up this meeting for someone who missed it: what was decided and why it matters, what is still open, and who does what next.";
  const DEFAULT_MAX_PARALLEL = 2;
  let jobSeq = 0;
  const nextJobId = () => `j${++jobSeq}`;
  const jobThread = new Map(); // job id -> thread id, so every card event says which thread it belongs to

  let session = null;
  let endedAt = -Infinity;
  // A final or partial still in flight when the meeting stops must not open a new meeting.
  const justEnded = () => !session && now() - endedAt < 5000;

  // The variables build() and the meeting reassign, as the engine*.js modules see them.
  const live = {
    get session() {
      return session;
    },
    get decideOff() {
      return decideOff;
    },
    get helpModelId() {
      return helpModelId;
    },
    get planner() {
      return planner;
    },
    get gather() {
      return gather;
    },
    get writer() {
      return writer;
    },
    get summaryLlm() {
      return summaryLlm;
    },
    get active() {
      return active;
    },
  };
  const emit = (event) => {
    try {
      panel?.send(event);
    } catch {}
  };
  // Words being spoken arrive many times a second; the window only needs a few repaints a second.
  let partialTimer = null;
  let partialPending = null;
  const flushPartial = () => {
    partialTimer = null;
    if (partialPending) emit(partialPending);
    partialPending = null;
  };
  function sendPartial(event) {
    if (!event.text) {
      clearTimer(partialTimer);
      partialTimer = null;
      partialPending = null;
      return emit(event); // "nobody is talking" is never delayed
    }
    partialPending = event;
    partialTimer ??= setTimer(flushPartial, PARTIAL_EMIT_MS);
  }
  const { trace, log, wrapD1, wrapWriter, wrapModel, newSession } = createEngineTrace({
    env,
    logDir,
    now,
  });
  let d1 = null;
  // Card events go to the panel; finished and failed cards also go to the log.
  let runner = null;
  function buildRunner() {
    return model
      ? createAnswerRunner({
          model,
          now,
          emit(e) {
            if (e.type === "card_skip") {
              // The main model judged the moment not worth a card: D1 must not count it as handled,
              // and the user may still want it: it goes to the Skipped box.
              if (session) {
                session.cards = session.cards.filter((c) => c.jobId !== e.id);
                // Shown cards stay in the feed as "skipped: <reason>" with an "Answer anyway"; only a card the
                // user never saw goes to the Skipped box.
                const sp = session.specs.get(e.id)?.spec;
                if (sp?.proactive && !e.shown && !e.silent)
                  addSkipped(session, sp.gist ?? sp.focus, e.reason);
              }
              log({ type: "card_skip", id: e.id, reason: e.reason });
            }
            if (e.type === "card_done" && session)
              session.answerTokens += e.usage?.total_tokens ?? 0;
            if (e.type === "card_done" || e.type === "card_error") {
              log({
                type: e.type,
                id: e.id,
                title: e.title,
                confidence: e.confidence,
                sources: e.sources?.length,
                timing: e.timing,
                code: e.code,
                message: e.message,
              });
            }
            emit({ ...e, threadId: jobThread.get(e.id) ?? MAIN });
          },
        })
      : null;
  }

  // Who is on which side: the USER's own picks win; the rest are read from the talk now and then (see the detector).
  const sidesOf = (s) => ({ ...(s.roleDetector?.roles() ?? {}), ...Object.fromEntries(s.roles) });
  function detectRoles(s) {
    const lines = s.transcript
      .filter((x) => !x.noise)
      .map((x) => ({ label: speakerLabel(x), text: x.text }));
    s.roleDetector
      .detect({
        lines,
        count: lines.length + s.nextId - s.transcript.length, // with those already dropped from the list
        known: Object.fromEntries(s.roles),
        summary: s.summary.text,
      })
      ?.then((changes) => {
        if (!changes?.length || session !== s) return;
        for (const c of changes) {
          if (s.roles.has(c.label)) continue; // the USER picked while D1 was reading
          log({
            type: "speaker_role",
            label: c.label,
            role: c.side,
            auto: true,
            confidence: c.confidence,
          });
          emit({ type: "speaker_role", label: c.label, role: c.side, auto: true });
        }
      });
  }

  function build() {
    const st = liveSettings();
    const keyEnv = { ...env, ...(st.apiKey ? { OPENROUTER_API_KEY: st.apiKey } : {}) };
    const dec = getDecisionEnv(keyEnv);
    // A job on the user's own server uses that server only; OpenRouter is never a fallback for it.
    const own = st.answerVia === "custom" ? connectionFor(st, "answer") : null;
    const textConn = st.answerVia === "custom" ? own : dec.apiKey ? { apiKey: dec.apiKey } : null;
    const chatDecide = st.decideVia === "custom" ? connectionFor(st, "decide") : null;
    baseD1 =
      client ??
      (chatDecide
        ? createChatDecider(chatDecide)
        : !st.decideVia && dec.apiKey
          ? createLiquidClient({ ...dec, timeoutMs: decisionCfg.timeoutMs })
          : null);
    // Answers work but nothing decides: listen, summarise and answer when asked, never make a card unasked.
    decideOff = !baseD1 && (st.decideVia === "off" || !!own);
    if (decideOff) baseD1 = { systemOne: async () => ({ answers: {}, inputTokens: 0, ms: 0 }) };
    d1 = baseD1 ? wrapD1(baseD1) : null;
    summaryLlm =
      llm ??
      (textConn
        ? createOpenRouterLlm({
            model: st.summaryModel || env.COPILOT_SUMMARY_MODEL || DEFAULT_SUMMARY_MODEL,
            ...textConn, // the own server brings its model
          })
        : null);
    const ledgerModel = own ? "" : st.ledgerModel || env.COPILOT_LEDGER_MODEL || "";
    ledgerLlm =
      llm ??
      (textConn && ledgerModel
        ? createOpenRouterLlm({ ...textConn, model: ledgerModel })
        : summaryLlm);
    writer = wrapWriter(
      queryWriter ??
        // ponytail: no query writer on the user's own server; the search waits for it, and a local model is slow
        (textConn && !own && env.COPILOT_QUERY_WRITER !== "0"
          ? createQueryWriter({
              apiKey: textConn.apiKey,
              model: st.queryModel || env.COPILOT_QUERY_MODEL || RAG.queryModel,
            })
          : null)
    );
    const ai = getCopilotAiConfig({
      ...keyEnv,
      COPILOT_AI_MODEL: st.mainModel || env.COPILOT_AI_MODEL || "",
      COPILOT_DEEP_MODEL: st.deepModel || env.COPILOT_DEEP_MODEL || "",
      COPILOT_HELP_MODEL: st.helpModel || env.COPILOT_HELP_MODEL || "",
    });
    deepModelId = own ? own.model : ai.deepModel;
    helpModelId = own ? own.model : ai.helpModel;
    const answer =
      st.answerVia === "custom" ? own : ai.apiKey ? { apiKey: ai.apiKey, model: ai.model } : null;
    planner =
      investigator ??
      (!mainModel && answer && env.COPILOT_PLANNER !== "0" // an injected (test) model never brings a real planner
        ? createInvestigator(
            own ?? { apiKey: ai.apiKey, model: st.planModel || env.COPILOT_PLAN_MODEL || ai.model }
          )
        : null);
    gather =
      gatherer ??
      (!mainModel && answer && env.COPILOT_AGENT === "1"
        ? createGatherer(
            own ?? { apiKey: ai.apiKey, model: env.COPILOT_AGENT_MODEL || ai.helpModel }
          )
        : null);
    model = wrapModel(
      mainModel ??
        (env.COPILOT_MAIN !== "0" && answer
          ? createMainModel({
              ...answer,
              anthropicKey: own ? undefined : st.anthropicKey || env.ANTHROPIC_API_KEY?.trim(),
              now,
            })
          : null)
    );
    runner = buildRunner();
    active = !!d1;
  }

  const lookup = createEngineLookup({
    live,
    rag,
    localCode,
    memory,
    workspace,
    decisionCfg,
    now,
    trace,
    hasIndex,
    hasLocalCode,
  });
  const { PLAN_LEAD_MS, startPlan, canPlan, planAhead, writeQueries } = lookup;
  const prepareEvidence = createEngineEvidence({
    live,
    rag,
    localCode,
    okf,
    memory,
    workspace,
    trace,
    hasIndex,
    hasLocalCode,
    lookup,
  });
  const threadOf = (s, id) => s.threads.get(id) ?? s.threads.get(MAIN);
  const { screenNote, createScout } = createEngineScreen({
    live,
    screen,
    decisionCfg,
    now,
    setTimer,
    clearTimer,
    emit,
    trace,
    nextJobId,
    startAnswer,
  });

  function startAnswer(s, job, spec) {
    const st = liveSettings();
    const thread = threadOf(s, job.threadId);
    jobThread.set(job.id, thread.id);
    job.queued = false;
    s.specs.set(job.id, { spec, threadId: thread.id, topic: job.topic });
    if (s.specs.size > MAX_SPECS) s.specs.delete(s.specs.keys().next().value);
    const prepare = prepareEvidence(s, job, spec, thread);
    // Screen: the newest relevant screenshot rides along while it is recent (the scout keeps it current, in parallel).
    // A moment about the screen (D1's needs_screenshot, or a typed question pointing at it) asks for a fresh one,
    // waited for a few seconds at most. Sync when nothing is awaited, so a plain card calls the model at once.
    let getScreen;
    if (s.scout) {
      // A tapped card's focus can be a bare "Can you do that?": the screen word was a line or two earlier.
      const recent = s.transcript
        .slice(-4)
        .map((x) => x.text)
        .join(" ");
      const wantShot =
        spec.screen || (!spec.proactive && SCREEN_CUE.test(`${spec.focus ?? ""} ${recent}`));
      if (spec.screenFrame) {
        const f = spec.screenFrame;
        getScreen = () => screenNote(s, f);
      } else if (wantShot) {
        const p = s.scout.need();
        // The capture starts now (beside the search) but is read just before the model call; one older than that
        // grace is replaced by a new look, so the answer never rests on a stale picture.
        getScreen = () =>
          p
            .then((f) => (f && now() - f.seenAt > 2500 ? s.scout.need({ maxAgeMs: 1500 }) : f))
            .then(
              (f) => screenNote(s, f, true),
              () => screenNote(s, null, true)
            );
      } else {
        const f = s.scout.current();
        getScreen = () => screenNote(s, f);
      }
    }
    const handle = s.runner.run({
      id: job.id,
      ...spec,
      onSearchFailed: (error) =>
        trace({ type: "search_failed", id: job.id, error: error?.message ?? String(error) }),
      getScreen,
      attachmentName: spec.attachmentName || job.attachmentName,
      context: {
        meeting: { title: s.title },
        summary: s.summary.text,
        transcript: s.transcript.slice(-MODEL_TRANSCRIPT),
        ledger: spec.deliverable === "help" ? (s.ledger?.text?.() ?? "") : "",
        // Words for the USER to say may turn on what was agreed minutes ago ("German moves into the trial").
        contextSeconds: ["reply", "help"].includes(spec.deliverable)
          ? decisionCfg.contextSeconds.live
          : spec.contextSeconds,
        thread: thread.answers.filter((a) => a.id !== spec.of).slice(-3),
        instructions: st.instructions ?? "",
        plan: st.plan ?? "",
        reference: getReference() ?? "",
        attachment: spec.attachment ?? null,
        behavior: st.behavior ?? "",
        speakerRoles: sidesOf(s),
        userNames: LIVE.has(spec.deliverable) ? userNames() : "",
        catalog: hasIndex() ? rag.catalog() : "",
        repoCard: hasLocalCode() ? localCode.catalogPrefix?.() || localCode.catalog?.() || "" : "",
        catalogVolatile: hasLocalCode() ? localCode.catalogVolatile?.() || "" : "",
      },
      // The moment needs project or canonical documents: find and route the matching passages before the model is called.
      // Runs inside the card's own time; the question's embedding was usually warmed while the decider ran.
      prepare,
    });
    job.handle = handle;
    handle.done.then((card) => {
      job.finished = true;
      if (card && !card.error && !card.skipped) {
        const kept = s.cards.find((c) => c.jobId === job.id);
        if (kept) {
          kept.title = card.title;
          kept.body = card.body;
        }
        thread.answers.push({
          id: job.id,
          question: job.question,
          title: card.title,
          body: card.body,
        });
        if (thread.answers.length > MAX_THREAD_ANSWERS) thread.answers.shift();
      }
      jobThread.delete(job.id);
      s.side = s.side.filter((j) => j.id !== job.id); // a finished side job is no longer running
      pump(s);
    });
    return handle;
  }

  const runningReal = (s) =>
    [...s.jobs, ...s.side].filter((j) => j.real && !j.finished && !j.queued).length;
  // Typed questions wait when the parallel cap is full (Main's first); D1's own cards never wait.
  function launchAsked(s, job, spec) {
    const max = Number(liveSettings().maxParallel) || DEFAULT_MAX_PARALLEL;
    const full = runningReal(s) >= max;
    (job.threadId === MAIN ? s.jobs : s.side).push(job);
    if (full) {
      job.queued = true;
      s.queue.push({ job, spec });
      emit({
        type: "card_queued",
        id: job.id,
        threadId: job.threadId,
        focus: spec.focus,
        deliverable: spec.deliverable,
      });
      return;
    }
    startAnswer(s, job, spec);
  }
  function pump(s) {
    const max = Number(liveSettings().maxParallel) || DEFAULT_MAX_PARALLEL;
    while (s.queue.length && runningReal(s) < max) {
      const i = Math.max(
        0,
        s.queue.findIndex((q) => q.job.threadId === MAIN)
      );
      const [{ job, spec }] = s.queue.splice(i, 1);
      startAnswer(s, job, spec);
    }
  }
  // Finished cards (title/body) plus their gap questions. A gap counts as answered, and is dropped,
  // when any LATER finished card's title duplicates it (isDuplicate); older cards' gaps age out with the card.
  function summaryExtras(s) {
    const done = s.cards.filter((c) => c.title && c.body);
    const gaps = [];
    done.forEach((c, i) => {
      const later = done
        .slice(i + 1)
        .map((l) => ({ gist: l.title, title: l.title, shownAt: 0, jobId: l.jobId }));
      for (const g of c.gaps ?? []) {
        const hit = isDuplicate({
          text: g,
          cards: later,
          now: 0,
          windowMs: Infinity,
          minOverlap: decisionCfg.duplicateOverlap,
        });
        if (!hit.duplicate) gaps.push(g);
      }
    });
    return { cards: done.map((c) => ({ title: c.title, body: c.body })), gaps };
  }
  // The recap runs on the ended session's own state; D1 and the scheduler are already stopped.
  function startRecap(s, focus) {
    const job = { id: nextJobId(), topic: "Meeting recap", real: true, threadId: MAIN };
    s.jobs = [job];
    startAnswer(s, job, {
      deliverable: "recap",
      tier: "recap",
      web: false,
      proactive: false,
      label: "Meeting recap",
      focus: focus + extrasBlocks(summaryExtras(s)),
      contextSeconds: 0,
    });
  }
  const cancelJob = (s, id) => {
    const q = s.queue.findIndex((x) => x.job.id === id);
    if (q >= 0) {
      s.queue.splice(q, 1);
      emit({ type: "card_cancel", id, threadId: jobThread.get(id) ?? MAIN });
    }
    const job = [...s.jobs, ...s.side].find((j) => j.id === id);
    job?.handle?.cancel();
    if (job) job.finished = true;
    s.jobs = s.jobs.filter((j) => j.id !== id);
    s.side = s.side.filter((j) => j.id !== id);
    s.cards = s.cards.filter((c) => c.jobId !== id);
  };

  const setBusy = (s, d) => {
    const was = s.busy > 0;
    s.busy = Math.max(0, s.busy + d);
    if (s.busy > 0 !== was && session === s) emit({ type: "activity", busy: s.busy > 0 });
  };
  // A refused key or an empty account breaks every call silently: tell the window once, clear it when a call works again.
  const PROBLEM_OF = { 401: "key", 403: "key", 402: "credits" };
  function reportProblem(s, source, status) {
    if (session !== s) return;
    // One other failure is a hiccup; three in a row and the user should know why nothing appears.
    s.failsInRow = status === 0 ? 0 : (s.failsInRow ?? 0) + 1;
    if (status !== 0 && !PROBLEM_OF[status] && s.failsInRow < 3) return;
    s.problems[source] = status === 0 ? null : (PROBLEM_OF[status] ?? "offline");
    const kind = Object.values(s.problems).find(Boolean) ?? null;
    if (s.problem === kind) return;
    s.problem = kind;
    emit({ type: "problem", kind });
  }
  // ---- skipped moments: things D1 or the answer model passed on, one tap from being asked ----
  const emitSkipped = (s) =>
    emit({ type: "skipped", items: s.skipped.map(({ id, line, why }) => ({ id, line, why })) });
  function addSkipped(s, line, why) {
    if (session !== s) return;
    const text = clip(oneLine(line ?? ""), 200);
    const key = norm(text);
    const t = now();
    s.skipped = s.skipped.filter((i) => t - i.at < SKIPPED_TTL_MS);
    if (
      text.split(/\s+/).length < 4 ||
      s.asked.has(key) ||
      s.skipped.some((i) => norm(i.line) === key)
    )
      return;
    s.skipped.unshift({ id: `k${++s.skipSeq}`, line: text, why, at: t });
    s.skipped = s.skipped.slice(0, MAX_SKIPPED);
    emitSkipped(s);
  }
  const dropSkipped = (s, id) => {
    if (!s.skipped.some((i) => i.id === id)) return false;
    s.skipped = s.skipped.filter((i) => i.id !== id);
    emitSkipped(s);
    return true;
  };
  // The call is ending (a closing phrase, or the calendar says so): one card with lines to say aloud.
  function maybeClose(s, text) {
    if (
      !s.runner ||
      liveSettings().closingCard === false ||
      s.transcript.length < CLOSING_MIN_SEGMENTS
    )
      return;
    const t = now();
    const byCue = CLOSING_CUE.test(text);
    const byClock = s.endsAt != null && t >= s.endsAt - CLOSING_BEFORE_END_MS;
    if (!byCue && !byClock) return;
    if (s.closingCount >= 2 || t - s.closingAt < CLOSING_GAP_MS) return;
    s.closingAt = t;
    s.closingCount++;
    const st = liveSettings();
    launchAsked(
      s,
      { id: nextJobId(), topic: "Wrapping up", real: true, threadId: MAIN },
      {
        deliverable: "closing",
        tier: "fast",
        web: false,
        proactive: false,
        label: "Wrapping up",
        focus: st.closingPrompt?.trim() || DEFAULT_CLOSING,
        contextSeconds: 0,
      }
    );
    log({ type: "closing", by: byCue ? "cue" : "clock" });
  }

  const {
    HELP_IDLE_MS,
    HELP_MAX_MS,
    userNames,
    armHelpEnd,
    adoptableCard,
    launchHelp,
    helpFollow,
    tooLate,
    hasNearby,
    runGuard,
  } = createEngineHelp({
    live,
    decisionCfg,
    now,
    setTimer,
    clearTimer,
    emit,
    trace,
    liveSettings,
    webOn,
    nextJobId,
    startAnswer,
    canPlan,
    startPlan,
    PLAN_LEAD_MS,
  });

  const LEDGER_FINISH_WAIT_MS = 2500;

  // A key fixed or changed during a meeting is used at once: the clients are made again from the settings.
  function refreshClients() {
    if (!session) return; // the next meeting builds its own
    build();
    const s = session;
    Object.assign(s, { d1, model, runner });
    // A meeting that began without a key has nothing to summarise with: make those parts now.
    if (!s.summaryReady && summaryLlm) makeSummary(s);
    if (!s.ledgerReady && ledgerLlm) makeLedger(s);
    if (!s.scout && screenOn() && active) {
      s.scout = createScout(s);
      s.scout?.start();
    }
    // Whatever was refused or missing is tried again with the new settings.
    Object.assign(s, { problem: null, problems: {}, failsInRow: 0 });
    emit({ type: "problem", kind: null, canAnswer: !!runner });
  }
  // The model is looked up at each call, so a key changed later is used; async, so a removed one only rejects.
  function makeLedger(s) {
    s.ledgerReady = !!ledgerLlm;
    s.ledger = createLiveLedger({
      llm: ledgerLlm && (async (q) => ledgerLlm(q)),
      now,
      label: speakerLabel,
    });
  }
  function makeSummary(s) {
    s.summaryReady = !!summaryLlm;
    s.summary = createRollingSummary({
      llm: summaryLlm && (async (q) => summaryLlm(q)),
      label: speakerLabel,
      cfg: summaryCfg,
      now,
    });
  }
  function startSession() {
    build();
    // Every meeting gets its own trace file, never a continuation of the last one.
    newSession();
    const s = {
      startedAt: now(),
      transcript: [],
      nextId: 0,
      lastDecidedId: 0,
      lastTriggerAt: null,
      lastRunAt: null,
      userSpeaking: false,
      micVoices: { words: new Map(), user: null }, // who talks on the mic, see core/transcript/userVoice.js
      userVoice: null,
      micSince: null, // when the words the USER is saying now began
      systemPartial: null,
      cards: [],
      title: "Meeting",
      threads: new Map([[MAIN, { id: MAIN, title: "Main", answers: [] }]]), // answers: finished cards, the history the main model sees
      side: [], // running jobs of custom threads
      queue: [], // typed questions waiting for a free slot
      nextThread: 0,
      runner,
      model,
      decisions: { run: 0, wait: 0, skip: 0, recheck: 0 },
      d1Calls: 0,
      tokens: 0,
      callMs: [],
      reactionMs: [],
      decisionCount: 0,
      jobs: [], // running jobs of the main thread (simulated ones without a main model): lets D1's replace/skip logic act
      holdSince: null,
      skipped: [], // { id, line, why, at }: moments passed on, offered in the "Skipped" box
      skipSeq: 0,
      asked: new Set(), // normalised lines already turned into cards or shown, never offered again
      specs: new Map(), // job id -> how it was asked, so "Rerun with high effort" can ask it again
      closingAt: -Infinity,
      closingCount: 0,
      endsAt: null, // when the meeting should end (calendar), for the closing card
      answerTokens: 0,
      summaryTokens: 0,
      busy: 0,
      problem: null,
      problems: {},
      partials: {}, // words still being spoken, per source: { label, text }
      paused: false,
      roles: new Map(), // speaker label -> "client" | "team", set by the USER in the transcript tab
      // the other speakers' sides, read from the talk
      roleDetector: createRoleDetector({
        client: { systemOne: (q) => baseD1.systemOne(q) },
        now,
        onError: (error) =>
          log({ type: "speaker_role_error", error: error?.code ?? error?.message }),
      }),
    };
    makeLedger(s);
    makeSummary(s);
    s.scheduler = createScheduler({
      run: (ctx) => {
        // Two judges look at the same new lines, each with its own cursor: the "asked of you" guard and the
        // card-per-topic decider.
        void runGuard(s, ctx);
        return runDecision(s, ctx);
      },
      cfg: triggerCfg,
      now,
      setTimer,
      clearTimer,
      // Also the ones without a question mark ("we need to know how long it takes"), as the decider's own rule sees them.
      isQuestion: (seg) =>
        questionish(seg.text) || (seg.source !== "mic" && isCandidate(seg.text, userNames())),
      mustJudge: (seg) => seg.source !== "mic" && mentionsName(seg.text, userNames()), // a bare "Abhishek?" is short, not noise
    });
    s.d1 = d1;
    // The screen scout: decides on its own, beside the card decider, when the screen is worth a look.
    s.scout = screenOn() && active ? createScout(s) : null;
    session = s;
    s.scout?.start();
    log({ type: "session_start", model: getDecisionEnv(env).model });
    emit({ type: "session", state: "start", active, canAnswer: !!runner });
    panel?.open?.();
    // No card at the start: the notes the user wrote (`plan`) ride in every answer prompt instead.
    return s;
  }

  function stats(s = session) {
    if (!s) return null;
    return {
      segments: s.transcript.length,
      decisions: s.decisionCount,
      d1Calls: s.d1Calls,
      inputTokens: s.tokens, // D1 (decisions)
      answerTokens: s.answerTokens, // main model (cards), as reported by the provider
      avgTokensPerDecision: s.decisionCount ? Math.round(s.tokens / s.decisionCount) : null,
      callMsMedian: pctile(s.callMs, 0.5),
      callMsP90: pctile(s.callMs, 0.9),
      reactionMsMedian: pctile(s.reactionMs, 0.5),
      byKind: s.decisions,
      scheduler: { ...s.scheduler.stats, skipped: { ...s.scheduler.stats.skipped } },
      summary: { ...s.summary.stats, chars: s.summary.text.length },
      minutes: Math.round(((now() - s.startedAt) / 60000) * 10) / 10,
    };
  }
  const pushStats = (s) => emit({ type: "stats", stats: stats(s) });

  function deferred(s, reason, retryAfterMs) {
    trace({ type: "defer", reason, retryAfterMs: Math.round(retryAfterMs) });
    emit({ type: "defer", reason, retryAfterMs: Math.round(retryAfterMs) });
    pushStats(s);
    return { kind: "defer", retryAfterMs };
  }

  const { runDecision } = createEngineDecision({
    live,
    env,
    rag,
    localCode,
    decisionCfg,
    now,
    emit,
    trace,
    log,
    nextJobId,
    startAnswer,
    setBusy,
    reportProblem,
    addSkipped,
    deferred,
    pushStats,
    decisionSettings,
    webOn,
    hasIndex,
    hasFiles,
    hasLocalCode,
    userNames,
    hasNearby,
    tooLate,
    planAhead,
    writeQueries,
  });
  const api = {
    refreshClients,
    stats: () => stats(),
    // What the app knows about this meeting (calendar title, when it should end); set at the start or later.
    setMeeting({ title, endsAt } = {}) {
      const s = session;
      if (!s) return;
      if (typeof title === "string" && title.trim()) s.title = clip(oneLine(title), 80);
      if (Number.isFinite(endsAt)) s.endsAt = endsAt;
      emit({ type: "meeting", title: s.title, endsAt: s.endsAt });
    },
    // Sizes of everything that can grow, for the memory probe.
    // 👎 on a card (or its undo): a signal for the global behaviour guide, nothing is kept here.
    noteFeedback(id, value) {
      const spec = session?.specs.get(id)?.spec;
      if (!spec) return;
      onSignal(
        value === "down" ? "down" : "undo",
        clip(oneLine(spec.gist ?? spec.focus ?? ""), 160)
      );
    },
    memory() {
      const s = session;
      if (!s) return null;
      return {
        transcript: s.transcript.length,
        cards: s.cards.length,
        jobs: s.jobs.length,
        side: s.side.length,
        queue: s.queue.length,
        specs: s.specs.size,
        asked: s.asked.size,
        skipped: s.skipped.length,
        callMs: s.callMs.length,
        threads: [...s.threads.values()].map((t) => t.answers.length),
        jobThread: jobThread.size,
      };
    },
    // Meeting note taking started: open the panel now. D1 is still only called after the first segment.
    begin() {
      if (!session) startSession();
    },
    // One FINAL segment, only those actually sent to the renderer.
    onFinal({ text, source, timestamp, speaker }) {
      const clean = String(text ?? "")
        .replace(/\s+/g, " ")
        .trim();
      if (!clean || justEnded()) return;
      const s = session ?? startSession();
      const seg = {
        id: ++s.nextId,
        source,
        speaker,
        text: clean,
        at: timestamp ?? now(),
        arrivedAt: now(), // engine clock (timestamp may be on the audio clock)
        beganAt: (source === "mic" ? s.micSince : null) ?? now(), // when its first words were heard
        final: true,
      };
      s.transcript.push(seg);
      if (s.transcript.length > MAX_TRANSCRIPT) s.transcript.shift();
      if (source === "mic") {
        const voice = findUserVoice(s.micVoices, seg);
        if (voice !== s.userVoice) trace({ type: "user_voice", voice });
        s.userVoice = voice;
        for (const x of s.transcript) if (x.source === "mic") x.mine = x.speaker === voice;
      }
      s.lastFinalAt = now();
      if (!s.paused) s.scout?.onTalk(clean);
      s.partials[source] = null;
      if (source === "mic") {
        s.userSpeaking = false;
        s.micSince = null;
      } else s.systemPartial = null;
      const verdict =
        active && !s.paused
          ? s.scheduler.noteFinal(seg)
          : { trigger: false, reason: s.paused ? "paused" : "no_key" };
      seg.noise = !verdict.trigger; // filler and fragments stay in the transcript but not in what D1 judges
      if (verdict.trigger) s.lastTriggerAt = now();
      trace({
        type: "segment",
        id: seg.id,
        source,
        speaker,
        text: clean,
        trigger: verdict.trigger,
        reason: verdict.reason ?? null,
      });
      emit({
        type: "segment",
        id: seg.id,
        source,
        at: seg.at,
        label: speakerLabel(seg),
        text: clean,
        trigger: verdict.trigger,
        reason: verdict.reason ?? "candidate",
      });
      const update =
        active && summaryLlm ? s.summary.maybeUpdate(s.transcript, summaryExtras(s)) : null;
      update?.then((r) => {
        if (!r) return;
        log({
          type: "summary",
          chars: r.text.length,
          covered: r.covered,
          skipped: r.skipped,
          calls: r.calls,
          ms: s.summary.stats.lastMs,
          text: r.text,
        });
        emit({ type: "summary", text: r.text, stats: s.summary.stats });
        pushStats(s);
      });
      if (active && !s.paused && s.ledger)
        s.ledger.noteFinal(s.transcript, {
          question: source !== "mic" && questionLike(clean),
          onChange: (list) => {
            if (session !== s) return;
            const items = s.ledger.items();
            const sig = JSON.stringify(items.map((i) => [i.id, i.status]));
            if (sig === s.ledgerSig) return; // a read that changed nothing sends nothing
            s.ledgerSig = sig;
            log({ type: "ledger", open: s.ledger.open().length, total: list.length });
            emit({ type: "ledger", items });
          },
        });
      // Paused = no unasked cards, but the words are still kept so Help and typed questions can use them.
      if (active && !s.paused) detectRoles(s);
      if (active && !s.paused) maybeClose(s, clean);
      if (!s.paused) helpFollow(s, seg);
      pushStats(s);
    },
    onPartial({ source, text }) {
      if (justEnded()) return;
      const s = session ?? startSession();
      if (s.paused) return;
      if (active) s.scheduler.notePartial(source);
      const lastOf = s.transcript.findLast((g) => g.source === source);
      const who = source === "mic" ? "USER" : lastOf ? speakerLabel(lastOf) : "OTHER";
      s.partials[source] = text ? { label: who, text } : null;
      if (source === "mic") {
        if (s.userSpeaking !== !!text) trace({ type: "user_speaking", on: !!text });
        s.userSpeaking = !!text;
        s.micSince = text ? (s.micSince ?? now()) : null;
      } else s.systemPartial = text ? { source, text } : null;
      sendPartial({ type: "partial", label: who, text: text ?? "" });
    },
    // The user typed a question: straight to the main model, no decision (brief section 3).
    // `quote` = meeting lines the user picked in the transcript to talk about.
    ask({
      text,
      web = false,
      threadId = MAIN,
      quote = "",
      skippedId = "",
      validate = true,
      attachment = null,
      scope = "auto", // where to look: auto | docs | meetings | code
    }) {
      const clean = String(text ?? "").trim();
      if (!clean) return false;
      const s = session ?? startSession();
      if (!s.runner) return false;
      let queryText = clean;
      if (validate && !skippedId) {
        const v = validateUserInput(clean);
        if (!v.valid) {
          return { error: "invalid_input", reason: v.reason, message: v.message };
        }
        queryText = v.formattedText || clean;
      }
      const th = s.threads.has(threadId) ? threadId : MAIN;
      s.asked.add(norm(queryText));
      capSet(s.asked, MAX_ASKED);
      if (skippedId) {
        const item = s.skipped.find((i) => i.id === skippedId);
        if (item) onSignal("wanted", item.line); // the user wanted a moment the copilot had passed on
        dropSkipped(s, skippedId);
      }
      const focus = quote
        ? `${queryText}\n(Regarding these meeting lines:\n${clip(quote, 1200)})`
        : queryText;
      const job = {
        id: nextJobId(),
        topic: clip(queryText, 70),
        question: clip(queryText, 300), // kept on the thread so the next turn can be read against it
        status: "running",
        real: true,
        threadId: th,
        attachmentName: attachment?.name,
      };
      if (th === MAIN) {
        s.lastRunAt = now();
        s.cards = [
          ...s.cards,
          {
            kind: "quick_answer",
            gist: clip(queryText, 90),
            shownAt: now(),
            reaction: "none",
            jobId: job.id,
            weak: false,
          },
        ].slice(-MAX_CARD_MEMORY);
      }
      launchAsked(s, job, {
        deliverable: "quick_answer",
        tier: "fast",
        web: web || webOn(),
        typed: true, // most are about the meeting or the files: search stays available, never ordered
        project: true, // a typed question may be about the project's files; the search skips itself when there are none
        proactive: false,
        scope: ["docs", "meetings", "code"].includes(scope) ? scope : "auto",
        focus,
        attachmentName: attachment?.name,
        attachment: attachment?.content ? attachment : null,
        contextSeconds: decisionCfg.contextSeconds.fast,
      });
      return job.id;
    },
    // The user pressed Help. Returns false when there is no meeting to help with. A press while Help already listens
    // starts a fresh session (a new card now, a new listening window).
    help({ focus = "" } = {}) {
      const s = session; // Help is about a meeting: with none on, there is nothing to help with
      if (!s?.runner) return false;
      const prev = s.help;
      if (prev) {
        clearTimer(prev.timer);
        clearTimer(prev.endTimer);
      }
      s.help = {
        jobId: null,
        startedAt: now(),
        until: now() + HELP_IDLE_MS,
        hardEnd: now() + HELP_MAX_MS,
        override: focus || "", // a card about one chosen thing (a Notes item) is not followed up
        lastSeg: s.nextId,
        newLines: 0,
        userWords: 0,
        cards: 0,
        timer: null,
        endTimer: null,
      };
      armHelpEnd(s);
      const adopt = focus ? null : adoptableCard(s);
      emit({
        type: "help",
        state: "on",
        until: s.help.until,
        ...(adopt ? { adopted: adopt } : {}),
      });
      if (adopt) {
        s.help.jobId = adopt;
        s.help.firstJobId = adopt;
        s.help.cards = 1;
        trace({ type: "help_start", id: adopt, adopted: true });
      } else launchHelp(s, { override: focus });
      return true;
    },
    // "Rerun with high effort": ask the same thing again on the deep model (web search and any other tool), as a new card below.
    rerun(id) {
      const s = session;
      const prev = s?.specs.get(id);
      if (!s || !prev || !s.runner) return false;
      const job = {
        id: nextJobId(),
        topic: prev.topic,
        status: "running",
        real: true,
        threadId: prev.threadId,
        of: id,
        deep: true,
      };
      launchAsked(s, job, {
        ...prev.spec,
        tier: "deep",
        web: webOn(), // off by setting, or the user's own server: no tool, so no order to search
        proactive: false,
        auto: false,
        project: true, // high effort always looks in the project files
        deep: true,
        of: id,
        model: deepModelId,
        label: "High-effort answer",
        attachmentName: prev.spec?.attachmentName,
      });
      return job.id;
    },
    cancel(id) {
      if (!session) return;
      // a dismissed skipped moment shares this call: its ids start with "k"
      if (!dropSkipped(session, id)) cancelJob(session, id);
    },
    createThread({ title, auto = false } = {}) {
      const s = session ?? startSession();
      const id = `t${++s.nextThread}`;
      const thread = {
        id,
        title: clip(String(title ?? "").trim(), 40) || `Thread ${s.nextThread}`,
        answers: [],
      };
      s.threads.set(id, thread);
      emit({
        type: "thread",
        action: "create",
        thread: { id, title: thread.title, ...(auto ? { auto: true } : {}) },
      });
      return id;
    },
    renameThread(id, title) {
      const th = session?.threads.get(id);
      const t = clip(String(title ?? "").trim(), 40);
      if (!th || id === MAIN || !t) return false;
      th.title = t;
      emit({ type: "thread", action: "rename", thread: { id, title: t } });
      return true;
    },
    closeThread(id) {
      const s = session;
      if (!s || id === MAIN || !s.threads.has(id)) return false;
      for (const j of [...s.side, ...s.queue.map((q) => q.job)].filter((j) => j.threadId === id))
        cancelJob(s, j.id);
      s.threads.delete(id);
      emit({ type: "thread", action: "close", thread: { id } });
      return true;
    },
    // Marks who a speaker is ("client" | "team" | null to clear). Applies to the whole meeting, past and future lines.
    setRole(label, role) {
      const s = session ?? startSession();
      if (!/^(USER|OTHER|NEARBY)(-\d+)?$/.test(String(label))) return false;
      if (role === "client" || role === "team") s.roles.set(label, role);
      else s.roles.delete(label);
      s.roleDetector?.lock(label); // the USER decided: D1 never reads or changes this speaker again
      emit({ type: "speaker_role", label, role: s.roles.get(label) ?? null, auto: false });
      return true;
    },
    pause() {
      const s = session ?? startSession();
      s.paused = true;
      s.scout?.pause(true);
      s.partials = {};
      s.systemPartial = null;
      s.userSpeaking = false;
      trace({ type: "pause", paused: true });
      emit({ type: "pause", paused: true });
      sendPartial({ type: "partial", label: "", text: "" });
      emit({ type: "level", v: 0 });
      return true;
    },
    resume() {
      const s = session ?? startSession();
      s.paused = false;
      s.scout?.pause(false);
      trace({ type: "pause", paused: false });
      emit({ type: "pause", paused: false });
      return true;
    },
    setPaused(v) {
      return v ? this.pause() : this.resume();
    },
    isPaused() {
      return !!session?.paused;
    },
    // Meeting over: stop everything, then (once) a recap card in Main if the user wants one.
    endSession() {
      if (!session) return;
      const s = session;
      for (const j of [...s.jobs, ...s.side]) j.handle?.cancel();
      s.queue = [];
      if (s.help) {
        clearTimer(s.help.timer);
        clearTimer(s.help.endTimer);
        s.help = null;
      }
      clearTimer(s.guardTimer);
      session = null;
      s.scout?.stop();
      endedAt = now();
      clearTimer(partialTimer);
      partialTimer = null;
      partialPending = null;
      s.scheduler.stop();
      log({ type: "session_end", stats: stats(s) });
      emit({ type: "session", state: "end", stats: stats(s), summary: s.summary.text });
      s.ledger?.stop();
      const st = liveSettings();
      const recap = () => {
        const open = s.ledger?.open() ?? [];
        const notes = open.length ? `\n\nBefore you hang up, still open:\n${s.ledger.text()}` : "";
        if (s.runner && st.endRecap !== false && s.transcript.length >= 6)
          startRecap(s, (st.endPrompt?.trim() || DEFAULT_END) + notes);
      };
      // The recap waits briefly for a last read of the notes, never long: the window may close soon after.
      if (s.ledger?.items().length && ledgerLlm) {
        let done = false;
        const go = () => {
          if (done) return;
          done = true;
          clearTimer(wait);
          if (session == null) emit({ type: "ledger", items: s.ledger.items() }); // not into a newer meeting
          recap();
        };
        const wait = setTimer(go, LEDGER_FINISH_WAIT_MS);
        s.ledger.finish(s.transcript).then(go, go);
      } else recap();
    },
  };
  panel?.onAsk?.((q) => api.ask(q));
  return api;
}

module.exports = { createEngine };
