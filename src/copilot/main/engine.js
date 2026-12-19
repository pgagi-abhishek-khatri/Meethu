// The copilot engine. It listens to the live meeting transcript, decides WHEN to ask D1 (scheduler),
// keeps a rolling summary so D1 reads little, asks D1 what the moment needs and, when something is
// worth a card, runs the main model (answerRunner) and reports card events. Cards live in threads:
// "main" (D1's cards and the user's questions) and custom threads the user opens (typed questions only,
// run in parallel up to a cap). Electron-free: the sink (`panel`), settings and clock are injected, so it
// is tested and simulated headless. Without an API key it only keeps the transcript.
const fs = require("fs");
const path = require("path");
const {
  decide,
  checkProjectNeed,
  createLiquidClient,
  getDecisionEnv,
  DEFAULT_DECISION_CONFIG,
  DEFAULT_SETTINGS,
  buildLookCheck,
  interpretLookCheck,
  buildScreenJudge,
  interpretScreenJudge,
} = require("../core/decision");
const { createScreenScout } = require("./screenScout");
const { speakerLabel, clip, oneLine, buildDecisionState } = require("../core/decision/buildState");
const {
  isDuplicate,
  sameTopic,
  isContinuation,
} = require("../core/decision/duplicateGuard");
const { judgeSufficiency } = require("../core/answer/sufficiency");
const { contextualizeQuery } = require("../core/memory/conversationMemory");
const { needsMeetingMemory } = require("../core/memory/meetingIntelligence");
const { createScheduler, DEFAULT_TRIGGER_CONFIG } = require("../core/trigger/scheduler");
const { classifyIntent, ROUTES } = require("../core/trigger/whenToCallRouter");
const { isRecentChangeQuery } = require("../core/trigger/recentChange");
const { getCopilotAiConfig } = require("../config/aiDefaults");
const { createMainModel } = require("./mainCall");
const { createAnswerRunner } = require("./answerRunner");
const { validateUserInput } = require("../core/validation/inputValidation");
const { toUtterances, realQuestion, questionish } = require("../core/transcript/utterances");
const { isCandidate, mentionsName, questionLike } = require("../core/transcript/addressed");
const { createLiveLedger } = require("../core/memory/liveLedger");
const { buildGuardQuestions } = require("../core/decision/questions");
const { looksUnfinished, isHoldingReply, isCorrection } = require("../core/transcript/turnShape");
const { echoesCard, claimsToCheck } = require("../core/transcript/echo");
const { createModeDetector } = require("../core/meetingType/detector");
const { createRoleDetector } = require("../core/speakerRoles/detector");
const {
  createRollingSummary,
  createOpenRouterLlm,
  DEFAULT_SUMMARY_CONFIG,
  DEFAULT_SUMMARY_MODEL,
  extrasBlocks,
} = require("../core/summary/rollingSummary");
const { createQueryWriter, parseQueryLines } = require("../rag/queryWriter");
const { createInvestigator } = require("../rag/investigator");
const { RAG } = require("../rag/config");

const MAX_TRANSCRIPT = 300;
// Per-meeting memory caps: a 2-hour meeting must not grow the heap without bound.
const MAX_SPECS = 60; // job specs kept for "rerun with high effort"
const MAX_ASKED = 150; // lines already turned into cards or offered
const MAX_THREAD_ANSWERS = 24; // finished cards a thread remembers (the model sees only the last few)
const MAX_TIMINGS = 200;
const MAX_CARD_MEMORY = 6; // cards kept for the duplicate guard (the decider is shown only the last 2)
const MAX_SKIPPED = 12; // skipped moments kept for the user to tap
const SKIPPED_TTL_MS = 30 * 60 * 1000;
const MODEL_TRANSCRIPT = 120; // newest segments handed to the answer model (it reads a few hundred characters of them)
const PARTIAL_EMIT_MS = 300; // the window repaints at most this often while someone talks
const norm = (s) =>
  String(s)
    .toLowerCase()
    .replace(/[^a-z0-9 ]+/g, " ")
    .replace(/\s+/g, " ")
    .trim();
// Words that mean the call is about to end (closing card). Said early in a call they are greetings, so a
// card also needs enough talk behind it.
const CLOSING_CUE =
  /\b(let'?s (wrap|round) (this |it )?up|wrap(ping)? (this |it )?up|any (other|more|last|final) questions|anything else (from|for) (you|me|anyone)|that'?s (all|it) (from|for) (me|my side|today)|thanks?,? (so much )?(everyone|all|guys|for (your time|joining|coming|today))|(running|out of) (out of )?time|we can (end|stop|close|finish) (here|there|it)|talk (to you )?(soon|later|tomorrow|next)|have a (great|good|nice|lovely) (day|one|evening|weekend|rest)|see you (all )?(soon|next|tomorrow|later)|good ?bye)\b/i;
const CLOSING_MIN_SEGMENTS = 12;
const CLOSING_GAP_MS = 5 * 60 * 1000;
const CLOSING_BEFORE_END_MS = 3 * 60 * 1000;
const DEFAULT_CLOSING =
  "The meeting is ending. Give me 3 to 5 short lines I can say out loud to close it: thank them, one line on what we agreed, who does what next, and ask if anything is missing.";
const AUTO_SCORE = 0.69; // keep in step with RAG.autoScore
const THIN_CAVEAT = "State what is not in the files.";
const SKIP_REASON = /below_bar|cooldown|already_handled|user_speaking|not_answerable/;
// The decider could not judge it (failed call, below its gate, no card kind sure enough): a real question is still worth a tap.
const UNJUDGED = /decision_unavailable|below_gate|deliverable: none/;
const pctile = (xs, p) =>
  xs.length
    ? [...xs].sort((a, b) => a - b)[Math.min(xs.length - 1, Math.floor(xs.length * p))]
    : null;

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
  mainModel = null, // injected in tests; otherwise built from the settings / .env (COPILOT_MAIN=0 keeps the simulated jobs)
  getSettings = () => ({}), // live: { apiKey, mainModel, summaryModel, quiet, instructions, plan, startPrompt, endPrompt, endRecap, maxParallel }
  getReference = () => "", // text of the project files not indexed yet (small text files are inlined as before)
  onSignal = () => {}, // feedback for the behaviour guide: ("down" | "wanted", the moment's words)
  rag = null, // project search: { hasIndex(), catalog(), prefetch(query), retrieve({query, deep, why, expand}) }
  localCode = null, // offline vectorless local code repos: { hasRepos(), catalog(), search(query) }
  okf = null, // OKF knowledge router: { registry, router }
  screen = null, // the USER's screen: { enabled(), capture() -> { dataUrl, thumb, cursor }, config? } (main/screenScout.js decides when)
  memory = null, // past meetings: { recall({ query }) -> text }; added only to a question about earlier meetings (core/memory)
  decisionCfg = DEFAULT_DECISION_CONFIG,
  triggerCfg = DEFAULT_TRIGGER_CONFIG,
  summaryCfg = DEFAULT_SUMMARY_CONFIG,
} = {}) {
  // COPILOT_RAG_TRIGGER=twoCall: D1 judges the card, a second D1 call the files (core/decision/config.js).
  if (env.COPILOT_RAG_TRIGGER)
    decisionCfg = { ...decisionCfg, ragTrigger: env.COPILOT_RAG_TRIGGER };
  const logFile = logDir ? path.join(logDir, "copilot-decisions.jsonl") : null;
  // The clients depend on the settings (key, models), so they are built when a meeting starts:
  // a changed setting applies to the next meeting.
  let baseD1 = null;
  let summaryLlm = null;
  let ledgerLlm = null; // the live notes list (COPILOT_LEDGER_MODEL / ledgerModel; default: the summary model)
  let writer = null;
  let planner = null; // frames the question and picks the files / commits / doc queries (rag/investigator.js)
  let model = null;
  let active = false;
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
  const webOn = () => liveSettings().web === true; // web search in quick answers: off unless the user turned it on ("Go deeper" always searches)
  const MAIN = "main";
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
  // COPILOT_LOG=1 (or COPILOT_DEBUG=1): a full per-session trace (transcript, scheduler verdicts,
  // defers, every D1 request/answer/error, summaries) in <logDir>/sessions/, for reading after a meeting.
  const verbose = env.COPILOT_LOG === "1" || env.COPILOT_DEBUG === "1";
  let traceFile = null;
  let sessionNo = 0;
  const trace = (record) => {
    if (!verbose || !logDir) return;
    try {
      if (!traceFile) {
        const dir = path.join(logDir, "sessions");
        fs.mkdirSync(dir, { recursive: true });
        traceFile = path.join(
          dir,
          `session-${new Date(now()).toISOString().replace(/[:.]/g, "-")}.jsonl`
        );
      }
      fs.appendFileSync(
        traceFile,
        JSON.stringify({ at: new Date(now()).toISOString(), session: sessionNo, ...record }) + "\n"
      );
    } catch {}
  };
  let d1 = null;
  const wrapD1 = (base) =>
    verbose
      ? {
          async systemOne(req) {
            const t0 = now();
            try {
              const res = await base.systemOne(req);
              trace({
                type: "d1",
                model: getDecisionEnv(env).model,
                state: req.state,
                questions: Object.keys(req.questions ?? {}),
                answers: res.answers,
                inputTokens: res.inputTokens,
                ms: now() - t0,
              });
              return res;
            } catch (error) {
              trace({
                type: "d1_error",
                code: error.code,
                cause: error.cause_code,
                retried: error.retried,
                message: error.message,
                ms: now() - t0,
              });
              throw error;
            }
          },
        }
      : base;
  // Same trace for the query writer and the answer model: what each was given and what it returned.
  const wrapWriter = (base) =>
    verbose && base
      ? async (input) => {
          const t0 = now();
          try {
            const r = await base(input);
            trace({
              type: "query_writer",
              moment: input.moment,
              gist: input.gist,
              queries: r.queries,
              tokens: r.tokens,
              cost: r.cost,
              ms: now() - t0,
            });
            return r;
          } catch (error) {
            trace({
              type: "query_writer_error",
              code: error.code,
              message: error.message,
              ms: now() - t0,
            });
            throw error;
          }
        }
      : base;
  const wrapModel = (base) =>
    verbose && base
      ? async (opts) => {
          const t0 = now();
          try {
            const r = await base(opts);
            trace({
              type: "answer_call",
              tier: opts.tier,
              web: opts.web,
              model: opts.model ?? null,
              messages: opts.messages,
              text: r.text,
              usage: r.usage,
              firstTokenMs: r.firstTokenMs,
              totalMs: r.totalMs,
            });
            return r;
          } catch (error) {
            trace({
              type: "answer_error",
              code: error.code,
              cause: error.cause_code,
              message: error.message,
              ms: now() - t0,
            });
            throw error;
          }
        }
      : base;
  const log = (record) => {
    trace(record);
    if (!logFile) return;
    try {
      fs.mkdirSync(logDir, { recursive: true });
      fs.appendFileSync(
        logFile,
        JSON.stringify({ at: new Date(now()).toISOString(), ...record }) + "\n"
      );
    } catch {}
  };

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

  // "Auto" meeting type: the type in force follows the talk. Settings pick wins when it names a fixed type.
  const effectiveMode = (s, st) =>
    st.meetingMode === "auto" ? (s.modeDetector?.mode ?? "general") : (st.meetingMode ?? "");
  function detectMode(s) {
    const lines = s.transcript.filter((x) => !x.noise).map((x) => `${speakerLabel(x)}: ${x.text}`);
    s.modeDetector
      .detect({ lines, finals: lines.length, summary: s.summary.text })
      ?.then((r) => {
        if (!r) return;
        log({ type: "meeting_mode", mode: r.mode, changed: r.changed, confidence: r.confidence, why: r.why });
        if (r.changed) emit({ type: "meeting_mode", mode: r.mode, auto: true, why: r.why });
      });
  }

  // Who is on which side: the USER's own picks win; the rest are read from the talk now and then (see the detector).
  const sidesOf = (s) => ({ ...(s.roleDetector?.roles() ?? {}), ...Object.fromEntries(s.roles) });
  function detectRoles(s) {
    const lines = s.transcript.filter((x) => !x.noise).map((x) => ({ label: speakerLabel(x), text: x.text }));
    s.roleDetector
      .detect({ lines, known: Object.fromEntries(s.roles), summary: s.summary.text })
      ?.then((changes) => {
        if (!changes?.length || session !== s) return;
        for (const c of changes) {
          if (s.roles.has(c.label)) continue; // the USER picked while D1 was reading
          log({ type: "speaker_role", label: c.label, role: c.side, auto: true, confidence: c.confidence });
          emit({ type: "speaker_role", label: c.label, role: c.side, auto: true });
        }
      });
  }

  function build() {
    const st = liveSettings();
    const keyEnv = { ...env, ...(st.apiKey ? { OPENROUTER_API_KEY: st.apiKey } : {}) };
    const dec = getDecisionEnv(keyEnv);
    baseD1 =
      client ??
      (dec.apiKey ? createLiquidClient({ ...dec, timeoutMs: decisionCfg.timeoutMs }) : null);
    d1 = baseD1 ? wrapD1(baseD1) : null;
    summaryLlm =
      llm ??
      (dec.apiKey
        ? createOpenRouterLlm({
            apiKey: dec.apiKey,
            model: st.summaryModel || env.COPILOT_SUMMARY_MODEL || DEFAULT_SUMMARY_MODEL,
          })
        : null);
    const ledgerModel = st.ledgerModel || env.COPILOT_LEDGER_MODEL || "";
    ledgerLlm =
      llm ??
      (dec.apiKey && ledgerModel
        ? createOpenRouterLlm({ apiKey: dec.apiKey, model: ledgerModel })
        : summaryLlm);
    writer = wrapWriter(
      queryWriter ??
        (dec.apiKey && env.COPILOT_QUERY_WRITER !== "0"
          ? createQueryWriter({
              apiKey: dec.apiKey,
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
    deepModelId = ai.deepModel;
    helpModelId = ai.helpModel;
    planner =
      investigator ??
      (!mainModel && ai.apiKey && env.COPILOT_PLANNER !== "0" // an injected (test) model never brings a real planner
        ? createInvestigator({
            apiKey: ai.apiKey,
            model: st.planModel || env.COPILOT_PLAN_MODEL || ai.model,
          })
        : null);
    model = wrapModel(
      mainModel ??
        (env.COPILOT_MAIN !== "0" && ai.apiKey
          ? createMainModel({ apiKey: ai.apiKey, model: ai.model, now })
          : null)
    );
    runner = buildRunner();
    active = !!d1;
  }

  // Starts the real main-model call for a job and keeps the job bookkeeping straight.
  // Every card that searches the files also searches with a few queries a fast model writes from the moment
  // (the raw moment carries filler); retrieve() runs it beside the moment's own embedding.
  const writeQueries =
    (spec) =>
    (question, { signal } = {}) =>
      writer({
        moment: clip(spec.focus || question, 1500), // the whole moment: the model reads past the filler
        gist: spec.gist ?? "",
        catalog: (rag.writerCatalog?.() ?? rag.catalogLines?.() ?? []).join("\n"),
        signal, // retrieve() aborts it when the search no longer needs its queries
      });
  // Phase 1 of a lookup: one fast call frames the question the USER needs answered and says where its answer is
  // (rag/investigator.js). Null when there is no planner, it fails or it is slow: the card then searches as before.
  const PLAN_WAIT_MS = { fast: 4500, deep: 9000 };
  const STYLE_DELIVERABLE = { explain: "explanation", plan: "plan" };
  async function planLookup(s, job, spec, searchFocus) {
    if (!planner) return null;
    const t0 = now();
    const ctl = new AbortController();
    const timer = setTimeout(() => ctl.abort(), spec.deep ? PLAN_WAIT_MS.deep : PLAN_WAIT_MS.fast);
    try {
      const repos = hasLocalCode() ? ((await localCode.brief?.()) ?? []) : [];
      const lines = s.transcript
        .slice(-12)
        .map((seg) => `${speakerLabel(seg)}: ${clip(oneLine(seg.text), 300)}`)
        .join("\n");
      const plan = await planner.plan({
        typed: spec.proactive ? "" : clip(searchFocus, 1200),
        lines,
        summary: clip(s.summary.text ?? "", 1500),
        gist: spec.proactive ? clip(spec.gist ?? spec.focus ?? "", 300) : "",
        docs: hasIndex() ? (rag.writerCatalog?.() ?? rag.catalogLines?.() ?? []).join("\n") : "",
        repos,
        deep: !!spec.deep,
        known: localCode.known ?? null,
        signal: ctl.signal,
      });
      trace({
        type: "plan",
        id: job.id,
        ms: now() - t0,
        question: plan?.question,
        needs: plan?.needs,
        files: plan?.files,
        commits: plan?.commits,
        docQueries: plan?.docQueries,
        style: plan?.style,
        situation: plan?.situation,
        tokens: plan?.tokens,
      });
      return plan;
    } catch (error) {
      trace({
        type: "plan_error",
        id: job.id,
        ms: now() - t0,
        error: String(error?.message ?? error).slice(0, 200),
      });
      return null;
    } finally {
      clearTimeout(timer);
    }
  }
  // Without the query model, a high-effort rerun still asks the summary model for other wordings.
  async function expandQuery(question) {
    const r = await summaryLlm({
      messages: [
        {
          role: "system",
          content:
            "Write up to 3 short search queries (each at most 12 words) that would find, in the speaker's own documents, what is needed to answer the question. Use the key names, products, numbers and terms, and different wordings. One query per line, nothing else.",
        },
        { role: "user", content: question },
      ],
    });
    return parseQueryLines(r.text);
  }
  // "twoCall": the second D1 call and the query writer were started together when the card was decided.
  // Files needed -> search with the written queries; not needed -> the queries go to the model as they are.
  async function gatedContext(job, spec) {
    const [gate, written] = await Promise.all([
      spec.ragGate,
      spec.queriesP ? spec.queriesP.catch(() => null) : null,
    ]);
    const queries = written?.queries ?? [];
    trace({
      type: "rag_gate",
      id: job.id,
      need: gate.need,
      p: gate.p,
      ms: gate.ms,
      inputTokens: gate.inputTokens,
      error: gate.error,
      queries,
      writerMs: written?.ms ?? null,
      writerCost: written?.cost ?? 0,
    });
    if (!gate.need)
      return {
        passages: queries.length
          ? `Search queries a helper wrote for this moment (the project files were not searched):\n${queries.map((q) => `- ${q}`).join("\n")}`
          : "",
        files: [],
      };
    const r = await rag.retrieve({
      query: spec.focus,
      deep: false,
      why: "gate",
      minScore: 0,
      vectorless: Boolean(spec.vectorless),
      expand: written ? Object.assign(async () => ({ queries }), { free: true }) : null, // already paid for: not counted again
    });
    trace({
      type: "context",
      id: job.id,
      kept: r.used.length,
      skipped: r.skipped,
      ms: r.ms,
      queries: r.queries,
      expandMs: r.expandMs,
      embedMs: r.embedMs,
      cost: r.cost,
      used: r.used,
      passages: r.text,
    });
    return fromRag(r);
  }
  // Did the project search find enough to answer from (core/answer/sufficiency.js)? Only a search D1 asked for
  const refsFromUsed = (used = []) => {
    const seen = new Set();
    const out = [];
    for (const u of used) {
      if (!u?.file) continue;
      const key = `${u.fileId ?? u.file}:${u.page ?? u.where ?? ""}`;
      if (seen.has(key)) continue;
      seen.add(key);
      out.push({
        name: u.file,
        ...(u.fileId != null ? { fileId: u.fileId } : {}),
        ...(u.page != null ? { page: u.page } : {}),
        ...(u.where ? { where: u.where } : {}),
        ...(u.snippet ? { snippet: u.snippet } : {}),
      });
    }
    return out;
  };
  const fromRag = (r) => ({
    passages: r.text,
    files: [...new Set(r.used.map((u) => u.file))],
    fileRefs: refsFromUsed(r.used),
  });
  // (spec.project; typed questions and reruns set it too) can be "none": an unasked look (projectAuto) returns
  // passages only when something matches closely, so finding nothing there is normal. Passages the temporal
  // router or the authoritative lookup resolved are "enough". Never throws.
  function sufficiencyOf(job, spec, r, resolvedByTemporal) {
    try {
      if (resolvedByTemporal || r?.authoritative) return "enough";
      const { minScore, minHits, thinChars } =
        decisionCfg.sufficiency ?? DEFAULT_DECISION_CONFIG.sufficiency;
      const used = Array.isArray(r?.used) ? r.used : [];
      // retrieve() reports a passage's cosine as `score` and its keyword rank as `kw`: an exact-term match it
      // kept counts as close even when its meaning scores lower (RAG.strongKeyword).
      const hits = used.map((u) => ({
        score:
          u.temporal || u.authoritative
            ? 1
            : u.kw != null && u.kw < RAG.strongKeyword
              ? Math.max(Number(u.score) || 0, minScore)
              : Number(u.score),
      }));
      const text = r?.text ?? "";
      let verdict = spec.project
        ? judgeSufficiency({ project: true, passages: text, hits, minScore, minHits, thinChars })
        : text // an unasked look: only a short passage it did find can be thin
          ? judgeSufficiency({
              project: true,
              passages: text,
              hits,
              minScore: 0,
              minHits: 1,
              thinChars,
            })
          : "enough";
      // "none" means nothing was sent: a passage the search kept (cosine >= RAG.floor) below the bar is thin.
      if (verdict === "none" && text.trim()) verdict = "thin";
      try {
        rag.log?.({
          event: "sufficiency",
          id: job.id,
          why: spec.project ? "project" : "auto",
          verdict,
          hits: used.length,
          best: used.reduce((m, u) => Math.max(m, Number(u.score) || 0), 0),
          chars: text.length,
        });
      } catch {
        // a failing log never changes the card
      }
      return verdict;
    } catch {
      return "enough";
    }
  }
  // "none" on a factual card D1 or the USER asked from the files: ask the USER's missing-information questions
  // instead of inventing an answer. Never with web on (the search may find it) or on a high-effort rerun.
  // "thin": keep the card, but have it say what the files do not cover.
  const FACTUAL = new Set(["quick_answer", "explanation"]);
  function withSufficiency(result, spec, verdict) {
    // Help is mostly about the call itself: a "not in the files" line on every Help card is noise (r5 eval).
    if (verdict === "none" && spec.project && spec.deliverable !== "help") return { ...result, caveat: THIN_CAVEAT };
    if (verdict === "thin" && result.passages && FACTUAL.has(spec.deliverable))
      return { ...result, caveat: THIN_CAVEAT };
    return result;
  }
  const threadOf = (s, id) => s.threads.get(id) ?? s.threads.get(MAIN);
  // "on my screen", "this slide", "what do you see" ... a typed question that is about the screen.
  const SCREEN_CUE =
    /\b(screen|screen\s?shots?|slide|figma|design|mockup|page|tab|window|dashboard|chart|graph|ui|ux|button|menu|cursor|see|seeing|showing|shown|look(?:ing)? at|this one|over here)\b/i;
  // A screenshot for the answer model, with what it needs to read it right: its age, whether the screen is still or
  // moving, where the pointer is, and whether a newer picture is already on its way.
  const secs = (ms) => `${Math.max(0, Math.round(ms / 1000))}s`;
  function screenNote(s, frame, asked = false) {
    // Asked about the screen but none could be taken (not a private one): say why, not "I can never see screens".
    const problem = !frame?.dataUrl && asked ? screen?.problem?.() : null;
    if (problem)
      return {
        text: `The user asked about their screen, but no screenshot is available right now: ${problem}. Say that plainly${/allowed/.test(problem) ? " and tell them to allow screen sharing in Copilot settings" : ""}; do not say you can never see screens.`,
        image: null,
      };
    if (!frame?.dataUrl || !s.scout) return { text: "", image: null };
    const snap = s.scout.snapshot();
    const t = now();
    const parts = [`Screenshot taken ${secs(t - frame.seenAt)} ago`];
    if (snap.mode === "burst") parts.push("the screen is changing quickly, so it may already look different");
    else if (t - frame.at > 10000) parts.push(`the screen has looked the same for ${secs(t - frame.at)}`);
    let text = `${parts.join("; ")}.`;
    if (frame.cursor)
      text += ` Mouse pointer about ${Math.round(frame.cursor.fx * 100)}% from the left and ${Math.round(frame.cursor.fy * 100)}% from the top.`;
    if (snap.seq > frame.seq) text += " The screen has changed since; a newer screenshot is still being checked.";
    return { text, image: frame.dataUrl };
  }
  // The scout's D1 calls read the last few lines and what the scout last saw.
  function scoutInput(s) {
    const tail = s.transcript.slice(-8);
    return {
      meeting: { title: s.title },
      summary: s.summary.text,
      transcript: tail,
      newFromId: tail.at(-3)?.id ?? tail[0]?.id,
    };
  }
  function scoutLine(s) {
    const snap = s.scout?.snapshot();
    if (!snap || snap.lastLookAgoMs == null) return "not looked at yet";
    return `${snap.mode === "idle" ? "not watching" : "watching"}; last look ${secs(snap.lastLookAgoMs)} ago`;
  }
  function createScout(s) {
    return createScreenScout({
      capture: () => screen.capture(),
      askLook: async () => {
        const call = await s.d1.systemOne(buildLookCheck(scoutInput(s), decisionCfg, scoutLine(s)));
        s.d1Calls++;
        s.tokens += call.inputTokens ?? 0;
        return interpretLookCheck(call.answers);
      },
      judge: async (frame) => {
        const call = await s.d1.systemOne(
          buildScreenJudge(scoutInput(s), frame.dataUrl, decisionCfg, scoutLine(s))
        );
        s.d1Calls++;
        s.tokens += call.inputTokens ?? 0;
        return interpretScreenJudge(call.answers);
      },
      now,
      setTimer,
      clearTimer,
      onEvent: (e) => session === s && emit(e),
      onHelp: (frame) => offerScreenHelp(s, frame),
      log: (r) => session === s && trace(r),
      config: screen.config ?? {},
    });
  }
  // Nobody is talking and the screen shows something the USER clearly needs help with (an error, a stuck form):
  // one card, rarely. While people talk, cards come from the talk and see the screen there.
  const HELP_QUIET_MS = 8000;
  const HELP_GAP_MS = 60000;
  function offerScreenHelp(s, frame) {
    const t = now();
    if (session !== s || s.paused || !s.model || !active) return;
    if (t - (s.lastFinalAt ?? -Infinity) < HELP_QUIET_MS) return;
    if (t - (s.lastRunAt ?? -Infinity) < 30000 || t - (s.lastHelpAt ?? -Infinity) < HELP_GAP_MS) return;
    s.lastHelpAt = t;
    s.lastRunAt = t;
    const job = { id: nextJobId(), topic: "On your screen", status: "running", threadId: MAIN, real: true };
    s.jobs.push(job);
    s.cards = [
      ...s.cards,
      { kind: "explanation", gist: "Help with what is on the screen", shownAt: t, reaction: "none", jobId: job.id, proactive: true, source: "mic" },
    ].slice(-MAX_CARD_MEMORY);
    trace({ type: "screen_help", id: job.id, seq: frame.seq });
    startAnswer(s, job, {
      deliverable: "explanation",
      tier: "fast",
      web: false,
      proactive: true,
      gist: "On your screen",
      focus:
        "Nobody is speaking. The USER's screen (attached) shows something they likely need help with. Say what it is and what to do next: where to look or click, what to check, fix or search for.",
      contextSeconds: 60,
      screenFrame: frame,
    });
  }

  function startAnswer(s, job, spec) {
    const st = liveSettings();
    const thread = threadOf(s, job.threadId);
    jobThread.set(job.id, thread.id);
    job.queued = false;
    s.specs.set(job.id, { spec, threadId: thread.id, topic: job.topic });
    if (s.specs.size > MAX_SPECS) s.specs.delete(s.specs.keys().next().value);
    // A typed follow-up ("how does it handle caching?") is searched with the previous question added, so the searches
    // see what "it" is. The model still gets the question as typed.
    const searchFocus = spec.proactive
      ? spec.focus
      : contextualizeQuery({
          query: spec.focus,
          threadTurns: thread.answers.filter((a) => a.id !== spec.of),
        }).query;
    const preOkfClass =
      !spec.ragGate && okf?.registry?.hasBundle?.() && okf?.router?.classifyQuery
        ? okf.router.classifyQuery({
            query: searchFocus,
            spec: { ...spec, localCodeMode: hasLocalCode() },
            registry: okf.registry,
          })
        : null;
    const okfNeedsPrepare = preOkfClass
      ? preOkfClass.route === "okf" || preOkfClass.route === "mixed"
      : Boolean(okf?.registry?.hasBundle?.());
    const codeIntent = hasLocalCode()
      ? classifyIntent(searchFocus, { localCodeMode: true, hasIndex: hasIndex() })
      : null;
    // A chosen scope (the composer's selector) overrides the router: only that place is looked in.
    const scope = spec.scope ?? "auto";
    const searchDocs = scope === "auto" || scope === "docs";
    // A proactive moment's focus is often a fragment ("...changes I expected from the email"); the last few
    // lines carry what it is about ("the recent changes we made in the project").
    const recentTalk = s.transcript
      .slice(-6)
      .map((seg) => seg.text)
      .join(" ");
    const askedRecentChanges =
      isRecentChangeQuery(searchFocus) || (spec.proactive && isRecentChangeQuery(recentTalk));
    // With a repo connected, the code is read (not just its summary) for every typed question, every moment D1 says
    // needs the project, and every "what changed" moment, so the answer can check the docs against the code.
    const localCodeNeedsPrepare =
      hasLocalCode() &&
      (scope === "code" ||
        (scope === "auto" &&
          (askedRecentChanges ||
            (!spec.proactive && !["summary", "recap"].includes(spec.deliverable)) || // the recap has nothing to look up
            spec.project ||
            codeIntent?.route === ROUTES.LOCAL_CODE_VECTORLESS ||
            codeIntent?.route === ROUTES.OKF_CANONICAL)));

    const memoryWanted = Boolean(
      memory &&
      (scope === "meetings" ||
        (scope === "auto" &&
          ((!spec.proactive && needsMeetingMemory(searchFocus)) || spec.pastMeetings)))
    );
    // A failing lookup is traced and the card goes ahead without it.
    const recallMemory = async (j, query) => {
      try {
        return (await memory.recall({ query })) || "";
      } catch (error) {
        trace({
          type: "memory_error",
          id: j.id,
          error: String(error?.message ?? error).slice(0, 200),
        });
        return "";
      }
    };

    // Screen: the newest relevant screenshot rides along while it is recent (the scout keeps it current, in parallel).
    // A moment about the screen (D1's needs_screenshot, or a typed question pointing at it) asks for a fresh one,
    // waited for a few seconds at most. Sync when nothing is awaited, so a plain card calls the model at once.
    let getScreen;
    if (s.scout) {
      // A tapped card's focus can be a bare "Can you do that?": the screen word was a line or two earlier.
      const recent = s.transcript.slice(-4).map((x) => x.text).join(" ");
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
            .then((f) => screenNote(s, f, true), () => screenNote(s, null, true));
      } else {
        const f = s.scout.current();
        getScreen = () => screenNote(s, f);
      }
    }
    const handle = s.runner.run({
      id: job.id,
      ...spec,
      getScreen,
      attachmentName: spec.attachmentName || job.attachmentName,
      context: {
        meeting: { title: s.title },
        summary: s.summary.text,
        transcript: s.transcript.slice(-MODEL_TRANSCRIPT),
        ledger: spec.deliverable === "help" ? (s.ledger?.text?.() ?? "") : "",
        contextSeconds: spec.contextSeconds,
        thread: thread.answers.filter((a) => a.id !== spec.of).slice(-3),
        instructions: st.instructions ?? "",
        plan: st.plan ?? "",
        reference: getReference() ?? "",
        behavior: st.behavior ?? "",
        meetingMode: effectiveMode(s, st),
        speakerRoles: sidesOf(s),
        catalog: hasIndex() ? rag.catalog() : "",
        repoCard: hasLocalCode() ? localCode.catalogPrefix?.() || localCode.catalog?.() || "" : "",
        catalogVolatile: hasLocalCode() ? localCode.catalogVolatile?.() || "" : "",
      },
      // The moment needs project or canonical documents: find and route the matching passages before the model is called.
      // Runs inside the card's own time; the question's embedding was usually warmed while the decider ran.
      prepare:
        spec.ragGate ||
        (searchDocs && (spec.project || spec.projectAuto) && hasIndex()) ||
        (scope === "auto" && okfNeedsPrepare) ||
        localCodeNeedsPrepare ||
        memoryWanted
          ? async () => {
              // Past meetings are looked up beside the search, and only when the question is about them.
              let memoryP = memoryWanted ? recallMemory(job, searchFocus) : null;
              const cragLanes = { memory: false };
              // Where the answer came from, filled in as each lane is tried: the card shows it in its evidence drawer.
              const g = {
                route: spec.project || spec.projectAuto ? "rag" : "none",
                lanes: { docs: false, meetings: false, code: false, okf: false },
                files: [],
                sufficiency: "enough",
                crag: { retried: false, adopted: false },
              };
              const searched = await (async () => {
                // Fast-path: if the query unambiguously targets a canonical OKF document (OKF-XXXX / canonical title)
                // and does not require meeting/project RAG, skip Gemma query expansion and vector search completely.
                if (
                  scope === "auto" &&
                  preOkfClass &&
                  preOkfClass.route === "okf" &&
                  Array.isArray(preOkfClass.matched_doc_ids) &&
                  preOkfClass.matched_doc_ids.length > 0
                ) {
                  const routed = await okf.router.routeContext({
                    query: searchFocus,
                    spec,
                    registry: okf.registry,
                    ragResult: null,
                    budget: spec.deep ? 7000 : 2800,
                  });
                  if (routed.passages) {
                    trace({
                      type: "okf_route",
                      id: job.id,
                      route: routed.route,
                      confidence: routed.classification.confidence,
                      reason: routed.classification.reason,
                      matchedDocIds: routed.classification.matched_doc_ids,
                      matchedSignals: routed.classification.matched_signals,
                      fallback: routed.fallback,
                      latencyMs: routed.latencyMs,
                      classifierVersion: routed.classification.classifier_version,
                      provenance: routed.provenance || null,
                    });
                    return { passages: routed.passages, files: routed.files };
                  }
                }

                // Phase 1: frame the question and plan where to look (one fast call), when anything needs looking
                // up beyond an unasked glance at the documents.
                const wantsPlan =
                  !spec.ragGate &&
                  (localCodeNeedsPrepare ||
                    (searchDocs && hasIndex() && (spec.project || !spec.proactive || spec.deep)));
                const plan = wantsPlan ? await planLookup(s, job, spec, searchFocus) : null;
                const lookupQuery = plan?.question || searchFocus;
                if (plan) {
                  g.question = plan.question;
                  g.situation = plan.situation;
                  g.style = plan.style;
                }

                // Phase 2, code: what the plan chose (files by content, commits by subject), read in full or by
                // outline ranges. Runs beside the document search. Without a usable plan: the keyword search, as before.
                const codeWanted =
                  hasLocalCode() &&
                  (plan
                    ? plan.needs.code || plan.needs.changes || askedRecentChanges
                    : localCodeNeedsPrepare && codeIntent?.route !== ROUTES.DIRECT_ANSWER);
                const codeP = codeWanted
                  ? (async () => {
                      const changes = plan
                        ? plan.needs.changes || askedRecentChanges
                        : askedRecentChanges;
                      let res = null;
                      if (plan && (plan.files.length || plan.commits.length)) {
                        res = await localCode.readPlanned(plan, {
                          // a plan or an explanation reads more of the code it builds on
                          deep: !!spec.deep || plan.style !== "fact",
                          pickRanges: (outlines) =>
                            planner.ranges({ question: plan.question, outlines }),
                        });
                      }
                      // Nothing chosen (or nothing readable): fall back to the keyword search, with the recent commits
                      // when the question is about changes.
                      if (!res?.passages) {
                        res = await localCode.search(lookupQuery, {
                          deep: !!spec.deep,
                          recent: changes,
                        });
                      } else if (changes && !res.commits) {
                        const recent = await localCode.search(lookupQuery, {
                          deep: false,
                          recent: true,
                        });
                        if (recent?.commits)
                          res = {
                            ...res,
                            passages: `${res.passages}\n\n${recent.passages}`,
                            commits: true,
                          };
                      }
                      return res;
                    })().catch((error) => {
                      trace({
                        type: "code_error",
                        id: job.id,
                        error: String(error?.message ?? error).slice(0, 200),
                      });
                      return null;
                    })
                  : null;
                let localCodeResult = null;
                const settleCode = async () => {
                  if (!codeP) return;
                  localCodeResult = await codeP;
                  g.lanes.code = Boolean(localCodeResult?.passages);
                  g.code = {
                    read: localCodeResult?.read ?? [],
                    commits: !!localCodeResult?.commits,
                  };
                };

                let ragResult = null;
                let resolvedByTemporal = false;
                let sufficiency = "enough";
                if (spec.ragGate) {
                  ragResult = await gatedContext(job, spec);
                } else if (
                  searchDocs &&
                  hasIndex() &&
                  (spec.project || spec.projectAuto || plan?.needs.docs)
                ) {
                  let r = await rag.retrieve({
                    query: lookupQuery,
                    deep: !!spec.deep,
                    why: spec.project
                      ? spec.proactive
                        ? "decider"
                        : spec.deep
                          ? "rerun"
                          : "asked"
                      : "auto",
                    minScore: spec.project ? 0 : AUTO_SCORE,
                    // The query writer is a whole model call: only for a moment that needs the files (D1 said so),
                    // a typed question or a high-effort rerun. An unasked look searches with the moment's own words,
                    // whose vector the prefetch warmed while D1 decided.
                    // The plan already wrote the document queries: no second model call.
                    expand: plan?.docQueries?.length
                      ? async () => plan.docQueries
                      : writer && (spec.project || !spec.proactive || spec.deep)
                        ? writeQueries(spec)
                        : spec.deep && summaryLlm
                          ? expandQuery
                          : null,
                  });
                  resolvedByTemporal = Boolean(r.temporalRouting?.passages);
                  sufficiency = sufficiencyOf(job, spec, r, resolvedByTemporal);
                  trace({
                    type: "context",
                    id: job.id,
                    kept: r.used.length,
                    skipped: r.skipped,
                    ms: r.ms,
                    queries: r.queries,
                    expandMs: r.expandMs,
                    embedMs: r.embedMs,
                    cost: r.cost,
                    used: r.used, // file, page/heading, cosine, keyword rank
                    passages: r.text,
                    sufficiency,
                  });
                  ragResult = {
                    text: r.text,
                    used: r.used,
                    files: [...new Set(r.used.map((u) => u.file))],
                    fileRefs: refsFromUsed(r.used),
                  };

                  // Corrective retrieval, once, for a question the USER typed: the first search found nothing or too
                  // little, so search again wider (high-effort limits) with other wordings. The second result is used
                  // only when it is no worse. A card nobody asked for keeps its single search.
                  if (
                    !spec.proactive &&
                    !spec.deep &&
                    (sufficiency === "none" || sufficiency === "thin")
                  ) {
                    const before = sufficiency;
                    trace({
                      type: "crag_retry",
                      id: job.id,
                      before,
                      query: lookupQuery,
                      kept: r.used.length,
                    });
                    let second = null;
                    try {
                      second = await rag.retrieve({
                        query: lookupQuery,
                        deep: true,
                        why: "crag",
                        minScore: 0,
                        expand: summaryLlm ? expandQuery : writer ? writeQueries(spec) : null,
                      });
                    } catch (error) {
                      trace({
                        type: "crag_error",
                        id: job.id,
                        error: String(error?.message ?? error).slice(0, 200),
                      });
                    }
                    let adopted = false;
                    const rank = { none: 0, thin: 1, enough: 2 };
                    if (
                      second &&
                      (second.used.length > r.used.length ||
                        (second.text ?? "").length > (r.text ?? "").length)
                    ) {
                      const secondTemporal = Boolean(second.temporalRouting?.passages);
                      const verdict = sufficiencyOf(job, spec, second, secondTemporal);
                      if (rank[verdict] >= rank[sufficiency]) {
                        r = second;
                        resolvedByTemporal = secondTemporal;
                        sufficiency = verdict;
                        ragResult = {
                          text: r.text,
                          used: r.used,
                          files: [...new Set(r.used.map((u) => u.file))],
                          fileRefs: refsFromUsed(r.used),
                        };
                        adopted = true;
                      }
                    }
                    // Still not enough: look in the other places this meeting has (the connected repo, past meetings).
                    if (sufficiency !== "enough") {
                      await settleCode();
                      if (hasLocalCode() && !localCodeResult) {
                        try {
                          localCodeResult = await localCode.search(lookupQuery, {
                            deep: false,
                            recent: askedRecentChanges,
                          });
                        } catch (error) {
                          trace({
                            type: "crag_error",
                            id: job.id,
                            lane: "code",
                            error: String(error?.message ?? error).slice(0, 200),
                          });
                        }
                      }
                      if (memory) cragLanes.memory = true;
                    }
                    trace({
                      type: "crag_result",
                      id: job.id,
                      before,
                      after: sufficiency,
                      adopted,
                      kept: r.used.length,
                    });
                    g.crag = { retried: true, adopted };
                    g.lanes.code = Boolean(localCodeResult?.passages);
                    g.code = {
                      read: localCodeResult?.read ?? [],
                      commits: !!localCodeResult?.commits,
                    };
                  }
                  g.lanes.docs = Boolean(ragResult?.text);
                  g.sufficiency = sufficiency;
                }

                await settleCode();

                // If temporalRouter already resolved authoritative project chunks from SQLite, return directly
                // so okf.router does not truncate them against a short YAML metadata summary.
                if (resolvedByTemporal && ragResult?.text) {
                  return {
                    passages: [localCodeResult?.passages, ragResult.text]
                      .filter(Boolean)
                      .join("\n\n"),
                    files: [
                      ...new Set([...(localCodeResult?.files || []), ...(ragResult.files || [])]),
                    ],
                    fileRefs: ragResult.fileRefs || [],
                  };
                }

                if (localCodeResult?.passages && !ragResult?.text && (!okf || !okf.router)) {
                  return {
                    passages: localCodeResult.passages,
                    files: localCodeResult.files || [],
                    fileRefs: [],
                  };
                }

                if (scope === "auto" && okf && okf.router && okf.registry) {
                  const routed = await okf.router.routeContext({
                    query: searchFocus,
                    spec: { ...spec, localCodeMode: hasLocalCode() },
                    registry: okf.registry,
                    ragResult,
                    budget: spec.deep ? 7000 : 2800,
                  });
                  trace({
                    type: "okf_route",
                    id: job.id,
                    route: routed.route,
                    confidence: routed.classification.confidence,
                    reason: routed.classification.reason,
                    matchedDocIds: routed.classification.matched_doc_ids,
                    matchedSignals: routed.classification.matched_signals,
                    fallback: routed.fallback,
                    latencyMs: routed.latencyMs,
                    classifierVersion: routed.classification.classifier_version,
                    provenance: routed.provenance || null,
                  });
                  // a canonical OKF document answered it: the files' own search result no longer decides
                  if (routed.okfDocId || localCodeResult?.passages) sufficiency = "enough";
                  g.route = routed.route;
                  g.lanes.okf = Boolean(routed.okfDocId);
                  g.sufficiency = sufficiency;
                  const mergedPassages = [localCodeResult?.passages, routed.passages]
                    .filter(Boolean)
                    .join("\n\n");
                  const mergedFiles = [
                    ...new Set([...(localCodeResult?.files || []), ...(routed.files || [])]),
                  ];
                  const routedRefs = ragResult?.fileRefs?.length
                    ? ragResult.fileRefs
                    : mergedFiles.map((name) => ({ name }));
                  return withSufficiency(
                    { passages: mergedPassages, files: mergedFiles, fileRefs: routedRefs },
                    spec,
                    sufficiency
                  );
                }

                if (localCodeResult?.passages) sufficiency = "enough";
                const fallbackPassages = [
                  localCodeResult?.passages,
                  ragResult ? ragResult.text || ragResult.passages || "" : "",
                ]
                  .filter(Boolean)
                  .join("\n\n");
                const fallbackFiles = [
                  ...new Set([...(localCodeResult?.files || []), ...(ragResult?.files || [])]),
                ];
                return withSufficiency(
                  {
                    passages: fallbackPassages,
                    files: fallbackFiles,
                    fileRefs: ragResult?.fileRefs || [],
                  },
                  spec,
                  sufficiency
                );
              })();
              if (!memoryP && cragLanes.memory) memoryP = recallMemory(job, searchFocus);
              const meetingMemory = memoryP ? await memoryP : "";
              g.lanes.meetings = Boolean(meetingMemory);
              g.files = [...(searched?.files ?? [])];
              // Nothing was searched or recalled: there is no evidence to show.
              const grounded =
                g.lanes.docs ||
                g.lanes.meetings ||
                g.lanes.code ||
                g.lanes.okf ||
                g.files.length > 0;
              return {
                ...(searched ?? {}),
                // The answer model answers the framed question, not the raw (often cut-off) transcript lines.
                ...(g.question && searched?.passages
                  ? {
                      passages: `${g.situation ? `[SITUATION: ${g.situation}]\n` : ""}[QUESTION TO ANSWER: ${g.question}]\n\n${searched.passages}`,
                    }
                  : {}),
                // The answer's shape follows the question: steps for "how do we build it", reasoning for "is it
                // possible / how does it work". Gap questions (the files had nothing) stay as they are.
                ...(["quick_answer", "explanation"].includes(spec.deliverable) &&
                STYLE_DELIVERABLE[g.style]
                  ? { deliverable: STYLE_DELIVERABLE[g.style] }
                  : {}),
                ...(meetingMemory ? { meetingMemory } : {}),
                ...(grounded ? { grounding: g } : {}),
              };
            }
          : null,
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
    if (status !== 0 && !PROBLEM_OF[status]) return; // other failures are transient: leave things as they are
    s.problems[source] = status === 0 ? null : PROBLEM_OF[status];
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
  // Keeps a Set from growing for the whole meeting: oldest entries go first.
  const capSet = (set, max) => {
    while (set.size > max) set.delete(set.values().next().value);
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


  // ---- Help: the user pressed the button (orb click or hotkey). A good model, the newest question put to their
  // side, and for HELP_FOLLOW_MS the card follows the conversation (updating in place, at most HELP_MAX_UPDATES times).
  // "Cover me" (HELP_COVER_MS) makes a new card for each question put to the user instead.
  const HELP_FOLLOW_MS = 60000;
  const HELP_COVER_MS = 240000;
  const HELP_LOOKBACK_MS = 90000;
  const HELP_MAX_UPDATES = 3;
  const HELP_DEBOUNCE_MS = 2500;
  const LEDGER_FINISH_WAIT_MS = 2500;
  const HELP_UPGRADE_MS = 3000; // a second press this soon turns the same card into "cover me"
  const HELP_COVER_GAP_MS = 20000;
  // ondemand: only Help | guard: Help + rare interrupts | live: a card for most topics. An engine started without
  // the setting (tests, replays) keeps the old behaviour.
  const modeOf = () => {
    const m = liveSettings().mode;
    return m === "ondemand" || m === "guard" ? m : "live";
  };
  const osFirstName = (() => {
    try {
      return require("os").userInfo().username.split(/[._-]/)[0];
    } catch {
      return "";
    }
  })();
  const userNames = () => liveSettings().userNames || osFirstName;
  const lineOf = (g) => `${speakerLabel(g)}: ${g.text}`;

  // What the card is about: the newest question or request from another speaker within 90 s, else the last few lines.
  // The USER's own words since then ride along, so the card agrees with what they already said.
  function pickHelpFocus(s, override = "") {
    if (override) return { focus: String(override).slice(0, 700), asked: true };
    const t = now();
    const recent = s.transcript.filter((g) => g.final !== false && !g.noise);
    const others = recent.filter((g) => g.source !== "mic" && t - g.at <= HELP_LOOKBACK_MS);
    const asked = [...others].reverse().find((g) => isCandidate(g.text, userNames()));
    if (asked) {
      const said = recent
        .filter((g) => g.id > asked.id && g.source === "mic")
        .slice(-3)
        .map((g) => g.text);
      return {
        focus:
          `${speakerLabel(asked)} said: "${asked.text}"` +
          (said.length ? ` (The USER already said: "${said.join(" ")}")` : ""),
        asked: true,
      };
    }
    const last = recent.slice(-6);
    return {
      focus: last.length
        ? `Nobody asked a clear question. Latest lines: ${last.map(lineOf).join(" | ")}`
        : "The meeting has just started: give a short opening line.",
      asked: false,
    };
  }

  function endHelp(s, reason = "ended") {
    const h = s.help;
    if (!h) return;
    clearTimer(h.timer);
    clearTimer(h.endTimer);
    s.help = null;
    trace({ type: "help_end", reason });
    emit({ type: "help", state: "off" });
  }

  // Starts (or, with `replaces`, updates in place) a Help card.
  function launchHelp(s, { replaces = null, override = "", label = "Help" } = {}) {
    const { focus } = pickHelpFocus(s, override);
    if (replaces) {
      const old = s.jobs.find((j) => j.id === replaces);
      old?.handle?.cancel({ replacedBy: true });
      s.jobs = s.jobs.filter((j) => j.id !== replaces);
      s.cards = s.cards.filter((c) => c.jobId !== replaces);
    }
    const job = { id: nextJobId(), topic: clip(focus, 70), status: "running", real: true, threadId: MAIN };
    s.asked.add(norm(focus));
    capSet(s.asked, MAX_ASKED);
    s.lastRunAt = now();
    s.jobs.push(job);
    s.cards = [
      ...s.cards,
      { kind: "quick_answer", gist: clip(focus, 90), shownAt: now(), reaction: "none", jobId: job.id, weak: false },
    ].slice(-MAX_CARD_MEMORY);
    trace({ type: "help_start", id: job.id, focus, replaces: replaces ?? undefined, cover: !!s.help?.cover });
    if (s.help) {
      s.help.jobId = job.id;
      s.help.lastSeg = s.nextId;
      s.help.newLines = 0;
    }
    // Not queued behind other cards: the user is waiting.
    startAnswer(s, job, {
      deliverable: "help",
      tier: "help",
      web: false,
      project: true,
      proactive: false,
      auto: false,
      focus,
      label,
      model: helpModelId || undefined,
      contextSeconds: 180,
      ...(replaces ? { replaces } : {}),
    });
    return job.id;
  }

  // A line arrived while Help follows the conversation.
  function helpFollow(s, seg) {
    const h = s.help;
    if (!h) return;
    if (now() >= h.until) return endHelp(s, "window_over");
    if (seg.source === "mic") return; // the USER is talking: nothing to update
    h.newLines++;
    if (h.cover) {
      if (!isCandidate(seg.text, userNames()) || now() - h.coverAt < HELP_COVER_GAP_MS) return;
    } else if (!(realQuestion(seg.text) || h.newLines >= 3) || h.updates >= HELP_MAX_UPDATES) return;
    clearTimer(h.timer);
    h.timer = setTimer(() => fireHelp(s), HELP_DEBOUNCE_MS);
  }
  function fireHelp(s) {
    const h = s.help;
    if (!h || session !== s || now() >= h.until) return;
    // the USER started answering meanwhile (a mic line of more than 6 words, or mid-speech): leave the card alone
    const answered = s.transcript.some(
      (g) => g.id > h.lastSeg && g.source === "mic" && g.text.split(/\s+/).length > 6
    );
    if (answered || s.userSpeaking) {
      trace({ type: "help_update_skipped", why: "user_talking" });
      return;
    }
    if (h.cover) {
      h.coverAt = now();
      launchHelp(s);
    } else {
      if (h.override) return; // the user asked about one thing: keep that card
      h.updates++;
      launchHelp(s, { replaces: h.jobId });
    }
  }


  // ---- Guard mode: the only unprompted card is an interrupt, when someone puts a question to the USER and nobody has
  // started answering it, or a high-severity conflict shows up on the notes list. Both inside a budget.
  const guardCfg = () => ({ ...DEFAULT_DECISION_CONFIG.guard, ...(decisionCfg.guard ?? {}) });
  function interruptAllowed(s) {
    const g = guardCfg();
    const t = now();
    s.interrupts = (s.interrupts ?? []).filter((x) => t - x < 3600000);
    const last = s.interrupts.at(-1);
    return (
      (last == null || t - last >= g.interruptGapMs) && s.interrupts.length < g.maxInterruptsPerHour
    );
  }
  function interrupt(s, { focus, label = "Asked of you", kind = "help", ref = null }) {
    s.interrupts = [...(s.interrupts ?? []), now()];
    const id = launchHelp(s, { override: focus, label });
    trace({ type: "interrupt", kind, id, ref, focus: clip(focus, 160) });
    emit({ type: "interrupt", id, kind, ref });
    return id;
  }
  async function runGuard(s, ctx) {
    const fresh = s.transcript.filter((seg) => seg.id > s.lastDecidedId);
    if (!fresh.length) return null;
    s.lastDecidedId = s.transcript[s.transcript.length - 1].id;
    // No line that could be put to the USER: no decider call at all.
    const cand = [...fresh]
      .reverse()
      .find((g) => g.source !== "mic" && !g.noise && isCandidate(g.text, userNames()));
    if (!cand) return null;
    if (s.help) return null; // the USER already pressed Help
    const g = guardCfg();
    s.d1Calls++;
    let answers;
    try {
      const res = await s.d1.systemOne({
        state: buildDecisionState(
          {
            meeting: { title: s.title },
            summary: s.summary.text,
            transcript: s.transcript,
            newFromId: cand.id,
            partial: null,
          },
          decisionCfg
        ),
        questions: buildGuardQuestions(userNames()),
      });
      s.tokens += res.inputTokens ?? 0;
      answers = res.answers ?? {};
    } catch (error) {
      trace({ type: "guard_error", code: error.code, cause: error.cause_code }); // a failed judgement: no card
      return null;
    }
    if (session !== s || modeOf() !== "guard") return null; // the meeting ended or the mode changed meanwhile
    const p = (k) => Number(answers[k]?.noul ?? answers[k]?.p ?? 0);
    trace({ type: "guard", seg: cand.id, addressed: p("addressed"), answered: p("answered"), stuck: p("stuck") });
    if (p("addressed") < g.addressedMin || p("answered") >= g.answeredMax) return null;
    if (!interruptAllowed(s)) {
      // Over budget: never dropped silently, it waits on the Notes list.
      trace({ type: "interrupt_over_budget", seg: cand.id });
      if (s.ledger?.add({ kind: "ask", text: clip(cand.text, 200), quote: cand.text }))
        emit({ type: "ledger", items: s.ledger.items() });
      emit({ type: "interrupt_held", seg: cand.id, text: clip(cand.text, 160) });
      return null;
    }
    // Give the USER a moment to answer; only a question that is still hanging gets a card.
    clearTimer(s.guardTimer);
    s.guardTimer = setTimer(() => {
      if (session !== s || s.help || modeOf() !== "guard") return;
      const answered = s.transcript.some(
        (x) => x.id > cand.id && x.source === "mic" && x.text.split(/\s+/).length > 4
      );
      if (answered || (s.userSpeaking && s.partials?.mic?.text?.split(/\s+/).length > 3)) {
        trace({ type: "interrupt_dropped", seg: cand.id, why: "user_answered" });
        return;
      }
      if (!interruptAllowed(s)) return;
      interrupt(s, { focus: `${speakerLabel(cand)} said: "${cand.text}"`, ref: cand.id });
    }, Math.max(0, g.waitMs - (now() - (cand.arrivedAt ?? now())))); // the wait counts from the question, not from D1's reply
    return null;
  }
  // Guard: a new high-severity conflict on the Notes list interrupts once.
  function guardConflicts(s) {
    if (modeOf() !== "guard" || s.help || !s.runner) return;
    s.conflictsSeen ??= new Set();
    for (const c of s.ledger.open()) {
      if (c.kind !== "conflict" || c.severity !== "high" || s.conflictsSeen.has(c.id)) continue;
      s.conflictsSeen.add(c.id);
      if (!interruptAllowed(s)) return;
      interrupt(s, {
        focus: `Possible conflict: ${c.text} ("${c.quote}")`,
        label: "Check this",
        kind: "conflict",
        ref: c.id,
      });
      return;
    }
  }

  function startSession() {
    build();
    // Every meeting gets its own trace file, never a continuation of the last one.
    traceFile = null;
    sessionNo++;
    const s = {
      startedAt: now(),
      transcript: [],
      nextId: 0,
      lastDecidedId: 0,
      lastTriggerAt: null,
      lastRunAt: null,
      userSpeaking: false,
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
        client: baseD1,
        now,
        onError: (error) => log({ type: "speaker_role_error", error: error?.code ?? error?.message }),
      }),
      modeDetector: createModeDetector({ client: baseD1, now }),
    };
    s.ledger = createLiveLedger({ llm: ledgerLlm, now, label: speakerLabel });
    s.summary = createRollingSummary({
      llm: summaryLlm,
      label: speakerLabel,
      cfg: summaryCfg,
      now,
    });
    s.scheduler = createScheduler({
      run: (ctx) => {
        const mode = modeOf();
        if (mode === "live") return runDecision(s, ctx);
        if (mode === "guard") return runGuard(s, ctx);
        s.lastDecidedId = s.transcript.at(-1)?.id ?? s.lastDecidedId; // on demand: nothing is judged
        return null;
      },
      cfg: triggerCfg,
      now,
      setTimer,
      clearTimer,
      mustJudge: (seg) => seg.source !== "mic" && mentionsName(seg.text, userNames()), // a bare "Abhishek?" is short, not noise
    });
    s.d1 = d1;
    // The screen scout: decides on its own, beside the card decider, when the screen is worth a look.
    s.scout = screenOn() && active && modeOf() === "live" ? createScout(s) : null;
    session = s;
    s.scout?.start();
    log({ type: "session_start", model: getDecisionEnv(env).model });
    emit({ type: "session", state: "start", active, canAnswer: !!runner });
    emit({ type: "meeting_mode", mode: s.modeDetector.mode, auto: liveSettings().meetingMode === "auto" });
    panel?.open?.();
    // Notes the user wrote for this meeting: remind them of the plan right away.
    const st = liveSettings();
    if (runner && (st.plan ?? "").trim())
      launchAsked(
        s,
        { id: nextJobId(), topic: "Before the meeting", real: true, threadId: MAIN },
        {
          deliverable: "quick_answer",
          tier: "fast",
          web: false,
          proactive: false,
          label: "Before the meeting",
          focus: st.startPrompt?.trim() || DEFAULT_START,
          contextSeconds: decisionCfg.contextSeconds.fast,
        }
      );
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

  // The harness has no main model, so a "run" decision stands in for one: it occupies a simulated job
  // for a while, which makes D1 judge new text against a running analysis (replace it, or leave it).
  const SIM_JOB_MS = {
    fast: Number(env.COPILOT_SIM_JOB_MS) || 5000,
    reasoning: (Number(env.COPILOT_SIM_JOB_MS) || 5000) * 2.5,
  };
  function runningJobs(s) {
    const t = now();
    s.jobs = s.jobs.filter((j) => {
      if (j.real ? !j.finished : j.endsAt > t) return true;
      trace({ type: "job_done", id: j.id });
      return false;
    });
    return s.jobs;
  }

  // A card is redone only when its question was cut off and the speaker now finishes it, or when they correct a
  // question still being answered ("sorry, I mean…"). A related or follow-up question gets its own card.
  const UPDATE_WINDOW_MS = 60000;
  const CORRECTION_WINDOW_MS = 20000;
  function updateCandidates(s, running, fresh) {
    const lead = fresh.filter((x) => !x.noise)[0]?.text ?? "";
    const correcting = isCorrection(lead);
    const runningIds = new Set(running.map((j) => j.id));
    const eligible = (c) =>
      c.unfinished
        ? now() - c.shownAt < UPDATE_WINDOW_MS
        : correcting && now() - c.shownAt < CORRECTION_WINDOW_MS;
    const cards = s.cards.filter((c) => c.jobId && c.proactive && eligible(c));
    return {
      running: running.filter((j) => cards.some((c) => c.jobId === j.id)),
      shown: cards
        .filter((c) => !runningIds.has(c.jobId))
        .slice(-2)
        .map((c) => ({ id: c.jobId, topic: c.gist, status: "shown" })),
    };
  }
  // An update must come from the conversation going on about the same ask, never from the USER only replying to
  // someone else's question ("okay, I'm checking", "sure, one moment"). D1 is told so; this rule makes it certain.
  function isReplyOnly(fresh, oldCard) {
    const real = fresh.filter((x) => !x.noise);
    if (!real.length) return true;
    if (real.every((x) => isHoldingReply(x.text))) return true;
    const userOnly = real.every((x) => x.source === "mic");
    const words = real.reduce((n, x) => n + (x.text.match(/\S+/g) ?? []).length, 0);
    return (
      userOnly &&
      oldCard?.source === "system" &&
      !real.some((x) => questionish(x.text)) &&
      words < 8
    );
  }

  // The USER reading a card aloud, or explaining it to the others in their own words, is not a new question or
  // topic: no card. The most the copilot does is check what they said against the project, and only a correction
  // is ever shown (a verify card that finds nothing wrong stays invisible).
  const ECHO_WINDOW_MS = 180000;
  const VERIFY_GAP_MS = 20000;
  function echoOfCard(s, fresh) {
    const real = fresh.filter((x) => !x.noise);
    if (!real.length || !real.every((x) => x.source === "mic")) return null;
    if (real.some((x) => questionish(x.text) || realQuestion(x.text))) return null;
    const userText = real.map((x) => x.text).join(" ");
    const cards = s.cards.filter((c) => (c.title || c.body) && now() - c.shownAt < ECHO_WINDOW_MS);
    if (!cards.length) return null;
    const texts = cards.map((c) => `${c.title ?? ""} ${c.body ?? ""}`);
    const hit = echoesCard(userText, texts);
    return hit ? { userText, cardText: texts[hit.index], score: hit.score } : null;
  }
  function checkWhatWasSaid(s, echo) {
    const claims = claimsToCheck(echo.userText, echo.cardText);
    if (!s.model || !claims.length || now() - (s.lastVerifyAt ?? -Infinity) < VERIFY_GAP_MS) return;
    s.lastVerifyAt = now();
    const job = {
      id: nextJobId(),
      topic: clip(`Check: ${echo.userText}`, 70),
      status: "running",
      threadId: MAIN,
      real: true,
    };
    s.jobs.push(job);
    trace({ type: "verify_start", id: job.id, claims });
    startAnswer(s, job, {
      deliverable: "verify",
      tier: "fast",
      web: false,
      project: true,
      projectAuto: false,
      proactive: true,
      silentSkip: true, // nothing is shown unless something said was wrong
      gist: echo.userText,
      focus: `The USER said aloud: "${clip(echo.userText, 600)}"\nThe card on screen said:\n${clip(echo.cardText, 900)}\nNumbers to check: ${claims.join(", ")}`,
      contextSeconds: 60,
    });
  }

  async function runDecision(s, ctx) {
    const fresh = s.transcript.filter((seg) => seg.id > s.lastDecidedId);
    if (!fresh.length) return null;
    const lastId = s.transcript[s.transcript.length - 1].id;
    const newText = fresh.map((seg) => `${speakerLabel(seg)}: ${seg.text}`).join(" ");
    // Not the time yet: nothing is judged and the text stays pending (the scheduler retries).
    // Asking D1 first and then dropping the answer would throw the moment away for good.
    const echo = echoOfCard(s, fresh);
    if (echo) {
      s.lastDecidedId = lastId;
      trace({ type: "echo", score: Number(echo.score.toFixed(2)), text: clip(echo.userText, 200) });
      checkWhatWasSaid(s, echo);
      return null;
    }
    const running = runningJobs(s);
    const cooldownMs = decisionCfg.cooldownMs;
    // A question is the moment a card is most wanted: it is judged at once, not after the cooldown or the user's
    // words. D1's "already handled" still keeps it from repeating a card that answered it.
    const asking = fresh.some((seg) => !seg.noise && questionish(seg.text));
    {
      const sinceCard = s.lastRunAt == null ? Infinity : now() - s.lastRunAt;
      // With an analysis running, new words may have to replace it, so the cooldown does not apply.
      if (sinceCard < cooldownMs && !running.length && !asking)
        return deferred(s, "cooldown", cooldownMs - sinceCard + 50);
      // Holding is for someone else's words while the user talks; the user's own lines are the point.
      // Capped, or a long talker would starve everything the others say.
      const othersOnly = fresh.every((seg) => seg.source !== "mic");
      if (s.userSpeaking && othersOnly && !asking && decisionCfg.holdWhileUserSpeaking) {
        s.holdSince ??= now();
        if (now() - s.holdSince < decisionCfg.holdMaxMs) return deferred(s, "user_speaking", 800);
      }
    }
    s.holdSince = null;
    const candidates = updateCandidates(s, running, fresh);
    const input = {
      now: now(),
      meeting: { title: s.title },
      summary: s.summary.text,
      transcript: s.transcript,
      newFromId: fresh[0].id,
      partial: s.systemPartial,
      recentCards: s.cards.filter(
        (c) =>
          now() - c.shownAt < (c.weak ? decisionCfg.weakCardMemoryMs : decisionCfg.cardMemoryMs)
      ),
      running,
      // Only these can be redone: a cut-off question being finished, or a correction (updateCandidates).
      replaceable: candidates.running.map((j) => j.id),
      updatable: candidates.shown,
      settings: decisionSettings(),
      projectFiles: [
        ...(hasIndex() ? (rag.catalogLines?.() ?? []) : []),
        ...(hasLocalCode() ? (localCode.deciderCatalogLines?.() ?? []) : []),
      ],
      profileBlocks: rag?.catalogMode?.() === "profile",
      signals: {
        // The speaker paused mid-thought ("…expected from the."): D1 may wait for the rest (recheck).
        endpoint: !looksUnfinished(fresh.filter((x) => !x.noise).at(-1)?.text ?? ""),
        userSpeaking: s.userSpeaking,
        sinceLastCardMs: s.lastRunAt == null ? null : now() - s.lastRunAt,
        waitedMs: ctx.waitedMs,
      },
    };

    // Warm the project search while the decider thinks (about a second): its embedding is then ready when it says "needs the files".
    if (hasIndex()) rag.prefetch(newText);
    const started = now();
    setBusy(s, 1);
    const decision = await decide({ input, client: s.d1, cfg: decisionCfg }).finally(() =>
      setBusy(s, -1)
    );
    const finished = now();
    // The meeting ended while D1 was thinking: its answer belongs to nobody.
    if (session !== s) return null;
    if (decision.error) reportProblem(s, "d1", decision.error.status);
    else if (decision.latency.gateMs != null) reportProblem(s, "d1", 0);

    // An update check that found nothing to replace judged nothing else: the text stays pending
    // for when the cooldown ends.
    const unjudged = decision.updateCheck && decision.kind === "wait";
    if (decision.kind !== "recheck" && !unjudged) s.lastDecidedId = lastId;
    s.decisionCount++;
    s.d1Calls += decision.latency.fullMs != null ? 2 : 1;
    s.tokens += decision.inputTokens;
    s.callMs.push(finished - started);
    if (s.lastTriggerAt != null) s.reactionMs.push(finished - s.lastTriggerAt);
    if (s.callMs.length > MAX_TIMINGS) s.callMs.shift();
    if (s.reactionMs.length > MAX_TIMINGS) s.reactionMs.shift();
    s.decisions[decision.kind] = (s.decisions[decision.kind] ?? 0) + 1;
    // What the moment is about: the substantive words, not the "yeah"s that rode along. Same-voice lines are one
    // utterance (the recogniser cuts a sentence mid-word); a question wins, else the longest utterance.
    const utterances = toUtterances(
      fresh.filter((x) => !x.noise),
      speakerLabel
    );
    const pick =
      utterances.filter((u) => u.text.includes("?")).at(-1) ??
      utterances.reduce((a, b) => (b.text.length > (a?.text.length ?? 0) ? b : a), null);
    // A moment D1 judged worth a look but not worth a card right now: the user may still want it.
    if (
      pick && // every fresh line can be noise: nothing to offer
      (!decision.error || realQuestion(pick.text)) && // a failed decision still leaves a real question for the box
      !unjudged &&
      (decision.kind === "wait" || decision.kind === "skip") &&
      ((decision.reasons?.some((r) => SKIP_REASON.test(r)) &&
        (realQuestion(pick.text) || (decision.raw?.act ?? 0) >= 0.25)) ||
        (decision.reasons?.some((r) => UNJUDGED.test(r)) && realQuestion(pick.text)))
    )
      addSkipped(
        s,
        pick.text,
        decision.reasons.find((r) => SKIP_REASON.test(r) || UNJUDGED.test(r))
      );
    // The same need was already answered or asked a moment ago: no new card, and nothing for the Skipped box.
    // An explicit request to the assistant is always honoured.
    if (decision.kind === "run" && decision.trigger !== "explicit") {
      const dup = isDuplicate({
        text: pick?.text ?? newText,
        // A replacement is meant to resemble the job it replaces.
        cards: s.cards.filter((c) => c.jobId !== decision.cancelJobId),
        asked: s.asked,
        now: now(),
        windowMs: decisionCfg.duplicateWindowMs,
        minOverlap: decisionCfg.duplicateOverlap,
      });
      if (dup.duplicate) {
        decision.kind = "skip";
        decision.reasons = [...(decision.reasons ?? []), "duplicate_guard"];
        trace({ type: "duplicate_guard", matchedJobId: dup.matchedJobId, score: dup.score });
      }
    }
    // The same subject again within a minute, or a short follow-up ("can you please check?") right after a card: the
    // card on screen is redone in place with the new words, never a second card for the same thing.
    if (decision.kind === "run" && !decision.cancelJobId) {
      const text = pick?.text ?? newText;
      const recent = s.cards
        .filter((c) => c.jobId && (c.title || c.body) && now() - c.shownAt < UPDATE_WINDOW_MS)
        .at(-1);
      if (
        recent &&
        (sameTopic(text, `${recent.gist ?? ""} ${recent.title ?? ""}`) ||
          (isContinuation(text) &&
          fresh.every((x) => x.noise || x.source === "mic") &&
          now() - recent.shownAt < CORRECTION_WINDOW_MS * 2))
      ) {
        decision.cancelJobId = recent.jobId;
        decision.timing = "supersede";
        decision.reasons = [...(decision.reasons ?? []), "same_topic_update"];
      }
    }
    // A redo asked for by a reply ("okay, I'm checking") is not a redo: the card stands as it is.
    if (decision.kind === "run" && decision.cancelJobId && decision.trigger !== "explicit") {
      const oldCard = s.cards.find((c) => c.jobId === decision.cancelJobId);
      if (isReplyOnly(fresh, oldCard)) {
        trace({ type: "update_refused", id: decision.cancelJobId, reason: "reply_only" });
        decision.kind = "wait";
        decision.reasons = [...(decision.reasons ?? []), "reply_only"];
        decision.cancelJobId = undefined;
      }
    }
    let runJobId = null;
    if (decision.kind === "run") {
      s.lastRunAt = finished;
      // A replaced analysis is cancelled and its card dropped; the new one stands in its place.
      const jobsBefore = s.jobs;
      // The card being redone: still running, or shown a moment ago. Its moment and the new words are judged together.
      const oldCard = decision.cancelJobId
        ? s.cards.find((c) => c.jobId === decision.cancelJobId)
        : null;
      const oldJob = decision.cancelJobId && jobsBefore.find((j) => j.id === decision.cancelJobId);
      if (decision.cancelJobId) {
        oldJob?.handle?.cancel({ replacedBy: true });
        s.jobs = s.jobs.filter((j) => j.id !== decision.cancelJobId);
        s.cards = s.cards.filter((c) => c.jobId !== decision.cancelJobId);
        trace({ type: "job_cancel", id: decision.cancelJobId, finished: !oldJob });
      }
      let gist = pick?.text ?? newText;
      // A replacement that only continues the old ask keeps the old words ("…compute-limited?" + "Idea-limited?").
      const oldTopic = oldJob?.topic ?? oldCard?.gist;
      if (oldTopic && gist.length < 40) gist = `${oldTopic} ${gist}`;
      const job = {
        id: nextJobId(),
        topic: clip(gist, 70),
        status: "running",
        threadId: MAIN,
        ...(s.model ? { real: true } : { endsAt: finished + SIM_JOB_MS[decision.tier] }),
      };
      s.jobs.push(job);
      runJobId = job.id;
      trace({ type: "job_start", id: job.id, topic: job.topic, tier: decision.tier });
      if (s.model) {
        const spec = {
          deliverable: decision.deliverable,
          tier: decision.tier,
          // A card about the screen never searches the web (slow, and the answer is on the screen, not online).
          web:
            webOn() &&
            !decision.needs?.screenshot &&
            !["summary", "talking_points"].includes(decision.deliverable),
          project: !!decision.needs?.project,
          screen: !!decision.needs?.screenshot, // D1 says something on the USER's screen is essential: take a fresh screenshot
          pastMeetings: !!decision.needs?.pastMeetings, // D1 says earlier meetings matter (only when that setting is on)
          projectAuto: !decision.needs?.project, // the files are still looked at when something matches closely (no model call)
          proactive: decision.trigger !== "explicit",
          // its question was cut off mid-sentence: the only kind of card a later line may redo
          unfinished:
            looksUnfinished(fresh.filter((x) => !x.noise).at(-1)?.text ?? "") ||
            (decision.raw?.complete != null &&
              decision.raw.complete < decisionCfg.textCompleteThreshold),
          gist,
          // An update reads the earlier moment and its continuation as one ask.
          focus: oldCard?.focus ? `${oldCard.focus} ${newText}` : newText,
          contextSeconds: decision.contextSeconds,
          ...(decision.cancelJobId ? { replaces: decision.cancelJobId } : {}),
        };
        // "twoCall": ask D1 whether the files are needed and start the query writer, both now.
        if (decisionCfg.ragTrigger === "twoCall" && hasIndex()) {
          spec.project = false;
          spec.projectAuto = false;
          s.d1Calls++;
          spec.ragGate = checkProjectNeed({ input, client: s.d1, cfg: decisionCfg }).then((g) => {
            s.tokens += g.inputTokens;
            return g;
          });
          if (writer) {
            const w0 = now();
            spec.queriesP = writeQueries(spec)(spec.focus).then((r) => ({ ...r, ms: now() - w0 }));
          }
        }
        startAnswer(s, job, spec);
      }
      s.cards = [
        ...s.cards,
        {
          kind: decision.deliverable,
          gist: clip(gist, 90),
          shownAt: finished,
          reaction: "none",
          jobId: job.id,
          weak: decision.trigger !== "explicit" && decision.confidence < decisionCfg.weakCardBelow,
          proactive: decision.trigger !== "explicit",
          // its question was cut off mid-sentence: the only kind of card a later line may redo
          unfinished:
            looksUnfinished(fresh.filter((x) => !x.noise).at(-1)?.text ?? "") ||
            (decision.raw?.complete != null &&
              decision.raw.complete < decisionCfg.textCompleteThreshold),
          focus: clip(oldCard?.focus ? `${oldCard.focus} ${newText}` : newText, 1200),
          // whose words started it: an update must come from the conversation, not the USER's reply to it
          source: fresh.some((x) => x.source === "system") ? "system" : "mic",
        },
      ].slice(-MAX_CARD_MEMORY);
    }

    const record = {
      type: "decision",
      newText: clip(newText, 300),
      newSegments: fresh.length,
      ids: [fresh[0].id, lastId],
      jobId: runJobId,
      decision: {
        kind: decision.kind,
        trigger: decision.trigger,
        deliverable: decision.deliverable,
        tier: decision.tier,
        needs: decision.needs,
        thread: decision.thread,
        offers: decision.offers,
        cancelJobId: decision.cancelJobId,
        contextSeconds: decision.contextSeconds,
        confidence: decision.confidence,
        reasons: decision.reasons,
        raw: decision.raw,
      },
      latency: decision.latency,
      inputTokens: decision.inputTokens,
      callMs: finished - started,
      reactionMs: s.lastTriggerAt != null ? finished - s.lastTriggerAt : null,
      summaryChars: s.summary.text.length,
      attempt: ctx.waitedMs ? "recheck" : "first",
    };
    log(record);
    emit({ type: "decision", ...record });
    pushStats(s);
    if (unjudged) {
      const left = decisionCfg.cooldownMs - (now() - s.lastRunAt);
      return { kind: "defer", retryAfterMs: Math.max(left, 0) + 50 };
    }
    return decision;
  }

  const api = {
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
      if (s.paused) {
        trace({
          type: "segment_dropped_paused",
          source,
          speaker,
          text: clean,
        });
        return;
      }
      const seg = {
        id: ++s.nextId,
        source,
        speaker,
        text: clean,
        at: timestamp ?? now(),
        arrivedAt: now(), // engine clock (timestamp may be on the audio clock)
        final: true,
      };
      s.transcript.push(seg);
      if (s.transcript.length > MAX_TRANSCRIPT) s.transcript.shift();
      s.lastFinalAt = now();
      s.scout?.onTalk(clean);
      s.partials[source] = null;
      if (source === "mic") s.userSpeaking = false;
      else s.systemPartial = null;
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
            guardConflicts(s);
          },
        });
      if (active && liveSettings().meetingMode === "auto") detectMode(s);
      if (active) detectRoles(s);
      if (active) maybeClose(s, clean);
      helpFollow(s, seg);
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
      let focus = quote
        ? `${queryText}\n(Regarding these meeting lines:\n${clip(quote, 1200)})`
        : queryText;
      if (attachment?.name && attachment?.content) {
        focus = `[ATTACHED DOCUMENT: ${clip(attachment.name, 80)}]\n${clip(attachment.content, 4000)}\n\nQuestion: ${focus}`;
      }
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
        project: true, // a typed question may be about the project's files; the search skips itself when there are none
        proactive: false,
        scope: ["docs", "meetings", "code"].includes(scope) ? scope : "auto",
        focus,
        attachmentName: attachment?.name,
        contextSeconds: decisionCfg.contextSeconds.fast,
      });
      return job.id;
    },
    // The user pressed Help. Returns false with no key; a second press while "cover me" runs ends it.
    help({ cover = false, focus = "" } = {}) {
      const s = session; // Help is about a meeting: with none on, there is nothing to help with
      if (!s?.runner) return false;
      if (cover && s.help?.cover) {
        endHelp(s, "cover_off");
        return true;
      }
      const prev = s.help;
      if (prev) {
        clearTimer(prev.timer);
        clearTimer(prev.endTimer);
      }
      // A double press (Help, then "cover me" right after) keeps the card the first press started.
      const upgrade =
        cover && prev && !prev.cover && prev.jobId && now() - prev.startedAt < HELP_UPGRADE_MS;
      const ms = cover ? HELP_COVER_MS : HELP_FOLLOW_MS;
      s.help = {
        jobId: upgrade ? prev.jobId : null,
        startedAt: now(),
        until: now() + ms,
        cover: !!cover,
        override: focus || "", // a card about one chosen thing (a Notes item) is not replaced by follow-ups
        lastSeg: s.nextId,
        newLines: 0,
        updates: 0,
        coverAt: upgrade ? now() : 0, // the first question after "cover me" is covered at once
        timer: null,
        endTimer: setTimer(() => endHelp(s, "window_over"), ms),
      };
      emit({ type: "help", state: "on", until: s.help.until, cover: !!cover });
      // "Cover me" with nothing asked yet only arms itself: the first question after it makes the card.
      if (!upgrade && (!cover || pickHelpFocus(s, focus).asked)) launchHelp(s, { override: focus });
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
        web: true,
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
        const notes = open.length
          ? `\n\nBefore you hang up, still open:\n${s.ledger.text()}`
          : "";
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
