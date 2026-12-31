// What the engine looks up for a card: the lookup plan (rag/investigator.js), Help's tool loop (agent/gather.js),
// the gated search, the sufficiency verdict and whole small projects.
const { DEFAULT_DECISION_CONFIG } = require("../core/decision");
const { speakerLabel, clip, oneLine } = require("../core/decision/buildState");
const { judgeSufficiency } = require("../core/answer/sufficiency");
const { parseQueryLines } = require("../rag/queryWriter");
const { buildTools, readChunks } = require("../agent/tools");
const { fenceRetrieved } = require("../rag/fence");
const { RAG } = require("../rag/config");
const { refsFromUsed, fromRag, SEARCH_FAILED_CAVEAT } = require("./engineShared");

function createEngineLookup({
  live, // { planner, gather, writer, summaryLlm }: the clients of the current build()
  rag,
  localCode,
  memory,
  workspace,
  decisionCfg,
  now,
  trace,
  hasIndex,
  hasLocalCode,
}) {
  // Every card that searches the files also searches with a few queries a fast model writes from the moment
  // (the raw moment carries filler); retrieve() runs it beside the moment's own embedding.
  const writeQueries =
    (spec) =>
    (question, { signal } = {}) =>
      live.writer({
        moment: clip(spec.focus || question, 1500), // the whole moment: the model reads past the filler
        gist: spec.gist ?? "",
        catalog: (rag.writerCatalog?.() ?? rag.catalogLines?.() ?? []).join("\n"),
        signal, // retrieve() aborts it when the search no longer needs its queries
      });
  // Phase 1 of a lookup: one fast call frames the question the USER needs answered and says where its answer is
  // (rag/investigator.js). Null when there is no planner, it fails or it is slow: the card then searches as before.
  const PLAN_LEAD_MS = 2500; // about what a plan takes
  const PLAN_WAIT_MS = { fast: 4500, deep: 9000 };
  const STYLE_DELIVERABLE = { explain: "explanation", plan: "plan" };
  // One plan call: { p: the plan or null, abort, focus }. `row` is its trace line, filled in when it ends.
  function startPlan(s, spec, searchFocus) {
    const ctl = new AbortController();
    const row = {};
    return {
      focus: searchFocus,
      row,
      abort: () => ctl.abort(),
      p: runPlan(s, spec, searchFocus, ctl, row),
    };
  }
  // A question from the others almost always gets a card, and its plan does not need the decider's answer: both start
  // together, and the card takes the plan over. Dropped when the decider says no card.
  const canPlan = () => !!live.planner && (hasLocalCode() || (hasIndex() && !wholeFiles())); // files read whole: nothing to plan
  function planAhead(s, focus, gist) {
    s.ahead?.abort();
    s.ahead = null;
    if (!canPlan()) return;
    s.ahead = startPlan(s, { proactive: true, deliverable: "reply", focus, gist }, focus);
  }
  async function planLookup(s, job, spec, searchFocus) {
    if (!live.planner) return null;
    const t0 = now();
    // A question that goes on is put behind its earlier words; its early plan read those lines too.
    const ahead = !spec.deep && s.ahead && searchFocus.endsWith(s.ahead.focus) ? s.ahead : null;
    if (ahead) s.ahead = null;
    const started = ahead ?? startPlan(s, spec, searchFocus);
    const plan = await started.p;
    trace({ ...started.row, id: job.id, waitedMs: now() - t0, ahead: !!ahead });
    return plan;
  }
  async function runPlan(s, spec, searchFocus, ctl, row) {
    const t0 = now();
    const timer = setTimeout(() => ctl.abort(), spec.deep ? PLAN_WAIT_MS.deep : PLAN_WAIT_MS.fast);
    try {
      const repos = hasLocalCode() ? ((await localCode.brief?.()) ?? []) : [];
      const lines = s.transcript
        .slice(-12)
        .map((seg) => `${speakerLabel(seg)}: ${clip(oneLine(seg.text), 300)}`)
        .join("\n");
      const plan = await live.planner.plan({
        typed: spec.proactive && spec.deliverable !== "reply" ? "" : clip(searchFocus, 1200),
        lines,
        summary: clip(s.summary.text ?? "", 1500),
        gist: spec.proactive ? clip(spec.gist ?? spec.focus ?? "", 300) : "",
        docs: hasIndex() ? (rag.writerCatalog?.() ?? rag.catalogLines?.() ?? []).join("\n") : "",
        repos,
        deep: !!spec.deep,
        brief: spec.deliverable === "reply",
        known: localCode?.known ?? null,
        signal: ctl.signal,
        // The search asks for this question's embedding (a 0.7 s round trip): it is fetched while the plan is still written.
        onQuestion: (q) => hasIndex() && rag.prefetch(q),
      });
      Object.assign(row, {
        type: "plan",
        ms: now() - t0,
        question: plan?.question,
        needs: plan?.needs,
        files: plan?.files,
        commits: plan?.commits,
        terms: plan?.terms,
        docQueries: plan?.docQueries,
        style: plan?.style,
        situation: plan?.situation,
        tokens: plan?.tokens,
      });
      return plan;
    } catch (error) {
      Object.assign(row, {
        type: "plan_error",
        ms: now() - t0,
        error: String(error?.message ?? error).slice(0, 200),
      });
      return null;
    } finally {
      clearTimeout(timer);
    }
  }
  // Help with the tool loop: brief -> gather (agent/gather.js) -> what the answer model gets. A loop that failed
  // before framing the question changes nothing: the card is written from the talk and the standing overviews.
  async function gatherForHelp(s, job, spec) {
    const withCode = hasLocalCode();
    const repos = withCode ? ((await localCode.brief?.().catch(() => [])) ?? []) : [];
    const tools = buildTools({
      rag,
      hasIndex: hasIndex(),
      localCode,
      hasCode: repos.length > 0,
      memory,
      workspace,
      transcript: s.transcript,
      refsFromUsed,
    });
    const docs = hasIndex() ? (rag.writerCatalog?.() ?? rag.catalogLines?.() ?? []).join("\n") : "";
    const notes = s.ledger?.text?.() ?? "";
    // The big, unchanging parts come first; the moment is read last.
    const brief = [
      docs && `Project documents:\n${docs}`,
      ...repos.map(
        (r) =>
          `Repository ${r.name} (files):\n${r.tree}${r.commits ? `\n\nRecent commits in ${r.name} (newest first):\n${r.commits}` : ""}`
      ),
      s.summary.text && `Meeting so far:\n${clip(s.summary.text, 1500)}`,
      notes && `Open notes:\n${clip(notes, 1000)}`,
      `Latest lines:\n${s.transcript
        .slice(-14)
        .map((seg) => `${speakerLabel(seg)}: ${clip(oneLine(seg.text), 300)}`)
        .join("\n")}`,
      `Help with: ${clip(spec.focus, 700)}`,
    ]
      .filter(Boolean)
      .join("\n\n");
    const r = await live.gather({ brief, tools });
    trace({
      type: "gather",
      id: job.id,
      ms: r.ms,
      why: r.why,
      error: r.error,
      question: r.question,
      web: r.web,
      missing: r.missing,
      rounds: r.rounds,
      cost: r.cost,
      tokens: r.tokens,
    });
    if (!r.question) return {};
    const lane = (name) => r.results.filter((x) => x.lane === name);
    const text = (name) =>
      lane(name)
        .map((x) => x.text)
        .join("\n\n");
    const evidence = [text("code"), text("docs")].filter(Boolean).join("\n\n");
    const files = [...new Set(r.results.flatMap((x) => x.files ?? []))];
    const read = r.results.flatMap((x) => x.read ?? []);
    const broke = r.results.some(
      (x) => ["docs", "code"].includes(x.lane) && (x.failed || x.error) && !x.text
    );
    return {
      ...(broke ? { searchFailed: true, caveat: SEARCH_FAILED_CAVEAT } : {}),
      passages: [
        `[QUESTION TO ANSWER: ${r.question}]`,
        r.missing && `[NOT AVAILABLE: ${r.missing}]`,
        evidence && fenceRetrieved(evidence),
      ]
        .filter(Boolean)
        .join("\n"),
      meetingMemory: text("meetings"),
      workspace: text("workspace"),
      files,
      fileRefs: r.results.flatMap((x) => x.fileRefs ?? []),
      web: r.web,
      context: { catalog: "", repoCard: "", catalogVolatile: "" },
      ...(r.results.length
        ? {
            grounding: {
              route: "agent",
              question: r.question,
              lanes: {
                docs: lane("docs").length > 0,
                meetings: lane("meetings").length > 0,
                code: lane("code").length > 0,
                okf: false,
                workspace: lane("workspace").length > 0,
              },
              code: { read, commits: r.results.some((x) => x.commits) },
              files,
              sufficiency: "enough",
              crag: { retried: false, adopted: false },
            },
          }
        : {}),
    };
  }
  // Without the query model, a high-effort rerun still asks the summary model for other wordings.
  async function expandQuery(question) {
    const r = await live.summaryLlm({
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
  // A small project (a proposal and a few notes) is read whole instead of searched.
  const wholeFiles = () => (hasIndex() ? (rag.whole?.() ?? null) : null);
  function wholeProject(job) {
    const read = wholeFiles() ?? [];
    const files = read.map((f) => f.name);
    trace({ type: "context", id: job.id, whole: true, files });
    return {
      passages: fenceRetrieved(
        read.map((f) => readChunks(f.name, f.chunks, { max: RAG.wholeChars })).join("\n\n")
      ),
      files,
      fileRefs: read.map((f) => ({ name: f.name, fileId: f.id })),
      context: { catalog: "" },
      grounding: {
        route: "rag",
        lanes: { docs: true, meetings: false, code: false, okf: false },
        files,
        sufficiency: "enough",
        crag: { retried: false, adopted: false },
      },
    };
  }

  return {
    writeQueries,
    PLAN_LEAD_MS,
    STYLE_DELIVERABLE,
    startPlan,
    canPlan,
    planAhead,
    planLookup,
    gatherForHelp,
    expandQuery,
    gatedContext,
    sufficiencyOf,
    wholeFiles,
    wholeProject,
  };
}

module.exports = { createEngineLookup };
