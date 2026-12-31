// The card-per-topic decider: what one batch of new lines is worth. Spacing, the echo check, the decider call, the
// duplicate / update rules, and starting (or redoing) the card.
const { speakerLabel, clip } = require("../core/decision/buildState");
const { decide, checkProjectNeed } = require("../core/decision");
const { isDuplicate, sameTopic, isContinuation } = require("../core/decision/duplicateGuard");
const { toUtterances, realQuestion, questionish } = require("../core/transcript/utterances");
const { isCandidate } = require("../core/transcript/addressed");
const { looksUnfinished, isHoldingReply, isCorrection } = require("../core/transcript/turnShape");
const { echoesCard, claimsToCheck } = require("../core/transcript/echo");
const {
  MAIN,
  MAX_TIMINGS,
  MAX_CARD_MEMORY,
  ANSWERS,
  SKIP_REASON,
  UNJUDGED,
} = require("./engineShared");

function createEngineDecision({
  live, // { session, writer, decideOff }: the engine's current values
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
}) {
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
  const ANSWERING_WINDOW_MS = 30000;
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
    if (hit) return { userText, cardText: texts[hit.index], score: hit.score };
    // Answering the very question the card on screen is about: nobody from the other side spoke since. The USER has the
    // facts in front of them ("Unlimited is not something we can do"); only a figure of their own is worth a check.
    const last = cards.at(-1);
    const heard = s.transcript.filter((x) => !x.noise && x.source !== "mic").at(-1);
    return last.askedSeg >= 0 &&
      now() - last.shownAt < ANSWERING_WINDOW_MS &&
      heard?.id <= last.askedSeg &&
      !userText.includes("?") &&
      !claimsToCheck(userText, texts.at(-1)).length
      ? { userText, cardText: texts.at(-1), score: 1 }
      : null;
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
    const cooldownMs = hasIndex() ? decisionCfg.checkGapMs : decisionCfg.cooldownMs;
    // A question is the moment a card is most wanted: it is judged at once, not after the cooldown or the user's
    // words. D1's "already handled" still keeps it from repeating a card that answered it.
    const askedBy = fresh.findLast(
      (seg) => !seg.noise && seg.source !== "mic" && isCandidate(seg.text, userNames())
    );
    const asking = !!askedBy;
    {
      // A statement is only checked silently against the files, on its own clock; a question is judged at once.
      const last = hasIndex() ? s.lastCheckAt : s.lastRunAt;
      const sinceCard = last == null ? Infinity : now() - last;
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
      settings: { ...decisionSettings(), userNames: userNames(), nearby: hasNearby(s) },
      othersAsk: asking,
      projectFiles: [
        ...(hasIndex() ? (rag.catalogLines?.() ?? []) : []),
        ...(hasLocalCode() ? (localCode.deciderCatalogLines?.() ?? []) : []),
      ],
      profileBlocks: rag?.catalogMode?.() === "profile",
      signals: {
        // The speaker paused mid-thought ("…expected from the."): D1 may wait for the rest (recheck).
        endpoint: !looksUnfinished(fresh.filter((x) => !x.noise).at(-1)?.text ?? ""),
        userSpeaking: s.userSpeaking,
        sinceLastCardMs: hasIndex() || s.lastRunAt == null ? null : now() - s.lastRunAt, // with files: spaced above
        waitedMs: ctx.waitedMs,
      },
    };

    // Warm the project search while the decider thinks (about a second): its embedding is then ready when it says "needs the files".
    // For a question from someone else: that speaker's own run of lines up to it, not the talk it was batched with.
    const ask = askedBy && {
      text: fresh
        .slice(
          fresh.findLastIndex(
            (x, i) =>
              i < fresh.indexOf(askedBy) && !x.noise && speakerLabel(x) !== speakerLabel(askedBy)
          ) + 1
        )
        .filter((x) => !x.noise && speakerLabel(x) === speakerLabel(askedBy))
        .map((x) => x.text)
        .join(" "),
    };
    const momentText = askedBy ? `${speakerLabel(askedBy)}: ${ask.text}` : newText;
    if (hasIndex()) rag.prefetch(momentText);
    if (askedBy && s.model && !live.decideOff) planAhead(s, momentText, ask.text);
    const started = now();
    setBusy(s, 1);
    const decision = await decide({ input, client: s.d1, cfg: decisionCfg }).finally(() =>
      setBusy(s, -1)
    );
    const finished = now();
    // The meeting ended while D1 was thinking: its answer belongs to nobody.
    if (live.session !== s) return null;
    // What D1 said about who has to answer these lines: the guard goes by it too.
    const waiting = decision.raw?.waiting;
    if (waiting != null)
      for (const x of fresh)
        if (x.source !== "mic") {
          x.waiting = Math.max(x.waiting ?? 0, waiting);
          x.act = Math.max(x.act ?? 0, decision.raw.act ?? 0);
        }
    if (decision.error) reportProblem(s, "d1", decision.error.status);
    else if (decision.latency.gateMs != null) reportProblem(s, "d1", 0);

    // An update check that found nothing to replace judged nothing else: the text stays pending
    // for when the cooldown ends.
    const unjudged = decision.updateCheck && decision.kind === "wait";
    // The decider failed: judge these lines once more (a question or not), or nobody ever looks at them again.
    const retry = !!decision.error && (s.retriedSeg ?? -1) < fresh[0].id;
    if (retry) s.retriedSeg = lastId;
    if (decision.kind !== "recheck" && !unjudged && !retry) s.lastDecidedId = lastId;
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
      ask ??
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
    // The same person goes on with their question ("…and also, are you seeing it at the ports?") and nobody has said
    // anything back: one card for the whole question, redone in place.
    if (decision.kind === "run" && !decision.cancelJobId && askedBy) {
      const last = s.cards.at(-1);
      if (
        last?.askedSeg >= 0 &&
        now() - last.shownAt < decisionCfg.questionJoinMs &&
        s.transcript.every(
          (x) =>
            x.id <= last.askedSeg ||
            x.noise ||
            speakerLabel(x) === speakerLabel(askedBy) ||
            isHoldingReply(x.text) ||
            x.text.split(/\s+/).length < 4
        )
      ) {
        decision.cancelJobId = last.jobId;
        decision.timing = "supersede";
        decision.reasons = [...(decision.reasons ?? []), "question_goes_on"];
      }
    }
    // The same subject again within a minute, or a short follow-up ("can you please check?") right after a card: the
    // card on screen is redone in place with the new words, never a second card for the same thing.
    // With files, only a question gets a card at all: a statement is checked silently and never redoes one.
    if (decision.kind === "run" && !decision.cancelJobId && (asking || !hasFiles())) {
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
    if (decision.kind !== "run") {
      s.ahead?.abort();
      s.ahead = null;
    }
    if (decision.kind === "run") {
      // The card being redone: still running, or shown a moment ago. Its moment and the new words are judged together.
      const oldCard = decision.cancelJobId
        ? s.cards.find((c) => c.jobId === decision.cancelJobId)
        : null;
      // More words on a question that already has its card belong to that answer; more words on a remark are a remark.
      const onQuestion = asking || oldCard?.askedSeg >= 0;
      const statement =
        !onQuestion && decision.trigger !== "explicit" && !decision.needs?.screenshot && hasFiles();
      const checkedBefore = s.lastCheckAt;
      if (statement) s.lastCheckAt = finished;
      else s.lastRunAt = finished;
      // A replaced analysis is cancelled and its card dropped; the new one stands in its place.
      const jobsBefore = s.jobs;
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
          // Nor does an unasked one: measured on real meetings (2026-12), a search added 8-13 s before the first
          // word and those cards were mostly background nobody asked for. Help and typed questions keep it.
          web:
            webOn() &&
            decision.trigger === "explicit" &&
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
          focus: oldCard?.focus ? `${oldCard.focus} ${momentText}` : momentText,
          contextSeconds: decision.contextSeconds,
          ...(decision.cancelJobId ? { replaces: decision.cancelJobId } : {}),
          ...(askedBy ? { stale: () => tooLate(s, askedBy.id) } : {}),
          // Nobody asked anything: the only card worth making says that something stated does not match the files, or
          // adds what they hold on a problem just described. Checked without showing anything until it finds one.
          // Someone put a question to the USER: one short prompt made for exactly that.
          ...(onQuestion && ANSWERS.has(decision.deliverable) ? { deliverable: "reply" } : {}),
          ...(statement
            ? {
                deliverable: "check",
                silentSkip: true,
                project: true,
                shownBodies: () => s.cards.map((c) => c.body ?? ""),
              }
            : {}),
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
          if (live.writer) {
            const w0 = now();
            spec.queriesP = writeQueries(spec)(spec.focus).then((r) => ({ ...r, ms: now() - w0 }));
          }
        }
        const handle = startAnswer(s, job, spec);
        // Nothing in it to check: no model was asked, so the next remark does not wait out the gap.
        if (statement)
          void handle.done.then((r) => {
            if (r?.reason === "nothing to check against" && s.lastCheckAt === finished)
              s.lastCheckAt = checkedBefore;
          });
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
          focus: clip(oldCard?.focus ? `${oldCard.focus} ${momentText}` : momentText, 1200),
          askedSeg: askedBy?.id ?? oldCard?.askedSeg ?? -1, // the question it answers: the guard makes no second card for it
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
    if (retry) return { kind: "defer", retryAfterMs: 50 };
    if (unjudged) {
      const left = decisionCfg.cooldownMs - (now() - s.lastRunAt);
      return { kind: "defer", retryAfterMs: Math.max(left, 0) + 50 };
    }
    return decision;
  }

  return { runDecision };
}

module.exports = { createEngineDecision };
