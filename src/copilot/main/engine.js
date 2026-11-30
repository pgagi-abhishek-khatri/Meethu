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
} = require("../core/decision");
const { speakerLabel, clip, oneLine } = require("../core/decision/buildState");
const { isDuplicate } = require("../core/decision/duplicateGuard");
const { judgeSufficiency } = require("../core/answer/sufficiency");
const { contextualizeQuery } = require("../core/memory/conversationMemory");
const { needsMeetingMemory } = require("../core/memory/meetingIntelligence");
const { createScheduler, DEFAULT_TRIGGER_CONFIG } = require("../core/trigger/scheduler");
const { classifyIntent, ROUTES } = require("../core/trigger/whenToCallRouter");
const { getCopilotAiConfig } = require("../config/aiDefaults");
const { createMainModel } = require("./mainCall");
const { createAnswerRunner } = require("./answerRunner");
const { validateUserInput } = require("../core/validation/inputValidation");
const { toUtterances, realQuestion, questionish } = require("../core/transcript/utterances");
const {
  createRollingSummary,
  createOpenRouterLlm,
  DEFAULT_SUMMARY_CONFIG,
  DEFAULT_SUMMARY_MODEL,
  extrasBlocks,
} = require("../core/summary/rollingSummary");
const { createQueryWriter, parseQueryLines } = require("../rag/queryWriter");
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
const SKIP_REASON = /below_bar|cooldown|already_handled|user_speaking/;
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
  mainModel = null, // injected in tests; otherwise built from the settings / .env (COPILOT_MAIN=0 keeps the simulated jobs)
  getSettings = () => ({}), // live: { apiKey, mainModel, summaryModel, quiet, instructions, plan, startPrompt, endPrompt, endRecap, maxParallel }
  getReference = () => "", // text of the project files not indexed yet (small text files are inlined as before)
  onSignal = () => {}, // feedback for the behaviour guide: ("down" | "wanted", the moment's words)
  rag = null, // project search: { hasIndex(), catalog(), prefetch(query), retrieve({query, deep, why, expand}) }
  localCode = null, // offline vectorless local code repos: { hasRepos(), catalog(), search(query) }
  okf = null, // OKF knowledge router: { registry, router }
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
  let writer = null;
  let model = null;
  let active = false;
  let deepModelId = null;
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
  const decisionSettings = () => ({
    ...DEFAULT_SETTINGS,
    projectFiles: hasIndex(), // the decider asks "does it need the USER's project documents?" only when there are some
    quiet: liveSettings().quiet || env.COPILOT_QUIET || "normal",
  });
  const webOn = () => liveSettings().web === true; // web search in quick answers: off unless the user turned it on ("Go deeper" always searches)
  const MAIN = "main";
  const DEFAULT_START =
    "Remind me, from my notes for this meeting, of the goals and the points I wanted to cover, as a short checklist.";
  const DEFAULT_END =
    "Wrap up this meeting for me: decisions, open questions and next steps, as short bullets.";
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
              trace({ type: "d1_error", code: error.code, message: error.message, ms: now() - t0 });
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
                const sp = session.specs.get(e.id)?.spec;
                if (sp?.proactive) addSkipped(session, sp.gist ?? sp.focus, e.reason);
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
    });
    deepModelId = ai.deepModel;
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
    if (
      verdict === "none" &&
      spec.project &&
      spec.proactive && // a question the USER asked is always answered, never turned into gap questions
      !spec.web &&
      !spec.deep &&
      FACTUAL.has(spec.deliverable)
    )
      return { ...result, deliverable: "gap_questions" };
    if (verdict === "none" && spec.project && !spec.proactive)
      return { ...result, caveat: THIN_CAVEAT };
    if (verdict === "thin" && result.passages && FACTUAL.has(spec.deliverable))
      return { ...result, caveat: THIN_CAVEAT };
    return result;
  }
  const threadOf = (s, id) => s.threads.get(id) ?? s.threads.get(MAIN);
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
      : contextualizeQuery({ query: spec.focus, threadTurns: thread.answers.filter((a) => a.id !== spec.of) }).query;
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
    const codeIntent = hasLocalCode() ? classifyIntent(searchFocus, { localCodeMode: true, hasIndex: hasIndex() }) : null;
    // A chosen scope (the composer's selector) overrides the router: only that place is looked in.
    const scope = spec.scope ?? "auto";
    const searchDocs = scope === "auto" || scope === "docs";
    const localCodeNeedsPrepare =
      hasLocalCode() &&
      (scope === "code" ||
        (scope === "auto" &&
          (codeIntent?.route === ROUTES.LOCAL_CODE_VECTORLESS ||
            codeIntent?.route === ROUTES.OKF_CANONICAL)));

    const memoryWanted = Boolean(
      memory &&
        (scope === "meetings" ||
          (scope === "auto" && ((!spec.proactive && needsMeetingMemory(searchFocus)) || spec.pastMeetings)))
    );
    // A failing lookup is traced and the card goes ahead without it.
    const recallMemory = async (j, query) => {
      try {
        return (await memory.recall({ query })) || "";
      } catch (error) {
        trace({ type: "memory_error", id: j.id, error: String(error?.message ?? error).slice(0, 200) });
        return "";
      }
    };

    const handle = s.runner.run({
      id: job.id,
      ...spec,
      attachmentName: spec.attachmentName || job.attachmentName,
      context: {
        meeting: { title: s.title },
        summary: s.summary.text,
        transcript: s.transcript.slice(-MODEL_TRANSCRIPT),
        contextSeconds: spec.contextSeconds,
        thread: thread.answers.filter((a) => a.id !== spec.of).slice(-3),
        instructions: st.instructions ?? "",
        plan: st.plan ?? "",
        reference: getReference() ?? "",
        behavior: st.behavior ?? "",
        catalog: hasIndex() ? rag.catalog() : "",
        repoCard: hasLocalCode() ? (localCode.catalogPrefix?.() || localCode.catalog?.() || "") : "",
        catalogVolatile: hasLocalCode() ? (localCode.catalogVolatile?.() || "") : "",
      },
      // The moment needs project or canonical documents: find and route the matching passages before the model is called.
      // Runs inside the card's own time; the question's embedding was usually warmed while the decider ran.
      prepare:
        spec.ragGate || (searchDocs && (spec.project || spec.projectAuto) && hasIndex()) || (scope === "auto" && okfNeedsPrepare) || localCodeNeedsPrepare || memoryWanted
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

              // Local Vectorless Code Repo Intelligence (0 vectors, 0 GitHub API):
              // When connected local repos match the query, gather Code-to-MD & local git passages.
              let localCodeResult = null;
              if (
                localCodeNeedsPrepare &&
                codeIntent?.route !== ROUTES.DIRECT_ANSWER
              ) {
                try {
                  localCodeResult = await localCode.search(searchFocus, { deep: Boolean(spec.deep) });
                } catch {
                  localCodeResult = null;
                }
                g.lanes.code = Boolean(localCodeResult?.passages);
              }

              let ragResult = null;
              let resolvedByTemporal = false;
              let sufficiency = "enough";
              if (spec.ragGate) {
                ragResult = await gatedContext(job, spec);
              } else if (searchDocs && (spec.project || spec.projectAuto) && hasIndex()) {
                let r = await rag.retrieve({
                  query: searchFocus,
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
                  expand:
                    writer && (spec.project || !spec.proactive || spec.deep)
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
                if (!spec.proactive && !spec.deep && (sufficiency === "none" || sufficiency === "thin")) {
                  const before = sufficiency;
                  trace({ type: "crag_retry", id: job.id, before, query: searchFocus, kept: r.used.length });
                  let second = null;
                  try {
                    second = await rag.retrieve({
                      query: searchFocus,
                      deep: true,
                      why: "crag",
                      minScore: 0,
                      expand: summaryLlm ? expandQuery : writer ? writeQueries(spec) : null,
                    });
                  } catch (error) {
                    trace({ type: "crag_error", id: job.id, error: String(error?.message ?? error).slice(0, 200) });
                  }
                  let adopted = false;
                  const rank = { none: 0, thin: 1, enough: 2 };
                  if (second && (second.used.length > r.used.length || (second.text ?? "").length > (r.text ?? "").length)) {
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
                    if (hasLocalCode() && !localCodeResult) {
                      try {
                        localCodeResult = await localCode.search(searchFocus, { deep: false });
                      } catch (error) {
                        trace({ type: "crag_error", id: job.id, lane: "code", error: String(error?.message ?? error).slice(0, 200) });
                      }
                    }
                    if (memory) cragLanes.memory = true;
                  }
                  trace({ type: "crag_result", id: job.id, before, after: sufficiency, adopted, kept: r.used.length });
                  g.crag = { retried: true, adopted };
                  g.lanes.code = Boolean(localCodeResult?.passages);
                }
                g.lanes.docs = Boolean(ragResult?.text);
                g.sufficiency = sufficiency;
              }

              // If temporalRouter already resolved authoritative project chunks from SQLite, return directly
              // so okf.router does not truncate them against a short YAML metadata summary.
              if (resolvedByTemporal && ragResult?.text) {
                return {
                  passages: [localCodeResult?.passages, ragResult.text].filter(Boolean).join("\n\n"),
                  files: [...new Set([...(localCodeResult?.files || []), ...(ragResult.files || [])])],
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
                const mergedPassages = [localCodeResult?.passages, routed.passages].filter(Boolean).join("\n\n");
                const mergedFiles = [...new Set([...(localCodeResult?.files || []), ...(routed.files || [])])];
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
              const grounded = g.lanes.docs || g.lanes.meetings || g.lanes.code || g.lanes.okf || g.files.length > 0;
              return {
                ...(searched ?? {}),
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
          kept.gaps = card.gaps ?? [];
        }
        thread.answers.push({ id: job.id, question: job.question, title: card.title, body: card.body });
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
      deliverable: "summary",
      tier: "fast",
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
      title: "Live meeting",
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
    };
    s.summary = createRollingSummary({
      llm: summaryLlm,
      label: speakerLabel,
      cfg: summaryCfg,
      now,
    });
    s.scheduler = createScheduler({
      run: (ctx) => runDecision(s, ctx),
      cfg: triggerCfg,
      now,
      setTimer,
      clearTimer,
    });
    s.d1 = d1;
    session = s;
    log({ type: "session_start", model: getDecisionEnv(env).model });
    emit({ type: "session", state: "start", active, canAnswer: !!runner });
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

  async function runDecision(s, ctx) {
    const fresh = s.transcript.filter((seg) => seg.id > s.lastDecidedId);
    if (!fresh.length) return null;
    const lastId = s.transcript[s.transcript.length - 1].id;
    const newText = fresh.map((seg) => `${speakerLabel(seg)}: ${seg.text}`).join(" ");
    // Not the time yet: nothing is judged and the text stays pending (the scheduler retries).
    // Asking D1 first and then dropping the answer would throw the moment away for good.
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
      settings: decisionSettings(),
      projectFiles: [
        ...(hasIndex() ? (rag.catalogLines?.() ?? []) : []),
        ...(hasLocalCode() ? (localCode.deciderCatalogLines?.() ?? []) : []),
      ],
      profileBlocks: rag?.catalogMode?.() === "profile",
      signals: {
        endpoint: true,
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
    let runJobId = null;
    if (decision.kind === "run") {
      s.lastRunAt = finished;
      // A replaced analysis is cancelled and its card dropped; the new one stands in its place.
      const jobsBefore = s.jobs;
      if (decision.cancelJobId) {
        s.jobs.find((j) => j.id === decision.cancelJobId)?.handle?.cancel();
        s.jobs = s.jobs.filter((j) => j.id !== decision.cancelJobId);
        s.cards = s.cards.filter((c) => c.jobId !== decision.cancelJobId);
        trace({ type: "job_cancel", id: decision.cancelJobId });
      }
      let gist = pick?.text ?? newText;
      // A replacement that only continues the old ask keeps the old words ("…compute-limited?" + "Idea-limited?").
      const old = decision.cancelJobId && jobsBefore.find((j) => j.id === decision.cancelJobId);
      if (old && gist.length < 40) gist = `${old.topic} ${gist}`;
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
          web: webOn() && !["summary", "talking_points"].includes(decision.deliverable),
          project: !!decision.needs?.project,
          pastMeetings: !!decision.needs?.pastMeetings, // D1 says earlier meetings matter (only when that setting is on)
          projectAuto: !decision.needs?.project, // the files are still looked at when something matches closely (no model call)
          proactive: decision.trigger !== "explicit",
          gist,
          focus: newText,
          contextSeconds: decision.contextSeconds,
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
        final: true,
      };
      s.transcript.push(seg);
      if (s.transcript.length > MAX_TRANSCRIPT) s.transcript.shift();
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
      if (active) maybeClose(s, clean);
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
      let focus = quote ? `${queryText}\n(Regarding: "${clip(oneLine(quote), 400)}")` : queryText;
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
    pause() {
      const s = session ?? startSession();
      s.paused = true;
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
      session = null;
      endedAt = now();
      clearTimer(partialTimer);
      partialTimer = null;
      partialPending = null;
      s.scheduler.stop();
      log({ type: "session_end", stats: stats(s) });
      emit({ type: "session", state: "end", stats: stats(s), summary: s.summary.text });
      const st = liveSettings();
      if (s.runner && st.endRecap !== false && s.transcript.length >= 6)
        startRecap(s, st.endPrompt?.trim() || DEFAULT_END);
    },
  };
  panel?.onAsk?.((q) => api.ask(q));
  return api;
}

module.exports = { createEngine };
