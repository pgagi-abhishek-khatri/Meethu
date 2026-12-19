// Pure scoring for scripts/copilot/focus-eval.mjs (no models, no I/O), so it is unit-tested alone
// (test/copilot/focusScore.test.js). Targets T1-T12 of docs/copilot/FOCUS_PLAN.md Part 3.
//
// cards:  [{ id, seg, t, proactive, deliverable, auto? }]  seg = the transcript line the card was triggered at
// labels: { help: [{ id, at_seg, deadline_seg, interrupt }], ledger: [{ id, kind, severity, from_seg, to_seg }],
//           quiet: [{ from_seg, to_seg }] }

export const pctile = (xs, p) => {
  if (!xs.length) return null;
  const a = [...xs].sort((x, y) => x - y);
  return a[Math.min(a.length - 1, Math.floor(a.length * p))];
};

const inRange = (n, a, b) => n >= a && n <= b;

// Which label (if any) an unasked card hits. A card in a quiet range is always a miss.
export function classifyUnasked(card, labels) {
  if ((labels.quiet ?? []).some((q) => inRange(card.seg, q.from_seg, q.to_seg)))
    return { hit: false, why: "quiet" };
  for (const h of labels.help ?? []) {
    if (h.interrupt === "no") continue;
    if (inRange(card.seg, h.at_seg - 2, h.deadline_seg)) return { hit: true, label: h.id };
  }
  for (const l of labels.ledger ?? []) {
    if (l.severity === "high" && inRange(card.seg, l.from_seg, l.to_seg + 3))
      return { hit: true, label: l.id };
  }
  return { hit: false, why: "unlabelled" };
}

export function scoreUnasked({ cards, labels, minutes }) {
  const unasked = cards.filter((c) => c.proactive && c.deliverable !== "help");
  const rows = unasked.map((c) => ({ ...c, ...classifyUnasked(c, labels) }));
  const hits = rows.filter((r) => r.hit);
  const must = (labels.help ?? []).filter((h) => h.interrupt === "must");
  const wanted = must.length ? must : (labels.help ?? []).filter((h) => h.interrupt === "ok");
  const got = wanted.filter((h) => hits.some((r) => r.label === h.id));
  return {
    unasked: rows.length,
    per10min: minutes ? +((rows.length * 10) / minutes).toFixed(2) : null, // T1, T3
    precision: rows.length ? +(hits.length / rows.length).toFixed(2) : null, // T2
    inQuiet: rows.filter((r) => r.why === "quiet").length,
    recall: wanted.length ? +(got.length / wanted.length).toFixed(2) : null, // T4
    recallOf: must.length ? "must" : "ok",
    rows,
  };
}

// Interrupts (Guard): a hit lands on a help label that allows one ("must"/"ok") or a high ledger item;
// a label marked "no" (the USER answered fine) or a quiet range is a miss.
// interrupts: [{ seg }]
export function scoreInterrupts({ interrupts, labels, minutes }) {
  const rows = interrupts.map((i) => {
    const no = (labels.help ?? []).find(
      (h) => h.interrupt === "no" && inRange(i.seg, h.at_seg - 2, h.deadline_seg)
    );
    if (no) return { ...i, hit: false, why: "label_no", label: no.id };
    return { ...i, ...classifyUnasked(i, labels) };
  });
  const hits = rows.filter((r) => r.hit);
  const must = (labels.help ?? []).filter((h) => h.interrupt === "must");
  const wanted = must.length ? must : (labels.help ?? []).filter((h) => h.interrupt === "ok");
  return {
    count: rows.length,
    per10min: minutes ? +((rows.length * 10) / minutes).toFixed(2) : null,
    precision: rows.length ? +(hits.length / rows.length).toFixed(2) : null,
    recall: wanted.length
      ? +(wanted.filter((h) => hits.some((r) => r.label === h.id)).length / wanted.length).toFixed(2)
      : null,
    recallOf: must.length ? "must" : "ok",
    rows,
  };
}

// A help card is late when a line that answers the question (a mic line before the deadline) arrived before it.
// segs: [{ id, at (ms), source }]; tap: { seg, at (ms) }; card: { totalMs, firstTokenMs }
export function helpTiming({ tap, card, label, segs }) {
  const arrival = tap.at + (card.totalMs ?? 0);
  const answered = segs.find(
    (s) =>
      s.source === "mic" &&
      s.id > tap.seg &&
      s.id <= (label?.deadline_seg ?? tap.seg) &&
      s.at < arrival
  );
  return {
    firstTokenMs: card.firstTokenMs ?? null,
    totalMs: card.totalMs ?? null,
    late: !!answered,
  };
}

export function summariseHelp(items) {
  const first = items.map((i) => i.firstTokenMs).filter((x) => x != null);
  const total = items.map((i) => i.totalMs).filter((x) => x != null);
  const scored = items.filter((i) => i.score != null);
  return {
    taps: items.length,
    scored: scored.length,
    firstTokenP50: pctile(first, 0.5), // T5
    firstTokenP90: pctile(first, 0.9),
    totalP50: pctile(total, 0.5), // T6
    totalP90: pctile(total, 0.9),
    good: scored.length
      ? +(scored.filter((i) => i.score >= 4).length / scored.length).toFixed(2)
      : null, // T7
    contradicts: scored.filter((i) => i.score === 1).length, // T8
    late: items.filter((i) => i.late).length,
  };
}

// Cards made from a failed model call (T12): a proactive card whose decision reasons say it was not judged.
export const unjudgedCards = (decisions) =>
  decisions.filter((d) => d.kind === "run" && /decision_unavailable/.test(d.why ?? "")).length;

// Ledger recall (T9): matches = [{ label, item }] from the judge; labels.ledger is the key.
export function scoreLedger({ labels, matches, items, validity }) {
  const key = labels.ledger ?? [];
  const found = new Set(matches.map((m) => m.label));
  const valid = items.filter((i) => validity?.[i.id] !== false);
  return {
    items: items.length,
    recall: key.length ? +(found.size / key.length).toFixed(2) : null, // T9
    found: [...found],
    missing: key.filter((k) => !found.has(k.id)).map((k) => k.id),
    precision: items.length ? +(valid.length / items.length).toFixed(2) : null, // T10
  };
}
