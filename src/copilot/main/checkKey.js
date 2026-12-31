// Asks OpenRouter whether a key works before the app says "Ready". Free: it runs no model.
const { OPENROUTER_BASE_URL } = require("../config/aiDefaults");
const { COMPANY_KEY } = require("../core/callModel");

// "" when the key works, otherwise what to tell the user.
async function checkOpenRouterKey(key, { fetchImpl = fetch, baseUrl = OPENROUTER_BASE_URL } = {}) {
  if (key === COMPANY_KEY) return ""; // not a key: the company server checks the sign-in
  const get = (path) =>
    fetchImpl(`${baseUrl}${path}`, {
      headers: { Authorization: `Bearer ${key}` },
      signal: AbortSignal.timeout(10000),
    });
  let res;
  try {
    res = await get("/key");
  } catch {
    return "OpenRouter could not be reached to check this key. Check your internet connection and try again.";
  }
  if (res.status === 401 || res.status === 403)
    return "OpenRouter does not accept this key. Copy it again from openrouter.ai/keys, or create a new one.";
  if (!res.ok)
    return `OpenRouter could not check this key just now (${res.status}). Try again in a minute.`;
  const left = (await res.json().catch(() => null))?.data?.limit_remaining;
  if (typeof left === "number" && left <= 0)
    return "This key works but has reached its spending limit. Raise the limit at openrouter.ai/keys, or use another key.";
  // /key says nothing about the account's credit; /credits does, when it lets this key ask (organisation accounts
  // answer 403). Anything unclear passes: a working key is never refused on a guess.
  const c = await get("/credits")
    .then(async (r) => (r.ok ? (await r.json())?.data : null))
    .catch(() => null);
  return typeof c?.total_credits === "number" &&
    c.total_credits + (c.grant_credits ?? 0) - c.total_usage - (c.grant_usage ?? 0) <= 0
    ? "This key works but the OpenRouter account has no credit. Add credit at openrouter.ai/settings/credits, then save the key again."
    : "";
}

module.exports = { checkOpenRouterKey };
