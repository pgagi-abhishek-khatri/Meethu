// Temporary default for the copilot's AI layer, like SONIOX_API_KEY for speech:
// no settings UI yet, everything comes from .env (loaded by main.js).
//   OPENROUTER_API_KEY   required (same key the app's OpenRouter provider uses)
//   COPILOT_AI_MODEL     optional, overrides the model
//   ANTHROPIC_API_KEY    optional BYOK: Claude cards go straight to Anthropic (main/anthropicCall.js)
//   COPILOT_AGENT=1      optional: Help looks things up with tools (agent/gather.js); COPILOT_AGENT_MODEL picks its model
// Add ":nitro" to a model id to ask OpenRouter for the fastest provider.
const OPENROUTER_BASE_URL = "https://openrouter.ai/api/v1";
// Every card (unasked, typed, Help) runs on DeepSeek V4.1 Flash (provider and thinking: budgets.js) and web search; short answers, because a
// card is read in seconds. The deep slot is kept for a bigger model (Opus) behind a future "high effort" action.
const DEFAULT_COPILOT_MODEL = "deepseek/deepseek-v4.1-flash-1214";
const DEFAULT_DEEP_MODEL = "anthropic/claude-sonnet-5.5";
const DEFAULT_HELP_MODEL = "deepseek/deepseek-v4.1-flash-1214";

function getCopilotAiConfig(env = process.env) {
  const apiKey = (env.OPENROUTER_API_KEY || "").trim();
  const model = (env.COPILOT_AI_MODEL || "").trim() || DEFAULT_COPILOT_MODEL;
  const deepModel = (env.COPILOT_DEEP_MODEL || "").trim() || DEFAULT_DEEP_MODEL;
  const helpModel = (env.COPILOT_HELP_MODEL || "").trim() || DEFAULT_HELP_MODEL;
  return {
    provider: "openrouter",
    baseUrl: OPENROUTER_BASE_URL,
    model,
    deepModel,
    helpModel,
    apiKey,
  };
}

module.exports = {
  getCopilotAiConfig,
  DEFAULT_COPILOT_MODEL,
  DEFAULT_DEEP_MODEL,
  DEFAULT_HELP_MODEL,
  OPENROUTER_BASE_URL,
};
