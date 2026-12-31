// One answer = one card: build the context pack, stream the main model, report card events.
// Electron-free. A proactive failure is reported as an event only (the UI decides to show nothing);
// every call can be cancelled.
const { buildAnswerMessages } = require("../core/answer/contextPack");
const { parseAnswer, conflictHolds, nothingKnown } = require("../core/answer/parseAnswer");
const {
  dropUserPromises,
  dropFileTalk,
  hideLimits,
  noteUnconfirmed,
  saysNothing,
} = require("../core/answer/userPromises");
const { unsupportedFigures } = require("../core/answer/figures");
const { checkable } = require("../core/answer/checkable");
const {
  ensureSentenceCompletion,
  ensureQuestionCompletion,
} = require("../core/answer/sentenceCompletion");

// True while a proactive answer could still be a SKIP: nothing yet, or a prefix of "SKIP" ("S", "SK", "SKI").
// Text that starts with SKIP itself is caught by parseAnswer.
const maybeSkip = (text) => {
  const head = String(text ?? "")
    .trimStart()
    .slice(0, 4)
    .toUpperCase();
  return head.length < 4 && "SKIP".startsWith(head);
};

// The numbered passage headers the prompt carried: "[S2 · other.md · Refund]" -> { S2: "other.md · Refund" }.
function passageRefsOf(messages) {
  const c = messages?.[1]?.content;
  const text = String(
    Array.isArray(c) ? (c.find((x) => x.type === "text")?.text ?? "") : (c ?? "")
  );
  const refs = {};
  for (const m of text.matchAll(/(?:^|\n)\[(S\d+) · ([^\]\n]+)\]/g)) refs[m[1]] = m[2];
  return refs;
}

const { SEARCH_FAILED_CAVEAT } = require("./engineShared");
const CHECK_STALE_MS = 30000; // an unasked check ready later than this is dropped
const clip6 = (body) =>
  body.split("\n")[0].replace(/[*>]/g, "").trim().split(/\s+/).slice(0, 6).join(" ");

function createAnswerRunner({ model, emit = () => {}, now = Date.now }) {
  // job: { id, deliverable, tier, web, proactive, focus, context: {meeting, summary, transcript, contextSeconds, thread} }
  function run(job) {
    const ctl = new AbortController();
    const t0 = now();
    const base = {
      id: job.id,
      deliverable: job.deliverable,
      tier: job.tier,
      web: job.web,
      proactive: job.proactive,
      label: job.label,
      auto: job.auto,
      deep: job.deep,
      of: job.of,
      attachmentName: job.attachmentName,
      ...(job.replaces ? { replaces: job.replaces } : {}), // an update of that card: shown in its place
    };
    // Every card shows at once, so the user sees the copilot working; a proactive one that turns out to be a SKIP
    // stays as a one-line "skipped: <reason>" (its text never streams while it could still be "SKIP").
    let started = false;
    let stale = false; // the moment passed while the card was being written: it is never shown
    let streamed = false; // answer text has reached the window
    let firstVisibleMs = null; // when the answer's first words reached the window (latency report)
    let searchFailed = false;
    let files = job.attachmentName ? [job.attachmentName] : [];
    let fileRefs = [];
    const start = () => {
      if (started) return;
      started = true;
      emit({
        type: "card_start",
        ...base,
        focus: job.focus,
        attachmentName: job.attachmentName,
        files: files.length ? files : job.attachmentName ? [job.attachmentName] : [],
        ...(fileRefs.length ? { fileRefs } : {}),
      });
    };
    // A fact-check of what the USER said aloud stays invisible unless it finds something wrong.
    if (!job.silentSkip) start();
    // `prepare` (the project search) runs first and adds `passages`; the build and the model call follow.
    const build = (extra = {}) =>
      buildAnswerMessages({
        deliverable: job.deliverable,
        web: job.web,
        typed: job.typed,
        proactive: job.proactive,
        deep: job.deep,
        focus: job.focus,
        now: t0,
        ...job.context,
        ...extra,
      });
    let grounding = null; // where the answer came from (set by `prepare`): shown in the card's evidence drawer
    let given = null; // the text its figures are checked against; null when it also saw a picture
    let passageRefs = {}; // "S1" -> "plans.md · p.1": what each numbered passage in the prompt was
    const GLANCE = new Set([
      "quick_answer",
      "explanation",
      "talking_points",
      "closing",
      "verify",
      "help",
      "check",
    ]);
    const glanceOpt = {
      get glance() {
        return GLANCE.has(deliverable);
      },
    };
    let deliverable = job.deliverable; // `prepare` may turn a card the files cannot answer into gap questions
    let cancelled = false;
    let settled = false;
    // Without a search the model is called at once (synchronously); with one, after the passages are found.
    // A screen note and screenshot (`job.getScreen`, async) are read just before the model call, so a slow
    // search never leaves the answer with a picture that is older than it has to be.
    const go = (extra) => {
      if (!job.getScreen) return goWith(extra, null);
      let sc;
      try {
        sc = job.getScreen();
      } catch (error) {
        sc = null;
      }
      // A plain note is ready now (the model is called at once); a screenshot is awaited.
      return typeof sc?.then === "function"
        ? sc.catch(() => null).then((screen) => goWith(extra, screen))
        : goWith(extra, sc);
    };
    // The same words while the card is written and when it is done: "I will check X" is a private "Not confirmed: X" from
    // the start. A live card never talks about the files; an asked Help card keeps such a line when it is all there is.
    const tidy = (body) =>
      job.proactive || ["help", "reply"].includes(deliverable)
        ? hideLimits(dropFileTalk(dropUserPromises(noteUnconfirmed(body))))
        : dropUserPromises(body);
    const goWith = (extra, screen) => {
      {
        if (cancelled) return null;
        const extraFiles = extra?.files ?? [];
        files = Array.from(
          new Set([...(job.attachmentName ? [job.attachmentName] : []), ...extraFiles])
        );
        fileRefs = Array.isArray(extra?.fileRefs) ? extra.fileRefs : [];
        if (extra?.deliverable) deliverable = extra.deliverable;
        grounding = extra?.grounding ?? null;
        searchFailed = !!extra?.searchFailed;
        const web = job.web && extra?.web !== false; // `prepare` may find the answer needs no web search
        if (
          job.deliverable === "check" &&
          !extra?.planned &&
          !checkable(job.focus, extra?.passages)
        ) {
          settled = true;
          emit({
            type: "card_skip",
            id: job.id,
            reason: "nothing to check against",
            shown: false,
            silent: true,
          });
          return { skipped: true, reason: "nothing to check against" };
        }
        const messages = build({
          passages: extra?.passages ?? "",
          meetingMemory: extra?.meetingMemory ?? "",
          workspace: extra?.workspace ?? "",
          deliverable,
          caveat: extra?.caveat ?? "",
          screen: screen?.text ?? "",
          screenImage: !!screen?.image,
          web,
          ...(extra?.context ?? {}), // the gatherer read the sources itself: it drops the standing overviews
        });
        if (screen?.image)
          messages[1] = {
            ...messages[1],
            content: [
              { type: "text", text: messages[1].content },
              { type: "image_url", image_url: { url: screen.image } },
            ],
          };
        passageRefs = passageRefsOf(messages);
        given = screen?.image ? null : messages.map((m) => m.content).join("\n");
        return model({
          messages,
          tier:
            job.tier !== "deep" && (deliverable === "reply" || deliverable === "help")
              ? "live"
              : job.tier,
          web,
          model: job.model,
          signal: ctl.signal,
          onDelta: (text) => {
            if (cancelled) return;
            const a = parseAnswer(text, glanceOpt);
            if (a.skip || job.silentSkip || stale) return; // the call is finished off below
            // A live answer opens with its private FACTS line: nothing shows before the title.
            if (/^\s*F/.test(text) && !/TITLE:[^\n]*\n/i.test(text)) return;
            // A proactive card streams as soon as its first words show it is not a SKIP (a late SKIP removes it,
            // see below). Waiting for the whole answer used to hide every card until it was finished.
            // (Also for a web card that is already shown: "SK" on its way to "SKIP" is never displayed.)
            // The body can turn out to be a SKIP too, after a title: the title alone never shows.
            if (job.proactive && (maybeSkip(text) || maybeSkip(a.body))) return;
            if (deliverable === "reply" && (nothingKnown(text) || saysNothing(a.body))) return;
            if (!streamed && job.stale?.()) {
              stale = true;
              return;
            }
            start();
            if (!streamed) {
              streamed = true;
              firstVisibleMs = now() - t0;
            }
            emit({
              type: "card_update",
              id: job.id,
              ...a,
              body: tidy(a.body) || a.body,
              attachmentName: job.attachmentName,
              files,
              ...(fileRefs.length ? { fileRefs } : {}),
            });
          },
        })
          .then(async (r) => {
            settled = true;
            if (cancelled) return null;
            const a = parseAnswer(r.text, glanceOpt);
            if (stale || (!streamed && job.stale?.())) {
              emit({ type: "card_skip", id: job.id, reason: "user_answered", shown: started });
              return { skipped: true, reason: "user_answered" };
            }
            // Cut off by the token cap: an unfinished card is worse than none when nobody asked for it, unless the
            // user is already reading it (it streamed): then it stays, marked truncated.
            if (r.finishReason === "length" && job.proactive && !streamed) {
              emit({ type: "card_skip", id: job.id, reason: "truncated", shown: started });
              return { skipped: true, reason: "truncated" };
            }
            // Nobody waits for a check, and by now the talk is somewhere else (seen: 40 to 84 s on a slow provider).
            if (job.deliverable === "check" && job.proactive && now() - t0 > CHECK_STALE_MS)
              Object.assign(a, { skip: true, reason: "too late" });
            if (job.deliverable === "check" && !a.skip && !conflictHolds(r.text, extra?.passages))
              Object.assign(a, { skip: true, reason: "no conflict with the files" });
            // The same correction once: the talk stays on it for a few more lines.
            const fact = a.body?.trim().split("\n")[0];
            if (
              job.deliverable === "check" &&
              !a.skip &&
              fact &&
              job.shownBodies?.().some((b) => b.includes(fact))
            )
              Object.assign(a, { skip: true, reason: "already shown" });
            // Nobody asked for it and it could only say "I'll check": the guard still helps a USER who stays silent.
            if (deliverable === "reply" && !a.skip && (nothingKnown(r.text) || saysNothing(a.body)))
              Object.assign(a, { skip: true, reason: "nothing known about it" });
            if (job.proactive && a.skip) {
              emit({
                type: "card_skip",
                id: job.id,
                reason: a.reason,
                shown: started,
                ...(job.silentSkip ? { silent: true } : {}),
              });
              return { skipped: true, reason: a.reason };
            }
            start();
            const lean = tidy(a.body);
            const body = ensureSentenceCompletion(lean || (job.proactive ? "" : a.body));
            // A web answer rests on pages this code has not read, so its figures are not judged.
            const unconfirmed =
              r.sources?.length || given == null ? [] : unsupportedFigures(body, given, r.text);
            // A tag for a passage that was never sent points nowhere.
            const bulletSources = a.bulletSources?.map((ids) =>
              ids.filter((id) => passageRefs[id])
            );
            const followups = (a.followups ?? []).map(ensureQuestionCompletion).filter(Boolean);
            const gaps = (a.gaps ?? []).map(ensureQuestionCompletion).filter(Boolean);
            const card = {
              id: job.id,
              title: a.title || clip6(body), // a correction sometimes comes without its TITLE line
              body,
              followups,
              gaps,
              // An asked card with no label is not trusted; "high" needs a source (web result or project passage), not
              // the model's own say-so: ungrounded cards claimed "high" on invented pricing details.
              confidence:
                a.confidence === "high" && !(r.sources?.length || files?.length || fileRefs.length)
                  ? "medium"
                  : (a.confidence ?? "low"),
              truncated: r.finishReason === "length",
              sources: r.sources,
              ...(a.need ? { need: a.need } : {}),
              ...(unconfirmed.length ? { unconfirmed } : {}),
              ...(bulletSources ? { bulletSources } : {}),
              ...(Object.keys(passageRefs).length ? { passageRefs } : {}),
              ...(grounding ? { grounding } : {}),
              timing: {
                firstTokenMs: r.firstTokenMs,
                totalMs: r.totalMs,
                sinceTriggerMs: now() - t0,
                firstVisibleMs: firstVisibleMs ?? now() - t0,
              },
              usage: r.usage,
              ...(searchFailed ? { searchFailed } : {}),
              files, // which project files the answer was given passages from
              ...(fileRefs.length ? { fileRefs } : {}),
              attachmentName: job.attachmentName,
              ...(deliverable !== job.deliverable ? { deliverable } : {}),
            };
            // Every line was an invented promise: nothing honest to show for a moment nobody asked about.
            if (a.body && !body && job.proactive) {
              emit({ type: "card_skip", id: job.id, reason: "ungrounded", shown: started });
              return { skipped: true, reason: "ungrounded" };
            }
            if (!a.body || !body) {
              emit({
                type: "card_error",
                id: job.id,
                proactive: job.proactive,
                code: "empty",
                message: "empty answer",
              });
              return { error: "empty" };
            }
            emit({ type: "card_done", ...card });
            return card;
          })
          .catch((e) => {
            settled = true;
            if (cancelled) return null;
            emit({
              type: "card_error",
              id: job.id,
              proactive: job.proactive,
              code: e.code ?? "error",
              message: e.cause_code ? `${e.message} (${e.cause_code})` : e.message,
            });
            return { error: e.code ?? "error" };
          });
      }
    };
    const done = job.prepare
      ? job
          .prepare()
          .catch((error) => {
            job.onSearchFailed?.(error);
            return { searchFailed: true, caveat: SEARCH_FAILED_CAVEAT };
          })
          .then(go)
      : go({});
    return {
      id: job.id,
      done,
      // replacedBy: an update is taking its place, so the window keeps the card where it is until then.
      cancel({ replacedBy = null } = {}) {
        if (cancelled || settled) return; // a finished card is not cancelled
        cancelled = true;
        ctl.abort();
        emit({ type: "card_cancel", id: job.id, ...(replacedBy ? { replacedBy: true } : {}) });
      },
    };
  }
  return { run };
}

module.exports = { createAnswerRunner };
