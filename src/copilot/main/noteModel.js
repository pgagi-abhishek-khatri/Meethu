// The notes screens' model calls (chat inside a note, summaries, titles). The window sends a chat request without a key
// or a model; this adds both, with the copilot's privacy routing, and passes the reply back as it arrives.
const { noThinking, routing } = require("../config/budgets");
const { callModel } = require("../core/callModel");

const MAX_TOKENS = 25000;
const SILENCE_MS = 90000; // nothing at all for this long: the provider has stalled

function createNoteModel({ access, fetchImpl = fetch, silenceMs = SILENCE_MS }) {
  const running = new Map();

  // -> { status, headers } once the provider answers (the body follows through `send`), or { error }.
  async function start({ id, job, body } = {}, send) {
    const { apiKey, model, baseUrl, compat } = access();
    if (typeof id !== "string" || running.has(id) || !Array.isArray(body?.messages))
      return { error: "bad_request" };
    if (!apiKey) return { error: "no_key" };
    const ctl = new AbortController();
    running.set(id, ctl);
    let timer;
    let silent = false;
    const heard = () => {
      clearTimeout(timer);
      timer = setTimeout(() => {
        silent = true;
        ctl.abort();
      }, silenceMs);
    };
    const finish = () => {
      clearTimeout(timer);
      running.delete(id);
    };
    const why = () => (silent ? "timeout" : ctl.signal.aborted ? "cancelled" : "unreachable");
    heard();
    let res;
    try {
      res = await callModel(
        { apiKey, baseUrl, compat },
        "/chat/completions",
        {
          model,
          messages: body.messages,
          ...(Array.isArray(body.tools) ? { tools: body.tools, tool_choice: "auto" } : {}),
          stream: body.stream === true,
          max_tokens: Math.min(Number(body.max_tokens) || 4096, MAX_TOKENS),
          ...(/claude/i.test(model) ? {} : { temperature: 0.3 }), // newer Claude models refuse a temperature
          ...(job === "title" ? { reasoning: noThinking(model) } : {}),
          ...routing(model),
        },
        { fetchImpl, signal: ctl.signal }
      );
    } catch {
      finish();
      return { error: why() };
    }
    (async () => {
      try {
        for await (const chunk of res.body ?? []) {
          heard();
          send({ id, data: chunk });
        }
        send({ id, done: true });
      } catch {
        send({ id, error: why() });
      } finally {
        finish();
      }
    })();
    const type = res.headers.get("content-type");
    return { status: res.status, headers: type ? { "content-type": type } : {} };
  }

  return { start, cancel: (id) => running.get(id)?.abort() };
}

module.exports = { createNoteModel };
