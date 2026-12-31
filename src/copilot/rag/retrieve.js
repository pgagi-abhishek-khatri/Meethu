// Finds the pieces of the project's files a question needs, fast. Keyword (FTS5) and vector hits are merged, weak
// matches are dropped, and the rest is worded for the answer model with where each came from. It is only called
// when the moment needs the project's own documents (the decider's `needs_project`, a typed question, a high-effort
// rerun). `prefetch` lets the question's embedding start while the decider is still thinking.
const { RAG } = require("./config");
const { fenceRetrieved } = require("./fence");
const { rewriteQuery } = require("./queryRewrite");
const { mmss } = require("./chunker");
const { rerankAndDedupe } = require("./rerank");
const { allocate, renderForDecider, renderForAnswer, renderForWriter } = require("./profile");
const { standingMap, precedenceNote, passageTag } = require("./docPrecedence");

const clip = (s, n) => (s.length > n ? s.slice(0, n - 1).trimEnd() + "…" : s);
// the speaker label ("OTHER-1:") is not part of the question
const clean = (q) =>
  String(q ?? "")
    .replace(/\b(?:USER|OTHER-?\d*|NEARBY-?\d*)\s*:/g, " ")
    .replace(/\s+/g, " ")
    .trim()
    .slice(-400);

function createRetriever({
  rag,
  clients,
  cfg = RAG,
  log = () => {},
  now = Date.now,
  embedWaitMs = 2500,
  catalogMode = cfg.catalogMode,
  als = null,
  temporalRouter = null,
}) {
  const indexed = (projectIds) => projectIds.filter((id) => rag.hasIndex(id));
  const filesOf = (projectIds) => indexed(projectIds).flatMap((id) => rag.catalog(id));
  // The summary line of a file without a profile (written before profiles, or its profile failed).
  const legacyLine = (r, n) => `${r.name}: ${clip(String(r.summary ?? r.kind ?? ""), n)}`;
  // Each file's slice of the files' profiles, `total` characters split over the files by size.
  const profiled = (projectIds, total, render) => {
    const rows = filesOf(projectIds).slice(0, cfg.catalogFiles);
    const share = allocate(
      rows.map((r) => ({ chunks: r.chunk_count })),
      total,
      cfg.profileBudget.floor
    );
    return rows.map((r, i) =>
      r.profile ? render(r.name, r.profile, share[i]) : legacyLine(r, share[i])
    );
  };

  return {
    hasIndex: (projectIds) => indexed(projectIds).length > 0,

    catalogMode: () => catalogMode,

    // What the files hold, for the decider: "file: what it is" lines (summary mode) or one block per file
    // with its topics and facts (profile mode).
    catalogLines(projectIds) {
      if (catalogMode === "profile")
        return profiled(projectIds, cfg.profileBudget.decider, renderForDecider);
      return filesOf(projectIds)
        .slice(0, 8)
        .map(
          (r) => `${r.name}: ${clip(String(r.summary ?? r.kind ?? "").split(/(?<=\.)\s/)[0], 100)}`
        );
    },

    // For the query writer: the documents' own words (summary mode: the decider's lines).
    writerCatalog(projectIds) {
      if (catalogMode === "profile")
        return profiled(projectIds, cfg.profileBudget.writer, renderForWriter);
      return this.catalogLines(projectIds);
    },

    // Always in the answer prompt when the project has indexed files: what exists, so the model can tell
    // whether looking inside would help, and (profile mode) the key facts with their pages. No model call.
    catalog(projectIds) {
      // When the files include a plan and what was later delivered, the model is told which one wins up front,
      // so it never states an outdated plan as the current fact.
      const order = precedenceNote([...standingMap(filesOf(projectIds)).values()]);
      const head = `The USER's project files (what each holds; the matching passages come below when they are needed):${order ? `\n${order}` : ""}`;
      if (catalogMode === "profile") {
        const blocks = profiled(projectIds, cfg.profileBudget.answer, renderForAnswer);
        return blocks.length
          ? `${head}\n${blocks.map((b) => (b.startsWith("- ") ? b : `- ${b}`)).join("\n")}`
          : "";
      }
      const rows = filesOf(projectIds).slice(0, cfg.catalogFiles);
      if (!rows.length) return "";
      return clip(
        `${head}\n${rows.map((r) => `- ${r.name}: ${clip(r.summary ?? r.kind ?? "", cfg.catalogChars)}`).join("\n")}`,
        cfg.catalogBudget + order.length
      );
    },

    // Fire and forget: warm the query embedding while the decider runs, so the real search finds it cached.
    prefetch(query, projectIds) {
      const q = clean(query);
      const cl = clients();
      const ids = indexed(projectIds);
      if (!q || !cl || !ids.length) return;
      // The matrix may have been invalidated by a new file: rebuild it now, while the decider is still thinking.
      try {
        for (const id of ids) rag.warm?.(id, cfg.dims);
      } catch (error) {
        log({ event: "matrix_warm_failed", error: error?.message }); // the search itself would hit the same error and report it
      }
      cl.embed.embedQueries([q]).catch(() => {});
    },

    // -> { text, used: [{ file, where, score }], skipped: null | reason, ms }
    async retrieve({
      query,
      spoken = "", // the moment as spoken, embedded while the decider ran: stands in when `query`'s own vector is slow
      projectIds,
      deep = false,
      why = "",
      expand = null,
      minScore = 0,
      asOf = null,
      version = null,
      vectorless = false,
    }) {
      const t0 = now();
      const q = clean(query);
      const done = (r) => {
        log({ event: "retrieve", question: clip(q, 160), why, deep, ...r.log, ms: now() - t0 });
        const out = { text: "", used: [], skipped: null, ...r.out, ms: now() - t0 };
        // The embedding call broke (network, 401, 429, too slow) and nothing was found without it: that is
        // "the files were not searched", never "the files say nothing".
        if (r.log.embedError && !out.text) out.failed = true;
        return out;
      };
      const ids = indexed(projectIds);
      if (!q)
        return done({
          log: { mode: "skipped", reason: "empty_query" },
          out: { skipped: "empty_query" },
        });
      if (!ids.length)
        return done({ log: { mode: "skipped", reason: "no_index" }, out: { skipped: "no_index" } });
      const cl = clients();
      const lim = deep ? cfg.deep : cfg.fast;

      // queries: the moment itself, plus what the query model wrote (`expand`); the search waits for it unless
      // `queryWaitMs` caps the wait.
      // The moment's embedding starts at once (usually cached by the prefetch), so the written queries
      // only add their own embedding after them, and a slow query model costs nothing but its queries.
      const queries = [q];
      // What was said, rewritten without a model: identifiers split, filler dropped. It feeds the keyword search.
      const rewrite = cfg.fastQueryModel ? { queries: [], needsModel: true } : rewriteQuery(q);
      // The fast path never waits on the query model when the rewrite has enough to search; a paid-for expander
      // (`free`) and the deep path still use theirs.
      const useModel = expand && (expand.free || deep || rewrite.needsModel);
      for (const rq of rewrite.queries) if (rq && !queries.includes(rq)) queries.push(rq);
      // Every wait is cleared once it is no longer needed: a pending 2.5 s timer per search adds up.
      const timers = new Set();
      const timeout = (ms, value) =>
        new Promise((r) => {
          const t = setTimeout(() => (timers.delete(t), r(value)), ms);
          timers.add(t);
        });
      const clearTimers = () => {
        for (const t of timers) clearTimeout(t);
        timers.clear();
      };
      const embedOf = (texts) =>
        cl
          ? cl.embed.embedQueries(texts).then(
              (r) => ({ r }),
              (e) => ({ e })
            )
          : null;
      const slow = { e: { code: "slow" } };
      const rawEmbed = vectorless ? null : embedOf([q]);
      // The moment's vector is only "slow" once the search has nothing else to wait for: while the query model
      // is still writing, waiting for it costs nothing. Its deadline is embedWaitMs from the start, or
      // `embedGraceMs` after the query model settled when that is later. A vector that misses it still lands in
      // the embed client's cache for the next search.
      const nearEmbed =
        !vectorless && clean(spoken) && clean(spoken) !== q ? embedOf([clean(spoken)]) : null;
      const never = new Promise(() => {});
      const vectorWait = () =>
        rawEmbed
          ? Promise.race([
              rawEmbed,
              nearEmbed
                ? timeout(cfg.embedNearMs ?? 600, null)
                    .then(() => nearEmbed)
                    .then((x) => (x.r ? x : never))
                : never,
              timeout(
                Math.max(embedWaitMs - (now() - t0), written ? (cfg.embedGraceMs ?? 300) : 0),
                slow
              ),
            ])
          : null;
      // The query model starts at once, beside the moment's embedding; it is aborted when its answer is no longer wanted.
      const writing = useModel ? new AbortController() : null;
      const e0 = now();
      const written = useModel
        ? Promise.resolve()
            .then(() => expand(q, { signal: writing.signal }))
            .then(
              (r) => ({ r }),
              (e) => ({ e })
            )
        : null;
      // The slow things start together: the temporal router, one authoritative lookup per project, the moment's
      // embedding and the query writer. Waiting for each in turn made the search the sum of them; now it is the
      // slowest. The results are still used in the same order of preference (temporal, then the first project that
      // resolves), and the writer is cancelled when a temporal answer makes its queries pointless.
      const temporalP =
        temporalRouter && typeof temporalRouter.routeTemporalQuery === "function" && ids.length
          ? temporalRouter
              .routeTemporalQuery({ projectId: ids[0], projectIds: ids, query: q, asOf, version })
              .then(
                (trRes) =>
                  trRes && trRes.status === "RESOLVED" && (trRes.passages || trRes.evidence?.length)
                    ? trRes
                    : null,
                (e) => {
                  log({ event: "temporal_router_error", error: e.message });
                  return null;
                }
              )
          : Promise.resolve(null);
      const alsP =
        als && typeof als.lookup === "function" && ids.length
          ? Promise.all(
              ids.map((pid) =>
                Promise.resolve()
                  .then(() => als.lookup({ projectId: pid, query: q }))
                  .catch((e) => {
                    log({ event: "als_error", error: e.message });
                    return null;
                  })
              )
            )
          : Promise.resolve([]);
      const [temporalRouting, alsResults] = await Promise.all([temporalP, alsP]);
      // Phase 4: Authoritative Lookup Service (ALS), used only when there is no temporal routing.
      const authoritativeResult = temporalRouting
        ? null
        : (alsResults.find((r) => r && r.status === "RESOLVED" && r.facts?.length) ?? null);

      // Fast-path isolation for HISTORICAL_STATE and DIFF_EVOLUTION:
      // Never pollute a point-in-time or version-diff query with unrelated active vector chunks.
      if (
        temporalRouting &&
        temporalRouting.passages &&
        (temporalRouting.plan?.intent === "HISTORICAL_STATE" ||
          temporalRouting.plan?.intent === "DIFF_EVOLUTION")
      ) {
        const usedInfo = (temporalRouting.evidence || []).map((ev) => ({
          file: ev.source,
          where: `v${ev.version} (${ev.role})`,
          score: 1.0,
          kw: 0,
          temporal: true,
          role: ev.role,
          version: ev.version,
        }));
        const text = `Authoritative temporal passages from the USER's project files:\n\n${fenceRetrieved(temporalRouting.passages)}`;
        writing?.abort();
        clearTimers();
        return done({
          log: {
            mode: "temporal",
            embedMs: 0,
            expandMs: null,
            expandError: null,
            embedError: null,
            queries: [q],
            cost: 0,
            candidates: usedInfo.length,
            kept: usedInfo,
            chars: temporalRouting.passages.length,
            reason: null,
          },
          out: {
            text,
            queries: [q],
            cost: 0,
            expandMs: null,
            embedMs: 0,
            used: usedInfo,
            skipped: null,
            authoritative: temporalRouting,
            temporalRouting,
          },
        });
      }

      const weak = (best, embed) => {
        writing?.abort();
        clearTimers();
        const cost = embed.cost ?? 0;
        return done({
          log: {
            mode: embed.mode,
            embedMs: embed.ms,
            expandMs: null,
            expandError: expand ? "not_needed" : null,
            embedError: embed.error,
            queries,
            cost,
            best: Number(best.toFixed(3)),
            reason: "weak_match",
          },
          out: { skipped: "weak_match", queries, cost, expandMs: null, embedMs: embed.ms },
        });
      };
      // Unprompted look: only the moment's own words decide whether anything is close enough to look further,
      // so a moment with nothing in the files never waits for the query model.
      if (minScore && !temporalRouting && !authoritativeResult) {
        if (!rawEmbed) return weak(-1, { mode: "keyword", ms: null, error: null });
        const m0 = now();
        const raw = await vectorWait();
        const ms = now() - m0;
        const vec = raw.r?.vectors?.[0];
        let top = -1;
        if (vec) {
          const kwIds = cfg.scoreKeywordHits && rag.similarity ? [] : null;
          for (const pid of ids) {
            for (const h of rag.vector(pid, vec, 12)) top = Math.max(top, h.score);
            if (kwIds) {
              const hits = rag.keyword(pid, q, 12);
              if (hits.length)
                for (const s of rag.similarity(pid, hits, vec).values()) top = Math.max(top, s);
            }
          }
        }
        if (top < minScore)
          return weak(top, {
            mode: vec ? "hybrid" : "keyword",
            ms,
            error: raw.e?.code ?? raw.e?.message ?? null,
            cost: raw.r?.cost ?? 0,
          });
      }
      let expandMs = null;
      let expandCost = 0;
      let expandError = null;
      if (written) {
        const waitMs = deep ? cfg.queryWaitMs.deep : cfg.queryWaitMs.fast;
        const left = waitMs == null ? null : Math.max(0, waitMs - (now() - e0));
        const res = await (left == null ? written : Promise.race([written, timeout(left, null)]));
        if (!res) {
          expandError = "slow";
          writing.abort(); // its queries would arrive too late to be used
        } else if (res.e) {
          expandError = res.e.code ?? res.e.message ?? "error";
        } else {
          const got = res.r;
          const list = Array.isArray(got) ? got : (got?.queries ?? []);
          expandCost = got?.cost ?? 0;
          for (const x of list.slice(0, 3)) {
            const c = clean(x);
            if (c && !queries.includes(c)) queries.push(c);
          }
        }
        expandMs = now() - e0;
      }

      const keywordLists = [];
      const kwRank = new Map(); // chunk id -> best keyword rank
      for (const pid of ids)
        for (const query of queries) {
          const hits = rag.keyword(pid, query, 12);
          keywordLists.push(hits);
          hits.forEach((id, r) => kwRank.set(id, Math.min(kwRank.get(id) ?? 99, r)));
        }

      // vectors, but never let a slow embedding hold the card: keyword-only after embedWaitMs.
      // Written queries are embedded too only with `embedWritten`: the embedding call is a full round trip
      // (about a second) the moment's own prefetched vector does not pay; without it they search by keyword.
      const vectorLists = [];
      const vectorWeights = [];
      const cos = new Map(); // chunk id -> best cosine over all queries
      const near = new Set(); // chunks within `margin` of the best match of a query that found them
      let embedMs = vectorless ? 0 : null;
      let embedCost = 0;
      let mode = vectorless ? "vectorless_lexical" : "keyword";
      let embedError = null;
      if (cl && !vectorless) {
        const e0 = now();
        const [raw, extra] = await Promise.all([
          vectorWait(),
          queries.length > 1 && cfg.embedWritten
            ? Promise.race([embedOf(queries.slice(1)), timeout(embedWaitMs, slow)])
            : { r: { vectors: [] } },
        ]);
        embedMs = now() - e0;
        const vectors = [...(raw.r?.vectors ?? []), ...(extra.r?.vectors ?? [])];
        const written = (vi) => vi > 0 || !raw.r; // the moment's own vector is first, when it came back
        embedCost = (raw.r?.cost ?? 0) + (extra.r?.cost ?? 0);
        embedError = raw.e?.code ?? raw.e?.message ?? extra.e?.code ?? extra.e?.message ?? null;
        // A chunk only the keyword search found has no cosine yet: it is scored against the same vectors, so an
        // exact name or number outside the vector top 12 is judged on its meaning rather than dropped.
        const kwIds = cfg.scoreKeywordHits && rag.similarity ? [...kwRank.keys()] : [];
        for (const pid of ids)
          vectors.forEach((vec, vi) => {
            const hits = rag.vector(pid, vec, 12);
            vectorLists.push(hits.map((h) => h.id));
            vectorWeights.push(written(vi) ? cfg.writtenWeight : 1);
            const scores = new Map(hits.map((h) => [h.id, h.score]));
            const extra = kwIds.filter((id) => !scores.has(id));
            if (extra.length)
              for (const [id, s] of rag.similarity(pid, extra, vec)) scores.set(id, s);
            // "not far behind the best" is judged per query: a broad written query matching a general
            // passage well must not push out what the moment's own words matched
            const top = hits[0]?.score ?? -1;
            for (const [id, s] of scores) {
              cos.set(id, Math.max(cos.get(id) ?? -1, s));
              if (s >= top - cfg.margin) near.add(id);
            }
          });
        if (vectors.length) mode = "hybrid";
      }
      clearTimers(); // every wait has been decided

      const fused = rag.rrf([...vectorLists, ...keywordLists], {
        weights: [
          ...vectorWeights,
          ...keywordLists.map((_, li) => 0.8 * (li % queries.length ? cfg.writtenWeight : 1)),
        ],
      });
      const candidates = fused.length;
      const best = Math.max(-1, ...cos.values());
      // Unprompted look (the decider did not ask for the files): only when something matches this closely.
      if (minScore && best < minScore && !temporalRouting && !authoritativeResult)
        return done({
          log: {
            mode,
            embedMs,
            expandMs,
            expandError,
            embedError,
            queries,
            cost: expandCost + embedCost,
            best: Number(best.toFixed(3)),
            reason: "weak_match",
          },
          out: { skipped: "weak_match", queries, cost: expandCost + embedCost, expandMs, embedMs },
        });
      let kept = fused
        .filter((f) => {
          if (vectorless) return true;
          const c = cos.get(f.id) ?? -1;
          // close enough in meaning (and not far behind the best match), or it holds the very words asked for
          const exact = (kwRank.get(f.id) ?? 99) < cfg.strongKeyword;
          // the very words asked for count, but not when the meaning is far off (or there is no embedding to check)
          return (
            (c >= cfg.floor && near.has(f.id)) ||
            (exact && (mode === "keyword" || c >= cfg.keywordFloor))
          );
        })
        .slice(0, cfg.rerankPool);

      // Collapse near-identical chunks, keep one section from crowding out the other matches, and lift a chunk that
      // holds the very words asked over one that only sounds close.
      if (kept.length > 1) {
        const byId = new Map(kept.map((f) => [f.id, f]));
        const candidates = kept
          .map((f, i) => {
            const c = rag.chunk(f.id);
            if (!c) return null;
            const where =
              c.meta.page != null
                ? `p.${c.meta.page}`
                : c.meta.start != null
                  ? mmss(c.meta.start)
                  : c.meta.heading || "";
            return {
              id: f.id,
              file: c.file,
              where,
              text: c.text,
              rank: i,
              cos: cos.get(f.id) ?? null,
            };
          })
          .filter(Boolean);
        kept = rerankAndDedupe(candidates, { query }).map((c) => byId.get(c.id));
      }
      kept = kept.slice(0, lim.k);

      // Documents of different standing (a proposal, then what was built): a passage from an older one may be
      // outdated by a newer one the search ranked lower. The best match from each newer document is kept too,
      // newer documents come first, and each passage says which document it is, so the answer gives what is
      // true now. Files that are neither (a pricing sheet) keep their place and their plain label.
      const standing = standingMap(filesOf(ids));
      const fileNames = new Map();
      const fileOf = (id) => {
        if (!fileNames.has(id)) fileNames.set(id, rag.chunk(id)?.file ?? null);
        return fileNames.get(id);
      };
      const picked = [...kept];
      if (standing.size > 1 && kept.length) {
        const keptFiles = new Set(kept.map((f) => fileOf(f.id)));
        const lowest = Math.min(...[...keptFiles].map((n) => standing.get(n)?.order ?? Infinity));
        if (Number.isFinite(lowest))
          for (const [name, s] of standing) {
            if (s.order <= lowest || keptFiles.has(name)) continue;
            const extra = fused.find((f) => {
              if (kept.includes(f) || fileOf(f.id) !== name) return false;
              const c = cos.get(f.id) ?? -1;
              const exact = (kwRank.get(f.id) ?? 99) < cfg.strongKeyword;
              return c >= cfg.floor - cfg.newerSlack || (exact && mode === "keyword");
            });
            if (extra) picked.push(extra);
          }
        // most trusted first, in the places ranked files held (unranked files keep theirs)
        const slots = picked.flatMap((f, i) => (standing.has(fileOf(f.id)) ? [i] : []));
        const ranked = slots
          .map((i) => picked[i])
          .sort((a, b) => standing.get(fileOf(b.id)).order - standing.get(fileOf(a.id)).order);
        slots.forEach((slot, j) => (picked[slot] = ranked[j]));
      }

      // Deduplicate chunks already covered by temporalRouting / authoritativeResult, and
      // suppress lower-standing "proposal" chunks when an authoritative "built" feature already resolved.
      const authChunkIds = new Set([
        ...(temporalRouting?.evidence || []).map((ev) => ev.chunk_id).filter(Boolean),
        ...(authoritativeResult?.facts || []).map((f) => f.chunk_id).filter(Boolean),
      ]);
      const authSources = new Set([
        ...(temporalRouting?.evidence || []).map((ev) => ev.source).filter(Boolean),
        ...(authoritativeResult?.facts || []).map((f) => f.source_name).filter(Boolean),
      ]);
      const authHasBuiltDoc = [...authSources].some((src) => standing.get(src)?.kind === "built");

      let used = 0;
      const parts = [];
      const usedInfo = [];
      const shownStandings = new Map();
      // When authoritative evidence resolved, cap supporting vector hits to stay compact and avoid noise
      const supportingCharLimit =
        temporalRouting?.evidence?.length || authoritativeResult?.facts?.length
          ? Math.min(lim.chars, 1600)
          : lim.chars;

      for (const f of picked) {
        if (authChunkIds.has(f.id)) continue;
        const c = rag.chunk(f.id);
        if (!c) continue;
        const s = standing.get(c.file);
        // Suppress lower-standing original proposal chunks when authoritative as-built evidence already answered the feature
        if (authHasBuiltDoc && s?.kind === "proposal") continue;
        const where =
          c.meta.page != null
            ? `p.${c.meta.page}`
            : c.meta.start != null
              ? mmss(c.meta.start)
              : c.meta.heading || "";
        const body = clip(c.text, 900);
        if (used + body.length > supportingCharLimit && parts.length) break;
        used += body.length;
        if (s) shownStandings.set(c.file, s);
        parts.push(
          `[${c.file}${where ? ` · ${where}` : ""}${s ? ` · ${passageTag(s)}` : ""}]\n${body}`
        );
        usedInfo.push({
          file: c.file,
          fileId: c.file_id,
          page: c.meta.page ?? null,
          where,
          snippet: clip(c.text, 160),
          score: Number((cos.get(f.id) ?? 0).toFixed(3)),
          kw: kwRank.get(f.id) ?? null,
          ...(s ? { doc: s.kind, docOrder: s.order, addedNewer: !kept.includes(f) } : {}),
        });
      }
      const note = precedenceNote([...shownStandings.values()]);
      let recencyAnchor = "";
      if (temporalRouting && temporalRouting.passages) {
        const clippedTemporal = clip(temporalRouting.passages, Math.max(lim.chars, 3800));
        parts.unshift(clippedTemporal);
        if (temporalRouting.evidence && temporalRouting.evidence.length) {
          for (let i = temporalRouting.evidence.length - 1; i >= 0; i--) {
            const ev = temporalRouting.evidence[i];
            usedInfo.unshift({
              file: ev.source,
              where: `v${ev.version} (${ev.role})`,
              score: 1.0,
              kw: 0,
              temporal: true,
              role: ev.role,
              version: ev.version,
            });
          }
          if (parts.length > 1) {
            const primary = temporalRouting.evidence[0];
            recencyAnchor = `[PRECEDENCE REMINDER: Use the authoritative ${primary.source} (v${primary.version}) specification above as the current ground truth if any supporting passage disagrees.]`;
          }
        }
      } else if (authoritativeResult && authoritativeResult.facts?.length) {
        for (let i = authoritativeResult.facts.length - 1; i >= 0; i--) {
          const fact = authoritativeResult.facts[i];
          const authHeader = `[CANONICAL AUTHORITATIVE: ${authoritativeResult.feature.canonical_name} (v${authoritativeResult.version.version}) · ${fact.source_name}]`;
          const body = clip(fact.text, 900);
          parts.unshift(`${authHeader}\n${body}`);
          usedInfo.unshift({
            file: fact.source_name,
            where: `canonical v${authoritativeResult.version.version}`,
            score: 1.0,
            kw: 0,
            authoritative: true,
          });
        }
        if (parts.length > authoritativeResult.facts.length) {
          recencyAnchor = `[PRECEDENCE REMINDER: Use the CANONICAL AUTHORITATIVE specification above as the current ground truth if any supporting passage disagrees.]`;
        }
      }

      if (recencyAnchor) parts.push(recencyAnchor);

      const text = parts.length
        ? `Passages from the USER's project files that match this moment (use them when they answer it; say where a fact comes from in plain words, like "from the pricing sheet"; never quote a path):\n\n${note ? `${note}\n\n` : ""}${fenceRetrieved(parts.join("\n\n"))}`
        : "";
      return done({
        log: {
          mode,
          embedMs,
          expandMs,
          expandError,
          embedError,
          queries,
          cost: expandCost + embedCost,
          candidates,
          kept: usedInfo,
          chars: used,
          reason: parts.length ? null : candidates ? "below_floor" : "no_match",
        },
        out: {
          text,
          queries,
          cost: expandCost + embedCost,
          expandMs,
          embedMs,
          used: usedInfo,
          skipped: parts.length ? null : candidates ? "below_floor" : "no_match",
          authoritative: authoritativeResult || (temporalRouting?.plan ? temporalRouting : null),
          temporalRouting: temporalRouting || null,
        },
      });
    },
  };
}

module.exports = { createRetriever, clean };
