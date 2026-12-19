const test = require("node:test");
const assert = require("node:assert/strict");

const labels = {
  help: [
    { id: "H1", at_seg: 43, deadline_seg: 45, interrupt: "no" },
    { id: "H2", at_seg: 87, deadline_seg: 90, interrupt: "ok" },
  ],
  ledger: [{ id: "L1", kind: "conflict", severity: "high", from_seg: 117, to_seg: 123 }],
  quiet: [{ from_seg: 130, to_seg: 166 }],
};
const card = (seg) => ({ id: `c${seg}`, seg, proactive: true, deliverable: "quick_answer" });

test("an unasked card hits a labelled window, a high conflict, or misses; quiet always misses", async () => {
  const s = await import("../../scripts/copilot/lib/focusScore.mjs");
  assert.equal(s.classifyUnasked(card(86), labels).label, "H2"); // at_seg - 2
  assert.equal(s.classifyUnasked(card(91), labels).hit, false); // past the deadline
  assert.equal(s.classifyUnasked(card(44), labels).hit, false); // H1 is interrupt:no
  assert.equal(s.classifyUnasked(card(121), labels).label, "L1");
  assert.deepEqual(s.classifyUnasked(card(140), labels), { hit: false, why: "quiet" });
});

test("scoreUnasked: rate per 10 min, precision, recall, help cards excluded", async () => {
  const s = await import("../../scripts/copilot/lib/focusScore.mjs");
  const out = s.scoreUnasked({
    cards: [card(88), card(140), card(10), { ...card(88), deliverable: "help" }],
    labels,
    minutes: 12.5,
  });
  assert.equal(out.unasked, 3);
  assert.equal(out.per10min, 2.4);
  assert.equal(out.precision, 0.33);
  assert.equal(out.inQuiet, 1);
  assert.equal(out.recall, 1);
});

test("helpTiming: late when a mic line answered before the card arrived", async () => {
  const s = await import("../../scripts/copilot/lib/focusScore.mjs");
  const segs = [
    { id: 44, source: "system", at: 1000 },
    { id: 45, source: "mic", at: 6000 },
  ];
  const tap = { seg: 43, at: 1000 };
  const label = labels.help[0];
  assert.equal(s.helpTiming({ tap, card: { totalMs: 9000 }, label, segs }).late, true);
  assert.equal(s.helpTiming({ tap, card: { totalMs: 4000 }, label, segs }).late, false);
});

test("summariseHelp percentiles and the judge's good share", async () => {
  const s = await import("../../scripts/copilot/lib/focusScore.mjs");
  const r = s.summariseHelp([
    { firstTokenMs: 1000, totalMs: 5000, score: 5 },
    { firstTokenMs: 2000, totalMs: 6000, score: 4 },
    { firstTokenMs: 3000, totalMs: 9000, score: 1, late: true },
  ]);
  assert.equal(r.firstTokenP50, 2000);
  assert.equal(r.good, 0.67);
  assert.equal(r.contradicts, 1);
  assert.equal(r.late, 1);
});

test("scoreLedger recall and missing ids", async () => {
  const s = await import("../../scripts/copilot/lib/focusScore.mjs");
  const r = s.scoreLedger({
    labels: { ledger: [{ id: "L1" }, { id: "L2" }] },
    matches: [{ label: "L1", item: "a" }],
    items: [{ id: "a" }, { id: "b" }],
    validity: { b: false },
  });
  assert.equal(r.recall, 0.5);
  assert.deepEqual(r.missing, ["L2"]);
  assert.equal(r.precision, 0.5);
});

test("scoreInterrupts: a 'no' label is a miss, an 'ok' label a hit", async () => {
  const { scoreInterrupts } = await import("../../scripts/copilot/lib/focusScore.mjs");
  const labels = {
    help: [
      { id: "H1", at_seg: 43, deadline_seg: 45, interrupt: "no" },
      { id: "H2", at_seg: 87, deadline_seg: 90, interrupt: "ok" },
      { id: "H4", at_seg: 111, deadline_seg: 114, interrupt: "ok" },
    ],
    ledger: [],
    quiet: [{ from_seg: 8, to_seg: 29 }],
  };
  const r = scoreInterrupts({ interrupts: [{ seg: 44 }, { seg: 88 }, { seg: 20 }], labels, minutes: 10 });
  assert.deepEqual(r.rows.map((x) => x.hit), [false, true, false]);
  assert.equal(r.rows[0].why, "label_no");
  assert.equal(r.precision, 0.33);
  assert.equal(r.recall, 0.5);
});
