// The one HTTP call every copilot model request goes through. A connection is { apiKey, baseUrl, compat }.
// OpenRouter (compat unset) gets the caller's body exactly as written. `compat` is the user's own
// OpenAI-compatible server: OpenRouter-only fields are removed, nothing else is changed.
const OPENROUTER = "https://openrouter.ai/api/v1";
const KEYLESS = "keyless"; // a server that takes no key (Ollama, LM Studio): no Authorization header

function plain(body) {
  const {
    provider, // OpenRouter routing and privacy
    reasoning,
    max_tool_calls,
    usage,
    dimensions, // many servers refuse it; the embed client cuts or pads instead
    response_format, // LM Studio refuses json_object; the readers already find the JSON in the text
    ...rest
  } = body;
  if (rest.tools) {
    const tools = rest.tools.filter((t) => !String(t.type).startsWith("openrouter:"));
    if (tools.length) rest.tools = tools;
    else delete rest.tools;
  }
  return rest;
}

function callModel(
  { apiKey, baseUrl = OPENROUTER, compat = false },
  path,
  body,
  { fetchImpl = fetch, signal } = {}
) {
  return fetchImpl(`${baseUrl}${path}`, {
    method: "POST",
    headers: {
      ...(compat && apiKey === KEYLESS ? {} : { Authorization: `Bearer ${apiKey}` }),
      "Content-Type": "application/json",
    },
    body: JSON.stringify(compat ? plain(body) : body),
    signal,
  });
}

module.exports = { callModel, KEYLESS, OPENROUTER };
