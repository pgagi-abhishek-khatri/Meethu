const test = require("node:test");
const assert = require("node:assert/strict");
const { reduce, initialState, cardsOf } = require("../../src/components/copilot/copilotState.ts");

const run = (events, s = initialState()) => events.reduce(reduce, s);

test("a session start resets, segments are idempotent, a partial clears when its line arrives", () => {
  let s = run([
    { type: "session", state: "start", sessionId: "a", active: true, canAnswer: true },
    { type: "partial", label: "OTHER", text: "what was the" },
  ]);
  assert.equal(s.partial.text, "what was the");
  const seg = {
    type: "segment",
    id: 1,
    source: "system",
    label: "OTHER",
    text: "What was the revenue?",
  };
  s = run([seg, seg], s);
  assert.equal(s.segments.length, 1);
  assert.equal(s.partial, null);
});

test("a card streams, finishes, and a replay of the same events changes nothing", () => {
  const events = [
    { type: "session", state: "start" },
    { type: "card_start", id: "j1", threadId: "main", web: false, proactive: false, focus: "q" },
    { type: "card_update", id: "j1", title: "ARR", body: "Annual", confidence: null },
    {
      type: "card_done",
      id: "j1",
      threadId: "main",
      title: "ARR",
      body: "Annual recurring revenue",
      confidence: "high",
      sources: [],
      timing: { totalMs: 9 },
    },
  ];
  const once = run(events);
  assert.equal(once.cards[0].status, "done");
  assert.deepEqual(run(events.slice(1), once), once);
  assert.equal(cardsOf(once, "main").length, 1);
});

test("a web card shows searching; skipped, cancelled and failed proactive cards disappear; asked failures stay", () => {
  let s = run([
    { type: "card_start", id: "a", web: true },
    { type: "card_start", id: "b" },
    { type: "card_start", id: "c" },
    { type: "card_start", id: "d", proactive: false },
  ]);
  assert.equal(s.cards[0].status, "searching");
  s = run(
    [
      { type: "card_skip", id: "a" },
      { type: "card_cancel", id: "b" },
      { type: "card_error", id: "c", proactive: true },
      { type: "card_error", id: "d", proactive: false, code: "http_402" },
    ],
    s
  );
  assert.deepEqual(
    s.cards.map((c) => [c.id, c.status]),
    [["d", "error"]]
  );
  assert.match(s.cards[0].error, /credits/);
});

test("threads: create, rename, close removes their cards; queued cards wait", () => {
  let s = run([
    { type: "thread", action: "create", thread: { id: "t1", title: "Pricing" } },
    { type: "card_queued", id: "j2", threadId: "t1", focus: "x" },
  ]);
  assert.equal(s.cards[0].status, "queued");
  s = run([{ type: "thread", action: "rename", thread: { id: "t1", title: "Costs" } }], s);
  assert.equal(s.threads[1].title, "Costs");
  s = run([{ type: "thread", action: "close", thread: { id: "t1" } }], s);
  assert.equal(s.threads.length, 1);
  assert.equal(s.cards.length, 0);
});

test("skipped replaces the list, project and mode are kept, activity sets busy", async () => {
  const { reduce, initialState } = await import("../../src/components/copilot/copilotState.ts");
  let s = initialState();
  s = reduce(s, { type: "skipped", items: [{ id: "k1", line: "Why?" }] });
  s = reduce(s, { type: "skipped", items: [{ id: "k2", line: "What is X?" }] });
  assert.deepEqual(
    s.skipped.map((i) => i.id),
    ["k2"]
  );
  s = reduce(s, { type: "project", projectId: 3, name: "Acme", event: null });
  assert.equal(s.project.name, "Acme");
  s = reduce(s, { type: "mode", mode: "orb" });
  assert.equal(s.mode, "orb");
  s = reduce(s, { type: "activity", busy: true });
  assert.equal(s.busy, true);
  s = reduce(s, { type: "session", state: "end" });
  assert.deepEqual(s.skipped, []);
});

test("marking a card not helpful sticks to that card only", () => {
  let s = run([
    { type: "card_start", id: "a", proactive: true },
    { type: "card_start", id: "b", proactive: true },
  ]);
  s = reduce(s, { type: "feedback", id: "a", value: "down" });
  assert.equal(s.cards.find((c) => c.id === "a").feedback, "down");
  assert.equal(s.cards.find((c) => c.id === "b").feedback, undefined);
  s = reduce(s, { type: "feedback", id: "a", value: null });
  assert.equal(s.cards.find((c) => c.id === "a").feedback, null);
});

test("a proactive card streams into the feed, and a late SKIP leaves one 'skipped' line", () => {
  let s = run([
    { type: "session", state: "start" },
    { type: "card_start", id: "j9", threadId: "main", web: false, proactive: true, focus: "q" },
    { type: "card_update", id: "j9", title: "Pricing", body: "- Starter is", confidence: null },
  ]);
  const card = s.cards.find((c) => c.id === "j9");
  assert.ok(card, "the streaming proactive card is on screen");
  assert.equal(card.body, "- Starter is");
  s = run([{ type: "card_skip", id: "j9", reason: "off topic", shown: true }], s);
  const skipped = s.cards.find((c) => c.id === "j9");
  assert.equal(skipped.status, "skipped");
  assert.equal(skipped.skipReason, "off topic");
  assert.equal(skipped.body, "");
  // a card the user never saw is still just dropped
  s = run(
    [
      { type: "card_queued", id: "j10", focus: "q" },
      { type: "card_skip", id: "j10", reason: "x", shown: false },
    ],
    s
  );
  assert.equal(
    s.cards.some((c) => c.id === "j10"),
    false
  );
});

test("gap questions on a done card are kept, replay is idempotent, and absent gaps give []", () => {
  const start = { type: "card_start", id: "g1", threadId: "main", web: false };
  const done = {
    type: "card_done",
    id: "g1",
    threadId: "main",
    title: "Pricing",
    body: "- x",
    gaps: ["Which plan are they on?", "What is the budget?"],
  };
  let s = run([{ type: "session", state: "start" }, start, done, done]);
  const cards = s.cards.filter((c) => c.id === "g1");
  assert.equal(cards.length, 1);
  assert.deepEqual(cards[0].gaps, ["Which plan are they on?", "What is the budget?"]);

  s = run(
    [
      { type: "card_start", id: "g2", threadId: "main", web: false },
      { type: "card_done", id: "g2", threadId: "main", title: "T", body: "- y" },
    ],
    s
  );
  assert.deepEqual(s.cards.find((c) => c.id === "g2").gaps, []);
});

test("skip for now: dismiss_card and skip_all_moments", () => {
  let s = run([
    {
      type: "card_done",
      id: "c1",
      threadId: "main",
      title: "Title 1",
      body: "- body 1",
    },
    {
      type: "card_done",
      id: "c2",
      threadId: "main",
      title: "Title 2",
      body: "- body 2",
    },
    {
      type: "skipped",
      items: [
        { id: "s1", line: "Transcript line 1" },
        { id: "s2", line: "Transcript line 2" },
      ],
    },
  ]);

  assert.equal(s.cards.length, 2);
  assert.equal(s.skipped.length, 2);

  // Dismiss card c2
  s = reduce(s, { type: "card_dismiss", id: "c2" });
  assert.equal(
    s.cards.some((c) => c.id === "c2"),
    false
  );
  assert.equal(s.cards.length, 1);

  // Skip all moments
  s = reduce(s, { type: "skip_all_moments" });
  assert.deepEqual(s.skipped, []);
});

test("cards track document sources and attachmentName across lifecycle", () => {
  let s = initialState();
  s = reduce(s, {
    type: "card_start",
    id: "doc-card",
    threadId: "main",
    attachmentName: "spec.pdf",
    files: ["spec.pdf", "overview.md"],
  });

  let card = s.cards.find((c) => c.id === "doc-card");
  assert.ok(card);
  assert.equal(card.attachmentName, "spec.pdf");
  assert.deepEqual(card.files, ["spec.pdf", "overview.md"]);

  s = reduce(s, {
    type: "card_update",
    id: "doc-card",
    title: "Document Summary",
    body: "Summary content",
    attachmentName: "spec.pdf",
    files: ["spec.pdf", "overview.md"],
  });

  card = s.cards.find((c) => c.id === "doc-card");
  assert.equal(card.title, "Document Summary");
  assert.equal(card.attachmentName, "spec.pdf");
  assert.deepEqual(card.files, ["spec.pdf", "overview.md"]);

  s = reduce(s, {
    type: "card_done",
    id: "doc-card",
    title: "Document Summary",
    body: "Final summary content",
    confidence: "high",
    attachmentName: "spec.pdf",
    files: ["spec.pdf", "overview.md"],
  });

  card = s.cards.find((c) => c.id === "doc-card");
  assert.equal(card.status, "done");
  assert.equal(card.attachmentName, "spec.pdf");
  assert.deepEqual(card.files, ["spec.pdf", "overview.md"]);
});

test("replay events suppress endedLive for historical ended meetings while live end sets endedLive", () => {
  let s = run([
    { type: "replay", active: true },
    { type: "session", state: "start", sessionId: "past-1" },
    { type: "session", state: "end" },
    { type: "replay", active: false },
  ]);
  assert.equal(s.phase, "ended");
  assert.equal(s.replaying, false);
  assert.equal(s.endedLive, false);

  s = run(
    [
      { type: "session", state: "start", sessionId: "live-1" },
      { type: "session", state: "end" },
    ],
    s
  );
  assert.equal(s.phase, "ended");
  assert.equal(s.endedLive, true);

  s = run([{ type: "session", state: "start", sessionId: "live-2" }], s);
  assert.equal(s.phase, "live");
  assert.equal(s.endedLive, false);
});

test("a done card keeps its grounding, passage refs, bullet sources and NEED request", () => {
  const grounding = {
    route: "rag",
    lanes: { docs: true, meetings: false, code: false, okf: false },
    files: ["plans.md"],
    sufficiency: "thin",
    crag: { retried: true, adopted: false },
  };
  const s = run([
    { type: "session", state: "start" },
    { type: "card_start", id: "j1", threadId: "main", web: false, proactive: false, focus: "q" },
    {
      type: "card_done",
      id: "j1",
      threadId: "main",
      title: "T",
      body: "- A\n- B",
      confidence: "low",
      grounding,
      passageRefs: { S1: "plans.md · p.1" },
      bulletSources: [["S1"], []],
      need: { kind: "deep", reason: "upload limit" },
    },
  ]);
  const c = s.cards[0];
  assert.deepEqual(c.grounding, grounding);
  assert.deepEqual(c.passageRefs, { S1: "plans.md · p.1" });
  assert.deepEqual(c.bulletSources, [["S1"], []]);
  assert.deepEqual(c.need, { kind: "deep", reason: "upload limit" });
  const again = run(
    [{ type: "card_done", id: "j1", threadId: "main", title: "T", body: "x", confidence: "low" }],
    s
  );
  assert.equal(
    again.cards[0].grounding,
    undefined,
    "a card_done without them clears them: the last event wins"
  );
});

test("an update takes the old card's place: same position, marked updated, the old card gone", () => {
  let s = run([
    { type: "session", state: "start" },
    { type: "card_start", id: "a", threadId: "main", proactive: true, focus: "refund?" },
    { type: "card_done", id: "a", threadId: "main", title: "Refunds", body: "- Yes." },
    { type: "card_start", id: "b", threadId: "main", proactive: true, focus: "pricing?" },
    // "a" was still running when it was redone: its cancel keeps it in place
    { type: "card_cancel", id: "b", replacedBy: true },
  ]);
  assert.deepEqual(
    s.cards.map((c) => c.id),
    ["a", "b"]
  );
  s = run(
    [
      {
        type: "card_start",
        id: "c",
        threadId: "main",
        proactive: true,
        focus: "pricing for annual?",
        replaces: "b",
      },
    ],
    s
  );
  assert.deepEqual(
    s.cards.map((c) => c.id),
    ["a", "c"]
  );
  assert.equal(s.cards[1].updated, true);
  // a finished card can be redone in place too
  s = run(
    [
      {
        type: "card_start",
        id: "d",
        threadId: "main",
        proactive: true,
        focus: "refunds on annual?",
        replaces: "a",
      },
    ],
    s
  );
  assert.deepEqual(
    s.cards.map((c) => c.id),
    ["d", "c"]
  );
});

test("a redone card keeps its old text as `prev` until the new answer is done", () => {
  let s = run([
    { type: "card_start", id: "a", threadId: "main", focus: "x" },
    { type: "card_done", id: "a", threadId: "main", title: "Old", body: "old body" },
    { type: "card_start", id: "b", threadId: "main", focus: "x", replaces: "a" },
    { type: "card_update", id: "b", title: "New", body: "partial" },
  ]);
  assert.deepEqual(
    s.cards.map((c) => c.id),
    ["b"]
  );
  assert.deepEqual(s.cards[0].prev, { title: "Old", body: "old body" });
  s = run([{ type: "card_done", id: "b", threadId: "main", title: "New", body: "new body" }], s);
  assert.equal(s.cards[0].prev, undefined);
  assert.equal(s.cards[0].body, "new body");
});

test("speaker roles are set, changed, cleared, and reset by a new meeting", () => {
  let s = run([
    { type: "speaker_role", label: "OTHER-1", role: "client" },
    { type: "speaker_role", label: "USER", role: "client" },
    { type: "speaker_role", label: "OTHER-1", role: "team" },
  ]);
  assert.deepEqual(s.roles, { "OTHER-1": "team", USER: "client" });
  s = run([{ type: "speaker_role", label: "OTHER-1", role: null }], s);
  assert.deepEqual(s.roles, { USER: "client" });
  s = run([{ type: "session", state: "start", sessionId: "n", active: true }], s);
  assert.deepEqual(s.roles, {});
});

test("a side the copilot read is marked auto until the user picks one", () => {
  let s = run([{ type: "speaker_role", label: "OTHER-1", role: "client", auto: true }]);
  assert.deepEqual(s.roles, { "OTHER-1": "client" });
  assert.deepEqual(s.autoRoles, { "OTHER-1": true });
  s = run([{ type: "speaker_role", label: "OTHER-1", role: "team", auto: false }], s);
  assert.deepEqual(s.roles, { "OTHER-1": "team" });
  assert.deepEqual(s.autoRoles, {});
});

test("screen events carry the scout's mode, whether the last look was useful or private, and capture status", () => {
  let s = initialState();
  assert.equal(s.screen.status, "off");
  s = reduce(s, { type: "screen", mode: "idle", status: "idle", at: 0 });
  assert.equal(s.screen.status, "idle");
  s = reduce(s, { type: "screen", mode: "watch", status: "ok", at: 5, relevant: true });
  assert.deepEqual(s.screen, {
    mode: "watch",
    status: "ok",
    at: 5,
    relevant: true,
    sensitive: false,
  });
  s = reduce(s, { type: "screen", mode: "watch", status: "ok", at: 9, sensitive: true });
  assert.equal(s.screen.sensitive, true);
  assert.equal(s.screen.relevant, false);
  s = reduce(s, { type: "screen", mode: "nonsense", status: "unavailable", at: 9 });
  assert.equal(s.screen.mode, "idle");
  assert.equal(s.screen.status, "unavailable");
});

test("help events set and clear the follow window; a session end or start clears it", () => {
  let s = run([{ type: "session", state: "start", sessionId: "a", active: true, canAnswer: true }]);
  assert.deepEqual(s.help, { on: false, until: 0, cover: false });
  s = run([{ type: "help", state: "on", until: 5000, cover: true }], s);
  assert.deepEqual(s.help, { on: true, until: 5000, cover: true });
  s = run([{ type: "help", state: "off" }], s);
  assert.equal(s.help.on, false);
  s = run(
    [
      { type: "help", state: "on", until: 9, cover: false },
      { type: "session", state: "end" },
    ],
    s
  );
  assert.equal(s.help.on, false);
});

test("a guessed project is offered until a project is set, and is never taken without a click", () => {
  let s = run([{ type: "project_suggest", projectId: 3, name: "OYaara" }]);
  assert.deepEqual(s.suggestedProject, { projectId: 3, name: "OYaara" });
  assert.equal(s.project.projectId, null);
  s = run([{ type: "project", projectId: 3, name: "OYaara", event: null }], s);
  assert.equal(s.suggestedProject, null);
  assert.equal(
    run([{ type: "project_suggest", projectId: 4, name: "X" }], s).suggestedProject,
    null
  );
});

test("ledger and interrupt events fill state; a new session clears them", async () => {
  const { reduce, initialState } = await import("../../src/components/copilot/copilotState.ts");
  let s = reduce(initialState(), { type: "session", state: "start", sessionId: 1 });
  s = reduce(s, { type: "ledger", items: [{ id: "L1", kind: "ask", text: "x", quote: "y", severity: "high", status: "open" }] });
  s = reduce(s, { type: "interrupt", id: "j7" });
  assert.equal(s.ledger.length, 1);
  assert.equal(s.interrupt, "j7");
  s = reduce(s, { type: "session", state: "start", sessionId: 2 });
  assert.deepEqual([s.ledger, s.interrupt], [[], null]);
});
