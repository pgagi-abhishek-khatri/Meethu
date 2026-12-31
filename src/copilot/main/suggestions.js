// Dev phase: live "record suggestion". The USER's mic words are diverted into a suggestion while it is open.
const fs = require("fs");
const path = require("path");

function createSuggestions({
  store,
  engine,
  handle,
  push,
  dir,
  logError,
  onSuggestionEvent,
  getSessionId,
  getHistory,
}) {
  let lastMicPartial = ""; // the USER's in-flight words, so a suggestion can start on a clean line
  let suggestion = null; // dev-phase suggestion being recorded
  // ---- Dev phase: live "record suggestion" ----
  // Press = a row with the time; while it is open the USER's mic transcript is diverted here (ipcHandlers asks
  // `routeMicFinal` / `micPartial` first), so those words reach neither the copilot nor the
  // note transcript. The engine is paused meanwhile. Stop keeps taking finals for a short grace, since the
  // last words arrive ~1-2 s late. The file merges transcript, cards and suggestions by time.
  const SUGGESTION_GRACE_MS = 2500;
  const SUGGESTION_MAX_MS = 3 * 60 * 1000; // the mic is never diverted forever if the window dies
  // suggestion: { id, sessionId, at, parts, partial, state: "recording" | "saving", wasPaused, timer }
  const suggestionText = () =>
    [...suggestion.parts, suggestion.partial].filter(Boolean).join(" ").trim();
  const emitSuggestion = (state, text) => {
    const e = { type: "suggestion", id: suggestion.id, at: suggestion.at, state, text };
    const i = getHistory().findIndex((h) => h.type === "suggestion" && h.id === e.id);
    if (i >= 0) getHistory()[i] = e;
    else getHistory().push(e);
    push(e);
    if (typeof onSuggestionEvent === "function") {
      try {
        onSuggestionEvent(e);
      } catch (error) {
        logError("Copilot suggestion event failed", error);
      }
    }
  };
  const writeSuggestionsFile = (sid) => {
    try {
      const data = store.getSession(sid);
      if (!data) return;
      const items = [
        ...data.segments.map((x) => ({
          at: x.at,
          line: `${x.speaker ?? x.source ?? "?"}: ${x.text}`,
        })),
        ...data.cards.map((c) => ({
          at: c.createdAt,
          line: `CARD [${c.label ?? ""}] ${c.title ?? ""}: ${String(c.body ?? "").replace(/\n/g, " / ")}${c.feedback ? ` (feedback: ${c.feedback})` : ""}`,
        })),
        ...store
          .listSuggestions(sid)
          .map((x) => ({ at: x.at, line: `>>> SUGGESTION: ${x.text || "(no text)"}` })),
      ]
        .filter((x) => x.at)
        .sort((x, y) => x.at - y.at);
      const dirOut = path.join(dir, "copilot-suggestions");
      fs.mkdirSync(dirOut, { recursive: true });
      const out = items.map((x) => `[${new Date(x.at).toLocaleTimeString()}] ${x.line}`);
      fs.writeFileSync(path.join(dirOut, `${sid}.txt`), `Session ${sid}\n\n${out.join("\n")}\n`);
    } catch (error) {
      logError("Copilot suggestions file failed", error);
    }
  };
  const finish = () => {
    if (!suggestion) return;
    clearTimeout(suggestion.timer);
    suggestion.partial = "";
    const text = suggestionText();
    const sid = suggestion.sessionId;
    store.setSuggestionText(suggestion.id, text);
    emitSuggestion("saved", text);
    if (!suggestion.wasPaused) {
      engine.setPaused(false);
      push({ type: "pause", paused: false });
    }
    suggestion = null;
    writeSuggestionsFile(sid);
  };
  const stopSuggestion = () => {
    if (!suggestion || suggestion.state !== "recording") return false;
    suggestion.state = "saving";
    clearTimeout(suggestion.timer);
    suggestion.timer = setTimeout(finish, SUGGESTION_GRACE_MS);
    emitSuggestion("saving", suggestionText());
    return true;
  };
  handle("suggestion-start", () => {
    if (!getSessionId()) return { ok: false, error: "No meeting is live." };
    if (suggestion) return { ok: true, id: suggestion.id };
    const wasPaused = engine.isPaused();
    suggestion = {
      id: store.addSuggestion(getSessionId()),
      sessionId: getSessionId(),
      at: Date.now(),
      parts: [],
      partial: "",
      carry: lastMicPartial,
      state: "recording",
      wasPaused,
      timer: setTimeout(stopSuggestion, SUGGESTION_MAX_MS),
    };
    if (!wasPaused) {
      engine.setPaused(true);
      push({ type: "pause", paused: true });
      push({ type: "level", v: 0 });
    }
    emitSuggestion("recording", "");
    return { ok: true, id: suggestion.id };
  });
  handle("suggestion-stop", () => stopSuggestion());
  return {
    finish,
    writeFile: writeSuggestionsFile,
    // The meeting pipeline offers every mic (the USER's) partial and final here first. Words already in flight
    // when Suggest was pressed (`carry`) stay in the meeting; only what is said after goes to the suggestion.
    micPartial(text) {
      const t = String(text ?? "").trim();
      if (!suggestion || suggestion.state !== "recording") {
        lastMicPartial = suggestion ? lastMicPartial : t;
        return !!suggestion;
      }
      if (suggestion.carry) {
        if (t.startsWith(suggestion.carry))
          suggestion.partial = t.slice(suggestion.carry.length).trim();
        else if (suggestion.carry.startsWith(t)) suggestion.partial = "";
        else {
          suggestion.carry = "";
          suggestion.partial = t;
        }
      } else suggestion.partial = t;
      emitSuggestion("recording", suggestionText());
      return true;
    },
    // null = the whole final is meeting text; else { meetingText } is what still belongs to the meeting ("" = none).
    routeMicFinal(text) {
      lastMicPartial = "";
      if (!suggestion) return null;
      const t = String(text ?? "").trim();
      let meetingText = "";
      let mine = t;
      if (suggestion.carry) {
        if (t.startsWith(suggestion.carry)) {
          meetingText = suggestion.carry;
          mine = t.slice(suggestion.carry.length).trim();
          suggestion.carry = "";
        } else if (suggestion.carry.startsWith(t)) {
          meetingText = t;
          suggestion.carry = suggestion.carry.slice(t.length).trim();
          mine = "";
        } else suggestion.carry = "";
      }
      if (mine) {
        suggestion.parts.push(mine);
        suggestion.partial = "";
        emitSuggestion(suggestion.state, suggestionText());
      }
      return { meetingText };
    },
  };
}

module.exports = { createSuggestions };
