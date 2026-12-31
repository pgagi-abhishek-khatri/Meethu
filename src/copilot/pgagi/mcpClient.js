// A thin client for the PGAGI Workspace MCP server (Streamable HTTP, stateless, JSON replies):
// one POST /api/mcp per tool call. Read-only use only: this module never names a write tool.
// Must run in the Electron main process: the server refuses any request that carries a browser Origin.
const MCP_URL = "https://workspace.pgagi.in/api/mcp";
const REQUEST_TIMEOUT_MS = 15000;
const MAX_ERROR_TEXT = 300;

// The only tools the copilot may call. A write tool is refused here, whatever a caller asks for.
const READ_TOOLS = new Set([
  "whoami",
  "search",
  "get_my_work",
  "list_projects",
  "list_tickets",
  "get_ticket",
  "list_ticket_comments",
  "list_chat_channels",
  "list_chat_messages",
  "list_chat_thread_replies",
  "search_chat_messages",
]);

const isObject = (v) => v !== null && typeof v === "object" && !Array.isArray(v);

// A reply is plain JSON, or one SSE "data:" event when a proxy turns it into a stream.
function parseBody(text, contentType) {
  if (!text) return null;
  try {
    if (/text\/event-stream/i.test(contentType ?? "")) {
      const line = text.split(/\r?\n/).find((l) => l.startsWith("data:"));
      return line ? JSON.parse(line.slice(5).trim()) : null;
    }
    return JSON.parse(text);
  } catch {
    return null;
  }
}

function resultData(result) {
  if (isObject(result.structuredContent)) return result.structuredContent;
  const text = (result.content ?? []).find((c) => c?.type === "text")?.text;
  if (typeof text !== "string") return null;
  try {
    return JSON.parse(text);
  } catch {
    return text;
  }
}

/**
 * getToken({ forceRefresh }) -> { ok: true, token } | { ok: false, errorCode }.
 * call(tool, args, { signal }) -> { ok: true, data } | { ok: false, errorCode, message? }.
 */
function createMcpClient({ fetchImpl, getToken, url = MCP_URL, timeoutMs = REQUEST_TIMEOUT_MS }) {
  let nextId = 1;

  async function once(token, tool, args, signal) {
    let response;
    try {
      const timeout = AbortSignal.timeout(timeoutMs);
      response = await fetchImpl(url, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${token}`,
          "Content-Type": "application/json",
          Accept: "application/json, text/event-stream",
        },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: nextId++,
          method: "tools/call",
          params: { name: tool, arguments: args ?? {} },
        }),
        signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
      });
    } catch (error) {
      return {
        ok: false,
        errorCode: error?.name === "AbortError" && signal?.aborted ? "aborted" : "network",
      };
    }
    const { status } = response;
    if (status === 401) return { ok: false, errorCode: "unauthorized" };
    if (status === 403) return { ok: false, errorCode: "forbidden" };
    if (status === 404) return { ok: false, errorCode: "mcp_unavailable" };
    if (status === 429) return { ok: false, errorCode: "rate_limited" };
    if (status >= 500) return { ok: false, errorCode: "network" };
    let text = "";
    try {
      text = await response.text();
    } catch {
      return { ok: false, errorCode: "network" };
    }
    const body = parseBody(text, response.headers?.get?.("content-type"));
    if (!isObject(body)) return { ok: false, errorCode: "bad_response" };
    if (body.error) return { ok: false, errorCode: "rpc_error" };
    const result = body.result;
    if (!isObject(result)) return { ok: false, errorCode: "bad_response" };
    if (result.isError) {
      const message = (result.content ?? []).find((c) => c?.type === "text")?.text;
      return {
        ok: false,
        errorCode: "tool_error",
        message: typeof message === "string" ? message.slice(0, MAX_ERROR_TEXT) : undefined,
      };
    }
    return { ok: true, data: resultData(result) };
  }

  async function call(tool, args, { signal } = {}) {
    if (!READ_TOOLS.has(tool)) return { ok: false, errorCode: "tool_not_allowed" };
    const access = await getToken({ forceRefresh: false });
    if (!access.ok) return { ok: false, errorCode: access.errorCode };
    const first = await once(access.token, tool, args, signal);
    if (first.ok || first.errorCode !== "unauthorized") return first;
    // A refused token did nothing: refresh once and repeat.
    const refreshed = await getToken({ forceRefresh: true });
    if (!refreshed.ok) return { ok: false, errorCode: refreshed.errorCode };
    const second = await once(refreshed.token, tool, args, signal);
    return second.errorCode === "unauthorized"
      ? { ok: false, errorCode: "reconnect_needed" }
      : second;
  }

  return { call };
}

module.exports = { createMcpClient, MCP_URL, READ_TOOLS };
