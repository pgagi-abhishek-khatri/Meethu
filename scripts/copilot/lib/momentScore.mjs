// Pure scoring for moment-score.mjs (no models, no I/O; tested in test/copilot/momentScore.test.js).
//
// moments: [{ id, need: "must"|"ok", from, t, to }] in meeting seconds; "must" = the USER is left hanging without help,
//          "ok" = a card is fine but nobody misses it.
// cards:   [{ id, t, status, replacedBy }]; verdicts: { [cardId]: { moment, good, valid, why } } from the judge.
//
// A card counts for precision when it is good AND belongs to a labelled moment or is still worth reading.
// A "must" moment counts for recall only when it got a good card: a poor one hurts both, as it does in a meeting.
export function scoreMoments({ moments, cards, verdicts, trace = [] }) {
  const shown = cards.filter((c) => c.status === "done" && !c.replacedBy);
  const rows = shown.map((c) => {
    const v = verdicts[c.id] ?? {};
    const m =
      moments.find((x) => x.id === v.moment) ??
      moments.find((x) => c.t >= x.from && c.t <= x.to && v.moment === undefined);
    const wanted = !!m || !!v.valid;
    return { ...c, moment: m?.id ?? null, need: m?.need ?? (v.valid ? "valid" : "unwanted"), ok: wanted && !!v.good, why: v.why, quality: v.quality, wrong: v.wrong };
  });
  const must = moments
    .filter((m) => m.need === "must")
    .map((m) => {
      const mine = rows.filter((r) => r.moment === m.id);
      const hit = mine.find((r) => r.ok);
      return { ...m, result: hit ? "good" : mine.length ? "poor" : "missed", card: (hit ?? mine[0])?.id, why: mine.length ? undefined : missReason(m, trace) };
    });
  return { rows, must, ...ratios(rows, must) };
}

export function ratios(rows, must) {
  const tp = rows.filter((r) => r.ok).length;
  const hit = must.filter((m) => m.result === "good").length;
  const precision = rows.length ? tp / rows.length : null;
  const recall = must.length ? hit / must.length : null;
  const f1 = precision && recall ? (2 * precision * recall) / (precision + recall) : precision == null || recall == null ? null : 0;
  return { cards: rows.length, good: tp, needed: must.length, hit, precision, recall, f1 };
}

// Why a needed moment got nothing: the last thing that held a card back while it was open.
export function missReason(m, trace) {
  const during = trace.filter((x) => x.t >= m.from && x.t <= m.to);
  const out = [];
  for (const x of during) {
    if (x.type === "card_skip") out.push(`answer model skipped: ${x.reason}`);
    else if (x.type === "interrupt_dropped") out.push(`guard dropped: ${x.why}`);
    else if (x.type === "duplicate_guard") out.push("duplicate of an earlier card");
    else if (x.type === "guard") out.push(`guard addressed ${x.addressed.toFixed(2)}`);
    else if (x.type === "decision" && x.decision.kind !== "run") out.push(`D1 ${x.decision.kind}: ${(x.decision.reasons ?? []).join(", ")}`);
    else if (/error/.test(x.type)) out.push(`${x.type} ${x.code ?? ""}`);
  }
  return out.slice(-5).join(" | ") || "nothing was judged";
}
