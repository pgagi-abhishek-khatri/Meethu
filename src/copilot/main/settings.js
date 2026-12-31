// Copilot settings: a small JSON file in userData. The API key is kept apart and encrypted with the
// OS keychain (Electron safeStorage) when there is one; the renderer never receives it, only `hasKey`.
const fs = require("fs");
const path = require("path");
const { JOBS, CAPABILITIES, connectionFor, onOwnServer } = require("../config/connections");

const DEFAULTS = {
  enabled: true, // legacy: the copilot is always on (it needs a key to answer); nothing reads or shows this
  autoOpen: true, // open the window when a meeting recording starts
  panelSeconds: 60, // the panel shrinks back to the dot after this many seconds of nothing happening (0 = never)
  mainModel: "", // every card's model ("" = built-in DeepSeek V4.1 Flash)
  deepModel: "", // the high-effort slot, not reachable from the panel now ("" = built-in)
  helpModel: "", // the Help button's model ("" = built-in DeepSeek V4.1 Flash)
  summaryModel: "",
  queryModel: "", // writes the project-file search queries ("" = google/gemma-4-31b-it:nitro)
  web: true, // cards may search the web (an answer that needs a fact outside the meeting and the project files)
  userNames: "", // how the others address you (comma separated); "" = the OS user's first name. Guard mode watches for them.
  behavior: "", // learned, global: what to make cards about and how (rewritten rarely from the user's feedback; editable)
  instructions: "", // standing instructions: how to analyse meetings, tone, language ...
  plan: "", // notes for the coming meeting (agenda, to-dos); a plan makes a "before the meeting" card
  startPrompt: "", // what to suggest at the start ("" = built-in)
  endPrompt: "", // what to suggest at the end ("" = built-in)
  endRecap: true,
  closingCard: true, // when the call is ending, a card with lines to say to close it
  closingPrompt: "", // what the closing card should do ("" = built-in)
  autoProject: true, // pick the project from the calendar event (title, organizer domain, Meet link)
  ragEnabled: true, // index project files and search them during meetings
  embedModel: "", // "" = google/gemini-embedding-2
  analysisModel: "", // "" = google/gemini-3.8-flash (reads PDFs, images, audio, video; writes the file summaries)
  mediaEmbedMinutes: 5, // per audio/video file: how long it is embedded as sound/picture (costly); after that, from its transcript
  maxParallel: 2,
  // The user's own OpenAI-compatible server (config/connections.js). Each job: "" = OpenRouter, "custom".
  customUrl: "",
  customModel: "",
  customEmbedModel: "",
  customFilesModel: "",
  customDecideModel: "",
  answerVia: "",
  embedVia: "",
  filesVia: "",
  decideVia: "", // also "off": cards only when asked
  screenWatch: false, // the copilot may look at the screen when the meeting points at it. Off until asked for: each shot goes to a cloud model, which also judges whether it is private
  hotkey: "CommandOrControl+Alt+C", // shows / hides the window ("" = none)
  retentionDays: 90, // 0 = keep forever
  window: { expanded: false, compact: null, expandedBounds: null, orb: null },
};

const LIMITS = {};

function sanitize(patch, current) {
  const out = {};
  for (const key of Object.keys(DEFAULTS)) {
    if (!(key in patch)) continue;
    const v = patch[key];
    const d = DEFAULTS[key];
    if (typeof d === "boolean") out[key] = !!v;
    else if (key === "panelSeconds")
      out[key] = Math.min(600, Math.max(0, Math.round(Number(v)) || 0));
    else if (key === "mediaEmbedMinutes")
      out[key] = Math.min(240, Math.max(0, Math.round(Number(v)) || 0));
    else if (key === "maxParallel") out[key] = Math.min(6, Math.max(1, Math.round(Number(v)) || d));
    else if (key === "retentionDays") out[key] = Math.max(0, Math.round(Number(v)) || 0);
    else if (key === "window")
      out[key] = { ...current.window, ...(v && typeof v === "object" ? v : {}) };
    else if (key.endsWith("Via"))
      out[key] = v === "custom" || (key === "decideVia" && v === "off") ? v : "";
    else if (typeof d === "string") out[key] = String(v ?? "").slice(0, 8000);
  }
  return out;
}

// OpenRouter keys start with "sk-or-". Anything else (a Soniox key "snx_…", an OpenAI key) is refused on save and
// ignored if it was saved before, or it would override a working .env key and every model call would fail with 401.
const isOpenRouterKey = (key) => /^sk-or-/.test(String(key ?? "").trim());
const WRONG_KEY =
  "That is not an OpenRouter key (they start with sk-or-). Get one at openrouter.ai/keys; your Soniox key goes in Note Recording.";

// Optional BYOK for Claude. A subscription token (sk-ant-oat…) is not an API key and is refused.
const isAnthropicKey = (key) => /^sk-ant-(?!oat)/.test(String(key ?? "").trim());
const WRONG_ANTHROPIC_KEY =
  "That is not an Anthropic API key (they start with sk-ant-). Get one at console.anthropic.com.";

// "" or a clean http(s) address without a trailing slash; null = not an address.
function cleanUrl(text) {
  const raw = String(text ?? "").trim();
  if (!raw) return "";
  try {
    const u = new URL(raw);
    if (!/^https?:$/.test(u.protocol) || u.username || u.password || u.search || u.hash)
      return null;
    return u.href.replace(/\/+$/, "");
  } catch {
    return null;
  }
}
const WRONG_URL = "That is not a server address. It looks like http://localhost:11434/v1.";

function createSettings({ dir, safeStorage = null, env = process.env }) {
  const file = path.join(dir, "copilot-settings.json");
  const keyFile = path.join(dir, "copilot-key.bin");
  const read = () => {
    try {
      const saved = JSON.parse(fs.readFileSync(file, "utf8"));
      // only keys that still exist: a setting that was removed (opacity, fadeWhenIdle) must not linger in the view
      const kept = Object.fromEntries(Object.entries(saved).filter(([k]) => k in DEFAULTS));
      return { ...DEFAULTS, ...kept };
    } catch {
      return { ...DEFAULTS };
    }
  };
  let values = read();

  const anthropicFile = path.join(dir, "copilot-anthropic-key.bin");
  const readKey = (file = keyFile) => {
    try {
      const raw = fs.readFileSync(file);
      if (safeStorage?.isEncryptionAvailable?.()) return safeStorage.decryptString(raw);
      return raw.toString("utf8");
    } catch {
      return "";
    }
  };
  const writeKey = (key, file = keyFile) => {
    fs.mkdirSync(dir, { recursive: true });
    if (!key) return fs.rmSync(file, { force: true });
    const data = safeStorage?.isEncryptionAvailable?.()
      ? safeStorage.encryptString(key)
      : Buffer.from(key, "utf8");
    fs.writeFileSync(file, data, { mode: 0o600 });
  };
  let apiKey = readKey();
  let keyError = ""; // the last key the user tried to save was refused
  let anthropicKey = readKey(anthropicFile);
  let anthropicKeyError = "";
  const customFile = path.join(dir, "copilot-custom-key.bin");
  let customKey = readKey(customFile);
  let customUrlError = "";
  const envAnthropic = () => {
    const key = (env.ANTHROPIC_API_KEY ?? "").trim();
    return isAnthropicKey(key) ? key : "";
  };

  const save = () => {
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(file, JSON.stringify(values, null, 2));
  };

  // The saved key counts only when it is an OpenRouter key; otherwise the .env one is used.
  const savedKey = () => (isOpenRouterKey(apiKey) ? apiKey : "");
  const envKey = () => (env.OPENROUTER_API_KEY ?? "").trim();

  const forEngine = () => {
    const st = {
      ...values,
      apiKey: savedKey() || envKey(),
      anthropicKey: anthropicKey || envAnthropic(),
      customKey,
    };
    if (!onOwnServer(st, "answer")) return st;
    // What that server cannot do is off; nothing goes to Anthropic either.
    return { ...st, web: st.web && CAPABILITIES.custom.webSearch, anthropicKey: "" };
  };

  return {
    // What the engine reads: the saved key wins over the .env one (development).
    engine: forEngine,
    // What the window reads: never a key itself.
    view: () => ({
      ...values,
      hasKey: !!connectionFor(forEngine(), "answer"), // the copilot can answer, on either provider
      hasOpenRouterKey: !!(savedKey() || envKey()),
      hasCustomKey: !!customKey,
      customUrlError,
      // Jobs with no usable provider as set up now.
      notSetUp: Object.keys(JOBS).filter(
        (job) => values[JOBS[job].via] !== "off" && !connectionFor(forEngine(), job)
      ),
      hasAnthropicKey: !!(anthropicKey || envAnthropic()),
      anthropicFromEnv: !anthropicKey && !!envAnthropic(),
      anthropicKeyError,
      keyFromEnv: !savedKey() && !!envKey(),
      // Where the saved key lives; "plaintext" means the OS keychain was unavailable and the page should say so.
      keyStorage: !apiKey
        ? "none"
        : // Linux without a keyring "encrypts" with a fixed password (basic_text): that is not protected.
          safeStorage?.isEncryptionAvailable?.() &&
            safeStorage.getSelectedStorageBackend?.() !== "basic_text"
          ? "keychain"
          : "plaintext",
      // A key saved before this check that is not an OpenRouter key: it is ignored, and the page says so.
      keyWarning:
        apiKey && !isOpenRouterKey(apiKey) && !onOwnServer(values, "answer") ? WRONG_KEY : "",
      keyError,
    }),
    // OpenRouter turned the key down: every window says so until the next change.
    refuseKey(message) {
      keyError = message;
      return this.view();
    },
    update(patch = {}) {
      const next = sanitize(patch, values);
      customUrlError = "";
      if ("customUrl" in next) {
        const url = cleanUrl(next.customUrl);
        if (url === null) {
          customUrlError = WRONG_URL;
          delete next.customUrl;
        } else {
          next.customUrl = url;
          // A saved key belongs to the server it was typed for: another host never receives it.
          const moved =
            values.customUrl && (!url || new URL(url).origin !== new URL(values.customUrl).origin);
          if (moved && typeof patch.customKey !== "string") writeKey((customKey = ""), customFile);
        }
      }
      values = { ...values, ...next };
      if (typeof patch.customKey === "string")
        writeKey((customKey = patch.customKey.trim()), customFile);
      keyError = "";
      anthropicKeyError = "";
      if (typeof patch.anthropicKey === "string") {
        const next = patch.anthropicKey.trim();
        if (next && !isAnthropicKey(next)) anthropicKeyError = WRONG_ANTHROPIC_KEY;
        else {
          anthropicKey = next;
          writeKey(anthropicKey, anthropicFile);
        }
      }
      if (typeof patch.apiKey === "string") {
        const next = patch.apiKey.trim();
        if (next && !isOpenRouterKey(next)) keyError = WRONG_KEY;
        else {
          apiKey = next;
          writeKey(apiKey);
        }
      }
      save();
      return this.view();
    },
  };
}

module.exports = { createSettings, DEFAULTS, isOpenRouterKey, cleanUrl };
