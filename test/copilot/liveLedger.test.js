const test = require("node:test");
const assert = require("node:assert/strict");
const { createLiveLedger } = require("../../src/copilot/core/memory/liveLedger");

const seg = (id, text, speaker = "OTHER") => ({ id, text, speaker });
const trs = (n, base = 0) => Array.from({ length: n }, (_, i) => seg(base + i + 1, `line number ${base + i + 1} here`));
const reply = (items) => async () => ({ text: "x " + JSON.stringify({ items }) });

test("waits for cadence, then reads and keeps quoted items only", async () => {
  let calls = 0;
  const L = createLiveLedger({
    now: () => 0,
    llm: async () => (calls++, { text: JSON.stringify({ items: [
      { kind: "ask", text: "Send pricing?", quote: "line number 3 here", severity: "high" },
      { kind: "ask", text: "invented", quote: "never said" },
    ] }) }),
  });
  const tr = trs(4);
  assert.equal(await L.update(tr), null);
  assert.equal(calls, 0);
  await L.update(tr, { force: true });
  assert.equal(L.items().length, 1);
  assert.equal(L.items()[0].severity, "high");
});

test("repeat items update status, never double; dismiss sticks", async () => {
  const tr = trs(10);
  let out = [{ kind: "ask", text: "Send pricing?", quote: "line number 3 here" }];
  const L = createLiveLedger({ now: () => 0, llm: async () => ({ text: JSON.stringify({ items: out }) }) });
  await L.update(tr);
  const id = L.items()[0].id;
  L.dismiss(id);
  out = [{ id, kind: "ask", text: "Send pricing?", quote: "line number 12 here", status: "done" }];
  await L.update([...tr, ...trs(10, 10)]);
  assert.equal(L.items().length, 1);
  assert.equal(L.items()[0].status, "dismissed");
});

test("bad JSON retries same lines; cap of 12 open", async () => {
  let n = 0;
  let clock = 0;
  const L = createLiveLedger({ now: () => clock, llm: async () => (++n === 1 ? { text: "nope" } : { text: JSON.stringify({ items: Array.from({ length: 15 }, (_, i) => ({ kind: "decision", text: `d${i}`, quote: "line number 2 here" })) }) }) });
  const tr = trs(10);
  assert.equal(await L.update(tr), null);
  clock += 61000; // a failure backs off one cadence
  await L.update(tr);
  assert.equal(L.open().length, 12);
});

test("no concurrent runs; finish forces a read", async () => {
  let calls = 0;
  const L = createLiveLedger({ now: () => 0, llm: async () => (calls++, { text: reply([]) && '{"items":[]}' }) });
  const tr = trs(10);
  await Promise.all([L.update(tr), L.update(tr)]);
  assert.equal(calls, 1);
  await L.finish([...tr, seg(99, "last word")]);
  assert.equal(calls, 2);
});

test("a known item closes even though its quote is in older lines", async () => {
  let out = [{ kind: "ask", text: "Send pricing?", quote: "line number 3 here" }];
  const L = createLiveLedger({ now: () => 0, llm: async () => ({ text: JSON.stringify({ items: out }) }) });
  const tr = trs(10);
  await L.update(tr);
  const id = L.items()[0].id;
  out = [{ id, kind: "ask", text: "Send pricing?", quote: "line number 3 here", status: "done" }];
  await L.update([...tr, ...trs(10, 10)]);
  assert.equal(L.items()[0].status, "done");
});

test("after a failure it waits for the cadence instead of calling on every line", async () => {
  let t = 0;
  let calls = 0;
  const L = createLiveLedger({ now: () => t, llm: async () => (calls++, { text: "not json" }) });
  const tr = trs(20);
  await L.update(tr);
  t += 1000;
  await L.update([...tr, seg(21, "x")]);
  assert.equal(calls, 1);
  t += 61000;
  await L.update([...tr, seg(21, "x")]);
  assert.equal(calls, 2);
});
