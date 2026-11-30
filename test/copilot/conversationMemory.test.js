const test = require("node:test");
const assert = require("node:assert/strict");
const { contextualizeQuery } = require("../../src/copilot/core/memory/conversationMemory");
const { buildAnswerMessages } = require("../../src/copilot/core/answer/contextPack");

const turns = [
  {
    id: "j1",
    question: "How does the ingestion pipeline chunk PDFs?",
    title: "PDF chunking",
    body: "- Sections are split by heading.",
  },
];

test("a pronoun follow-up is rewritten with the previous question", () => {
  const r = contextualizeQuery({ query: "how does it handle caching?", threadTurns: turns });
  assert.equal(r.rewritten, true);
  assert.match(r.query, /ingestion pipeline chunk PDFs/);
  assert.match(r.query, /handle caching/);
});

test("short 'what about' and bare 'why?' follow-ups are rewritten too", () => {
  assert.equal(
    contextualizeQuery({ query: "what about the Pro tier?", threadTurns: turns }).rewritten,
    true
  );
  assert.equal(contextualizeQuery({ query: "why?", threadTurns: turns }).rewritten, true);
});

test("a self-contained question is left alone, even with history", () => {
  const r = contextualizeQuery({
    query: "What is the refund period in the contract?",
    threadTurns: turns,
  });
  assert.equal(r.rewritten, false);
  assert.equal(r.query, "What is the refund period in the contract?");
});

test("no history, nothing to rewrite with", () => {
  assert.equal(
    contextualizeQuery({ query: "how does it work?", threadTurns: [] }).rewritten,
    false
  );
});

test("a previous turn without a stored question falls back to its title", () => {
  const r = contextualizeQuery({
    query: "and what about that?",
    threadTurns: [{ title: "Refund rule", body: "x" }],
  });
  assert.match(r.query, /Refund rule/);
});

test("the rewrite is bounded and uses only the newest turn", () => {
  const many = [
    { question: "old question about billing", title: "t" },
    { question: "x".repeat(900), title: "t2" },
  ];
  const r = contextualizeQuery({ query: "how does it work?", threadTurns: many });
  assert.ok(r.query.length <= 320);
  assert.doesNotMatch(r.query, /billing/);
});

test("the thread block shows each earlier turn as a question and its answer", () => {
  const u = buildAnswerMessages({
    deliverable: "quick_answer",
    focus: "OTHER-1: how does it handle caching?",
    meeting: {},
    transcript: [],
    thread: turns,
  })[1].content;
  assert.match(u, /Q: How does the ingestion pipeline chunk PDFs\?/);
  assert.match(u, /A: PDF chunking/);
});
