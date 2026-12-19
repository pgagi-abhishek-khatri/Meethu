const test = require("node:test");
const assert = require("node:assert/strict");
const {
  createLiquidClient,
  causeOf,
  ERROR,
} = require("../../src/copilot/core/decision/liquidClient");

const ok = { ok: true, json: async () => ({ answers: { act: 0.9 }, usage: { input_tokens: 5 } }) };
const netFail = () =>
  Object.assign(new TypeError("fetch failed"), { cause: { code: "ETIMEDOUT", name: "Error" } });
const req = { state: {}, questions: {} };

test("a network drop is retried once and then succeeds", async () => {
  let n = 0;
  const c = createLiquidClient({
    apiKey: "k",
    url: "u",
    model: "m",
    timeoutMs: 1500,
    fetchImpl: async () => (++n === 1 ? Promise.reject(netFail()) : ok),
  });
  const r = await c.systemOne(req);
  assert.equal(n, 2);
  assert.equal(r.answers.act, 0.9);
});

test("two network drops fail with the cause code and retried flag", async () => {
  let n = 0;
  const c = createLiquidClient({
    apiKey: "k",
    url: "u",
    model: "m",
    timeoutMs: 1500,
    fetchImpl: async () => {
      n++;
      throw netFail();
    },
  });
  await assert.rejects(c.systemOne(req), (e) => {
    assert.equal(e.code, ERROR.NETWORK);
    assert.equal(e.cause_code, "ETIMEDOUT");
    assert.equal(e.retried, true);
    return true;
  });
  assert.equal(n, 2);
});

test("http errors and a short budget are not retried", async () => {
  let n = 0;
  const http = createLiquidClient({
    apiKey: "k",
    url: "u",
    model: "m",
    timeoutMs: 1500,
    fetchImpl: async () => (n++, { ok: false, status: 500, text: async () => "x" }),
  });
  await assert.rejects(http.systemOne(req), (e) => e.code === ERROR.HTTP);
  assert.equal(n, 1);
  n = 0;
  const tight = createLiquidClient({
    apiKey: "k",
    url: "u",
    model: "m",
    timeoutMs: 500,
    fetchImpl: async () => (n++, Promise.reject(netFail())),
  });
  await assert.rejects(tight.systemOne(req));
  assert.equal(n, 1);
});

test("causeOf lists every address of a dual-stack failure", () => {
  const e = {
    cause: { name: "AggregateError", errors: [{ code: "ETIMEDOUT" }, { code: "ENETUNREACH" }] },
  };
  assert.equal(causeOf(e), "AggregateError[ETIMEDOUT,ENETUNREACH]");
  assert.equal(causeOf({}), undefined);
});
