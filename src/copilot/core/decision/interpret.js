// Turns D1's answers into a decision. Pure and deterministic: all policy (quiet level, cooldown,
// thresholds, fallbacks) lives here so it can be tuned and unit tested without calling the model.
// Anything missing or malformed means "wait": proactive calls fail quietly, never guess.
const isProb = (v) => typeof v === "number" && v >= 0 && v <= 1;
const noulOf = (answers, name) => {
  const a = answers?.[name];
  return a?.type === "noul" && isProb(a.noul) ? a.noul : null;
};
// Returns the chosen option only if it is one we offered.
const choiceOf = (answers, name, offered) => {
  const a = answers?.[name];
  if (a?.type !== "choice" || !a.probabilities || !(a.choice in offered)) return null;
  return {
    key: a.choice,
    entry: offered[a.choice],
    p: a.probabilities[a.choice] ?? 0,
    confidence: isProb(a.confidence) ? a.confidence : 0,
    probabilities: a.probabilities,
  };
};
const pct = (v) => Math.round(v * 100);
const RICH = new Set(["diagram", "document"]);
const PLAIN = ["quick_answer", "explanation", "talking_points"];
const top = (probabilities, keys) =>
  keys.filter((k) => k in probabilities).sort((a, b) => probabilities[b] - probabilities[a])[0];

const NO_NEEDS = { web: false, project: false, pastMeetings: false, screenshot: false };

function runDecision({ cfg, plan, answers, explicit, act, kind, cancelJobId, reasons, raw }) {
  const kinds = answers.kind;
  const offers = [];
  if (RICH.has(kind) && !explicit) {
    const p = kinds?.probabilities?.[kind] ?? 0;
    if (p < cfg.proactiveRichMin) {
      if (p >= cfg.offerMin) offers.push(kind); // a button, not a call
      reasons.push(
        `${kind} ${pct(p)}% < ${pct(cfg.proactiveRichMin)}%: ${p >= cfg.offerMin ? "offered" : "dropped"}`
      );
      kind = top(kinds.probabilities, PLAIN) ?? "quick_answer";
    }
  }
  const needs = { ...NO_NEEDS };
  for (const { name, key } of plan.needs) {
    const p = noulOf(answers.raw, name);
    if (p != null && p >= cfg.needThreshold[key]) {
      needs[key] = true;
      reasons.push(`${key} ${pct(p)}%`);
    }
  }
  const tier = RICH.has(kind) ? "reasoning" : "fast";
  reasons.push(`${kind}, ${tier}`);
  return {
    kind: "run",
    trigger: explicit ? "explicit" : "proactive",
    timing: cancelJobId ? "supersede" : "now",
    cancelJobId,
    deliverable: kind,
    offers,
    tier,
    needs,
    thread: { kind: "main" },
    contextSeconds: cfg.contextSeconds[tier],
    confidence: explicit ? 1 : act,
    reasons,
    raw,
  };
}

function interpret(rawAnswers, plan, ctx, cfg) {
  const asked = noulOf(rawAnswers, "asked_of_assistant");
  const relation = plan.askedRelation ? choiceOf(rawAnswers, "relation", plan.relation) : null;
  const relEntry =
    relation && relation.confidence >= cfg.choiceMinConfidence ? relation.entry : null;
  // "Explicit" bypasses every quiet rule, so the model's word is not enough: the USER must have
  // spoken in new_text (an earlier request in the context can fool D1).
  const explicit = ((asked ?? 0) >= cfg.explicitThreshold || !!ctx.addressed) && !!ctx.userInNew;
  const raw = {
    asked_of_assistant: asked,
    act: noulOf(rawAnswers, "act"),
    relation: relation && [relation.key, relation.p],
  };
  // Older responses lack the newer questions: neutral values leave the old behaviour.
  const answerable = noulOf(rawAnswers, "answerable") ?? 1;
  const alreadyAnswered = noulOf(rawAnswers, "already_answered") ?? 0;
  const gap = noulOf(rawAnswers, "gap") ?? 0;
  raw.answerable = answerable;
  raw.alreadyAnswered = alreadyAnswered;
  raw.gap = gap;
  raw.waiting = noulOf(rawAnswers, "waiting");
  const reasons = [];
  const supersede =
    relEntry?.kind === "supersede" && relation.p >= cfg.replaceMin ? relEntry.jobId : undefined;
  if (supersede) reasons.push(`redoes ${supersede}`);
  if (explicit) reasons.push(`user asked the assistant (${pct(asked)}%)`);

  // Someone only answering or buying time: nothing new to judge, and never a change to a card.
  if (!explicit && relEntry?.kind === "reply" && relation.p >= cfg.alreadyHandledThreshold)
    return { kind: "wait", reasons: [...reasons, `reply ${pct(relation.p)}%`], raw };

  // Inside the cooldown with a running analysis: only an outright request or a change to it counts.
  if (ctx.updateCheck) {
    if (asked == null && !relation)
      return { kind: "wait", reasons: ["invalid_answer:update_check"], raw };
    const u = {
      cfg,
      plan,
      answers: { kind: null, raw: rawAnswers },
      explicit,
      act: 1,
      kind: "quick_answer",
      cancelJobId: supersede,
      reasons,
      raw,
    };
    if (explicit || supersede) return { ...runDecision(u), updateCheck: true };
    return {
      kind: "wait",
      updateCheck: true,
      reasons: [`cooldown: no change to the running analysis, asked ${pct(asked ?? 0)}%`],
      raw,
    };
  }

  const substance = noulOf(rawAnswers, "act");
  const chatter = noulOf(rawAnswers, "chatter");
  const act = substance == null || chatter == null ? null : substance * (1 - chatter);
  raw.act = act;
  const complete = noulOf(rawAnswers, "complete");
  raw.complete = complete;
  const kind = choiceOf(rawAnswers, "kind", Object.fromEntries(plan.kinds.map((k) => [k, k])));
  if (act == null || complete == null || asked == null || !kind)
    return {
      kind: "wait",
      reasons: [
        "invalid_answer:" +
          (act == null
            ? "act/chatter"
            : complete == null
              ? "complete"
              : asked == null
                ? "asked_of_assistant"
                : "kind"),
      ],
      raw,
    };

  const unfinished = !(ctx.signals.endpoint || complete >= cfg.textCompleteThreshold);
  // A question that is out already is not held back for the words trailing after it: when they turn out to matter, the
  // card is redone in its place (a real call waited 7.8 s on "So what is the function? I mean what").
  const canWait =
    unfinished && !ctx.questionOut && (ctx.signals.waitedMs ?? 0) < cfg.maxWaitForCompleteMs;
  const recheck = (why) => ({
    kind: "recheck",
    recheckAfterMs: cfg.recheckAfterMs,
    reasons: [...reasons, `act ${pct(act)}%`, why],
    raw,
  });
  reasons.unshift(`act ${pct(act)}%`);
  const chosen =
    kind.confidence >= cfg.choiceMinConfidence ? kind.key : top(kind.probabilities, plan.kinds);
  const go = (extra = {}) =>
    runDecision({
      cfg,
      plan,
      answers: { kind, raw: rawAnswers },
      explicit,
      act,
      kind: chosen,
      cancelJobId: supersede,
      reasons,
      raw,
      ...extra,
    });

  if (explicit) return canWait ? recheck(`unfinished (complete ${pct(complete)}%)`) : go();

  // Holding is for other people's words while the user talks; the user's own lines are judged.
  if (ctx.signals.userSpeaking && cfg.holdWhileUserSpeaking && !ctx.userInNew)
    return { kind: "wait", reasons: [...reasons, "user_speaking"], raw };
  // New words that change a running analysis redo it, whatever else they are worth.
  if (supersede) return go();
  if (
    !ctx.othersAsk &&
    ctx.signals.sinceLastCardMs != null &&
    ctx.signals.sinceLastCardMs < cfg.cooldownMs
  )
    return { kind: "wait", reasons: [...reasons, "cooldown"], raw };
  const waitingMin = act >= cfg.surelyWorth ? cfg.waitingMinWorth : cfg.waitingMin;
  if (ctx.othersAsk && raw.waiting != null && raw.waiting < waitingMin)
    return { kind: "wait", reasons: [...reasons, `not for the user ${pct(raw.waiting)}%`], raw };
  if (alreadyAnswered >= cfg.alreadyAnsweredThreshold)
    return {
      kind: "skip",
      reasons: [...reasons, `already_answered ${pct(alreadyAnswered)}%`],
      raw,
    };
  // "Not answerable by a short fact" holds back statements; a real question is answered, at the depth it needs.
  const needsGap = answerable < cfg.answerableMin && !ctx.questionInNew;
  if (needsGap && gap < cfg.gapMin)
    return { kind: "wait", reasons: [...reasons, "not_answerable"], raw };
  // The USER is clearly expected to answer: a card is worth it well below the usual bar, only small talk is not.
  const expected = ctx.othersAsk && raw.waiting >= cfg.surelyWaiting;
  // Probably expected (a waiting under waitingMin has returned above), and it is a question: a lower bar too.
  const likely = ctx.othersAsk && ctx.questionInNew && raw.waiting != null;
  const usual = cfg.actThreshold[ctx.settings.quiet];
  const bar = expected
    ? cfg.actWhenAsked
    : likely
      ? Math.min(cfg.actWhenLikelyAsked, usual)
      : usual;
  if (act < bar) {
    // Half a sentence scores low only because it is half a sentence: look again when it ends.
    if (canWait && act >= bar * cfg.recheckBarFactor)
      return recheck(`unfinished (complete ${pct(complete)}%)`);
    return { kind: "wait", reasons: [...reasons, `below_bar_${ctx.settings.quiet}`], raw };
  }
  if (relEntry?.kind === "covered" && relation.p >= cfg.alreadyHandledThreshold)
    return { kind: "skip", reasons: [...reasons, `already_handled ${pct(relation.p)}%`], raw };
  if (canWait) return recheck(`unfinished (complete ${pct(complete)}%)`);
  return go();
}

// A refused key or an empty account: every call would fail the same way, so nothing runs (the banner says why).
const REFUSED_STATUS = new Set([401, 402, 403]);

// D1 unreachable: an explicit request still runs with default settings. An unprompted moment does NOT: a card
// nobody judged is how 26 of 64 cards in one meeting came about (focus plan R3). The moment waits for the next
// line; a real question from it still lands in the Skipped box (engine UNJUDGED). The extra reasons say why.
function fallbackDecision(explicit, errorCode, ctx = {}, status = null) {
  const reasons = [`decision_unavailable:${errorCode}`];
  if (!explicit) {
    const held = REFUSED_STATUS.has(status)
      ? "key_refused"
      : ctx.running?.length
        ? "analysis_running"
        : ctx.signals?.userSpeaking && !ctx.userInNew
          ? "user_speaking"
          : null;
    return { kind: "wait", reasons: held ? [...reasons, held] : reasons };
  }
  return {
    kind: "run",
    trigger: explicit ? "explicit" : "proactive",
    timing: "now",
    deliverable: "quick_answer",
    offers: [],
    tier: "fast",
    needs: { ...NO_NEEDS },
    thread: { kind: "main" },
    contextSeconds: 120,
    confidence: explicit ? 1 : 0.5,
    reasons: [...reasons, "default settings"],
  };
}

module.exports = { interpret, fallbackDecision };
