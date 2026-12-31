// Streams the main model's answer from OpenRouter chat completions (SSE). Main process, no Electron.
// reasoning, provider routing and per-model prompt notes come from config/budgets.js (reasoningFor, modelExtras). Web search is OpenRouter's
// server tool: the text only starts after the search, so the card shows "searching" until then.
const {
  ANSWER_LIMITS,
  reasoningFor,
  noThinking,
  modelExtras,
  backupAfterMs,
  thinksLive,
  planRouting,
} = require("../config/budgets");
const { causeOf } = require("../core/decision/liquidClient");
const { createAnthropicStream, isClaude } = require("./anthropicCall");
const { callModel } = require("../core/callModel");

// Tuned for a live meeting (see openrouter.ai/docs/guides/features/server-tools/web-search): Exa's fast mode
// (about 0.5 s), a few short results, and at most two searches, so the answer is not held up by a long research loop.
const WEB_SEARCH = {
  type: "openrouter:web_search",
  parameters: {
    engine: "exa",
    mode: "fast",
    max_results: 4,
    max_total_results: 6,
    search_context_size: "low",
  },
};

// The deep model (Claude) searches natively: no engine to pick, at most two searches.
const DEEP_SEARCH = { type: "openrouter:web_search", parameters: { max_uses: 2 } };

const sizeOf = (messages) =>
  (messages ?? []).reduce((n, m) => n + (typeof m.content === "string" ? m.content.length : 0), 0);

const backupHelps = (e) =>
  e.code === "empty" || e.code === "stream_error" || /^http_(?:429|5\d\d)$/.test(e.code ?? "");

// Once an answer has begun, a provider that sends no more words for this long has stalled: keep what there is.
const STALL_MS = 6000;
// ponytail: one long limit for web answers, which may stop mid-answer to search again (searches took 8-13 s);
// time it from the search's own events if 20 s proves wrong.
const WEB_STALL_MS = 20000;

function createMainModel({
  apiKey,
  anthropicKey, // BYOK: Claude models go straight to Anthropic; OpenRouter stays the fallback
  model,
  baseUrl = "https://openrouter.ai/api/v1",
  compat = false, // the user's own server (core/callModel.js)
  fetchImpl = fetch,
  now = Date.now,
  retry402Ms = 4000,
  retryNetworkMs = 300,
  backupMs = backupAfterMs,
  stallMs = STALL_MS,
  webStallMs = WEB_STALL_MS,
}) {
  // stream({messages, tier, web, signal, onDelta}) -> { text, sources, usage, firstTokenMs, totalMs }
  const attempt = async function stream({
    messages,
    tier = "fast",
    web = false,
    signal,
    onDelta,
    model: modelOverride,
    think = true,
  }) {
    const useModel = modelOverride || model;
    if (!apiKey) throw Object.assign(new Error("no key"), { code: "no_key" });
    const limits = ANSWER_LIMITS[tier] ?? ANSWER_LIMITS.fast;
    const reasoning = think ? reasoningFor(useModel, tier) : noThinking(useModel);
    const timeout = AbortSignal.timeout(limits.timeoutMs);
    const stall = new AbortController();
    let stallTimer = null;
    const t0 = now();
    const request = {
      model: useModel,
      ...modelExtras(useModel, messages),
      ...(think ? {} : planRouting(useModel)), // a quick call is all about its first word
      stream: true,
      max_tokens: limits.maxTokens,
      temperature: 0.3,
      ...(reasoning ? { reasoning } : {}),
      ...(web ? { tools: [tier === "deep" ? DEEP_SEARCH : WEB_SEARCH], max_tool_calls: 2 } : {}),
    };
    const res = await callModel({ apiKey, baseUrl, compat }, "/chat/completions", request, {
      fetchImpl,
      signal: AbortSignal.any([...(signal ? [signal] : []), timeout, stall.signal]),
    });
    if (!res.ok) {
      // The provider's reason (no key text in it), for the trace: "main model 400: …"
      const why = await Promise.resolve(res.text?.())
        .then((t) =>
          String(t ?? "")
            .replace(/\s+/g, " ")
            .slice(0, 300)
        )
        .catch(() => "");
      throw Object.assign(new Error(`main model ${res.status}${why ? `: ${why}` : ""}`), {
        code: `http_${res.status}`,
      });
    }

    let text = "";
    let usage = null;
    let finishReason = null;
    let firstTokenMs = null;
    const sources = new Map();
    const take = (data) => {
      if (data.usage) usage = data.usage;
      finishReason = data.choices?.[0]?.finish_reason ?? finishReason;
      const delta = data.choices?.[0]?.delta;
      for (const a of delta?.annotations ?? [])
        if (a.type === "url_citation" && a.url_citation?.url)
          sources.set(a.url_citation.url, {
            url: a.url_citation.url,
            title: a.url_citation.title ?? "",
            snippet: String(a.url_citation.content ?? "").slice(0, 400), // what the card shows when a source is tapped
          });
      const piece = delta?.content;
      if (piece) {
        firstTokenMs ??= now() - t0;
        text += piece;
        clearTimeout(stallTimer);
        stallTimer = setTimeout(() => stall.abort(), web ? webStallMs : stallMs);
        onDelta?.(text);
      }
    };

    const decoder = new TextDecoder();
    let buf = "";
    try {
      for await (const chunk of res.body) {
        buf += decoder.decode(chunk, { stream: true });
        let nl;
        while ((nl = buf.indexOf("\n")) >= 0) {
          const line = buf.slice(0, nl).trim();
          buf = buf.slice(nl + 1);
          if (!line.startsWith("data:")) continue; // SSE comments (": OPENROUTER PROCESSING") and blanks
          const payload = line.slice(5).trim();
          if (payload === "[DONE]") continue;
          try {
            const data = JSON.parse(payload);
            if (data.error)
              throw Object.assign(new Error(data.error.message ?? "stream error"), {
                code: "stream_error",
              });
            take(data);
          } catch (e) {
            if (e.code === "stream_error") throw e; // a malformed line is skipped
          }
        }
      }
    } catch (e) {
      // Words already written are kept when the provider stalled, or the whole call ran out of time.
      if (signal?.aborted || !(stall.signal.aborted || (timeout.aborted && text))) throw e;
      finishReason = "length"; // shown as cut short
    } finally {
      clearTimeout(stallTimer);
    }
    return {
      text,
      sources: [...sources.values()],
      usage,
      finishReason,
      firstTokenMs,
      totalMs: now() - t0,
    };
  };
  // OpenRouter answers 402 when the credits are reserved by requests still running (several web answers at once):
  // the balance is fine, so wait for them to settle and try once more.
  // A dropped connection before the first byte (fetch's TypeError) is retried once, quickly. Nothing has been
  // shown yet, so a repeat costs only the delay. A timeout or an abort is never retried.
  const withRetry = async function withRetry(args) {
    try {
      return await attempt(args);
    } catch (e) {
      if (args.signal?.aborted) throw e;
      if (e.code === "http_402") {
        await new Promise((r) => setTimeout(r, retry402Ms));
        return attempt(args);
      }
      const busy = /^http_(?:429|5\d\d)$/.test(e.code ?? "");
      if (busy || (e instanceof TypeError && e.name !== "AbortError" && !e.code)) {
        if (!busy) e.cause_code = causeOf(e);
        await new Promise((r) => setTimeout(r, retryNetworkMs));
        try {
          return await attempt(args);
        } catch (second) {
          if (second instanceof TypeError) second.cause_code = causeOf(second);
          throw second;
        }
      }
      throw e;
    }
  };

  // backupAfterMs: the first call (thinking on a small prompt only) and, when it is slow, one without thinking. The first to write is the answer and
  // the other is stopped, so a card never waits out a long think (or gets none at all, when it hits the token cap).
  const viaOpenRouter = async function withBackup(args) {
    const useModel = args.model || model;
    const after = args.web ? null : backupMs(useModel, args.tier, sizeOf(args.messages));
    if (after == null) return withRetry(args);
    const think = thinksLive(useModel, args.tier, sizeOf(args.messages));
    const t0 = now();
    const calls = {};
    let winner = null;
    const start = (name, extra) => {
      const ctl = new AbortController();
      const offset = now() - t0; // the times count from the question, not from the backup's own start
      calls[name] = ctl;
      return withRetry({
        ...args,
        ...extra,
        signal: args.signal ? AbortSignal.any([args.signal, ctl.signal]) : ctl.signal,
        onDelta: (text) => {
          if (!winner) {
            winner = name;
            for (const other of Object.keys(calls)) if (other !== name) calls[other].abort();
          }
          if (winner === name) args.onDelta?.(text);
        },
      }).then((r) => {
        if (!r.text) throw Object.assign(new Error("empty answer"), { code: "empty", result: r });
        return {
          ...r,
          ...(name === "backup" ? { backup: true } : {}),
          firstTokenMs: r.firstTokenMs + offset,
          totalMs: r.totalMs + offset,
        };
      });
    };
    let timer;
    const main = start("main", { think });
    const late = new Promise((r) => (timer = setTimeout(r, after)));
    // The backup also covers a first call that ended early with nothing to show, or whose provider was busy or failed.
    const empty = main.then(
      () => new Promise(() => {}),
      (e) => (backupHelps(e) ? null : new Promise(() => {}))
    );
    const backup = Promise.race([late, empty]).then(() =>
      winner || args.signal?.aborted ? main : start("backup", { think: false })
    );
    try {
      // The first to finish well; an error of the main call before any backup started is final.
      return await Promise.race([
        Promise.any([main, backup]),
        main.catch((e) => {
          if (calls.backup || backupHelps(e)) return new Promise(() => {});
          throw e;
        }),
      ]);
    } catch (e) {
      const first = e instanceof AggregateError ? e.errors[0] : e;
      if (first.code === "empty") return first.result;
      throw first;
    } finally {
      clearTimeout(timer);
    }
  };

  if (!anthropicKey) return viaOpenRouter;
  const direct = createAnthropicStream({ apiKey: anthropicKey, fetchImpl, now });
  let refused = ""; // the key itself cannot be used (no credits, rejected): stop trying until the next meeting
  return async function withByok(args) {
    const useModel = args.model || model;
    if (!isClaude(useModel)) return viaOpenRouter(args);
    let why = refused;
    if (!why) {
      let shown = false;
      try {
        return await direct({
          ...args,
          model: useModel,
          onDelta: (t) => {
            shown = true;
            args.onDelta?.(t);
          },
        });
      } catch (e) {
        // After the first words, an abort or a timeout, a second model call would only repeat or double the wait.
        if (shown || args.signal?.aborted || e.name === "APIUserAbortError") throw e;
        why = `${e.status ?? ""} ${e.message}`.trim().slice(0, 200);
        if (e.status === 401 || e.status === 403 || /credit balance/i.test(e.message))
          refused = why;
        console.warn(`[copilot] Anthropic key failed, using OpenRouter: ${why}`);
      }
    }
    const r = await viaOpenRouter(args);
    return { ...r, usage: { ...r.usage, via: "openrouter", direct_error: why } };
  };
}

module.exports = { createMainModel };
