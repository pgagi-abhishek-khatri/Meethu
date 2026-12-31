// PGAGI Workspace: the read-only MCP client, token rotation, and the question lookup. No network.
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const os = require("os");
const path = require("path");
const { createMcpClient } = require("../../src/copilot/pgagi/mcpClient");
const { createPgagiAuth } = require("../../src/copilot/pgagi/auth");
const { createLookup, wantsWorkspace, clean } = require("../../src/copilot/pgagi/lookup");

const json = (status, body, headers = { "content-type": "application/json" }) => ({
  status,
  headers: { get: (k) => headers[k.toLowerCase()] },
  text: async () => JSON.stringify(body),
  json: async () => body,
});
const rpc = (data, { isError = false, structured = true } = {}) =>
  json(200, {
    jsonrpc: "2.0",
    id: 1,
    result:
      structured && !Array.isArray(data)
        ? {
            content: [{ type: "text", text: JSON.stringify(data) }],
            structuredContent: data,
            isError,
          }
        : {
            content: [
              { type: "text", text: typeof data === "string" ? data : JSON.stringify(data) },
            ],
            isError,
          },
  });

test("client: reads structured and text results, and refuses a write tool", async () => {
  const calls = [];
  const client = createMcpClient({
    fetchImpl: async (url, init) => {
      const body = JSON.parse(init.body);
      calls.push(body.params.name);
      return body.params.name === "whoami" ? rpc({ email: "a@b.c" }) : rpc([{ id: 1 }]);
    },
    getToken: async () => ({ ok: true, token: "t" }),
  });
  assert.deepEqual((await client.call("whoami")).data, { email: "a@b.c" });
  assert.deepEqual((await client.call("list_projects")).data, [{ id: 1 }]);
  const refused = await client.call("create_ticket", { title: "x" });
  assert.equal(refused.errorCode, "tool_not_allowed");
  assert.deepEqual(calls, ["whoami", "list_projects"]); // the write tool never reached the network
});

test("client: a 401 refreshes once and repeats; a second 401 asks to reconnect", async () => {
  let refreshed = 0;
  let seen = [];
  const client = createMcpClient({
    fetchImpl: async (url, init) => {
      seen.push(init.headers.Authorization);
      return init.headers.Authorization === "Bearer new" ? rpc({ ok: 1 }) : json(401, {});
    },
    getToken: async ({ forceRefresh }) => {
      if (forceRefresh) refreshed++;
      return { ok: true, token: forceRefresh ? "new" : "old" };
    },
  });
  assert.equal((await client.call("whoami")).ok, true);
  assert.equal(refreshed, 1);
  assert.deepEqual(seen, ["Bearer old", "Bearer new"]);

  const stuck = createMcpClient({
    fetchImpl: async () => json(401, {}),
    getToken: async () => ({ ok: true, token: "x" }),
  });
  assert.equal((await stuck.call("whoami")).errorCode, "reconnect_needed");
});

test("client: tool errors, rate limits and outages get their own codes", async () => {
  const make = (response) =>
    createMcpClient({
      fetchImpl: async () => response,
      getToken: async () => ({ ok: true, token: "t" }),
    });
  assert.equal(
    (await make(rpc("No access", { isError: true })).call("whoami")).errorCode,
    "tool_error"
  );
  assert.equal((await make(json(429, {})).call("whoami")).errorCode, "rate_limited");
  assert.equal((await make(json(503, {})).call("whoami")).errorCode, "network");
  assert.equal((await make(json(403, {})).call("whoami")).errorCode, "forbidden");
});

function authIn(dir, handler, now = () => 1_000_000) {
  return createPgagiAuth({
    dir,
    fetchImpl: async (url, init) => handler(url, init),
    runOAuthLoopbackFlow: async () => {
      throw new Error("not used");
    },
    OAuthFlowError: class extends Error {},
    now,
  });
}
const seed = (dir, over = {}) => {
  fs.writeFileSync(
    path.join(dir, "pgagi-login.bin"),
    JSON.stringify({
      clientId: "c",
      accessToken: "a1",
      refreshToken: "r1",
      expiresAt: 1_000_000 + 10 * 60e3,
      ...over,
    })
  );
};

test("auth: refresh rotation saves the new refresh token, once for concurrent callers", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pgagi-"));
  seed(dir, { expiresAt: 1 }); // expired
  let tokenCalls = 0;
  const auth = authIn(dir, async (url, init) => {
    tokenCalls++;
    assert.match(String(init.body), /grant_type=refresh_token/);
    return json(200, { access_token: "a2", refresh_token: "r2", expires_in: 3600 });
  });
  const [x, y] = await Promise.all([auth.getToken(), auth.getToken()]);
  assert.equal(x.token, "a2");
  assert.equal(y.token, "a2");
  assert.equal(tokenCalls, 1);
  assert.equal(auth.credential().refreshToken, "r2");
});

test("auth: invalid_grant flags a reconnect and keeps the login for the page", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pgagi-"));
  seed(dir, { expiresAt: 1 });
  const auth = authIn(dir, async () => json(400, { error: "invalid_grant" }));
  assert.equal((await auth.getToken()).errorCode, "reconnect_needed");
  assert.equal(auth.credential().needsReconnect, true);
  assert.equal((await auth.getToken()).errorCode, "reconnect_needed"); // no more token calls needed
});

test("auth: a network failure keeps the login and is not a reconnect", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pgagi-"));
  seed(dir, { expiresAt: 1 });
  const auth = authIn(dir, async () => {
    throw new Error("offline");
  });
  assert.equal((await auth.getToken()).errorCode, "network");
  assert.equal(Boolean(auth.credential().needsReconnect), false);
});

test("auth: disconnect removes the login and revokes the refresh token", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pgagi-"));
  seed(dir);
  let revoked = "";
  const auth = authIn(dir, async (url, init) => {
    if (String(url).endsWith("/revoke")) revoked = String(init.body);
    return json(200, {});
  });
  await auth.disconnect();
  assert.equal(auth.credential(), null);
  assert.match(revoked, /token=r1/);
});

const PROJECTS = [
  { id: "p-sim", key: "NORVOC", name: "Investment OS" },
  { id: "p-oya", key: "KIVARA", name: "Kivara" },
];
function fakeCall(extra = {}) {
  const log = [];
  const call = async (tool, args) => {
    log.push([tool, args]);
    if (extra[tool]) return extra[tool](args);
    if (tool === "list_projects") return { ok: true, data: PROJECTS };
    return { ok: false, errorCode: "network" };
  };
  return { call, log };
}

test("lookup: a ticket key reads that ticket and its comments", async () => {
  const { call, log } = fakeCall({
    get_ticket: () => ({
      ok: true,
      data: {
        key: "NORVOC-14",
        number: 14,
        title: "Translate tests",
        status: "todo",
        priority: "high",
        dueDate: "2026-10-16",
        description: "Do the thing",
        checklistItems: [
          { text: "a", done: true },
          { text: "b", done: false },
        ],
      },
    }),
    list_ticket_comments: () => ({
      ok: true,
      data: [
        { createdAt: "2026-12-01T00:00:00Z", author: { name: "Rohan" }, body: "Blocked on access" },
      ],
    }),
    search: () => ({ ok: true, data: {} }),
  });
  const { lookup } = createLookup({ call });
  const r = await lookup({ query: "what is the status of NORVOC-14?" });
  assert.match(r.text, /NORVOC-14/);
  assert.match(r.text, /Blocked on access/);
  assert.match(r.text, /1\/2 done/);
  assert.ok(log.some(([t, a]) => t === "get_ticket" && a.projectId === "p-sim" && a.number === 14));
});

test("lookup: a question about messages reads the top project's channels", async () => {
  const { call, log } = fakeCall({
    search: () => ({
      ok: true,
      data: {
        tickets: {
          items: [
            {
              key: "KIVARA-290",
              number: 290,
              title: "Clearance",
              status: "in_progress",
              project: { id: "p-oya", key: "KIVARA", name: "Kivara" },
            },
          ],
        },
        messages: { items: [] },
      },
    }),
    list_chat_channels: () => ({
      ok: true,
      data: [{ id: "c1", name: "internal", archived: false }],
    }),
    list_chat_messages: () => ({
      ok: true,
      data: {
        items: [
          {
            createdAt: "2026-12-20T10:00:00Z",
            author: { name: "Pratik" },
            body: "Supplier flow ships tomorrow @[Javeriya](28372431-0c6a-42d9-9376-16a6b08afb95)",
            replyCount: 2,
          },
        ],
      },
    }),
  });
  const { lookup } = createLookup({ call });
  const r = await lookup({ query: "what was the latest update posted about clearance" });
  assert.match(r.text, /Supplier flow ships tomorrow @Javeriya/);
  assert.match(r.text, /\(2 replies\)/);
  assert.ok(log.some(([t]) => t === "list_chat_messages"));
});

test("lookup: a slow call is left out, the rest stays, and nothing throws", async () => {
  const { call } = fakeCall({
    get_my_work: () => ({
      ok: true,
      data: {
        buckets: {
          overdue: [
            {
              key: "NORVOC-14",
              title: "T",
              status: "todo",
              project: { name: "Investment OS" },
              overdue: true,
            },
          ],
          today: [],
          this_week: [],
        },
      },
    }),
    search: () => new Promise(() => {}), // never answers
  });
  const { lookup } = createLookup({ call, deadlineMs: 50 });
  const r = await lookup({ query: "what is overdue on my plate for the project" });
  // The stalled search is cut at the deadline; what already arrived stays.
  assert.match(r.text, /NORVOC-14/);
  assert.match(r.text, /OVERDUE/);
});

test("lookup: failures give an empty block, never an error", async () => {
  const { call } = fakeCall();
  const { lookup } = createLookup({ call });
  assert.deepEqual(await lookup({ query: "random chatter about lunch" }), {
    text: "",
    used: false,
  });
});

test("text from other people is cleaned: hidden characters, mentions, length", () => {
  assert.equal(clean("a\u202Eb\u200Bc", 50), "abc");
  assert.equal(clean("hi @[Sam](28372431-0c6a-42d9-9376-16a6b08afb95)!", 50), "hi @Sam!");
  assert.equal(clean("x".repeat(400), 20).length, 20);
});

test("wantsWorkspace: work talk and ticket keys, not small talk", () => {
  assert.equal(wantsWorkspace("any update on NORVOC-14"), true);
  assert.equal(wantsWorkspace("when is the milestone due"), true);
  assert.equal(wantsWorkspace("how was your weekend"), false);
});

test("lookup: meeting project name resolves to the PGAGI project and lists its open tickets", async () => {
  const calls = [];
  const call = async (tool, args) => {
    calls.push([tool, args]);
    if (tool === "list_projects")
      return { ok: true, data: [{ id: "p1", key: "NORVOC", name: "Investment OS", status: "active", clientOrg: { name: "NORVO Capital" } }, { id: "p2", key: "KIVARA", name: "Kivara", status: "active" }] };
    if (tool === "list_tickets")
      return { ok: true, data: { tickets: [{ key: "NORVOC-7", title: "Sync job", status: "in_progress", priority: "high", dueDate: "2026-12-21" }, { key: "NORVOC-14", title: "Old", status: "todo", dueDate: "2026-10-16" }] } };
    return { ok: false };
  };
  const { lookup } = createLookup({ call, now: () => Date.parse("2026-12-21T09:00:00Z") });
  const r = await lookup({ query: "give me the list of tasks for today", projectName: "NORVO" });
  assert.match(r.text, /Investment OS/);
  assert.match(r.text, /1 due today/);
  assert.ok(r.text.indexOf("NORVOC-7") < r.text.indexOf("NORVOC-14"));
  assert.equal(calls.find((c) => c[0] === "list_tickets")[1].projectId, "p1");
});
