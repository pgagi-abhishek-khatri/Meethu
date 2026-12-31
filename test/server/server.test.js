const test = require("node:test");
const assert = require("node:assert");

process.env.GOOGLE_CLIENT_ID = "client";
process.env.OPENROUTER_API_KEY = "company-key";
process.env.KV_REST_API_URL = "https://redis.example";

const { callModel, setCompanyAccess, COMPANY_KEY } = require("../../src/copilot/core/callModel");
const session = require("../../server/api/session");
const sonioxKey = require("../../server/api/soniox-key");
const openrouter = require("../../server/api/openrouter");

const ANSWER = 'data: {"choices":[]}\n\ndata: {"usage":{"cost":0.25}}\n\ndata: [DONE]\n\n';
const member = { aud: "client", email: "a@pgagi.in", email_verified: "true", hd: "pgagi.in" };

function stub(t, { who = member, soniox = 0, total = 0 } = {}) {
  const seen = { calls: [], added: [], auth: null };
  t.mock.method(global, "fetch", async (url, options = {}) => {
    seen.calls.push(String(url));
    const reply = (body) => ({ ok: true, json: async () => body });
    if (url.includes("tokeninfo")) return reply(who);
    if (url === "https://redis.example") {
      const [op, , value] = JSON.parse(options.body);
      if (op === "INCRBYFLOAT") seen.added.push(value);
      return reply({ result: op === "GET" ? String(total) : 1 });
    }
    if (url.includes("openrouter.ai")) {
      seen.auth = options.headers.Authorization;
      return new Response(ANSWER, { headers: { "content-type": "text/event-stream" } });
    }
    if (url.includes("usage-logs")) {
      return reply({ usage_logs: [{ client_reference_id: "a@pgagi.in", cost_usd: soniox }] });
    }
    return reply({ api_key: "temp" });
  });
  return seen;
}

let tokens = 0;
async function call(api, path) {
  const out = { text: "" };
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
    write(chunk) {
      out.text += Buffer.from(chunk).toString();
    },
    end() {
      out.code ??= this.statusCode;
      return this;
    },
  };
  // A new token each time, so no test is answered from the server's cache.
  const headers = { authorization: `Bearer id${++tokens}` };
  await api({ method: "POST", headers, query: { path }, body: {} }, res);
  return out;
}

test("an outside Google account is refused", async (t) => {
  const seen = stub(t, { who: { ...member, email: "a@gmail.com", hd: undefined } });
  assert.equal((await call(openrouter, "chat/completions")).code, 403);
  assert.equal((await call(session)).code, 403);
  assert.ok(!seen.calls.some((url) => url.includes("openrouter.ai")));
});

test("a token made for another app is refused", async (t) => {
  stub(t, { who: { ...member, aud: "other" } });
  assert.equal((await call(sonioxKey)).code, 401);
});

test("a model call uses the company key, streams back and is counted", async (t) => {
  const seen = stub(t);
  const out = await call(openrouter, "chat/completions");
  assert.equal(out.text, ANSWER);
  assert.equal(seen.auth, "Bearer company-key");
  assert.deepEqual(seen.added, [0.25]);
});

test("no model call once the week's money is spent", async (t) => {
  const seen = stub(t, { total: 2 });
  assert.equal((await call(openrouter, "chat/completions")).code, 402);
  assert.ok(!seen.calls.some((url) => url.includes("openrouter.ai")));
});

test("only the model endpoints are passed on", async (t) => {
  stub(t);
  assert.equal((await call(openrouter, "keys")).code, 404);
});

test("a Soniox key while money is left, none once it is spent", async (t) => {
  stub(t, { soniox: 1 });
  assert.deepEqual((await call(sonioxKey)).body, { apiKey: "temp" });
  stub(t, { soniox: 3 });
  assert.equal((await call(sonioxKey)).code, 429);
});

test("the app sends a company account's calls to the server with its sign-in token", async () => {
  setCompanyAccess(async () => ({ url: "https://keys.example/or", token: "id" }));
  const sent = [];
  const fetchImpl = async (url, options) => sent.push([url, options.headers.Authorization]);
  await callModel({ apiKey: COMPANY_KEY }, "/chat/completions", {}, { fetchImpl });
  await callModel({ apiKey: "sk-or-own" }, "/chat/completions", {}, { fetchImpl });
  setCompanyAccess(null);
  assert.deepEqual(sent, [
    ["https://keys.example/or/chat/completions", "Bearer id"],
    ["https://openrouter.ai/api/v1/chat/completions", "Bearer sk-or-own"],
  ]);
});
