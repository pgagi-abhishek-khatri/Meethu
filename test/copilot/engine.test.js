const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { createEngine } = require("../../src/copilot/main/engine");
const d = require("../../src/copilot/core/decision");
const { fakeClock } = require("./helpers");

const N = (noul) => ({ type: "noul", noul });
const probs = (keys, key, p) =>
  Object.fromEntries(keys.map((k) => [k, k === key ? p : (1 - p) / (keys.length - 1)]));
const KINDS = ["quick_answer", "explanation", "talking_points", "diagram", "document"];

// A fake D1: needs help on anything with "?", chatter otherwise; "Sorry" in new text changes a running job.
function fakeD1() {
  const calls = [];
  return {
    calls,
    async systemOne({ state, questions }) {
      // The "asked of you" guard judges question-like lines beside the decider; its calls are not decisions.
      if ("addressed" in questions) return { answers: {}, inputTokens: 0 };
      calls.push({ state, questions });
      const text = state.new_text.join(" ");
      const answers = { asked_of_assistant: N(0.05) };
      if ("relation" in questions) {
        const keys = Object.keys(questions.relation.criteria);
        const replace = keys.find((k) => k.startsWith("replace_"));
        const pick = text.includes("Sorry") && replace ? replace : "new";
        answers.relation = {
          type: "choice",
          choice: pick,
          confidence: 0.9,
          probabilities: probs(keys, pick, 0.9),
        };
      }
      if ("act" in questions) {
        answers.act = N(text.includes("?") ? 0.9 : 0.02);
        answers.chatter = N(0);
        answers.complete = N(0.95);
        answers.kind = {
          type: "choice",
          choice: "quick_answer",
          confidence: 0.9,
          probabilities: probs(KINDS, "quick_answer", 0.9),
        };
        answers.needs_web = N(0.9);
        if ("needs_project" in questions)
          answers.needs_project = N(text.includes("contract") ? 0.9 : 0.05);
      }
      return { answers, inputTokens: 300, ms: 40 };
    },
  };
}

function setup(extraEnv = {}, mainModel = null, extra = {}) {
  const clock = fakeClock();
  const client = fakeD1();
  const events = [];
  const logDir = fs.mkdtempSync(path.join(os.tmpdir(), "copilot-dev-"));
  const summaryCalls = [];
  const service = createEngine({
    env: { COPILOT_QUIET: "normal", ...extraEnv },
    logDir,
    panel: { send: (e) => events.push(e), open: () => events.push({ type: "open" }) },
    now: clock.now,
    setTimer: clock.setTimer,
    clearTimer: clock.clearTimer,
    client,
    mainModel,
    // The product waits 60 s between unasked cards; most tests are about the flow, so they run with the short gap.
    decisionCfg: {
      ...require("../../src/copilot/core/decision/config").DEFAULT_DECISION_CONFIG,
      cooldownMs: 2000,
    },
    ...extra,
    llm: async (req) => (summaryCalls.push(req), { text: "Short summary of the meeting so far." }),
    summaryCfg: {
      keepRaw: 3,
      minSegments: 3,
      minChars: 10_000,
      minIntervalMs: 0,
      maxWords: 60,
      failureBackoffMs: 0,
    },
  });
  return { clock, client, events, logDir, service, summaryCalls };
}
// The default cooldown (2 s) is shorter than the scheduler's gap between calls (2.5 s), so a statement rarely meets
// it; tests of the cooldown mechanism use a longer one.
const LONG_COOLDOWN = {
  decisionCfg: {
    ...require("../../src/copilot/core/decision/config").DEFAULT_DECISION_CONFIG,
    cooldownMs: 6000,
  },
};
const say = (service, source, text) =>
  service.onFinal({
    text,
    source,
    timestamp: Date.now(),
    speaker: source === "system" ? "system:1" : undefined,
  });

test("only worthwhile segments reach D1, partials and chatter never do, and the log records each decision", async () => {
  const { clock, client, events, logDir, service } = setup();
  service.onPartial({ source: "system", text: "what was" });
  service.onPartial({ source: "system", text: "what was the revenue" });
  say(service, "system", "Yeah.");
  say(service, "system", "Thanks everyone for joining today.");
  await clock.advance(5000);
  // "Yeah." never reaches D1; the 5-word pleasantry does (one gate call) and D1 says wait.
  assert.equal(client.calls.length, 1);
  assert.equal(service.stats().byKind.wait, 1);

  say(service, "system", "What was the revenue for the last quarter?");
  await clock.advance(5000);
  assert.equal(client.calls.length, 2, "one call per decision");
  const stats = service.stats();
  assert.equal(stats.decisions, 2);
  assert.equal(stats.byKind.run, 1);
  assert.equal(stats.scheduler.partialsIgnored, 2);
  assert.equal(stats.scheduler.skipped.filler, 1);
  assert.ok(events.some((e) => e.type === "open"));
  const decision = events.filter((e) => e.type === "decision").at(-1);
  assert.equal(decision.decision.kind, "run");
  assert.equal(decision.decision.deliverable, "quick_answer");

  const lines = fs
    .readFileSync(path.join(logDir, "copilot-decisions.jsonl"), "utf8")
    .trim()
    .split("\n")
    .map((l) => JSON.parse(l));
  assert.deepEqual(
    lines.map((l) => l.type),
    ["session_start", "decision", "decision"]
  );
  assert.match(lines[2].newText, /revenue/);
});

test("D1 only sees text it has not judged yet; the previous run becomes a card the next call knows about", async () => {
  const { clock, client, service } = setup();
  say(service, "system", "What was the revenue for the last quarter?");
  await clock.advance(1500);
  const before = client.calls.length;
  say(service, "system", "And what about the quarter before that one?");
  await clock.advance(10_000);
  const second = client.calls.slice(before).find((c) => "act" in c.questions);
  assert.deepEqual(second.state.new_text, ["OTHER-1: And what about the quarter before that one?"]);
  assert.ok(second.state.context?.some((l) => l.includes("revenue")));
  assert.ok(second.state.cards?.[0].startsWith("quick_answer:"));
  assert.ok(
    "relation" in second.questions,
    "a recent card makes the relation question worth asking"
  );
});

test("the rolling summary replaces old transcript in what D1 reads", async () => {
  const { clock, client, events, service, summaryCalls } = setup();
  for (let i = 0; i < 8; i++)
    say(service, i % 2 ? "mic" : "system", `Filler discussion number ${i} about nothing much`);
  await clock.advance(100);
  assert.ok(summaryCalls.length >= 1);
  assert.ok(events.some((e) => e.type === "summary"));
  say(service, "system", "Which vendor did we pick, again?");
  await clock.advance(2000);
  const gateCall = client.calls.find((c) => "act" in c.questions);
  assert.equal(gateCall.state.summary, "Short summary of the meeting so far.");
  assert.ok((gateCall.state.context ?? []).length <= 2);
});

test("a decision is logged and ending the session logs stats", async () => {
  const { clock, events, logDir, service } = setup();
  say(service, "mic", "What is the capital of France?");
  await clock.advance(1000);
  assert.ok(events.some((e) => e.type === "decision"));
  service.endSession();
  const last = fs
    .readFileSync(path.join(logDir, "copilot-decisions.jsonl"), "utf8")
    .trim()
    .split("\n")
    .pop();
  assert.equal(JSON.parse(last).type, "session_end");
});

test("during the card cooldown nothing is judged and the text is kept for the next call", async () => {
  // no analysis running to replace
  const { clock, client, service } = setup({ COPILOT_SIM_JOB_MS: "1" }, null, LONG_COOLDOWN);
  say(service, "system", "What was the revenue for the last quarter?");
  await clock.advance(1000);
  const calls = client.calls.length;
  // a statement (a question would skip the cooldown, see the next test)
  say(service, "system", "The quarter before that one was a lot weaker for us.");
  await clock.advance(3000); // past the scheduler's gap, inside the 6 s cooldown
  assert.equal(client.calls.length, calls, "no D1 call during the cooldown");
  assert.equal(service.stats().scheduler.deferrals >= 1, true);
  await clock.advance(10_000);
  const gate = client.calls.slice(calls).find((c) => "act" in c.questions);
  assert.deepEqual(gate.state.new_text, [
    "OTHER-1: The quarter before that one was a lot weaker for us.",
  ]);
});

test("a question inside the card cooldown is judged at once", async () => {
  const { clock, client, service } = setup({ COPILOT_SIM_JOB_MS: "1" });
  say(service, "system", "What was the revenue for the last quarter?");
  await clock.advance(1000);
  const calls = client.calls.length;
  say(service, "system", "And what about the quarter before that one?");
  await clock.advance(900); // still inside the 2 s cooldown
  const gate = client.calls.slice(calls).find((c) => "act" in c.questions);
  assert.ok(gate, "the question was judged without waiting for the cooldown");
  assert.deepEqual(gate.state.new_text, ["OTHER-1: And what about the quarter before that one?"]);
});

test("while the user is speaking judging others' words waits", async () => {
  const { clock, client, service } = setup();
  service.onPartial({ source: "mic", text: "so I think we should" });
  say(service, "system", "The revenue for the last quarter came in well below the plan.");
  await clock.advance(1500); // inside holdMaxMs (2 s)
  assert.equal(client.calls.length, 0);
  service.onPartial({ source: "mic", text: "" });
  await clock.advance(3000);
  assert.ok(client.calls.length >= 1);
});

test("a question from the others is judged even while the user is speaking", async () => {
  const { clock, client, service } = setup();
  service.onPartial({ source: "mic", text: "so I think we should" });
  say(service, "system", "What was the revenue for the last quarter?");
  await clock.advance(1000);
  assert.ok(client.calls.length >= 1, "a question is not held behind the user's words");
});

test("the panel opens when note taking begins, but D1 is not called until speech arrives", async () => {
  const { clock, client, events, service } = setup();
  service.begin();
  service.begin(); // idempotent
  assert.equal(events.filter((e) => e.type === "open").length, 1);
  await clock.advance(10_000);
  assert.equal(client.calls.length, 0);
  say(service, "system", "What was the revenue for the last quarter?");
  await clock.advance(5000);
  assert.ok(client.calls.length >= 1);
  assert.equal(events.filter((e) => e.type === "open").length, 1, "no second session");
});

test("COPILOT_LOG=1 writes a full per-session trace; off by default", async () => {
  const off = setup();
  say(off.service, "system", "What was the revenue for the last quarter?");
  await off.clock.advance(5000);
  assert.equal(fs.existsSync(path.join(off.logDir, "sessions")), false);

  const { clock, logDir, service } = setup({ COPILOT_LOG: "1" });
  service.onPartial({ source: "mic", text: "so" });
  service.onPartial({ source: "mic", text: "" });
  say(service, "system", "What was the revenue for the last quarter?");
  await clock.advance(5000);
  const dir = path.join(logDir, "sessions");
  const [file] = fs.readdirSync(dir);
  const types = fs
    .readFileSync(path.join(dir, file), "utf8")
    .trim()
    .split("\n")
    .map((l) => JSON.parse(l).type);
  for (const t of ["user_speaking", "segment", "d1", "decision"]) assert.ok(types.includes(t), t);
});

test("while an analysis runs, new text is judged against it even inside the cooldown", async () => {
  const { clock, client, logDir, service } = setup({ COPILOT_LOG: "1" }, null, LONG_COOLDOWN);
  say(service, "system", "What was the revenue for the last quarter?");
  await clock.advance(1500);
  const before = client.calls.length;
  say(service, "system", "Sorry, I meant the revenue for the whole year.");
  await clock.advance(2000); // inside the 4 s cooldown, simulated job still running
  const check = client.calls
    .slice(before)
    .find((c) => "relation" in c.questions && !("act" in c.questions));
  assert.ok(check, "checked against the running analysis during the cooldown");
  assert.deepEqual(Object.keys(check.questions).sort(), ["asked_of_assistant", "relation"]);
  assert.ok(check.state.running?.[0].startsWith("j1:"));
  const [file] = fs.readdirSync(path.join(logDir, "sessions"));
  const types = fs
    .readFileSync(path.join(logDir, "sessions", file), "utf8")
    .trim()
    .split("\n")
    .map((l) => JSON.parse(l).type);
  assert.ok(types.includes("job_start"));
});

test("filler in a batch does not push the real words out of what D1 reads", async () => {
  const { clock, client, service } = setup();
  say(service, "system", "What was the revenue for the last quarter?");
  for (const w of ["Yeah.", "Hmm.", "Okay.", "Right."]) say(service, "mic", w);
  await clock.advance(5000);
  const gate = client.calls.find((c) => "act" in c.questions);
  assert.deepEqual(gate.state.new_text, ["OTHER-1: What was the revenue for the last quarter?"]);
});

test("a cooldown update check that finds nothing costs one small call and keeps the text pending", async () => {
  const { clock, client, service } = setup({}, null, LONG_COOLDOWN);
  say(service, "system", "What was the revenue for the last quarter?");
  await clock.advance(1000);
  const before = client.calls.length;
  say(service, "system", "The quarter before that one was a lot weaker for us.");
  await clock.advance(3000); // cooldown, job running, nothing changes
  const calls = client.calls.slice(before);
  assert.equal(calls.length, 1, "one small call");
  assert.ok("relation" in calls[0].questions && !("act" in calls[0].questions));
  await clock.advance(10_000); // cooldown over: the same text is judged properly
  const gate = client.calls.slice(before).find((c) => "act" in c.questions);
  assert.deepEqual(gate.state.new_text, [
    "OTHER-1: The quarter before that one was a lot weaker for us.",
  ]);
});

test("a weak proactive card stops counting as handled after the short memory, a sure one lasts", async () => {
  const run = async (conf) => {
    const { clock, client, service } = setup({ COPILOT_SIM_JOB_MS: "1" });
    const orig = client.systemOne;
    client.systemOne = async (req) => {
      const out = await orig(req);
      if (req.questions.act) out.answers.act = N(conf);
      if (req.questions.chatter) out.answers.chatter = N(0);
      return out;
    };
    say(service, "system", "What was the revenue for the last quarter?");
    await clock.advance(1500);
    await clock.advance(40_000); // past the weak memory (30 s), inside the full one (120 s)
    say(service, "system", "And what about the quarter before that one?");
    await clock.advance(3000);
    return client.calls.filter((c) => "act" in c.questions).at(-1).state.cards?.length ?? 0;
  };
  assert.equal(await run(0.5), 0);
  assert.equal(await run(0.95), 1);
});

test("each meeting gets its own trace file, and an answer that lands after the end is dropped", async () => {
  const { clock, logDir, service } = setup({ COPILOT_LOG: "1" });
  say(service, "system", "What was the revenue for the last quarter?");
  await clock.advance(5000);
  service.endSession();
  await clock.advance(1000);
  service.begin();
  say(service, "system", "Which vendor did we pick for the project?");
  await clock.advance(5000);
  const dir = path.join(logDir, "sessions");
  const files = fs.readdirSync(dir);
  assert.equal(files.length, 2);
  for (const f of files) {
    const rows = fs
      .readFileSync(path.join(dir, f), "utf8")
      .trim()
      .split("\n")
      .map((l) => JSON.parse(l));
    assert.equal(rows.filter((r) => r.type === "session_start").length, 1);
    assert.equal(new Set(rows.map((r) => r.session)).size, 1);
  }
});

test("a job's topic is the whole question even when the recogniser cut it mid-word", async () => {
  const { clock, logDir, service } = setup({ COPILOT_LOG: "1" });
  say(service, "mic", "What about the benchmarks, OpenAI or Anth");
  say(service, "mic", "ropic?");
  await clock.advance(5000);
  const dir = path.join(logDir, "sessions");
  const rows = fs
    .readFileSync(path.join(dir, fs.readdirSync(dir)[0]), "utf8")
    .trim()
    .split("\n")
    .map((l) => JSON.parse(l));
  assert.match(rows.find((r) => r.type === "job_start").topic, /OpenAI or Anth ropic\?/);
});

// ---- real main-model cards (an injected model; no network) ----
function fakeMain() {
  const calls = [];
  const fn = ({ messages, tier, web, model, signal, onDelta }) =>
    new Promise((resolve, reject) => {
      const call = { messages, tier, web, model, aborted: false, finish: null };
      calls.push(call);
      signal.addEventListener("abort", () => {
        call.aborted = true;
        reject(new Error("aborted"));
      });
      call.finish = (text = "TITLE: Answer\nIt is 4%.\nCONFIDENCE: high") => {
        onDelta(text);
        resolve({ text, sources: [], usage: null, firstTokenMs: 5, totalMs: 9 });
      };
    });
  fn.calls = calls;
  return fn;
}

test("a run decision starts a real card that stays 'running' for D1 until it finishes", async () => {
  const main = fakeMain();
  const { clock, client, events, service } = setup({}, main);
  say(service, "system", "What was the revenue for the last quarter?");
  await clock.advance(1500);
  assert.equal(main.calls.length, 1);
  assert.equal(main.calls[0].tier, "live");
  assert.equal(
    main.calls[0].web,
    false,
    "an unasked card never searches the web (slow, and mostly background)"
  );
  assert.match(main.calls[0].messages[1].content, /revenue for the last quarter/);
  assert.ok(
    events.some((e) => e.type === "card_start"),
    "a proactive card shows at once as working"
  );

  // While it runs, D1 is told about the running job.
  say(service, "system", "And what about the quarter before that one?");
  await clock.advance(1500);
  assert.ok(client.calls.at(-1).state.running?.[0].startsWith("j1"));

  // A follow-up question is judged at once (no cooldown for questions) and may get its own card.
  for (const c of main.calls) c.finish();
  await clock.advance(10);
  const done = events.find((e) => e.type === "card_done");
  assert.equal(done.title, "Answer");
  assert.equal(done.confidence, "medium", "a 'high' with no source behind it is shown as medium");
  assert.ok(events.some((e) => e.type === "card_start"));
  // Finished: nothing is running any more.
  say(service, "system", "Can you explain the fiscal calendar to me?");
  await clock.advance(12_000);
  assert.equal(client.calls.at(-1).state.running, undefined);
});

test("a replaced analysis is aborted and its card cancelled; ending the meeting aborts the rest", async () => {
  const main = fakeMain();
  const { clock, events, service } = setup({}, main);
  say(service, "system", "What was the revenue for the last quarter?");
  await clock.advance(1500);
  say(service, "system", "Sorry, I meant the revenue for the whole year?");
  await clock.advance(1500);
  assert.equal(main.calls.length, 2);
  assert.equal(main.calls[0].aborted, true);
  assert.ok(events.some((e) => e.type === "card_cancel" && e.id === "j1"));
  service.endSession();
  assert.equal(main.calls[1].aborted, true);
});

test("a typed question skips D1 and goes straight to the main model", async () => {
  const main = fakeMain();
  const { client, events, service } = setup({}, main);
  assert.ok(service.ask({ text: "What does ARR mean?", web: false }));
  assert.equal(client.calls.length, 0);
  assert.equal(main.calls.length, 1);
  assert.equal(main.calls[0].web, true, "web search is on by default");
  assert.match(main.calls[0].messages[0].content, /asked you directly/);
  main.calls[0].finish();
  await new Promise((r) => setImmediate(r));
  assert.ok(events.some((e) => e.type === "card_done"));
  assert.equal(setup().service.ask({ text: "x" }), false); // no main model: nothing to ask
});

test("typed questions are validated before launch: malformed, filler, or short inputs return error", () => {
  const main = fakeMain();
  const { service } = setup({}, main);
  const r1 = service.ask({ text: "the" });
  assert.equal(r1.error, "invalid_input");
  assert.equal(r1.reason, "too_short");
  assert.equal(main.calls.length, 0);

  const r2 = service.ask({ text: "okay yeah sure" });
  assert.equal(r2.error, "invalid_input");
  assert.equal(r2.reason, "filler_only");
  assert.equal(main.calls.length, 0);

  const r3 = service.ask({ text: "We need to check the database and" });
  assert.equal(r3.error, "invalid_input");
  assert.equal(r3.reason, "incomplete");
  assert.equal(main.calls.length, 0);
});

const tick = () => new Promise((r) => setImmediate(r));

test("custom threads run typed questions in parallel; a full cap queues the next one, Main first", async () => {
  const main = fakeMain();
  const { events, service } = setup({}, main, { getSettings: () => ({ maxParallel: 2 }) });
  const t1 = service.createThread({ title: "Pricing" });
  service.ask({ text: "Question one here", threadId: t1 });
  service.ask({ text: "Question two here", threadId: t1 });
  service.ask({ text: "Question three here", threadId: t1 });
  service.ask({ text: "four from main" });
  assert.equal(main.calls.length, 2, "two run, two wait");
  assert.equal(events.filter((e) => e.type === "card_queued").length, 2);
  main.calls[0].finish();
  await tick();
  assert.equal(main.calls.length, 3);
  assert.match(
    main.calls[2].messages[1].content,
    /four from main/,
    "Main goes before the older thread question"
  );
  const done = events.find((e) => e.type === "card_done");
  assert.equal(done.threadId, t1);
});

test("a thread keeps its own history; closing it cancels its work", async () => {
  const main = fakeMain();
  const { events, service } = setup({}, main);
  const t = service.createThread({});
  service.ask({ text: "First question here?", threadId: t });
  main.calls[0].finish();
  await tick();
  service.ask({ text: "Second question here?", threadId: t });
  assert.match(main.calls[1].messages[1].content, /Earlier cards in this thread/);
  service.ask({ text: "Question in main?" });
  assert.doesNotMatch(main.calls[2].messages[1].content, /Earlier cards in this thread/);
  assert.equal(service.closeThread(t), true);
  assert.equal(main.calls[1].aborted, true);
  assert.ok(events.some((e) => e.type === "thread" && e.action === "close"));
  assert.equal(service.closeThread("main"), false);
});

test("quote, standing instructions, plan and reference files reach the main model's context", () => {
  const main = fakeMain();
  const { service } = setup({}, main, {
    getSettings: () => ({ instructions: "Answer in French.", plan: "Goal: close the deal" }),
    getReference: () => "FILE pricing.md\nStarter costs 10 USD",
  });
  service.ask({ text: "What do you think?", quote: "we could cut the price" });
  const user = main.calls.at(-1).messages[1].content; // the plan also started a "before the meeting" card
  assert.match(user, /we could cut the price/);
  assert.match(user, /Answer in French/);
  assert.match(user, /Goal: close the deal/);
  assert.match(user, /Starter costs 10 USD/);
});

test("a plan makes no card at the start; the end brings a recap card", async () => {
  const main = fakeMain();
  const { events, service } = setup({}, main, {
    getSettings: () => ({ plan: "Goal: close the deal" }),
  });
  service.begin();
  assert.equal(main.calls.length, 0, "no start card");
  assert.equal(
    events.some((e) => e.type === "card_start"),
    false
  );
  for (let i = 0; i < 6; i++)
    say(service, "system", `Statement number ${i} about the project plan and the budget.`);
  service.endSession();
  assert.equal(main.calls.length, 1);
  assert.match(main.calls[0].messages[1].content, /Wrap up this meeting/);
  assert.match(main.calls[0].messages[0].content, /who was not in the meeting/); // newcomer rule, in the system prompt
  main.calls[0].finish();
  await tick();
  const recap = events.filter((e) => e.type === "card_done").at(-1);
  assert.equal(recap.threadId, "main");
  assert.equal(events.filter((e) => e.type === "card_start").at(-1).label, "Meeting recap");
});

test("a custom end prompt replaces the ask but the recap still gets the newcomer rule", async () => {
  const main = fakeMain();
  const { service } = setup({}, main, {
    getSettings: () => ({ endPrompt: "Just list the action items." }),
  });
  service.begin();
  for (let i = 0; i < 6; i++)
    say(service, "system", `Statement number ${i} about the project plan and the budget.`);
  service.endSession();
  const call = main.calls.at(-1);
  assert.match(call.messages[1].content, /Just list the action items/);
  assert.match(call.messages[0].content, /who was not in the meeting/);
});

test("no recap for a meeting that barely happened, or when the user turned it off", () => {
  const main = fakeMain();
  const a = setup({}, main);
  a.service.begin();
  say(a.service, "system", "Hello there.");
  a.service.endSession();
  assert.equal(main.calls.length, 0);
  const b = setup({}, main, { getSettings: () => ({ endRecap: false }) });
  for (let i = 0; i < 8; i++)
    say(b.service, "system", `Line ${i} of a long enough meeting about things.`);
  b.service.endSession();
  assert.equal(main.calls.length, 0);
});

test("without any key the engine only keeps the transcript", async () => {
  const events = [];
  const clock = fakeClock();
  const service = createEngine({
    env: {},
    panel: { send: (e) => events.push(e) },
    now: clock.now,
    setTimer: clock.setTimer,
    clearTimer: clock.clearTimer,
  });
  service.onFinal({ text: "What was the revenue for the last quarter?", source: "system" });
  await clock.advance(5000);
  assert.ok(events.some((e) => e.type === "segment"));
  assert.ok(!events.some((e) => e.type === "decision"));
  assert.equal(events.find((e) => e.type === "session").active, false);
  assert.equal(service.ask({ text: "hi" }), false);
});

const IDEAS = (o) => ({ text: JSON.stringify(o) });
function ideaSetup(reply, settings = {}) {
  const main = fakeMain();
  const replies = [].concat(reply);
  const ctx = setup({}, main, { getSettings: () => ({ quiet: "chatty", ...settings }) });
  return { main, ...ctx, replies };
}

test("Rerun with high effort asks the same thing again on the deep model with web search, as a new card", async () => {
  const main = fakeMain();
  const { events, service } = setup({ COPILOT_DEEP_MODEL: "anthropic/claude-sonnet-5.5" }, main);
  const id = service.ask({ text: "What does ARR mean?" });
  main.calls[0].finish();
  await new Promise((r) => setImmediate(r));
  const again = service.rerun(id);
  assert.ok(again && again !== id);
  const call = main.calls[1];
  assert.equal(call.tier, "deep");
  assert.equal(call.web, true);
  assert.equal(call.model, "anthropic/claude-sonnet-5.5");
  assert.doesNotMatch(
    call.messages[1].content,
    /Earlier cards in this thread/,
    "the card being redone is not shown to it"
  );
  const start = events.find((e) => e.type === "card_start" && e.id === again);
  assert.equal(start.deep, true);
  assert.equal(start.of, id);
  assert.equal(service.rerun("nope"), false);
});

test("a rerun with web search turned off neither gets the tool nor is ordered to search", async () => {
  const main = fakeMain();
  const { service } = setup({}, main, { getSettings: () => ({ web: false }) });
  say(service, "system", "Let us talk about revenue.");
  const id = service.ask({ text: "What does ARR mean?" });
  main.calls[0].finish();
  await tick();
  service.rerun(id);
  assert.equal(main.calls[1].web, false);
  assert.doesNotMatch(main.calls[1].messages[1].content, /Run a web search/);
});

test("a refused key or empty account is reported once, and cleared when a call works again", async () => {
  let fail = true;
  const ok = fakeD1();
  const client = {
    calls: [],
    async systemOne(req) {
      if (fail)
        throw Object.assign(new Error("Liquid 402: Insufficient credits"), {
          code: "http",
          status: 402,
        });
      return ok.systemOne(req);
    },
  };
  const { clock, events, service } = setup({}, fakeMain(), { client });
  say(service, "system", "What was the revenue for the last quarter?");
  await clock.advance(3000);
  say(service, "system", "And what about the quarter before that one?");
  await clock.advance(6000);
  const problems = () => events.filter((e) => e.type === "problem");
  assert.deepEqual(
    problems().map((e) => e.kind),
    ["credits"],
    "reported once, not per call"
  );
  fail = false;
  say(service, "system", "Can you explain the fiscal calendar to me please?");
  await clock.advance(6000);
  assert.deepEqual(
    problems().map((e) => e.kind),
    ["credits", null]
  );
});

// D1 that finds every moment only mildly interesting: below the bar, so nothing runs by itself.
const lukewarmD1 = (act = 0.2) => ({
  async systemOne({ questions }) {
    const answers = { asked_of_assistant: N(0.05) };
    if ("act" in questions) {
      answers.act = N(act);
      answers.chatter = N(0);
      answers.complete = N(0.95);
      answers.kind = {
        type: "choice",
        choice: "quick_answer",
        confidence: 0.9,
        probabilities: probs(KINDS, "quick_answer", 0.9),
      };
    }
    return { answers, inputTokens: 100, ms: 20 };
  },
});

test("a moment below the bar goes to the Skipped box and one tap asks it", async () => {
  const main = fakeMain();
  const { clock, events, service } = setup({}, main, { client: lukewarmD1() });
  say(service, "system", "Could we move the launch to the first week of March instead?");
  await clock.advance(3000);
  assert.equal(main.calls.length, 0, "below the bar: no card");
  const shown = events.filter((e) => e.type === "skipped").at(-1);
  assert.equal(shown.items.length, 1);
  assert.match(shown.items[0].line, /first week of March/);

  service.ask({ text: shown.items[0].line, skippedId: shown.items[0].id });
  assert.equal(main.calls.length, 1);
  assert.deepEqual(events.filter((e) => e.type === "skipped").at(-1).items, []);
});

test("small talk below the bar is not offered as skipped", async () => {
  const { clock, events, service } = setup({}, fakeMain(), { client: lukewarmD1(0.05) });
  say(service, "system", "Thanks everyone for joining us today, it is good to see you.");
  await clock.advance(3000);
  assert.equal(events.filter((e) => e.type === "skipped").length, 0);
});

test("a closing phrase late in the call makes one card of lines to say aloud", async () => {
  const main = fakeMain();
  const { clock, events, service } = setup({}, main, { client: lukewarmD1(0.05) });
  for (let i = 0; i < 14; i++)
    say(service, "system", `We keep talking about item number ${i} here.`);
  await clock.advance(200);
  assert.equal(main.calls.length, 0, "nothing closes a call that is going on");
  say(service, "system", "Okay, let's wrap this up, thanks everyone for your time.");
  assert.equal(main.calls.length, 1);
  assert.match(main.calls[0].messages[0].content, /out loud/i);
  assert.ok(events.some((e) => e.type === "card_start" && e.label === "Wrapping up"));
  say(service, "system", "Any other questions before we go, thanks everyone for joining.");
  assert.equal(main.calls.length, 1, "not again within a few minutes");
});

test("a greeting at the start of the call is not a closing", async () => {
  const main = fakeMain();
  const { service } = setup({}, main, { client: lukewarmD1(0.05) });
  say(service, "system", "Hi everyone, thanks everyone for joining, good day to you all.");
  assert.equal(main.calls.length, 0);
});

test("the calendar end time brings the closing card", async () => {
  const main = fakeMain();
  const { clock, service } = setup({}, main, { client: lukewarmD1(0.05) });
  for (let i = 0; i < 14; i++)
    say(service, "system", `We keep talking about item number ${i} here.`);
  service.setMeeting({ endsAt: clock.now() + 60_000 });
  say(service, "system", "One more point about the schedule please.");
  assert.equal(main.calls.length, 1);
});

test("per-meeting memory stays bounded however long the meeting runs", async () => {
  const main = fakeMain();
  const { clock, service } = setup({ COPILOT_QUIET: "quiet" }, main, { client: lukewarmD1(0.05) });
  for (let i = 0; i < 400; i++) {
    service.ask({ text: `Question number ${i} about something different` });
    main.calls.at(-1)?.finish?.();
    if (i % 20 === 0) await clock.advance(50);
  }
  await clock.advance(1000);
  const m = service.memory();
  assert.ok(m.asked <= 150, `asked ${m.asked}`);
  assert.ok(m.specs <= 60, `specs ${m.specs}`);
  assert.ok(m.threads[0] <= 24, `thread answers ${m.threads[0]}`);
  assert.ok(m.side === 0);
});

test("partials reach the window a few times a second, not on every word", async () => {
  const { clock, events, service } = setup({}, fakeMain(), { client: lukewarmD1(0.05) });
  for (let i = 0; i < 40; i++) service.onPartial({ source: "system", text: "word ".repeat(i + 1) });
  await clock.advance(1000);
  const seen = events.filter((e) => e.type === "partial");
  assert.ok(seen.length <= 2, `${seen.length} partial events`);
  assert.match(seen.at(-1).text, /word word/);
  service.onPartial({ source: "system", text: "" });
  assert.equal(events.filter((e) => e.type === "partial").at(-1).text, "");
});

test("a final still in flight when the meeting stops does not open a new meeting", async () => {
  const { clock, events, service } = setup({}, fakeMain(), { client: lukewarmD1(0.05) });
  say(service, "system", "We are talking about the quarterly plan for the team.");
  service.endSession();
  const starts = () => events.filter((e) => e.type === "session" && e.state === "start").length;
  assert.equal(starts(), 1);
  say(service, "system", "A late straggler from the pending finals queue.");
  service.onPartial({ source: "system", text: "late" });
  assert.equal(starts(), 1, "ignored");
  await clock.advance(6000);
  service.begin(); // an explicit start always works
  assert.equal(starts(), 2);
});

// ---- project search (src/copilot/rag)
function fakeRag({ index = true, result = null } = {}) {
  const calls = { prefetch: [], retrieve: [], log: [] };
  return {
    calls,
    hasIndex: () => index,
    catalog: () =>
      "The USER's project files (what each holds):\n- contract.pdf: Master services contract",
    prefetch: (q) => calls.prefetch.push(q),
    log: (r) => calls.log.push(r),
    retrieve: async (o) => (
      calls.retrieve.push(o),
      result ?? {
        text: "Passages from the USER's project files:\n\n[contract.pdf · p.4]\nRefunds within 14 days. The refund is paid to the original payment method within five working days of the cancellation, and any invoice already issued for the month is credited in full.",
        used: [{ file: "contract.pdf", where: "p.4", score: 0.8 }],
        skipped: null,
        ms: 12,
      }
    ),
  };
}
const EMPTY_RETRIEVAL = { text: "", used: [], skipped: "no_match", ms: 9 };
const GAP_PROMPT = /Do not answer\. Name what is missing/;

test("sufficiency: an unasked card that could only say the files hold nothing is not shown", async () => {
  const main = fakeMain();
  const rag = fakeRag({ result: EMPTY_RETRIEVAL });
  const { clock, events, service } = setup({}, main, { rag });
  say(service, "system", "What does the contract say about the refund period?");
  await clock.advance(5000);
  await tick();
  assert.equal(rag.calls.retrieve.length, 1);
  assert.equal(rag.calls.retrieve[0].why, "decider", "D1 said the files are needed");
  assert.equal(main.calls.length, 1);
  assert.doesNotMatch(main.calls[0].messages[0].content, GAP_PROMPT);
  assert.doesNotMatch(main.calls[0].messages[0].content, /GAPS/);
  assert.doesNotMatch(main.calls[0].messages[1].content, /State what is not in the files\./);
  main.calls[0].finish(
    "TITLE: Refund period not in the files\n- The files do not give a refund period.\nCONFIDENCE: high"
  );
  await tick();
  assert.ok(!events.some((e) => e.type === "card_done"));
  assert.ok(events.some((e) => e.type === "card_skip"));
  assert.ok(rag.calls.log.some((r) => r.event === "sufficiency" && r.verdict === "none"));
});

test("summary: finished cards reach the rolling-summary call", async () => {
  const main = fakeMain();
  const rag = fakeRag({ result: EMPTY_RETRIEVAL });
  const { clock, service, summaryCalls } = setup({}, main, { rag });
  say(service, "system", "What does the contract say about the refund period?");
  await clock.advance(5000);
  await tick();
  main.calls[0].finish(
    "TITLE: Refund period is 30 days\n> **Refunds**: within 30 days.\nCONFIDENCE: high"
  );
  await tick();
  for (let i = 0; i < 8; i++)
    say(service, i % 2 ? "mic" : "system", `Filler discussion number ${i} about nothing much`);
  await clock.advance(100);
  const withExtras = summaryCalls
    .map((c) => c.messages[1].content)
    .find((c) => c.includes("Facts already shown from the project files:"));
  assert.ok(withExtras, "a summary call carried the card");
  assert.match(withExtras, /Facts already shown from the project files:\nRefund period is 30 days/);
});

test("sufficiency: a typed question the files cannot answer is still answered, with the caveat", async () => {
  const main = fakeMain();
  const rag = fakeRag({ result: EMPTY_RETRIEVAL });
  const { events, service } = setup({}, main, { rag });
  service.ask({ text: "What is the refund period in the contract?" });
  await tick();
  assert.equal(main.calls.length, 1);
  assert.doesNotMatch(main.calls[0].messages[0].content, GAP_PROMPT, "stays a quick answer");
  assert.match(main.calls[0].messages[1].content, /State what is not in the files\./);
  main.calls[0].finish();
  await tick();
  assert.equal(events.find((e) => e.type === "card_done").deliverable, undefined);
});

test("sufficiency: a kept passage below the bar is thin, never a gap card", async () => {
  const main = fakeMain();
  const rag = fakeRag({
    result: {
      text: "Passages from the USER's project files:\n\n[contract.pdf · p.4]\nRefunds within 14 days.",
      used: [{ file: "contract.pdf", where: "p.4", score: 0.62, kw: null }],
      skipped: null,
      ms: 12,
    },
  });
  const { clock, service } = setup({}, main, { rag });
  say(service, "system", "What does the contract say about the refund period?");
  await clock.advance(5000);
  await tick();
  assert.equal(rag.calls.retrieve[0].why, "decider");
  assert.doesNotMatch(main.calls[0].messages[0].content, GAP_PROMPT);
  assert.doesNotMatch(main.calls[0].messages[1].content, /State what is not in the files\./); // a live card never talks about the files
  assert.ok(rag.calls.log.some((r) => r.event === "sufficiency" && r.verdict === "thin"));
});

test("sufficiency: a short matching passage keeps the answer and asks to say what the files lack", async () => {
  const main = fakeMain();
  const rag = fakeRag({
    result: {
      text: "Passages from the USER's project files:\n\n[contract.pdf · p.4]\nRefunds within 14 days.",
      used: [{ file: "contract.pdf", where: "p.4", score: 0.8 }],
      skipped: null,
      ms: 12,
    },
  }); // one close hit, passage under 200 chars
  const { service } = setup({}, main, { rag });
  service.ask({ text: "What is the refund period?" });
  await tick();
  assert.doesNotMatch(main.calls[0].messages[0].content, GAP_PROMPT);
  assert.match(main.calls[0].messages[1].content, /State what is not in the files\./);
});

test("sufficiency: a typed question with web on is never turned into gap questions", async () => {
  const main = fakeMain();
  const rag = fakeRag({ result: EMPTY_RETRIEVAL });
  const { service } = setup({}, main, { rag });
  service.ask({ text: "What is the refund period in the contract?", web: true });
  await tick();
  assert.doesNotMatch(main.calls[0].messages[0].content, GAP_PROMPT);
});

test("sufficiency: an empty unasked look (projectAuto) changes nothing", async () => {
  const main = fakeMain();
  const rag = fakeRag({ result: EMPTY_RETRIEVAL });
  const { clock, service } = setup({}, main, { rag });
  say(service, "system", "What was the revenue for the last quarter?");
  await clock.advance(5000);
  await tick();
  assert.equal(rag.calls.retrieve.at(-1).why, "auto");
  assert.doesNotMatch(main.calls.at(-1).messages[0].content, GAP_PROMPT);
  assert.doesNotMatch(main.calls.at(-1).messages[1].content, /State what is not in the files/);
});

test("sufficiency: a retrieval error keeps today's behaviour", async () => {
  const main = fakeMain();
  const rag = fakeRag();
  rag.retrieve = async () => {
    throw new Error("boom");
  };
  const { service } = setup({}, main, { rag });
  service.ask({ text: "What is the refund period?" });
  await tick();
  assert.equal(main.calls.length, 1);
  assert.doesNotMatch(main.calls[0].messages[0].content, GAP_PROMPT);
});

test("a typed question searches the project first, then the model gets the passages and the file catalog", async () => {
  const main = fakeMain();
  const rag = fakeRag();
  const { events, service } = setup({}, main, { rag });
  service.ask({ text: "What is the refund period?" });
  assert.equal(main.calls.length, 0, "the model waits for the passages");
  await tick();
  assert.equal(rag.calls.retrieve.length, 1);
  assert.equal(rag.calls.retrieve[0].deep, false);
  assert.equal(main.calls.length, 1);
  const user = main.calls[0].messages[1].content;
  assert.match(user, /Refunds within 14 days/);
  assert.match(user, /contract\.pdf: Master services contract/);
  main.calls[0].finish();
  await tick();
  assert.deepEqual(events.find((e) => e.type === "card_done").files, ["contract.pdf"]);
});

test("without any indexed file nothing is searched and the model is called at once", () => {
  const main = fakeMain();
  const rag = fakeRag({ index: false });
  const { service } = setup({}, main, { rag });
  service.ask({ text: "What is the refund period?" });
  assert.equal(main.calls.length, 1);
  assert.equal(rag.calls.retrieve.length, 0);
  assert.doesNotMatch(main.calls[0].messages[1].content, /project files/);
});

test("the decider is asked about the project only when files exist; its yes starts a search, its no does not", async () => {
  const main = fakeMain();
  const rag = fakeRag();
  const { clock, client, service } = setup({}, main, { rag });
  say(service, "system", "What does the contract say about the refund period?");
  await clock.advance(5000);
  assert.ok("needs_project" in client.calls[0].questions);
  assert.equal(rag.calls.prefetch.length, 1, "the embedding is warmed while the decider runs");
  assert.match(rag.calls.prefetch[0], /refund period/);
  await tick();
  assert.equal(rag.calls.retrieve.length, 1);
  assert.match(main.calls[0].messages[1].content, /Refunds within 14 days/);
  main.calls[0].finish();
  await tick();
  await clock.advance(30000);
  say(service, "system", "What was the revenue for the last quarter?");
  await clock.advance(5000);
  await tick();
  assert.equal(
    rag.calls.retrieve.length,
    2,
    "an unasked look is made for every card (no model call)"
  );
  assert.equal(rag.calls.retrieve[1].why, "auto");
  assert.ok(rag.calls.retrieve[1].minScore > 0, "but it only counts when the match is close");
  assert.match(
    main.calls.at(-1).messages[1].content,
    /contract\.pdf: Master services contract/,
    "but the catalog is there"
  );

  const none = setup({}, fakeMain(), { rag: fakeRag({ index: false }) });
  say(none.service, "system", "What does the contract say about the refund period?");
  await none.clock.advance(5000);
  assert.equal("needs_project" in none.client.calls[0].questions, false);
});

test("Rerun with high effort searches deeper, with other wordings of the question", async () => {
  const main = fakeMain();
  const rag = fakeRag();
  const { service } = setup({}, main, { rag });
  const id = service.ask({ text: "What is the refund period?" });
  await tick();
  main.calls[0].finish();
  await tick();
  service.rerun(id);
  await tick();
  const deep = rag.calls.retrieve.at(-1);
  assert.equal(deep.deep, true);
  assert.equal(deep.why, "rerun");
  assert.equal(typeof deep.expand, "function");
  assert.equal(main.calls.at(-1).tier, "deep");
});

test("feedback goes to the behaviour guide as signals, and the learned guide rides in every prompt", async () => {
  const main = fakeMain();
  const signals = [];
  const { clock, events, service } = setup({}, main, {
    getSettings: () => ({ behavior: "- Leave out basic definitions." }),
    onSignal: (kind, line) => signals.push([kind, line]),
  });
  say(service, "system", "What was the revenue for the last quarter?");
  await clock.advance(5000);
  assert.match(main.calls[0].messages[1].content, /applies to every project and meeting/);
  assert.match(main.calls[0].messages[1].content, /Leave out basic definitions/);
  main.calls[0].finish();
  await tick();
  const id = events.find((e) => e.type === "card_done").id;
  service.noteFeedback(id, "down");
  service.noteFeedback(id, null);
  assert.deepEqual(
    signals.map((s) => s[0]),
    ["down", "undo"]
  );
  assert.match(signals[0][1], /revenue for the last quarter/);
});

test("a tapped skipped moment is a 'wanted' signal", async () => {
  const main = fakeMain();
  const signals = [];
  const { clock, events, service } = setup({}, main, { onSignal: (k, l) => signals.push([k, l]) });
  say(service, "system", "Honestly I wonder how many levels the reward ladder has in total?");
  await clock.advance(5000);
  const box = events.filter((e) => e.type === "skipped").at(-1);
  if (box?.items?.length) {
    service.ask({ text: box.items[0].line, skippedId: box.items[0].id });
    assert.equal(signals.at(-1)[0], "wanted");
  }
});

test("a failed decision while a card is still running starts no second card; a real question waits in Skipped", async () => {
  let fail = false;
  const ok = fakeD1();
  const client = {
    calls: [],
    async systemOne(req) {
      if (fail) throw Object.assign(new Error("timed out"), { code: "timeout" });
      return ok.systemOne(req);
    },
  };
  const main = fakeMain();
  const { clock, events, service } = setup({}, main, { client });
  say(service, "system", "What was the revenue for the last quarter?");
  await clock.advance(3000);
  assert.equal(main.calls.length, 1, "the first card runs");
  fail = true;
  say(service, "system", "And how many customers did we lose that quarter?");
  await clock.advance(6000);
  assert.equal(main.calls.length, 1, "no second card stacked on the running one");
  const box = events.filter((e) => e.type === "skipped").at(-1);
  assert.ok(
    box?.items.some((i) => /customers/.test(i.line)),
    "the question is offered in Skipped"
  );
  main.calls[0].finish();
});

test("a refused key starts no proactive cards, even with nothing running", async () => {
  const client = {
    async systemOne() {
      throw Object.assign(new Error("Liquid 401"), { code: "http", status: 401 });
    },
  };
  const main = fakeMain();
  const { clock, service } = setup({}, main, { client });
  say(service, "system", "What was the revenue for the last quarter?");
  await clock.advance(6000);
  say(service, "system", "And what about the quarter before that one?");
  await clock.advance(6000);
  assert.equal(main.calls.length, 0);
});

test("the query writer runs only when the files are needed or asked about, never for an unasked look", async () => {
  const main = fakeMain();
  const rag = fakeRag();
  const writes = [];
  const queryWriter = async (args) => (
    writes.push(args),
    { text: "refund period", queries: ["refund period"], cost: 0 }
  );
  const { clock, service } = setup({}, main, { rag, queryWriter });
  // D1 says the contract question needs the files: the search may use written queries.
  say(service, "system", "What does the contract say about the refund period?");
  await clock.advance(5000);
  await tick();
  assert.equal(typeof rag.calls.retrieve[0].expand, "function");
  main.calls[0].finish();
  await tick();
  await clock.advance(30000);
  // Not about the files: an unasked look with the moment's own words only (no extra model call).
  say(service, "system", "What was the revenue for the last quarter?");
  await clock.advance(5000);
  await tick();
  const auto = rag.calls.retrieve.at(-1);
  assert.equal(auto.why, "auto");
  assert.equal(auto.expand, null, "no query writer for an unasked look");
});

test("the same question twice 10 s apart makes one card", async () => {
  const main = fakeMain();
  const { clock, service } = setup({}, main);
  say(service, "system", "What was the revenue for the last quarter?");
  await clock.advance(1500);
  for (const c of main.calls) c.finish();
  await clock.advance(10_000);
  say(service, "system", "What was the revenue for the last quarter?");
  await clock.advance(3000);
  assert.equal(main.calls.length, 1);
});

test("a reworded repeat of a question makes no second card", async () => {
  const main = fakeMain();
  const { clock, service } = setup({}, main);
  say(service, "system", "What was the revenue for the last quarter?");
  await clock.advance(1500);
  for (const c of main.calls) c.finish();
  await clock.advance(10_000);
  say(service, "system", "What's the revenue for last quarter?");
  await clock.advance(3000);
  assert.equal(main.calls.length, 1);
});

test("an explicit request to the assistant is never held back as a repeat", async () => {
  const main = fakeMain();
  const { clock, client, service } = setup({}, main);
  const base = client.systemOne.bind(client);
  client.systemOne = async (req) => {
    const r = await base(req);
    r.answers.asked_of_assistant = N(0.95);
    return r;
  };
  say(service, "mic", "What was the revenue for the last quarter?");
  await clock.advance(1500);
  for (const c of main.calls) c.finish();
  await clock.advance(10_000);
  say(service, "mic", "What was the revenue for the last quarter?");
  await clock.advance(3000);
  assert.equal(main.calls.length, 2);
});

test("a replacement similar to the running job still runs and cancels the old one", async () => {
  const main = fakeMain();
  const { clock, service } = setup({}, main);
  say(service, "system", "What was the revenue for the last quarter?");
  await clock.advance(1500);
  assert.equal(main.calls.length, 1);
  say(
    service,
    "system",
    "Sorry, what was the revenue for the last quarter, I meant the whole year?"
  );
  await clock.advance(3000);
  assert.equal(main.calls.length, 2);
  assert.equal(main.calls[0].aborted, true);
});

// ---- Phase 4: a connected repo must not turn the document search off
const fakeCode = (route = "local_vectorless") => ({
  okf: {
    registry: { hasBundle: () => true },
    router: {
      classifyQuery: () => ({ route, matched_doc_ids: [] }),
      routeContext: async ({ ragResult }) => ({
        route,
        passages: ragResult?.text || "",
        files: [],
        classification: {
          confidence: 1,
          reason: "test",
          matched_doc_ids: [],
          matched_signals: [],
          classifier_version: "t",
        },
        latencyMs: 1,
        fallback: null,
        provenance: null,
      }),
    },
  },
  localCode: {
    hasRepos: () => true,
    catalogPrefix: () => "Connected local code repositories:\n- app (/repo)",
    catalogVolatile: () => "",
    search: async () => ({
      passages: "[src/rag.js]\nfunction retrieve() {}",
      files: ["src/rag.js"],
    }),
  },
});

test("a repo and documents together: the document search keeps its vectors (not forced vectorless)", async () => {
  const main = fakeMain();
  const rag = fakeRag();
  const { service } = setup({}, main, { rag, ...fakeCode("local_vectorless") });
  service.ask({ text: "How does RAG work in our retrieve function?" });
  await tick();
  assert.equal(rag.calls.retrieve.length, 1, "the documents are still searched");
  assert.notEqual(rag.calls.retrieve[0].vectorless, true);
});

test("a typed question about concepts with a repo attached still searches documents", async () => {
  const main = fakeMain();
  const rag = fakeRag();
  const { service } = setup({}, main, { rag, ...fakeCode("rag") });
  service.ask({ text: "How does RAG work?" });
  await tick();
  assert.equal(rag.calls.retrieve.length, 1);
  assert.notEqual(rag.calls.retrieve[0].vectorless, true);
  assert.match(main.calls[0].messages[1].content, /Refunds within 14 days/);
});

test("a typed follow-up is searched with the previous question, but the model sees it as typed", async () => {
  const main = fakeMain();
  const rag = fakeRag();
  const { service } = setup({}, main, { rag });
  service.ask({ text: "How does the ingestion pipeline chunk PDFs?" });
  await tick();
  main.calls[0].finish("TITLE: PDF chunking\n- Sections are split by heading.\nCONFIDENCE: high");
  await tick();
  service.ask({ text: "how does it handle caching?" });
  await tick();
  const second = rag.calls.retrieve.at(-1);
  assert.match(second.query, /ingestion pipeline chunk PDFs/);
  assert.match(second.query, /handle caching/);
  const user = main.calls[1].messages[1].content;
  assert.match(user, /The USER asks:\nhow does it handle caching\?/);
  assert.match(user, /Q: How does the ingestion pipeline chunk PDFs\?/);
});

// ---- Phase 5: past-meeting memory and one corrective retrieval pass
const traceRecords = (logDir) => {
  const dir = path.join(logDir, "sessions");
  if (!fs.existsSync(dir)) return [];
  return fs
    .readdirSync(dir)
    .flatMap((f) => fs.readFileSync(path.join(dir, f), "utf8").trim().split("\n"))
    .filter(Boolean)
    .map((l) => JSON.parse(l));
};
const fakeMemory = (
  text = 'Past meetings (newest first; earlier sessions, not this call):\n- 2026-11-24 "Acme kickoff": Go with the annual plan'
) => {
  const calls = [];
  return { calls, recall: async (o) => (calls.push(o), text) };
};

test("memory is added to a typed question that is about earlier meetings, and only then", async () => {
  const main = fakeMain();
  const memory = fakeMemory();
  const { service } = setup({}, main, { memory });
  service.ask({ text: "What did we decide last time about the plan?" });
  await tick();
  assert.equal(memory.calls.length, 1);
  assert.match(memory.calls[0].query, /decide last time/);
  assert.match(main.calls[0].messages[1].content, /<past_meetings>[\s\S]*annual plan/);
  main.calls[0].finish();
  await tick();
  service.ask({ text: "What is the refund period?" });
  await tick();
  assert.equal(memory.calls.length, 1, "an ordinary question does not recall");
  assert.doesNotMatch(main.calls[1].messages[1].content, /past_meetings/);
});

test("a failing past-meeting lookup never blocks the card", async () => {
  const main = fakeMain();
  const failing = {
    recall: async () => {
      throw new Error("db locked");
    },
  };
  const { service } = setup({}, main, { memory: failing });
  service.ask({ text: "Remind me what the client asked for in the previous call" });
  await tick();
  assert.equal(main.calls.length, 1, "the model is still called");
  assert.doesNotMatch(main.calls[0].messages[1].content, /past_meetings/);
});

const GOOD = {
  text: "Passages from the USER's project files:\n\n[contract.pdf · p.4]\nRefunds within 14 days. The refund is paid to the original payment method within five working days of the cancellation, and any invoice already issued for the month is credited in full.",
  used: [{ file: "contract.pdf", where: "p.4", score: 0.8 }],
  skipped: null,
  ms: 12,
};
const sequencedRag = (...results) => {
  const rag = fakeRag();
  let i = 0;
  rag.retrieve = async (o) => (
    rag.calls.retrieve.push(o),
    results[Math.min(i++, results.length - 1)]
  );
  return rag;
};

test("CRAG: a typed question the files could not answer gets one corrective pass, traced as crag_retry", async () => {
  const main = fakeMain();
  const rag = sequencedRag(EMPTY_RETRIEVAL, GOOD);
  const { service, logDir } = setup({ COPILOT_LOG: "1" }, main, { rag });
  service.ask({ text: "What is the refund period?" });
  await tick();
  assert.equal(rag.calls.retrieve.length, 2);
  assert.equal(rag.calls.retrieve[1].why, "crag");
  assert.equal(rag.calls.retrieve[1].deep, true, "the corrective pass searches wider");
  assert.match(
    main.calls[0].messages[1].content,
    /Refunds within 14 days/,
    "the second pass's passages reach the model"
  );
  const retry = traceRecords(logDir).find((r) => r.type === "crag_retry");
  assert.ok(retry, "crag_retry is emitted");
  assert.equal(retry.before, "none");
  const result = traceRecords(logDir).find((r) => r.type === "crag_result");
  assert.equal(result.adopted, true);
  assert.equal(result.after, "enough");
});

test("CRAG runs at most once, even when the second pass finds nothing either", async () => {
  const main = fakeMain();
  const rag = sequencedRag(EMPTY_RETRIEVAL, EMPTY_RETRIEVAL, GOOD);
  const { service, logDir } = setup({ COPILOT_LOG: "1" }, main, { rag });
  service.ask({ text: "What is the refund period?" });
  await tick();
  assert.equal(rag.calls.retrieve.length, 2);
  assert.equal(
    main.calls.length,
    1,
    "the card is still answered, with the usual 'files do not cover it' caveat"
  );
  assert.equal(traceRecords(logDir).find((r) => r.type === "crag_result").adopted, false);
});

test("CRAG does not run when the first pass was enough, or for a card nobody asked for", async () => {
  const main = fakeMain();
  const rag = sequencedRag(GOOD);
  const { service, logDir } = setup({ COPILOT_LOG: "1" }, main, { rag });
  service.ask({ text: "What is the refund period?" });
  await tick();
  assert.equal(rag.calls.retrieve.length, 1);
  assert.equal(
    traceRecords(logDir).some((r) => r.type === "crag_retry"),
    false
  );

  const rag2 = sequencedRag(EMPTY_RETRIEVAL, GOOD);
  const {
    clock,
    service: s2,
    logDir: dir2,
  } = setup({ COPILOT_LOG: "1" }, fakeMain(), { rag: rag2 });
  say(s2, "system", "What does the contract say about the refund period?");
  await clock.advance(5000);
  await tick();
  assert.equal(
    rag2.calls.retrieve.length,
    1,
    "a proactive card keeps its single search (it becomes gap questions)"
  );
  assert.equal(
    traceRecords(dir2).some((r) => r.type === "crag_retry"),
    false
  );
});

// ---- Phase 6: the card says where its answer came from
const doneCard = (events) => events.find((e) => e.type === "card_done");

test("a typed answer carries its grounding: route, lanes, files, sufficiency and no corrective pass", async () => {
  const main = fakeMain();
  const rag = fakeRag();
  const { events, service } = setup({}, main, { rag });
  service.ask({ text: "What is the refund period?" });
  await tick();
  main.calls[0].finish();
  await tick();
  const g = doneCard(events).grounding;
  assert.deepEqual(g.lanes, { docs: true, meetings: false, code: false, okf: false });
  assert.deepEqual(g.files, ["contract.pdf"]);
  assert.equal(g.sufficiency, "enough");
  assert.deepEqual(g.crag, { retried: false, adopted: false });
  assert.equal(g.route, "rag");
});

test("grounding records past meetings, the repo and a corrective pass", async () => {
  const main = fakeMain();
  const rag = sequencedRag(EMPTY_RETRIEVAL, GOOD);
  const memory = fakeMemory();
  const { events, service } = setup({}, main, { rag, memory, ...fakeCode("rag") });
  service.ask({ text: "What did we decide last time about the refund period?" });
  await tick();
  main.calls[0].finish();
  await tick();
  const g = doneCard(events).grounding;
  assert.equal(g.lanes.meetings, true);
  assert.equal(g.crag.retried, true);
  assert.equal(g.crag.adopted, true);
});

test("an answer with no project search has no grounding to show", async () => {
  const main = fakeMain();
  const { events, service } = setup({}, main, { rag: fakeRag({ index: false }) });
  service.ask({ text: "What is the refund period?" });
  await tick();
  main.calls[0].finish();
  await tick();
  assert.equal("grounding" in doneCard(events), false);
});

// ---- Phase 6: the scope selector steers which places a typed question looks in
test("scope: docs only searches the documents, even for a question about earlier meetings", async () => {
  const main = fakeMain();
  const rag = fakeRag();
  const memory = fakeMemory();
  const code = fakeCode("local_vectorless");
  let codeCalls = 0;
  code.localCode.search = async () => (codeCalls++, null);
  const { service } = setup({}, main, { rag, memory, ...code });
  service.ask({ text: "What did we decide last time about the refund period?", scope: "docs" });
  await tick();
  assert.equal(rag.calls.retrieve.length, 1);
  assert.equal(memory.calls.length, 0);
  assert.equal(codeCalls, 0);
});

test("scope: meetings recalls past meetings for any question and leaves documents and code alone", async () => {
  const main = fakeMain();
  const rag = fakeRag();
  const memory = fakeMemory();
  const { service } = setup({}, main, { rag, memory });
  service.ask({ text: "What is the refund period?", scope: "meetings" });
  await tick();
  assert.equal(memory.calls.length, 1);
  assert.equal(rag.calls.retrieve.length, 0);
  assert.match(main.calls[0].messages[1].content, /<past_meetings>/);
});

test("scope: code searches the repo and nothing else", async () => {
  const main = fakeMain();
  const rag = fakeRag();
  const memory = fakeMemory();
  const code = fakeCode("local_vectorless");
  let codeCalls = 0;
  code.localCode.search = async () => (
    codeCalls++,
    { passages: "[src/rag.js]\nfunction retrieve() {}", files: ["src/rag.js"] }
  );
  const { service } = setup({}, main, { rag, memory, ...code });
  service.ask({ text: "What is the refund period?", scope: "code" });
  await tick();
  assert.equal(codeCalls, 1);
  assert.equal(rag.calls.retrieve.length, 0);
  assert.equal(memory.calls.length, 0);
});

test("scope: an unknown value behaves like auto", async () => {
  const main = fakeMain();
  const rag = fakeRag();
  const { service } = setup({}, main, { rag, memory: fakeMemory() });
  service.ask({ text: "What is the refund period?", scope: "everything" });
  await tick();
  assert.equal(rag.calls.retrieve.length, 1);
});

// ---- Two-phase lookup: the planner frames the question and picks what to read
function fakePlanCode({ plan, readResult }) {
  const calls = { plan: [], read: [], search: 0 };
  const investigator = {
    plan: async (input) => (calls.plan.push(input), typeof plan === "function" ? plan() : plan),
    ranges: async () => [],
  };
  const localCode = {
    hasRepos: () => true,
    catalogPrefix: () => "Connected local code repositories:\n- app (/repo)",
    catalogVolatile: () => "",
    brief: async () => [
      {
        name: "app",
        tree: "src/: rag.js, refund.js",
        commits: "abc1234 2026-11-30 Refund window to 30 days",
      },
    ],
    known: (f) => ["src/rag.js", "src/refund.js"].includes(f),
    readPlanned: async (p, opts) => (calls.read.push({ p, opts }), readResult),
    search: async () => (
      calls.search++,
      { passages: "[src/rag.js]\nkeyword hit", files: ["src/rag.js"] }
    ),
  };
  return { calls, extra: { investigator, localCode } };
}
const REFUND_PLAN = {
  question: "Was the refund window changed to 30 days as the email asked?",
  needs: { code: true, changes: true, docs: true },
  files: ["src/refund.js"],
  commits: ["abc1234"],
  docQueries: ["refund window days"],
};

test("lookup plan: the framed question drives the document search and the planned files are read, not keyword hits", async () => {
  const main = fakeMain();
  const rag = fakeRag();
  const { calls, extra } = fakePlanCode({
    plan: REFUND_PLAN,
    readResult: {
      passages:
        "[CODE READ FROM THE REPOSITORY: x]\n\n[app/src/refund.js · L1-L3]\n1| const REFUND_DAYS = 30;",
      read: [{ repo: "app", file: "src/refund.js", lines: "L1-L3" }],
      commits: true,
    },
  });
  const { service } = setup({}, main, { rag, ...extra });
  service.ask({ text: "so is that done?" });
  for (let i = 0; i < 5; i++) await tick();
  assert.equal(calls.plan.length, 1);
  assert.equal(calls.plan[0].typed.includes("so is that done?"), true);
  assert.equal(calls.read.length, 1, "the planned files are read");
  assert.deepEqual(calls.read[0].p.files, ["src/refund.js"]);
  assert.equal(calls.search, 0, "no keyword search when the plan's files were read");
  assert.equal(rag.calls.retrieve[0].query, REFUND_PLAN.question);
  const prompt = main.calls[0].messages[1].content;
  assert.match(prompt, /QUESTION TO ANSWER: Was the refund window changed/);
  assert.match(prompt, /REFUND_DAYS = 30/);
});

test("lookup plan: a failed plan falls back to the keyword search; a plan with nothing chosen does too", async () => {
  for (const plan of [
    () => Promise.reject(new Error("timeout")),
    { ...REFUND_PLAN, files: [], commits: [] },
  ]) {
    const main = fakeMain();
    const { calls, extra } = fakePlanCode({ plan, readResult: null });
    const { service } = setup({}, main, { rag: fakeRag(), ...extra });
    service.ask({ text: "How does the refund work?" });
    for (let i = 0; i < 5; i++) await tick();
    assert.equal(calls.search >= 1, true, "keyword search used as the fallback");
    assert.match(main.calls[0].messages[1].content, /keyword hit/);
  }
});

test("lookup plan: small talk the planner says needs nothing reads no code", async () => {
  const main = fakeMain();
  const { calls, extra } = fakePlanCode({
    plan: {
      question: "How was the weekend?",
      needs: { code: false, changes: false, docs: false },
      files: [],
      commits: [],
      docQueries: [],
    },
    readResult: null,
  });
  const { service } = setup({}, main, { rag: fakeRag(), ...extra });
  service.ask({ text: "how was your weekend?" });
  for (let i = 0; i < 5; i++) await tick();
  assert.equal(calls.read.length, 0);
  assert.equal(calls.search, 0);
});

// ---- Timing: pauses, continuations and replies
// A D1 that redoes any card it may redo whenever `redoWhen` matches the new words, else judges them on their own.
function redoD1(redoWhen) {
  const d1 = fakeD1();
  const base = d1.systemOne.bind(d1);
  d1.systemOne = async (req) => {
    const res = await base(req);
    const text = req.state.new_text.join(" ");
    const keys = req.questions.relation ? Object.keys(req.questions.relation.criteria) : [];
    const replace = keys.find((k) => k.startsWith("replace_"));
    if (replace && redoWhen.test(text))
      res.answers.relation = {
        type: "choice",
        choice: replace,
        confidence: 0.9,
        probabilities: probs(keys, replace, 0.9),
      };
    return res;
  };
  return d1;
}

test("timing: a client who finishes the question after a pause gets the shown card redone in its place", async () => {
  const main = fakeMain();
  const d1 = redoD1(/specifically/i);
  const { clock, events, service } = setup({}, main, { client: d1 });
  say(service, "system", "Can you tell me whether the refund changes are live?");
  await clock.advance(1500);
  assert.equal(main.calls.length, 1);
  main.calls[0].finish("TITLE: Refund changes\n- Yes, live since **Monday**.\nCONFIDENCE: high");
  await tick();
  // a pause, then the client narrows the same question
  await clock.advance(6000);
  say(service, "system", "I mean specifically for the annual plans, are those changed too?");
  await clock.advance(3000);
  assert.equal(main.calls.length, 2, "the card is redone");
  const start = events.filter((e) => e.type === "card_start").at(-1);
  assert.ok(start.replaces, "the new card takes the old one's place");
  assert.match(
    main.calls[1].messages[1].content,
    /refund changes are live/i,
    "the earlier ask is kept"
  );
  assert.match(main.calls[1].messages[1].content, /annual plans/i);
});

test("timing: the USER saying they are checking never redoes the client's card", async () => {
  const main = fakeMain();
  const d1 = redoD1(/./); // a D1 that would redo anything
  const { clock, service } = setup({}, main, { client: d1 });
  say(service, "system", "Can you tell me whether the refund changes are live?");
  await clock.advance(1500);
  main.calls[0].finish("TITLE: Refund changes\n- Yes.\nCONFIDENCE: high");
  await tick();
  const d1Before = d1.calls.length;
  say(service, "mic", "Okay, let me check that for you.");
  await clock.advance(4000);
  assert.equal(d1.calls.length, d1Before, "a stalling reply never even asks D1");
  say(service, "mic", "Sure, noted, one moment please.");
  await clock.advance(4000);
  say(service, "mic", "Right, I see it here now.");
  await clock.advance(4000);
  assert.equal(main.calls.length, 1, "no redo from the USER's short replies");
});

test("timing: a running card is redone (cancelled, kept in place) when the speaker corrects the ask", async () => {
  const main = fakeMain();
  const d1 = redoD1(/sorry/i);
  const { clock, events, service } = setup({}, main, { client: d1 });
  say(service, "system", "What was the revenue for the last quarter?");
  await clock.advance(1500);
  assert.equal(main.calls.length, 1);
  say(service, "system", "Sorry, I mean the gross margin for the last quarter?");
  await clock.advance(3000);
  assert.equal(main.calls[0].aborted, true, "the outdated call is stopped");
  assert.equal(main.calls.length, 2);
  const cancel = events.find((e) => e.type === "card_cancel");
  assert.equal(
    cancel.replacedBy,
    true,
    "the window keeps the card in place until the update arrives"
  );
});

test("timing: a trailing line waits for the rest before a card is decided", async () => {
  const main = fakeMain();
  const { clock, client, service } = setup({}, main);
  say(service, "system", "We have made some changes that I expected from the.");
  await clock.advance(1000);
  assert.equal(client.calls.length, 0, "a mid-thought pause is not the end of the turn");
  say(service, "system", "email that we shared, are those things done?");
  await clock.advance(1000);
  assert.equal(client.calls.length, 1);
  assert.match(client.calls[0].state.new_text.join(" "), /expected from the.*email that we shared/);
});

test("timing: a related follow-up question gets its own card; it never redoes the earlier one", async () => {
  const main = fakeMain();
  const d1 = redoD1(/./); // a D1 that would redo anything it is offered
  const { clock, service } = setup({}, main, { client: d1 });
  say(service, "system", "Is it possible to add recommendations based on past decisions?");
  await clock.advance(1500);
  main.calls[0].finish("TITLE: Feasible\n- Yes.\nCONFIDENCE: high");
  await tick();
  await clock.advance(5000);
  const offered = d1.calls.length;
  say(service, "system", "And what would be a good plan to build something like that?");
  await clock.advance(3000);
  const lastQ = d1.calls.at(-1).questions;
  assert.ok(d1.calls.length > offered);
  assert.ok(
    !Object.keys(lastQ.relation?.criteria ?? {}).some((k) => k.startsWith("replace_")),
    "a complete question's card is not offered for a redo"
  );
  assert.equal(main.calls.length, 2, "the follow-up is a second card");
});

test("timing: a question cut off mid-sentence and finished later redoes its card", async () => {
  const main = fakeMain();
  const d1 = redoD1(/./);
  const judge = d1.systemOne;
  d1.systemOne = async (req) => {
    const res = await judge(req);
    if (res.answers.act) res.answers.act = N(0.9); // the cut-off line is still worth a card
    return res;
  };
  // the cut-off line still makes a card when the speaker stays silent past the pause wait
  const { clock, events, service } = setup({}, main, { client: d1 });
  say(service, "system", "Can you check whether the kill switch actually covers the");
  await clock.advance(3000);
  assert.equal(main.calls.length, 1);
  main.calls[0].finish("TITLE: Kill switch\n- Covers IBKR orders.\nCONFIDENCE: medium");
  await tick();
  say(service, "system", "London shares on the Flagship book as well.");
  await clock.advance(3000);
  assert.equal(main.calls.length, 2);
  assert.ok(
    events.filter((e) => e.type === "card_start").at(-1).replaces,
    "the cut-off card is redone"
  );
  assert.match(main.calls[1].messages[1].content, /covers the London shares/);
});

// ---- The USER explaining a card aloud is not a new question
const KILL_CARD =
  "TITLE: Kill switch\n- It cancels open orders in under **10** seconds.\n- Only orders tagged norvo- are cancelled.\nCONFIDENCE: high";
async function cardThenUser(userLines, { verifyReply } = {}) {
  const main = fakeMain();
  const d1 = fakeD1();
  const { clock, events, service } = setup({}, main, { client: d1 });
  say(service, "system", "How fast does the kill switch cancel orders on IBKR?");
  await clock.advance(1500);
  main.calls[0].finish(KILL_CARD);
  await tick();
  await clock.advance(6000);
  const d1Before = d1.calls.length;
  for (const l of userLines) {
    say(service, "mic", l);
    await clock.advance(2500);
  }
  await clock.advance(3000);
  if (verifyReply && main.calls[1]) main.calls[1].finish(verifyReply);
  await tick();
  return { main, d1, d1Before, events, clock };
}

test("explaining: the USER saying the card's answer to the client makes no card and asks no decider", async () => {
  const r = await cardThenUser([
    "So it cancels all the open orders in under ten seconds for us.",
    "And only the orders that are tagged norvo are cancelled, never yours.",
  ]);
  assert.equal(r.main.calls.length, 1, "no new card, no check: nothing in it is new");
  assert.equal(r.d1.calls.length, r.d1Before, "the decider is not even asked");
});

test("explaining: a short answer in the USER's own words, right after the card, is not checked", async () => {
  const r = await cardThenUser(["Yeah, that is not something you need to worry about."]);
  assert.equal(r.main.calls.length, 1);
  assert.equal(r.d1.calls.length, r.d1Before, "nobody else spoke since the question");
});

test("explaining: a number that differs from the card is checked, and a wrong one is corrected", async () => {
  const r = await cardThenUser(
    ["So it cancels all the open orders in under thirty seconds for us."],
    {
      verifyReply:
        "TITLE: Correction\n- The kill switch cancels in under **10** seconds, not thirty.\nCONFIDENCE: high",
    }
  );
  assert.equal(r.main.calls.length, 2, "a check ran");
  assert.match(r.main.calls[1].messages[1].content, /thirty seconds/);
  assert.match(r.main.calls[1].messages[0].content, /SKIP: correct/);
  assert.equal(r.d1.calls.length, r.d1Before, "it is a check, not a new card decision");
  const shown = r.events.filter((e) => e.type === "card_start").map((e) => e.id);
  assert.equal(shown.length, 2, "the correction is shown");
});

test("explaining: a check that finds everything correct stays invisible", async () => {
  const r = await cardThenUser(
    ["So it cancels all the open orders in under thirty seconds for us."],
    {
      verifyReply: "SKIP: correct",
    }
  );
  assert.equal(r.main.calls.length, 2);
  assert.equal(
    r.events.filter((e) => e.type === "card_start").length,
    1,
    "only the original card was ever shown"
  );
  assert.ok(!r.events.some((e) => e.type === "card_skip" && e.shown), "no 'skipped' line either");
});

test("explaining: a new question from the USER still gets its own card", async () => {
  const r = await cardThenUser([
    "And does the kill switch also cover the London shares on the Flagship book?",
  ]);
  assert.ok(r.d1.calls.length > r.d1Before, "a question is judged as usual");
  assert.equal(r.main.calls.length, 2);
});

test("a small project is read whole for a live answer: no search, and the text is in the prompt", async () => {
  const main = fakeMain();
  const rag = fakeRag();
  rag.whole = () => [
    {
      id: 1,
      name: "contract.pdf",
      chunks: [{ text: "Refunds within 14 days.", meta: { page: 4 } }],
    },
  ];
  const { clock, service } = setup({}, main, { rag });
  say(service, "system", "What does the contract say about the refund period?");
  await clock.advance(5000);
  await tick();
  assert.equal(rag.calls.retrieve.length, 0);
  assert.match(main.calls[0].messages[1].content, /contract\.pdf · p\.4\]\nRefunds within 14 days/);
});

test("with files, a remark is only checked silently, also when D1 says it redoes an earlier check", async () => {
  const main = fakeMain();
  const { clock, client, events, service } = setup({}, main, { rag: fakeRag() });
  const real = client.systemOne;
  // both remarks look worth a card, and the second looks like more of the first
  client.systemOne = async (o) => {
    const r = await real(o);
    if (r.answers.act) r.answers.act = N(0.9);
    return r;
  };
  say(service, "system", "The contract gives them thirty days to ask for a refund on every order.");
  await clock.advance(20000);
  await tick();
  say(
    service,
    "system",
    "Sorry, the contract gives them sixty days to ask for a refund on every order."
  );
  await clock.advance(20000);
  await tick();
  assert.ok(main.calls.length >= 1);
  for (const c of main.calls) assert.match(c.messages[1].content, /CHECK: said/);
  main.calls.at(-1).finish("SKIP: fine");
  await tick();
  assert.ok(!events.some((e) => e.type === "card_done" || e.type === "card_update"));
});

test("with files, a remark with nothing to check costs no model call and does not hold back the next one", async () => {
  const main = fakeMain();
  const { clock, client, service } = setup({}, main, { rag: fakeRag() });
  const real = client.systemOne;
  client.systemOne = async (o) => {
    const r = await real(o);
    if (r.answers.act) r.answers.act = N(0.9);
    return r;
  };
  say(service, "system", "It was easy to do because it is just a list, so I am happy with it.");
  await clock.advance(3000);
  await tick();
  assert.equal(main.calls.length, 0);
  say(service, "system", "The contract gives them sixty days to ask for a refund on every order.");
  await clock.advance(3000);
  await tick();
  assert.equal(main.calls.length, 1, "checked at once, not after the 15 s gap");
});

// ---- Speed: the plan for a question starts beside the decider, not after it
const heldPlan = () => {
  const plans = [];
  const investigator = {
    plan: (input) =>
      new Promise((resolve) => {
        plans.push({ ...input, resolve });
        input.signal.addEventListener("abort", () => resolve(null));
      }),
    ranges: async () => [],
  };
  return { plans, investigator };
};

test("speed: a question's plan starts with the decider, and the card takes that same plan over", async () => {
  const main = fakeMain();
  const rag = fakeRag();
  const d1 = fakeD1();
  const real = d1.systemOne.bind(d1);
  let release;
  const gate = new Promise((r) => (release = r));
  d1.systemOne = async (req) => (await gate, real(req));
  const { plans, investigator } = heldPlan();
  const { clock, service } = setup({}, main, { client: d1, rag, investigator });
  say(service, "system", "What does the contract say about the refund period?");
  await clock.advance(200);
  assert.equal(plans.length, 1, "asked while the decider is still thinking");
  plans[0].onQuestion("How long is the refund window?");
  assert.ok(rag.calls.prefetch.includes("How long is the refund window?"), "its embedding starts mid-plan");
  release();
  for (let i = 0; i < 8; i++) await tick();
  plans[0].resolve({ ...REFUND_PLAN, needs: { code: false, changes: false, docs: true } });
  for (let i = 0; i < 8; i++) await tick();
  assert.equal(plans.length, 1, "never planned twice");
  assert.equal(rag.calls.retrieve[0].query, REFUND_PLAN.question);
  assert.equal(main.calls.length, 1);
});

test("speed: the early plan is stopped when the decider wants no card, and a remark never starts one", async () => {
  const { plans, investigator } = heldPlan();
  const d1 = fakeD1();
  const real = d1.systemOne.bind(d1);
  d1.systemOne = async (req) => {
    const res = await real(req);
    if (res.answers.act) res.answers.act = N(0);
    return res;
  };
  const { clock, service } = setup({}, fakeMain(), { client: d1, rag: fakeRag(), investigator });
  say(service, "system", "The weather has been really nice this week here.");
  await clock.advance(3000);
  assert.equal(plans.length, 0);
  say(service, "system", "Did you watch the match last night by any chance?");
  await clock.advance(3000);
  for (let i = 0; i < 8; i++) await tick();
  assert.equal(plans.length, 1);
  assert.equal(plans[0].signal.aborted, true);
});

test("a key added during a meeting turns answering on and breaks nothing said before it", async () => {
  const env = { COPILOT_QUIET: "normal", OPENROUTER_API_KEY: "" };
  const events = [];
  const service = createEngine({
    env,
    logDir: fs.mkdtempSync(path.join(os.tmpdir(), "copilot-dev-")),
    panel: { send: (e) => events.push(e), open: () => {} },
    client: fakeD1(),
  });
  say(service, "system", "Can you send the revised quote by Friday evening?");
  assert.equal(events.find((e) => e.type === "session").canAnswer, false);

  env.OPENROUTER_API_KEY = "test-key";
  service.refreshClients();

  assert.deepEqual(events.filter((e) => e.type === "problem").at(-1), {
    type: "problem",
    kind: null,
    canAnswer: true,
  });
  assert.doesNotThrow(() => say(service, "mic", "Yes, I will send it on Friday."));
  service.endSession();
});

test("two different Hindi lines are not taken for repeats", () => {
  const { norm } = require("../../src/copilot/main/engineShared");
  assert.notEqual(norm("इसकी कीमत कितनी है"), norm("डिलीवरी कब होगी"));
});
