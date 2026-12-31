// Where a card's evidence comes from: decides which places this moment needs (project files, canonical OKF
// documents, the connected repo, past meetings, PGAGI Workspace) and returns the card's `prepare` step, or null.
const { proposes } = require("../core/answer/checkable");
const { contextualizeQuery } = require("../core/memory/conversationMemory");
const { needsMeetingMemory } = require("../core/memory/meetingIntelligence");
const { classifyIntent, ROUTES } = require("../core/trigger/whenToCallRouter");
const { isRecentChangeQuery } = require("../core/trigger/recentChange");
const {
  SEARCH_FAILED_CAVEAT,
  LIVE,
  AUTO_SCORE,
  refsFromUsed,
  codeAnswers,
  withSufficiency,
} = require("./engineShared");

function createEngineEvidence({
  live, // { planner, gather, writer, summaryLlm }: the clients of the current build()
  rag,
  localCode,
  okf,
  memory,
  workspace,
  trace,
  hasIndex,
  hasLocalCode,
  lookup, // createEngineLookup()
}) {
  const {
    writeQueries,
    STYLE_DELIVERABLE,
    planLookup,
    gatherForHelp,
    expandQuery,
    gatedContext,
    sufficiencyOf,
    wholeFiles,
    wholeProject,
  } = lookup;
  return function prepareEvidence(s, job, spec, thread) {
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
            spec.deliverable === "reply" || // asked of the USER's side: the decider is not sure to say the files matter
            codeIntent?.route === ROUTES.LOCAL_CODE_VECTORLESS ||
            codeIntent?.route === ROUTES.OKF_CANONICAL)));

    const memoryWanted = Boolean(
      memory &&
      (scope === "meetings" ||
        (scope === "auto" &&
          ((!spec.proactive && needsMeetingMemory(searchFocus)) || spec.pastMeetings)))
    );
    // PGAGI Workspace: a typed question or Help press about work items, status or chat, or a project moment that
    // names them. Never a recap or summary, and never an unasked glance without a cue.
    const workspaceWanted = Boolean(
      workspace?.ready?.() &&
      !["summary", "recap"].includes(spec.deliverable) &&
      ((!spec.proactive && (spec.deliverable === "help" || workspace.wants(searchFocus))) ||
        (spec.project && workspace.wants(searchFocus)))
    );
    const lookupWorkspace = async (j, query) => {
      try {
        return (await workspace.lookup({ query })).text || "";
      } catch (error) {
        trace({
          type: "workspace_error",
          id: j.id,
          error: String(error?.message ?? error).slice(0, 200),
        });
        return "";
      }
    };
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

    return LIVE.has(spec.deliverable) &&
      preOkfClass?.route !== "okf" &&
      !hasLocalCode() &&
      !workspaceWanted &&
      !memoryWanted &&
      wholeFiles()
      ? async () => wholeProject(job)
      : live.gather && ["help", "reply"].includes(spec.deliverable)
        ? () => gatherForHelp(s, job, spec)
        : spec.ragGate ||
            (searchDocs && (spec.project || spec.projectAuto) && hasIndex()) ||
            (scope === "auto" && okfNeedsPrepare) ||
            localCodeNeedsPrepare ||
            memoryWanted ||
            workspaceWanted
          ? async () => {
              // Read beside the file search; it never holds the card past its own short deadline.
              const workspaceP = workspaceWanted ? lookupWorkspace(job, searchFocus) : null;
              // Past meetings are looked up beside the search, and only when the question is about them.
              let memoryP = memoryWanted ? recallMemory(job, searchFocus) : null;
              const cragLanes = { memory: false };
              let broke = false; // a document or code search failed: the card says so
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
                // A remark is planned for only when it is a choice about how to build something.
                const choice =
                  spec.deliverable === "check" && hasLocalCode() && proposes(spec.focus);
                const wantsPlan =
                  !spec.ragGate &&
                  (spec.deliverable !== "check" || choice) &&
                  (localCodeNeedsPrepare ||
                    (searchDocs && hasIndex() && (spec.project || !spec.proactive || spec.deep)));
                const plan = wantsPlan ? await planLookup(s, job, spec, searchFocus) : null;
                const lookupQuery = plan?.question || searchFocus;
                if (plan && choice) g.planned = true;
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
                      if (
                        plan &&
                        (plan.files.length || plan.commits.length || plan.terms?.length)
                      ) {
                        res = await localCode.readPlanned(plan, {
                          // a plan or an explanation reads more of the code it builds on
                          deep: !!spec.deep || plan.style !== "fact",
                          pickRanges: (outlines) =>
                            live.planner.ranges({ question: plan.question, outlines }),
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
                      broke = true;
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
                } else if (searchDocs && LIVE.has(spec.deliverable) && wholeFiles()) {
                  // Few enough documents to give whole, beside the code.
                  const w = wholeProject(job);
                  ragResult = { text: w.passages, files: w.files, fileRefs: w.fileRefs };
                  g.lanes.docs = true;
                } else if (
                  searchDocs &&
                  hasIndex() &&
                  (spec.project || spec.projectAuto || plan?.needs.docs)
                ) {
                  let r = await rag.retrieve({
                    query: lookupQuery,
                    spoken: plan ? searchFocus : "",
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
                      : live.writer &&
                          spec.deliverable !== "check" &&
                          (spec.project || !spec.proactive || spec.deep)
                        ? writeQueries(spec)
                        : spec.deep && live.summaryLlm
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
                        expand: live.summaryLlm
                          ? expandQuery
                          : live.writer
                            ? writeQueries(spec)
                            : null,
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
                          broke = true;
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
                  if (r.failed) broke = true;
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
                  if (routed.okfDocId || codeAnswers(localCodeResult)) sufficiency = "enough";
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

                if (codeAnswers(localCodeResult)) sufficiency = "enough";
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
              const workspaceText = workspaceP ? await workspaceP : "";
              if (workspaceP) g.lanes.workspace = Boolean(workspaceText);
              g.files = [...(searched?.files ?? [])];
              // Nothing was searched or recalled: there is no evidence to show.
              const grounded =
                g.lanes.docs ||
                g.lanes.meetings ||
                g.lanes.code ||
                g.lanes.okf ||
                g.lanes.workspace ||
                g.files.length > 0;
              return {
                ...(searched ?? {}),
                ...(g.planned ? { planned: true } : {}),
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
                ...(workspaceText ? { workspace: workspaceText } : {}),
                ...(grounded ? { grounding: g } : {}),
                // Last: it replaces a "the files only partly cover this" caveat, which would be untrue.
                ...(broke || searched?.searchFailed
                  ? { searchFailed: true, caveat: SEARCH_FAILED_CAVEAT }
                  : {}),
              };
            }
          : null;
  };
}

module.exports = { createEngineEvidence };
