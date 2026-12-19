// Copilot settings: a small JSON file in userData. The API key is kept apart and encrypted with the
// OS keychain (Electron safeStorage) when there is one; the renderer never receives it, only `hasKey`.
const fs = require("fs");
const path = require("path");
const { isMode, DEFAULT_MODE } = require("../prompts/meetingModes");

const DEFAULTS = {
  enabled: true, // legacy: the copilot is always on (it needs a key to answer); nothing reads or shows this
  autoOpen: true, // open the window when a meeting recording starts
  idleMode: "full", // how it opens: "full" (the whole panel/card) or "orb" (a small button that peeks when something is ready)
  peekSeconds: 8, // how long a new card stays up beside the orb
  onEnd: "keep", // when the meeting stops: "keep" it open as a card, shrink to "orb", or "close"
  mainModel: "", // "" = built-in default
  deepModel: "", // the "Rerun with high effort" model ("" = built-in)
  helpModel: "", // the Help button's model ("" = built-in, a Sonnet-class model without web search)
  summaryModel: "",
  queryModel: "", // writes the project-file search queries ("" = google/gemma-4-31b-it:nitro)
  web: false, // search the web in the quick answers (slower); "Go deeper" always does
  mode: "guard", // ondemand: only on Help | guard: Help + rare interrupts when you are put on the spot | live: a card for most topics (the old behaviour)
  userNames: "", // how the others address you (comma separated); "" = the OS user's first name. Guard mode watches for them.
  quiet: "normal", // live mode only: quiet | normal | chatty: how readily the copilot speaks up unasked
  meetingMode: DEFAULT_MODE, // the kind of meeting (pitch, defence, attack ...): picks the guide cards follow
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
  screenWatch: true, // the copilot may look at the screen when the meeting points at it (the decision model judges each shot; private ones are dropped)
  hotkey: "CommandOrControl+Alt+C", // shows / hides the window ("" = none)
  retentionDays: 90, // 0 = keep forever
  window: { expanded: false, compact: null, expandedBounds: null, orb: null },
};

const LIMITS = {
  quiet: ["quiet", "normal", "chatty"],
  mode: ["ondemand", "guard", "live"],
  idleMode: ["orb", "full"],
  onEnd: ["close", "orb", "keep"],
};

function sanitize(patch, current) {
  const out = {};
  for (const key of Object.keys(DEFAULTS)) {
    if (!(key in patch)) continue;
    const v = patch[key];
    const d = DEFAULTS[key];
    if (typeof d === "boolean") out[key] = !!v;
    else if (key === "quiet") out[key] = LIMITS.quiet.includes(v) ? v : current.quiet;
    else if (key === "mode") out[key] = LIMITS.mode.includes(v) ? v : current.mode;
    else if (key === "meetingMode") out[key] = isMode(v) ? v : current.meetingMode;
    else if (key === "idleMode" || key === "onEnd")
      out[key] = LIMITS[key].includes(v) ? v : current[key];
    else if (key === "peekSeconds")
      out[key] = Math.min(60, Math.max(3, Math.round(Number(v)) || d));
    else if (key === "mediaEmbedMinutes")
      out[key] = Math.min(240, Math.max(0, Math.round(Number(v)) || 0));
    else if (key === "maxParallel") out[key] = Math.min(6, Math.max(1, Math.round(Number(v)) || d));
    else if (key === "retentionDays") out[key] = Math.max(0, Math.round(Number(v)) || 0);
    else if (key === "window")
      out[key] = { ...current.window, ...(v && typeof v === "object" ? v : {}) };
    else if (typeof d === "string") out[key] = String(v ?? "").slice(0, 8000);
  }
  return out;
}

// OpenRouter keys start with "sk-or-". Anything else (a Soniox key "snx_…", an OpenAI key) is refused on save and
// ignored if it was saved before, or it would override a working .env key and every model call would fail with 401.
const isOpenRouterKey = (key) => /^sk-or-/.test(String(key ?? "").trim());
const WRONG_KEY =
  "That is not an OpenRouter key (they start with sk-or-). Get one at openrouter.ai/keys; your Soniox key goes in Note Recording.";

function createSettings({ dir, safeStorage = null, env = process.env }) {
  const file = path.join(dir, "copilot-settings.json");
  const keyFile = path.join(dir, "copilot-key.bin");
  const read = () => {
    try {
      const saved = JSON.parse(fs.readFileSync(file, "utf8"));
      // only keys that still exist: a setting that was removed (opacity, fadeWhenIdle) must not linger in the view
      const kept = Object.fromEntries(Object.entries(saved).filter(([k]) => k in DEFAULTS));
      // Settings saved before modes existed: "chatty" people keep the old behaviour, everyone else gets Guard.
      if (!("mode" in saved)) kept.mode = saved.quiet === "chatty" ? "live" : "guard";
      return { ...DEFAULTS, ...kept };
    } catch {
      return { ...DEFAULTS };
    }
  };
  let values = read();

  const readKey = () => {
    try {
      const raw = fs.readFileSync(keyFile);
      if (safeStorage?.isEncryptionAvailable?.()) return safeStorage.decryptString(raw);
      return raw.toString("utf8");
    } catch {
      return "";
    }
  };
  const writeKey = (key) => {
    fs.mkdirSync(dir, { recursive: true });
    if (!key) return fs.rmSync(keyFile, { force: true });
    const data = safeStorage?.isEncryptionAvailable?.()
      ? safeStorage.encryptString(key)
      : Buffer.from(key, "utf8");
    fs.writeFileSync(keyFile, data, { mode: 0o600 });
  };
  let apiKey = readKey();
  let keyError = ""; // the last key the user tried to save was refused

  const save = () => {
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(file, JSON.stringify(values, null, 2));
  };

  // The saved key counts only when it is an OpenRouter key; otherwise the .env one is used.
  const savedKey = () => (isOpenRouterKey(apiKey) ? apiKey : "");
  const envKey = () => (env.OPENROUTER_API_KEY ?? "").trim();

  return {
    // What the engine reads: the saved key wins over the .env one (development).
    engine: () => ({ ...values, apiKey: savedKey() || envKey() }),
    // What the window reads: never the key itself.
    view: () => ({
      ...values,
      hasKey: !!(savedKey() || envKey()),
      keyFromEnv: !savedKey() && !!envKey(),
      // Where the saved key lives; "plaintext" means the OS keychain was unavailable and the page should say so.
      keyStorage: !apiKey
        ? "none"
        : safeStorage?.isEncryptionAvailable?.()
          ? "keychain"
          : "plaintext",
      // A key saved before this check that is not an OpenRouter key: it is ignored, and the page says so.
      keyWarning: apiKey && !isOpenRouterKey(apiKey) ? WRONG_KEY : "",
      keyError,
    }),
    update(patch = {}) {
      values = { ...values, ...sanitize(patch, values) };
      keyError = "";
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

module.exports = { createSettings, DEFAULTS, isOpenRouterKey };
