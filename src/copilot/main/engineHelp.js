// Help (the button: a card now, then a cheap check decides whether the talk needs another) and guard mode (the one
// unprompted interrupt, when a question to the USER hangs). State lives on the session (s.help, s.interrupts, s.guard*).
const { speakerLabel, clip, buildDecisionState } = require("../core/decision/buildState");
const { DEFAULT_DECISION_CONFIG } = require("../core/decision");
const { realQuestion } = require("../core/transcript/utterances");
const { isCandidate } = require("../core/transcript/addressed");
const { looksUnfinished } = require("../core/transcript/turnShape");
const { buildGuardQuestions, buildHelpFollowQuestions } = require("../core/decision/questions");
const {
  MAIN,
  MAX_ASKED,
  MAX_CARD_MEMORY,
  norm,
  capSet,
  isAnswer,
  lineOf,
} = require("./engineShared");

function createEngineHelp({
  live, // { session, decideOff, helpModelId }: the engine's current values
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
}) {
  // ---- Help: the user pressed the button (dot chip, panel button or hotkey). A good model, the newest question put to
  // their side. Then it keeps listening: each time the others say something new, a cheap D1 check (`helpCheck`)
  // decides whether the talk needs ANOTHER card, makes the last one wrong (then that card is redone in place), or
  // has moved on (then Help ends). It also ends when nothing new came for HELP_IDLE_MS, when the USER carries on
  // alone, after HELP_MAX_MS, or after HELP_MAX_CARDS cards. The end event says why; the panel shrinks after a
  // reading pause of its own.
  const HELP_IDLE_MS = 45000;
  const HELP_MAX_MS = 180000;
  const HELP_MAX_CARDS = 4;
  // The USER said this many words in a row after the Help card showed, with nobody else speaking: they carry on
  // alone. Reading a card aloud is ~30 words and is using Help, not leaving it.
  const HELP_USER_WORDS = 60;
  const TOPIC_CHANGE_RE =
    /\b(chang(e|ing) (the )?(topic|subject)|(different|another|new) (topic|subject)|moving on|move on to|next (topic|point|item|question on the agenda)|switch(ing)? (gears|topics?))\b|topic badal|दूसरा टॉपिक/i;
  const HELP_ADOPT_MS = 30000; // an unasked card this fresh, with nothing new from the others since, IS the Help card
  const HELP_LOOKBACK_MS = 90000;
  const HELP_DEBOUNCE_MS = 2500;
  const osFirstName = (() => {
    try {
      return require("os").userInfo().username.split(/[._-]/)[0];
    } catch {
      return "";
    }
  })();
  const userNames = () => liveSettings().userNames || osFirstName;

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
    trace({ type: "help_end", reason, cards: h.cards });
    emit({ type: "help", state: "off", reason });
  }
  // The idle deadline moves out with every new line from the others, never past the hard cap.
  function armHelpEnd(s) {
    const h = s.help;
    if (!h) return;
    clearTimer(h.endTimer);
    const next = Math.min(h.hardEnd, now() + HELP_IDLE_MS);
    const was = h.until;
    h.until = next;
    h.endTimer = setTimer(
      () => endHelp(s, now() >= h.hardEnd ? "time_cap" : "quiet"),
      Math.max(0, next - now())
    );
    if (Math.abs(next - was) > 10000) emit({ type: "help", state: "on", until: next });
  }

  // Starts (or, with `replaces`, updates in place) a Help card.
  function launchHelp(s, { replaces = null, override = "", label = "Help", web = webOn() } = {}) {
    const { focus } = pickHelpFocus(s, override);
    if (replaces) {
      const old = s.jobs.find((j) => j.id === replaces);
      old?.handle?.cancel({ replacedBy: true });
      s.jobs = s.jobs.filter((j) => j.id !== replaces);
      s.cards = s.cards.filter((c) => c.jobId !== replaces);
    }
    const job = {
      id: nextJobId(),
      topic: clip(focus, 70),
      status: "running",
      real: true,
      threadId: MAIN,
    };
    s.asked.add(norm(focus));
    capSet(s.asked, MAX_ASKED);
    s.lastRunAt = now();
    s.jobs.push(job);
    s.cards = [
      ...s.cards,
      {
        kind: "quick_answer",
        gist: clip(focus, 90),
        shownAt: now(),
        reaction: "none",
        jobId: job.id,
        weak: false,
      },
    ].slice(-MAX_CARD_MEMORY);
    trace({ type: "help_start", id: job.id, focus, replaces: replaces ?? undefined });
    if (s.help) {
      if (!s.help.firstJobId || s.help.firstJobId === replaces) s.help.firstJobId = job.id; // a redone first card stays the topic
      s.help.jobId = job.id;
      s.help.lastSeg = s.nextId;
      s.help.newLines = 0;
      s.help.userWords = 0;
      if (!replaces) s.help.cards++;
    }
    // Not queued behind other cards: the user is waiting.
    startAnswer(s, job, {
      deliverable: "help",
      tier: "help",
      web,
      project: true,
      proactive: false,
      auto: false,
      focus,
      label,
      model: live.helpModelId || undefined,
      contextSeconds: 180,
      ...(replaces ? { replaces } : {}),
    });
    return job.id;
  }

  // A line arrived while Help follows the conversation.
  function helpFollow(s, seg) {
    const h = s.help;
    if (!h) return;
    if (now() >= h.until) return endHelp(s, now() >= h.hardEnd ? "time_cap" : "quiet");
    if (h.override) return; // a card about one chosen thing (a Notes item) is not followed
    if (seg.source === "mic") {
      // The USER is talking. A long stretch of it with nobody else speaking = they carry on alone. Words said while
      // the card is still being written are the USER holding the floor, so they don't count.
      if (!helpCardShown(s)) return;
      h.userWords += seg.text.split(/\s+/).filter(Boolean).length;
      if (h.userWords >= HELP_USER_WORDS) endHelp(s, "user_carries_on");
      return;
    }
    h.userWords = 0;
    h.newLines++;
    armHelpEnd(s); // the others are still talking: keep listening
    if (h.cards >= HELP_MAX_CARDS) return;
    if (!(realQuestion(seg.text) || h.newLines >= 3)) return;
    clearTimer(h.timer);
    h.timer = setTimer(() => void helpCheck(s), HELP_DEBOUNCE_MS);
  }
  const helpCardShown = (s) =>
    !!s.help?.jobId && !!s.threads.get(MAIN)?.answers.some((a) => a.id === s.help.jobId);
  // An unasked card made seconds ago on the same moment (nothing new from the others since), still being written or
  // done: Help takes it as its card instead of writing the same answer twice.
  function adoptableCard(s) {
    const c = s.cards.findLast((x) => x.proactive && x.jobId && now() - x.shownAt < HELP_ADOPT_MS);
    if (!c) return null;
    if (s.transcript.some((g) => g.source !== "mic" && !g.noise && g.arrivedAt > c.shownAt))
      return null;
    const done = s.threads.get(MAIN)?.answers.some((a) => a.id === c.jobId);
    const running = s.jobs.some((j) => j.id === c.jobId && !j.finished);
    return done || running ? c.jobId : null;
  }
  // What the last Help card said, for the follow-up judge: its title and body when it is done, else what it was about.
  function lastHelpCard(s, id = s.help?.jobId) {
    const done = s.threads.get(MAIN)?.answers.findLast((a) => a.id === id);
    if (done) return `${done.title ?? ""}\n${done.body ?? ""}`;
    return s.cards.findLast((c) => c.jobId === id)?.gist ?? "";
  }
  // The follow check: another card, a redo, or the end. A failed call changes nothing (it never makes a card by itself,
  // except for a real question, which still gets one).
  async function helpCheck(s) {
    const h = s.help;
    if (!h || live.session !== s || now() >= h.until) return;
    const firstNew = s.transcript.find((g) => g.id >= h.lastSeg && g.source !== "mic" && !g.noise);
    if (!firstNew) return;
    const lastLine = s.transcript.findLast((g) => g.source !== "mic" && !g.noise);
    // the USER is already answering the newest thing the others said (a mic line of more than 6 words after it, or
    // mid-speech): leave things alone. An answer to an EARLIER line doesn't count, or one reply would silence the
    // follow-up (and its topic-change end) for the rest of the session.
    const answered = s.transcript.some(
      (g) => g.id > lastLine.id && g.source === "mic" && g.text.split(/\s+/).length > 6
    );
    if (answered || s.userSpeaking) {
      trace({ type: "help_update_skipped", why: "user_talking" });
      return;
    }
    const urgent = !!lastLine && realQuestion(lastLine.text);
    let a = null;
    if (!live.decideOff) s.d1Calls++;
    try {
      // With no decider a follow-up question still gets its card (`urgent` below) and nothing ends Help early.
      const res = live.decideOff
        ? { answers: null }
        : await s.d1.systemOne({
            state: buildDecisionState(
              {
                meeting: { title: s.title },
                summary: s.summary.text,
                transcript: s.transcript,
                newFromId: firstNew.id,
                partial: null,
              },
              decisionCfg
            ),
            questions: buildHelpFollowQuestions(lastHelpCard(s), lastHelpCard(s, h.firstJobId)),
          });
      s.tokens += res.inputTokens ?? 0;
      a = live.decideOff ? null : (res.answers ?? {});
    } catch (error) {
      trace({ type: "help_check_error", code: error.code });
    }
    if (live.session !== s || s.help !== h) return;
    const p = (k) => Number(a?.[k]?.noul ?? a?.[k]?.p ?? 0);
    trace({
      type: "help_check",
      needs_new_card: p("needs_new_card"),
      same_topic: p("same_topic"),
      makes_wrong: p("makes_wrong"),
      urgent,
    });
    if (a && p("makes_wrong") >= 0.7) return void launchHelp(s, { replaces: h.jobId }); // a card that is now wrong is redone in place
    // A new topic ends Help even when it brings a question: the USER asked help with the old one; a question on the
    // new topic is the guard's ("asked of you").
    // Said out loud ("changing topic", "moving on", "next point"): believed unless D1 is sure it is the same topic.
    const saidMovingOn = TOPIC_CHANGE_RE.test(lastLine.text);
    if (a && p("same_topic") < (saidMovingOn ? 0.8 : 0.5)) return endHelp(s, "topic_changed");
    // A real question on the Help topic is what the USER asked help with: a card unless D1 is fairly sure none is needed.
    const wantCard = a ? p("needs_new_card") >= (urgent ? 0.3 : 0.5) : urgent;
    if (wantCard && h.cards < HELP_MAX_CARDS) launchHelp(s);
    else h.lastSeg = s.nextId; // nothing new to say: the next check looks only at what comes after
  }

  // ---- Guard mode: the only unprompted card is an interrupt, when someone puts a question to the USER and nobody has
  // started answering it, inside a budget. A conflict on the Notes list never interrupts: 1 of 7 such cards was of use, and
  // a remark that contradicts the files has its own silent check.
  const guardCfg = () => ({ ...DEFAULT_DECISION_CONFIG.guard, ...(decisionCfg.guard ?? {}) });
  function userAnswered(s, segId) {
    return (
      s.transcript.some((x) => x.id > segId && x.source === "mic" && isAnswer(x.text)) ||
      (s.userSpeaking && isAnswer(s.partials?.mic?.text))
    );
  }
  // A card already being written when the USER starts to answer: too late once they have finished, still of use while
  // they are a few seconds into it (a real call: "Technically yes, but…" when the card said no). It only raises the
  // dot's number, so it interrupts nobody.
  function tooLate(s, segId) {
    if (!userAnswered(s, segId)) return false;
    const mic = s.transcript.filter((x) => x.id > segId && x.source === "mic");
    const talking = s.userSpeaking || looksUnfinished(mic.at(-1)?.text);
    const began = mic.find((x) => isAnswer(x.text))?.beganAt ?? s.micSince ?? now();
    return !talking || now() - began > guardCfg().lateMs;
  }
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
    // Nobody pressed anything, so no web search: with it these cards took 5 s to the first word instead of 1.2 s.
    const id = launchHelp(s, { override: focus, label, web: false });
    trace({ type: "interrupt", kind, id, ref, focus: clip(focus, 160) });
    emit({ type: "interrupt", id, kind, ref });
    return id;
  }
  const hasNearby = (s) =>
    s.transcript.some((x) => x.source === "mic" && speakerLabel(x) !== "USER");
  async function runGuard(s, ctx) {
    const fresh = s.transcript.filter((seg) => seg.id > (s.guardDecidedId ?? -1));
    if (!fresh.length) return null;
    s.guardDecidedId = s.transcript[s.transcript.length - 1].id; // its own cursor: the card decider keeps its own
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
        questions: buildGuardQuestions(userNames(), hasNearby(s)),
      });
      s.tokens += res.inputTokens ?? 0;
      answers = res.answers ?? {};
    } catch (error) {
      trace({ type: "guard_error", code: error.code, cause: error.cause_code }); // a failed judgement: no card
      return null;
    }
    if (live.session !== s) return null; // the meeting ended meanwhile
    const p = (k) => Number(answers[k]?.noul ?? answers[k]?.p ?? 0);
    trace({
      type: "guard",
      seg: cand.id,
      addressed: p("addressed"),
      answered: p("answered"),
      stuck: p("stuck"),
    });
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
    clearTimer(s.guardPlanTimer);
    const askedAt = cand.arrivedAt ?? now();
    const asker = speakerLabel(cand);
    // The whole question, not only the line it began with.
    const focusNow = () => {
      const said = s.transcript.filter(
        (x) => x.id >= cand.id && !x.noise && speakerLabel(x) === asker
      );
      return `${asker} said: "${clip(said.map((x) => x.text).join(" ") || cand.text, 600)}"`;
    };
    // Near the end of the wait the lookup is planned already, so a card that is still needed starts from its plan.
    let ready = null;
    const prepare = () => {
      const focus = focusNow();
      if (live.session !== s || s.help || ready?.focus === focus || !canPlan()) return;
      if (userAnswered(s, cand.id) || s.cards.some((c) => c.askedSeg >= cand.id)) return;
      ready?.abort();
      ready = startPlan(s, { proactive: false, deliverable: "help", focus }, focus);
    };
    const drop = (why) => {
      ready?.abort();
      if (why) trace({ type: "interrupt_dropped", seg: cand.id, why });
    };
    const wait = (ms) => {
      clearTimer(s.guardPlanTimer);
      s.guardPlanTimer = setTimer(prepare, Math.max(0, ms - PLAN_LEAD_MS));
      s.guardTimer = setTimer(fire, Math.max(0, ms));
    };
    const fire = () => {
      if (live.session !== s || s.help) return drop();
      // Still putting the question ("My first question is on e-commerce…", "I just wanted to understand… about that
      // APK you had given, the earlier—"): the pause has not begun. Capped, so an unfinished line cannot hold the card
      // back for good.
      const said = s.transcript.filter(
        (x) => x.id >= cand.id && !x.noise && speakerLabel(x) === asker
      );
      const askingStill = s.partials?.system?.text || looksUnfinished(said.at(-1)?.text);
      if (askingStill && now() - askedAt < g.waitMs * 4) return wait(1000);
      if (userAnswered(s, cand.id)) {
        return drop("user_answered");
      }
      // Somebody else on the call answered it ("is it this one?" - "Yes, yes.").
      const others = s.transcript.filter(
        (x) =>
          x.id > cand.id && x.source !== "mic" && !x.text.includes("?") && speakerLabel(x) !== asker
      );
      if (others.some((x) => isAnswer(x.text))) {
        return drop("someone_answered");
      }
      // The two judges disagree: over 90 recorded interrupts, none under waitingMin was of use and every good one had
      // 0.85 or more ("Can you hear us okay?" had 0.25).
      if (cand.waiting < decisionCfg.waitingMin) {
        return drop("nobody_waiting");
      }
      if (cand.act < decisionCfg.guard.actMin) {
        return drop("nothing_to_help_with");
      }
      // The card decider already made (or is writing) a card for this question: a skipped one is not in `cards`.
      if (s.cards.some((c) => c.askedSeg >= cand.id)) {
        return drop("has_card");
      }
      if (!interruptAllowed(s)) return drop();
      const focus = focusNow();
      if (ready && ready.focus === focus) {
        s.ahead?.abort();
        s.ahead = ready;
      } else drop();
      interrupt(s, { focus, ref: cand.id });
    };
    wait(g.waitMs - (now() - askedAt)); // the wait counts from the question, not from D1's reply
    return null;
  }
  return {
    HELP_IDLE_MS,
    HELP_MAX_MS,
    userNames,
    armHelpEnd,
    adoptableCard,
    launchHelp,
    helpFollow,
    userAnswered,
    tooLate,
    hasNearby,
    runGuard,
  };
}

module.exports = { createEngineHelp };
