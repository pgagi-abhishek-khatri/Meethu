const test = require("node:test");
const assert = require("node:assert");

process.env.GOOGLE_CLIENT_ID = "client";
process.env.KV_REST_API_URL = "https://redis.example";

const session = require("../../server/api/session");
const sonioxKey = require("../../server/api/soniox-key");

function stub(t, { who, spent = 0 }) {
  const store = new Map();
  const calls = [];
  t.mock.method(global, "fetch", async (url, options = {}) => {
    calls.push(String(url));
    const reply = (body) => ({ ok: true, json: async () => body });
    if (url.includes("tokeninfo")) return reply(who);
    if (url === "https://redis.example") {
      const [op, name, value] = JSON.parse(options.body);
      if (op === "SET" && !store.has(name)) store.set(name, value);
      return reply({ result: store.get(name) ?? null });
    }
    if (url.includes("openrouter")) return reply({ key: "sk-or-made" });
    if (url.includes("usage-logs")) {
      return reply({ usage_logs: [{ client_reference_id: "a@pgagi.in", cost_usd: spent }] });
    }
    return reply({ api_key: "temp" });
  });
  return calls;
}

async function call(api) {
  const out = {};
  const res = {
    setHeader() {},
    status(code) {
      out.code = code;
      return this;
    },
    json(body) {
      out.body = body;
      return this;
    },
  };
  await api({ method: "POST", headers: { authorization: "Bearer id" } }, res);
  return out;
}

const member = { aud: "client", email: "a@pgagi.in", email_verified: "true", hd: "pgagi.in" };

test("an outside Google account gets no key", async (t) => {
  const calls = stub(t, { who: { ...member, email: "a@gmail.com", hd: undefined } });
  assert.equal((await call(session)).code, 403);
  assert.equal(calls.length, 1);
});

test("a token made for another app is refused", async (t) => {
  stub(t, { who: { ...member, aud: "other" } });
  assert.equal((await call(sonioxKey)).code, 401);
});

test("one OpenRouter key per person, however often they sign in", async (t) => {
  const calls = stub(t, { who: member });
  assert.equal((await call(session)).body.openrouterKey, "sk-or-made");
  assert.equal((await call(session)).body.openrouterKey, "sk-or-made");
  assert.equal(calls.filter((url) => url.includes("openrouter")).length, 1);
});

test("no Soniox key once the week's money is spent", async (t) => {
  stub(t, { who: member, spent: 3 });
  assert.equal((await call(sonioxKey)).code, 429);
});

test("a Soniox key while money is left", async (t) => {
  stub(t, { who: member, spent: 1 });
  assert.deepEqual((await call(sonioxKey)).body, { apiKey: "temp" });
});
