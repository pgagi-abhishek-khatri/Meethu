// Streams a Claude answer straight from Anthropic with the user's own key (BYOK). Same arguments and result shape as
// the OpenRouter call in mainCall.js, which decides when to use it and falls back to OpenRouter if it fails.
const { ANSWER_LIMITS, reasoningFor } = require("../config/budgets");

// The basic search variant on purpose: the newer ones filter results by running code, which is too slow mid-meeting.
const WEB_SEARCH = { type: "web_search_20250305", name: "web_search", max_uses: 2 };
const FALLBACK_BETA = "server-side-fallback-2026-07-01"; // a refused request is re-run on another Claude model

const isClaude = (model) => /^(anthropic\/)?claude-/.test(model ?? "");

// "anthropic/claude-sonnet-5.5:nitro" (OpenRouter) -> "claude-sonnet-5-5" (Anthropic)
const anthropicId = (model) =>
  model
    .replace(/^anthropic\//, "")
    .replace(/:.*$/, "")
    .replace(/\./g, "-");

// OpenRouter chat messages -> Anthropic: system text apart, data-URL images as base64 blocks.
function toAnthropic(messages) {
  const system = [];
  const rest = [];
  for (const m of messages) {
    if (m.role === "system") system.push(m.content);
    else if (typeof m.content === "string") rest.push({ role: m.role, content: m.content });
    else
      rest.push({
        role: m.role,
        content: m.content.map((part) => {
          if (part.type !== "image_url") return part;
          const [, media_type, data] = part.image_url.url.match(/^data:([^;]+);base64,(.*)$/s);
          return { type: "image", source: { type: "base64", media_type, data } };
        }),
      });
  }
  return { system: system.join("\n\n"), messages: rest };
}

// Claude has no "no thinking" switch on Sonnet and up, so "minimal" means the lowest effort there; Haiku 5.5 can turn it off.
function thinkingParams(model, tier) {
  const effort = reasoningFor(model, tier)?.effort;
  if (effort && effort !== "minimal") return { output_config: { effort } };
  if (/haiku/.test(model)) return { thinking: { type: "disabled" } };
  return { output_config: { effort: "low" } };
}

function createAnthropicStream({ apiKey, fetchImpl = fetch, now = Date.now }) {
  const { Anthropic } = require("@anthropic-ai/sdk"); // loaded only for a user with their own Claude key
  const client = new Anthropic({ apiKey, fetch: fetchImpl, maxRetries: 0 });
  return async function stream({ messages, model, tier = "fast", web = false, signal, onDelta }) {
    const limits = ANSWER_LIMITS[tier] ?? ANSWER_LIMITS.fast;
    const id = anthropicId(model);
    const fallbacks = /claude-(sonnet|opus)-5-[56]/.test(id);
    const timeout = AbortSignal.timeout(limits.timeoutMs);
    const t0 = now();
    let firstTokenMs = null;
    let text = "";
    const run = client.beta.messages.stream(
      {
        model: id,
        max_tokens: limits.maxTokens,
        ...toAnthropic(messages),
        ...thinkingParams(id, tier),
        ...(web ? { tools: [WEB_SEARCH] } : {}),
        ...(fallbacks ? { betas: [FALLBACK_BETA], fallbacks: "default" } : {}),
      },
      { signal: signal ? AbortSignal.any([signal, timeout]) : timeout }
    );
    run.on("text", (delta) => {
      firstTokenMs ??= now() - t0;
      text += delta;
      onDelta?.(text);
    });
    const final = await run.finalMessage();

    const sources = new Map();
    for (const block of final.content)
      for (const c of block.citations ?? [])
        if (c.url)
          sources.set(c.url, {
            url: c.url,
            title: c.title ?? "",
            snippet: String(c.cited_text ?? "").slice(0, 400),
          });
    const u = final.usage;
    const prompt =
      u.input_tokens + (u.cache_read_input_tokens ?? 0) + (u.cache_creation_input_tokens ?? 0);
    return {
      text,
      sources: [...sources.values()],
      usage: {
        prompt_tokens: prompt,
        completion_tokens: u.output_tokens,
        total_tokens: prompt + u.output_tokens,
        via: "anthropic",
      },
      finishReason: final.stop_reason === "max_tokens" ? "length" : final.stop_reason,
      firstTokenMs,
      totalMs: now() - t0,
    };
  };
}

module.exports = { createAnthropicStream, isClaude, anthropicId, toAnthropic };
