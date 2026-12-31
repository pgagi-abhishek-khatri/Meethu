const test = require("node:test");
const assert = require("node:assert/strict");
const { checkOpenRouterKey } = require("../../src/copilot/main/checkKey");

const says = (reply) => checkOpenRouterKey("sk-or-x", { fetchImpl: async () => reply() });
const ok = (data) => () => ({ ok: true, status: 200, json: async () => ({ data }) });

test("only a key OpenRouter accepts, with room to spend, is called working", async () => {
  assert.equal(await says(ok({ limit_remaining: null })), "");
  assert.equal(await says(ok({ limit_remaining: 2 })), "");
  assert.match(await says(ok({ limit_remaining: 0 })), /spending limit/);
  assert.match(await says(() => ({ ok: false, status: 401 })), /does not accept/);
  assert.match(
    await says(() => {
      throw new TypeError("fetch failed");
    }),
    /could not be reached/
  );
});

test("an account with no credit is said so, and an unreadable balance passes", async () => {
  const credits = (status, data) => (url) =>
    url.endsWith("/credits")
      ? { ok: status === 200, status, json: async () => ({ data }) }
      : { ok: true, status: 200, json: async () => ({ data: { limit_remaining: null } }) };
  const check = (fetchImpl) =>
    checkOpenRouterKey("sk-or-x", { fetchImpl: async (u) => fetchImpl(u) });
  assert.match(await check(credits(200, { total_credits: 5, total_usage: 5 })), /no credit/);
  assert.equal(await check(credits(200, { total_credits: 5, total_usage: 1 })), "");
  assert.equal(await check(credits(403)), "");
});
