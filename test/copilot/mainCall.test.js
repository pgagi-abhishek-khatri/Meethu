const test = require("node:test");
const assert = require("node:assert/strict");
const { createMainModel } = require("../../src/copilot/main/mainCall");

const sse = (text) => ({
  ok: true,
  body: (async function* () {
    yield Buffer.from(
      `data: ${JSON.stringify({ choices: [{ delta: { content: text } }] })}\n\ndata: [DONE]\n\n`
    );
  })(),
});
const drop = () => Object.assign(new TypeError("fetch failed"), { cause: { code: "ECONNRESET" } });
const msgs = [{ role: "user", content: "hi" }];

test("a connection dropped before the first byte is retried once", async () => {
  let n = 0;
  const m = createMainModel({
    apiKey: "k",
    model: "m",
    retryNetworkMs: 1,
    fetchImpl: async () => (++n === 1 ? Promise.reject(drop()) : sse("hello")),
  });
  const r = await m({ messages: msgs });
  assert.equal(r.text, "hello");
  assert.equal(n, 2);
});

test("two drops fail with the cause; an abort is never retried", async () => {
  let n = 0;
  const m = createMainModel({
    apiKey: "k",
    model: "m",
    retryNetworkMs: 1,
    fetchImpl: async () => (n++, Promise.reject(drop())),
  });
  await assert.rejects(m({ messages: msgs }), (e) => e.cause_code === "ECONNRESET");
  assert.equal(n, 2);
  n = 0;
  const ac = new AbortController();
  ac.abort();
  await assert.rejects(m({ messages: msgs, signal: ac.signal }));
  assert.equal(n, 1);
});

test("http errors other than 402 are not retried", async () => {
  let n = 0;
  const m = createMainModel({
    apiKey: "k",
    model: "m",
    retryNetworkMs: 1,
    fetchImpl: async () => (n++, { ok: false, status: 500 }),
  });
  await assert.rejects(m({ messages: msgs }), (e) => e.code === "http_500");
  assert.equal(n, 1);
});

test("fast and recap turn Claude's thinking off; the recap gets room for its bullets", async () => {
  const bodies = [];
  const m = createMainModel({
    apiKey: "k",
    model: "anthropic/claude-haiku-5.5:nitro",
    fetchImpl: async (_u, init) => (bodies.push(JSON.parse(init.body)), sse("ok")),
  });
  await m({ messages: msgs, tier: "fast" });
  await m({ messages: msgs, tier: "recap" });
  await m({ messages: msgs, tier: "help", model: "anthropic/claude-sonnet-5.5" });
  assert.deepEqual(bodies[0].reasoning, { enabled: false });
  assert.deepEqual(bodies[1].reasoning, { enabled: false });
  assert.equal(bodies[1].max_tokens, 2000);
  assert.deepEqual(bodies[2].reasoning, { effort: "low" });
});
