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

// A signed-in company account holds no OpenRouter key: this stands in for one, and its calls go to the
// company key server with the person's sign-in token (helpers/meethuAccount.js sets how).
const COMPANY_KEY = "sk-or-company";
let company = null; // () => Promise<{ url, token }>
const setCompanyAccess = (access) => {
  company = access;
};

function callModel(
  { apiKey, baseUrl = OPENROUTER, compat = false },
  path,
  body,
  { fetchImpl = fetch, signal } = {}
) {
  const send = (url, key) =>
    fetchImpl(url, {
      method: "POST",
      headers: {
        ...(compat && key === KEYLESS ? {} : { Authorization: `Bearer ${key}` }),
        "Content-Type": "application/json",
      },
      body: JSON.stringify(compat ? plain(body) : body),
      signal,
    });
  const target = `${baseUrl}${path}`;
  if (apiKey !== COMPANY_KEY || !company) return send(target, apiKey);
  return company().then(({ url, token }) => send(target.replace(OPENROUTER, url), token));
}

module.exports = { callModel, setCompanyAccess, COMPANY_KEY, KEYLESS, OPENROUTER };
