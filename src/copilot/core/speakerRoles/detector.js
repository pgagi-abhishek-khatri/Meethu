// Auto speaker sides: works out which speakers are on the USER's team and which are the client, from how they talk.
// Calm on purpose, so the transcript never flickers: a speaker is asked about only until two readings agree (or one
// is very sure), the settled ones are re-read rarely, and a settled side flips only after two sure readings in a row
// say otherwise. A side the USER set by hand is locked: never asked about, never changed. Never throws.

const SIDES = new Set(["team", "client"]);

const DEFAULTS = {
  minFinals: 8, // first reading once the meeting has this many lines ...
  minSpeakerLines: 2, // ... and a speaker has said at least this much
  minSpeakerWords: 12,
  everyFinals: 10, // while someone is unsettled: one reading per this many new lines ...
  minGapMs: 45000, // ... and never closer than this
  recheckFinals: 60, // once all are settled: a rare re-read, to catch a gross early mistake
  recheckGapMs: 300000,
  assignAt: 0.7, // first side for an unset speaker
  sureAt: 0.85, // one reading this sure settles a speaker at once
  flipAt: 0.75, // a settled side flips only after two readings in a row at least this sure
  maxSpeakers: 6, // per call
  linesPerSpeaker: 8,
  windowLines: 30,
};

const keyOf = (label) => `side_${String(label).replace(/[^A-Za-z0-9]/g, "_")}`;
const clip = (t, n) => (t.length > n ? `${t.slice(0, n - 1)}…` : t);

const question = (label) => ({
  type: "choice",
  instructions: `Which side is ${label} on? USER is the person this assistant helps. Judge from everything ${label} says: who says "we"/"our" together with the USER, who presents, builds, sells or delivers the work with the USER, versus who asks for, buys, reviews, evaluates or receives it. NEARBY-n sit next to the USER, usually but not always their colleagues.`,
  criteria: {
    team: "The USER's own side: a colleague of the USER (same company, team or vendor), who presents, explains, builds, sells or delivers together with the USER.",
    client:
      "The other side: the customer, prospect, partner, investor, interviewer or reviewer the USER's side serves, sells to, reports to or is evaluated by.",
    unclear: "Too little said to tell which side.",
  },
});

// D1 answer { type:"choice", choice, probabilities } -> { side, confidence } | null (unclear or malformed).
const parse = (a) => {
  if (a?.type !== "choice" || !SIDES.has(a.choice)) return null;
  const confidence = Number(a.probabilities?.[a.choice]);
  return confidence >= 0 && confidence <= 1 ? { side: a.choice, confidence } : null;
};

// client: the decision (D1) client, { systemOne({state, questions}) }. onError: told about a failed reading.
function createRoleDetector({ client, now = Date.now, cfg: over = {}, onError } = {}) {
  const cfg = { ...DEFAULTS, ...over };
  const sides = new Map(); // label -> { side, votes, against: { side, n } | null }
  const locked = new Set(); // set by the USER: hands off
  let lastFinals = 0;
  let lastAt = -Infinity;
  let busy = false;

  const settled = (label) => locked.has(label) || (sides.get(label)?.votes ?? 0) >= 2;

  return {
    roles: () => Object.fromEntries([...sides].map(([l, r]) => [l, r.side])),
    lock(label) {
      locked.add(label);
      sides.delete(label);
    },
    reset() {
      sides.clear();
      locked.clear();
      lastFinals = 0;
      lastAt = -Infinity;
    },
    // lines: [{ label, text }] oldest first; known: sides the USER set ({ label: side }) as anchors.
    // Resolves to the changes made ([{ label, side, confidence }]) or null when it did not run.
    // count: finished lines since the meeting began (`lines` is only the recent ones and stops growing).
    async detect({ lines, count = lines.length, known = {}, summary = "" }) {
      const finals = count;
      if (!client || busy || finals < cfg.minFinals) return null;
      const said = new Map();
      for (const l of lines) {
        if (!l?.label || l.label === "USER") continue;
        const x = said.get(l.label) ?? { lines: [], words: 0 };
        x.lines.push(l.text);
        x.words += String(l.text).split(/\s+/).filter(Boolean).length;
        said.set(l.label, x);
      }
      const ready = [...said]
        .filter(
          ([label, x]) =>
            !locked.has(label) &&
            x.lines.length >= cfg.minSpeakerLines &&
            x.words >= cfg.minSpeakerWords
        )
        .map(([label]) => label);
      const open = ready.filter((l) => !settled(l));
      const recheck = !open.length;
      if (!ready.length) return null;
      const every = recheck ? cfg.recheckFinals : cfg.everyFinals;
      const gap = recheck ? cfg.recheckGapMs : cfg.minGapMs;
      if (lastFinals && finals - lastFinals < every) return null;
      if (now() - lastAt < gap) return null;
      const ask = (recheck ? ready : open).slice(0, cfg.maxSpeakers);
      busy = true;
      lastFinals = finals;
      lastAt = now();
      const changes = [];
      // The USER is on their own team by definition: set once, with the first reading.
      if (!locked.has("USER") && !sides.has("USER")) {
        sides.set("USER", { side: "team", votes: 2, against: null });
        changes.push({ label: "USER", side: "team", confidence: 1 });
      }
      try {
        const anchors = { ...known };
        for (const [l, r] of sides) if (r.votes >= 2 && !(l in anchors)) anchors[l] = r.side;
        const call = await client.systemOne({
          state: {
            known_sides: anchors,
            earlier: String(summary).slice(0, 600),
            what_each_speaker_said: Object.fromEntries(
              ask.map((l) => {
                const xs = said.get(l).lines;
                // the longest lines say the most about a speaker; keep them in spoken order
                const keep = new Set(
                  [...xs.keys()]
                    .sort((a, b) => xs[b].length - xs[a].length)
                    .slice(0, cfg.linesPerSpeaker)
                );
                return [l, xs.filter((_, i) => keep.has(i)).map((t) => clip(String(t), 200))];
              })
            ),
            recent_lines: lines
              .slice(-cfg.windowLines)
              .map((l) => `${l.label}: ${clip(String(l.text), 200)}`),
          },
          questions: Object.fromEntries(ask.map((l) => [keyOf(l), question(l)])),
        });
        for (const label of ask) {
          if (locked.has(label)) continue; // the USER set it while we waited
          const r = parse(call.answers?.[keyOf(label)]);
          if (!r) continue;
          const cur = sides.get(label);
          if (!cur) {
            if (r.confidence < cfg.assignAt) continue;
            sides.set(label, {
              side: r.side,
              votes: r.confidence >= cfg.sureAt ? 2 : 1,
              against: null,
            });
            changes.push({ label, ...r });
          } else if (cur.side === r.side) {
            cur.votes += 1;
            cur.against = null;
          } else if (cur.votes < 2 && r.confidence >= cfg.assignAt) {
            // not settled yet: the newer, fuller reading wins
            sides.set(label, { side: r.side, votes: 1, against: null });
            changes.push({ label, ...r });
          } else if (r.confidence >= cfg.flipAt) {
            cur.against =
              cur.against?.side === r.side
                ? { side: r.side, n: cur.against.n + 1 }
                : { side: r.side, n: 1 };
            if (cur.against.n >= 2) {
              sides.set(label, { side: r.side, votes: 2, against: null });
              changes.push({ label, ...r });
            }
          } else {
            cur.against = null;
          }
        }
      } catch (error) {
        onError?.(error); // a failed reading changes nothing; the next one tries again
      } finally {
        busy = false;
      }
      return changes;
    },
  };
}

module.exports = { createRoleDetector, parse, question, keyOf, DEFAULTS };
