// The engine's side of the screen: the note a screenshot travels with, the scout (screenScout.js) wired to the
// decider, and the one unasked card for a quiet meeting with a screen that needs help.
const { createScreenScout } = require("./screenScout");
const {
  buildLookCheck,
  interpretLookCheck,
  buildScreenJudge,
  interpretScreenJudge,
} = require("../core/decision");
const { MAIN, MAX_CARD_MEMORY, secs } = require("./engineShared");

function createEngineScreen({
  live, // { session, active }: the engine's current values
  screen,
  decisionCfg,
  now,
  setTimer,
  clearTimer,
  emit,
  trace,
  nextJobId,
  startAnswer,
}) {
  // A screenshot for the answer model, with what it needs to read it right: its age, whether the screen is still or
  // moving, where the pointer is, and whether a newer picture is already on its way.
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
    if (snap.mode === "burst")
      parts.push("the screen is changing quickly, so it may already look different");
    else if (t - frame.at > 10000)
      parts.push(`the screen has looked the same for ${secs(t - frame.at)}`);
    let text = `${parts.join("; ")}.`;
    if (frame.cursor)
      text += ` Mouse pointer about ${Math.round(frame.cursor.fx * 100)}% from the left and ${Math.round(frame.cursor.fy * 100)}% from the top.`;
    if (snap.seq > frame.seq)
      text += " The screen has changed since; a newer screenshot is still being checked.";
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
      onEvent: (e) => live.session === s && emit(e),
      onHelp: (frame) => offerScreenHelp(s, frame),
      log: (r) => live.session === s && trace(r),
      config: screen.config ?? {},
    });
  }
  // Nobody is talking and the screen shows something the USER clearly needs help with (an error, a stuck form):
  // one card, rarely. While people talk, cards come from the talk and see the screen there.
  const HELP_QUIET_MS = 8000;
  const HELP_GAP_MS = 60000;
  function offerScreenHelp(s, frame) {
    const t = now();
    if (live.session !== s || s.paused || !s.model || !live.active) return;
    if (t - (s.lastFinalAt ?? -Infinity) < HELP_QUIET_MS) return;
    if (t - (s.lastRunAt ?? -Infinity) < 30000 || t - (s.lastHelpAt ?? -Infinity) < HELP_GAP_MS)
      return;
    s.lastHelpAt = t;
    s.lastRunAt = t;
    const job = {
      id: nextJobId(),
      topic: "On your screen",
      status: "running",
      threadId: MAIN,
      real: true,
    };
    s.jobs.push(job);
    s.cards = [
      ...s.cards,
      {
        kind: "explanation",
        gist: "Help with what is on the screen",
        shownAt: t,
        reaction: "none",
        jobId: job.id,
        proactive: true,
        source: "mic",
      },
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

  return { screenNote, createScout };
}

module.exports = { createEngineScreen };
