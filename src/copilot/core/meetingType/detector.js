// Auto meeting type: reads the recent talk and says which kind of meeting this is right now (pitch, objections,
// defence ...). The type only nudges card emphasis, so a wrong guess costs little; even so, a switch needs proof:
// the same new type twice in a row, or one very sure reading. Never throws: any failure keeps the current type.
const { MODES, DEFAULT_MODE, isMode } = require("../../prompts/meetingModes");

const CHOICES = MODES.filter((m) => m.id !== "auto");
// One D1 choice question; the options are the types, described in the model's own terms.
const QUESTION = {
  type: "choice",
  instructions:
    "What kind of client meeting is happening RIGHT NOW in recent_lines? USER is the person helped; OTHER-n are the client side. Judge by what the talk is doing now, not by topic or the opening minutes. The USER's own lines count as much as the client's. Pick general for ordinary updates, small talk or unclear.",
  criteria: Object.fromEntries(CHOICES.map((m) => [m.id, m.short])),
};

// D1 answer { type:"choice", choice, probabilities } -> { mode, confidence } (confidence = the chosen option's probability).
const parse = (a) => {
  if (a?.type !== "choice" || !isMode(a.choice) || a.choice === "auto") return null;
  const confidence = Number(a.probabilities?.[a.choice]);
  return confidence >= 0 && confidence <= 1 ? { mode: a.choice, confidence, why: "" } : null;
};

// Rare on purpose: the type only tilts the cards, so one reading per ~15 lines and 90 s is plenty.
const DEFAULTS = {
  minFinals: 6, // first reading once this many lines exist
  everyFinals: 15, // then one reading per this many new lines ...
  minGapMs: 90000, // ... and never closer than this
  sureAt: 0.8, // one reading this sure switches at once (D1 spreads its odds: 0.9 is rare)
  agreeAt: 0.4, // two in a row at least this sure also switch
  windowLines: 14,
};

// client: the decision (D1) client, { systemOne({state, questions}) }.
function createModeDetector({ client, now = Date.now, cfg: over = {} } = {}) {
  const cfg = { ...DEFAULTS, ...over };
  let mode = DEFAULT_MODE;
  let lastFinals = 0;
  let lastAt = -Infinity;
  let pending = null; // a different type seen once, waiting for a second vote
  let busy = false;

  return {
    get mode() {
      return mode;
    },
    reset() {
      mode = DEFAULT_MODE;
      lastFinals = 0;
      lastAt = -Infinity;
      pending = null;
    },
    // lines: ["USER: ...", "OTHER-1: ..."] newest last; finals: how many lines the meeting has so far.
    async detect({ lines, finals, summary = "" }) {
      if (!client || busy || finals < cfg.minFinals) return null;
      if (lastFinals && finals - lastFinals < cfg.everyFinals) return null;
      if (now() - lastAt < cfg.minGapMs) return null;
      busy = true;
      lastFinals = finals;
      lastAt = now();
      try {
        const call = await client.systemOne({
          state: {
            current_type: mode,
            earlier: summary.slice(0, 600),
            recent_lines: lines.slice(-cfg.windowLines),
          },
          questions: { meeting_type: QUESTION },
        });
        const r = parse(call.answers?.meeting_type);
        if (!r) return null;
        if (r.mode === mode) {
          pending = null;
          return { mode, changed: false, ...r };
        }
        const twice = pending === r.mode && r.confidence >= cfg.agreeAt;
        if (r.confidence >= cfg.sureAt || twice) {
          mode = r.mode;
          pending = null;
          return { mode, changed: true, ...r };
        }
        pending = r.mode;
        return { mode, changed: false, ...r };
      } catch {
        return null;
      } finally {
        busy = false;
      }
    },
  };
}

module.exports = { createModeDetector, parse, QUESTION };
