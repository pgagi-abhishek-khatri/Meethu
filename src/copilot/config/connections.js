// Which provider does each model job. Two connections: OpenRouter (default) and one OpenAI-compatible server
// of the user's own. A job set to "custom" never falls back to OpenRouter, and the other way round.
const { KEYLESS } = require("../core/callModel");

// job -> the settings that pick its provider and, on the user's server, its model
const JOBS = {
  answer: { via: "answerVia", model: "customModel" }, // cards, plan, summary, search queries, notes
  embed: { via: "embedVia", model: "customEmbedModel" }, // search in project files
  files: { via: "filesVia", model: "customFilesModel" }, // reading PDFs, images, audio, video
  decide: { via: "decideVia", model: "customDecideModel" }, // when to show a card ("off" = only when asked)
};

// What a connection can do beyond plain chat and embeddings. Nothing on the user's server is tested by us.
const CAPABILITIES = {
  openrouter: { webSearch: true, decisionApi: true, thinkingSwitch: true, privacyRouting: true },
  custom: { webSearch: false, decisionApi: false, thinkingSwitch: false, privacyRouting: false },
};

const onOwnServer = (st, job) => st[JOBS[job].via] === "custom";

// -> { apiKey } (OpenRouter), { apiKey, baseUrl, compat, model } (own server), or null when the job has
// no usable provider. Spread the result into a client; `model` is set only for the own server.
function connectionFor(st, job) {
  const via = st[JOBS[job].via];
  if (via === "off") return null;
  if (via === "custom") {
    const model = String(st[JOBS[job].model] ?? "").trim();
    if (!st.customUrl || !model) return null;
    return { apiKey: st.customKey || KEYLESS, baseUrl: st.customUrl, compat: true, model };
  }
  return st.apiKey ? { apiKey: st.apiKey } : null;
}

module.exports = { JOBS, CAPABILITIES, connectionFor, onOwnServer };
