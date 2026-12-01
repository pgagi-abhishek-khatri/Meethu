const test = require("node:test");
const assert = require("node:assert/strict");
const {
  extractLedger,
  windowSegments,
  needsMeetingMemory,
  formatMemoryBlock,
} = require("../../src/copilot/core/memory/meetingIntelligence");

const seg = (seq, speaker, text) => ({
  seq,
  speaker,
  text,
  source: speaker === "USER" ? "mic" : "system",
  at: 1_000 + seq * 1000,
});
const TRANSCRIPT = [
  seg(1, "OTHER-1", "We need the dashboard to support single sign on with Google and Microsoft."),
  seg(2, "USER", "Understood. We decided to go with the annual plan at 99 dollars per seat."),
  seg(3, "OTHER-1", "Great. Can you send the revised contract by Friday?"),
  seg(4, "USER", "I will send the revised contract by Friday and follow up on the SSO scope."),
  seg(5, "OTHER-1", "Not sure yet who owns the data migration, that is still an open question."),
  seg(6, "USER", "Okay."),
];

test("a short meeting still yields requirements, decisions, commitments and open issues", async () => {
  const l = await extractLedger({ title: "Acme kickoff", segments: TRANSCRIPT, cards: [] });
  assert.ok(l.requirements.some((x) => /single sign on/i.test(x.text)));
  assert.ok(l.decisions.some((x) => /annual plan/i.test(x.text)));
  assert.ok(l.commitments.some((x) => /revised contract by Friday/i.test(x.text)));
  assert.ok(l.openIssues.some((x) => /data migration/i.test(x.text)));
  assert.ok(l.summary.length > 20, "never an empty summary");
});

test("items are short, deduplicated and capped", async () => {
  const many = Array.from({ length: 40 }, (_, i) =>
    seg(i, "USER", `We decided to adopt option number ${i} for the rollout plan.`)
  );
  const l = await extractLedger({ title: "t", segments: [...many, ...many], cards: [] });
  assert.ok(l.decisions.length <= 8);
  assert.ok(l.decisions.every((d) => d.text.length <= 200));
  assert.equal(new Set(l.decisions.map((d) => d.text)).size, l.decisions.length);
});

test("card titles become topics and a fallback summary when no summary exists", async () => {
  const l = await extractLedger({
    title: "t",
    segments: TRANSCRIPT,
    cards: [{ title: "SSO scope" }, { title: "Pricing tiers" }],
  });
  assert.deepEqual(l.topics.slice(0, 2), ["SSO scope", "Pricing tiers"]);
  const withSummary = await extractLedger({
    title: "t",
    segments: TRANSCRIPT,
    cards: [],
    summary: "They agreed on annual billing.",
  });
  assert.equal(withSummary.summary, "They agreed on annual billing.");
});

test("an empty meeting gives an empty ledger, not a crash", async () => {
  const l = await extractLedger({ title: "t", segments: [], cards: [] });
  assert.deepEqual([l.decisions, l.commitments, l.requirements, l.openIssues], [[], [], [], []]);
});

test("a model, when given, writes the ledger; a bad reply falls back to the rules and is logged", async () => {
  const good = async () => ({
    text: JSON.stringify({
      summary: "S",
      decisions: ["Use annual billing"],
      commitments: ["Send contract Friday"],
      requirements: ["SSO"],
      openIssues: ["Migration owner"],
      topics: ["Billing"],
    }),
  });
  const l = await extractLedger({ title: "t", segments: TRANSCRIPT, cards: [], llm: good });
  assert.deepEqual(
    l.decisions.map((d) => d.text),
    ["Use annual billing"]
  );
  assert.equal(l.summary, "S");
  const logs = [];
  const bad = async () => ({ text: "not json at all" });
  const f = await extractLedger({
    title: "t",
    segments: TRANSCRIPT,
    cards: [],
    llm: bad,
    log: (m) => logs.push(m),
  });
  assert.ok(f.decisions.some((x) => /annual plan/i.test(x.text)));
  assert.equal(logs.length, 1);
  const boom = async () => {
    throw new Error("network");
  };
  const g = await extractLedger({
    title: "t",
    segments: TRANSCRIPT,
    cards: [],
    llm: boom,
    log: (m) => logs.push(m),
  });
  assert.ok(g.decisions.length > 0);
  assert.equal(logs.length, 2);
});

test("windowSegments groups utterances into speaker-attributed windows of about 700 characters", () => {
  const long = Array.from({ length: 30 }, (_, i) =>
    seg(
      i,
      i % 2 ? "USER" : "OTHER-1",
      `Utterance number ${i} about the rollout and the budget for the quarter.`
    )
  );
  const w = windowSegments(long, { max: 700 });
  assert.ok(w.length > 2);
  for (const c of w) {
    assert.ok(c.text.length <= 760, `${c.text.length}`);
    assert.match(c.text, /^(USER|OTHER-1): /);
  }
  assert.deepEqual(
    w.map((c) => c.ord),
    w.map((_, i) => i)
  );
  assert.equal(windowSegments([], {}).length, 0);
});

test("needsMeetingMemory fires on questions about earlier meetings, not on ordinary questions", () => {
  for (const q of [
    "what did we decide last time about pricing",
    "what did the client ask for in the previous call",
    "remind me of the commitments from earlier meetings",
    "any unresolved issues from before?",
    "what was agreed earlier",
  ]) {
    assert.equal(needsMeetingMemory(q), true, q);
  }
  for (const q of [
    "how does the refund policy work",
    "what is the upload limit",
    "How does RAG work?",
  ]) {
    assert.equal(needsMeetingMemory(q), false, q);
  }
});

const ledger = (title, startedAt, over = {}) => ({
  title,
  startedAt,
  summary: "Agreed on annual billing.",
  decisions: [{ text: "Go with the annual plan" }],
  commitments: [{ text: "Send contract Friday" }],
  requirements: [{ text: "Single sign on" }],
  openIssues: [{ text: "Who owns migration" }],
  topics: ["Billing"],
  ...over,
});

test("the memory block lists meetings newest first with their decisions, and stays inside its budget", () => {
  const block = formatMemoryBlock({
    ledgers: [
      ledger("Acme kickoff", Date.UTC(2026, 10, 24)),
      ledger("Acme sync", Date.UTC(2026, 10, 17)),
    ],
    excerpts: [
      {
        title: "Acme kickoff",
        startedAt: Date.UTC(2026, 10, 24),
        text: "USER: We decided to go annual.",
      },
    ],
    budget: 3500,
  });
  assert.match(block, /Acme kickoff/);
  assert.match(block, /Go with the annual plan/);
  assert.ok(block.indexOf("Acme kickoff") < block.indexOf("Acme sync"));
  assert.match(block, /We decided to go annual/);
  const big = formatMemoryBlock({
    ledgers: Array.from({ length: 10 }, (_, i) =>
      ledger(`M${i}`, i, { summary: "word ".repeat(300) })
    ),
    budget: 1200,
  });
  assert.ok(big.length <= 1200);
  assert.equal(formatMemoryBlock({ ledgers: [], excerpts: [] }), "");
});

test("the ledger prompt writes for a reader who was not there and explains insider terms", async () => {
  let system = "";
  const llm = async ({ messages }) => {
    system = messages[0].content;
    return { text: JSON.stringify({ summary: "S", decisions: [], topics: [] }) };
  };
  const long = Array.from({ length: 12 }, (_, i) =>
    seg(i + 1, "OTHER-1", "We discussed the quarterly planning and the budget for the new team.")
  );
  await extractLedger({ title: "t", segments: long, cards: [], llm });
  assert.match(system, /who was not in the meeting/);
  assert.match(system, /round brackets/);
  assert.match(system, /"summary": "[^"]*define/i); // asked inside the field the reader sees first
  assert.match(system, /JSON only/); // the reply contract is unchanged
});
