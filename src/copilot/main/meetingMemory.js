// Glue between copilot.db and core/memory/meetingIntelligence.js: writes a meeting's ledger when it ends, and
// builds the "past meetings" block for a question. Electron-free; the store and the model are injected.
const {
  extractLedger,
  windowSegments,
  formatMemoryBlock,
} = require("../core/memory/meetingIntelligence");
const { ANSWER_BUDGET } = require("../config/budgets");

const LAST_MEETINGS = 10;
const EXCERPTS = 4;

function createMeetingMemory({
  store,
  getLlm = () => null,
  log = () => {},
  limit = LAST_MEETINGS,
  budget = ANSWER_BUDGET.meetingMemory,
} = {}) {
  // Called when a meeting ends (and safe to call again): ledger from the saved transcript, plus searchable windows.
  async function record(sessionId, { useLlm = true } = {}) {
    const data = store.getSession(sessionId);
    if (!data || !data.segments.length) return null;
    const segments = data.segments.map((s) => ({
      seq: s.seq,
      speaker: s.speaker,
      text: s.text,
      at: s.at,
    }));
    const cards = data.cards.filter((c) => c.status === "done");
    const ledger = await extractLedger({
      title: data.session.title ?? "",
      segments,
      cards,
      summary: data.session.summary ?? "",
      llm: useLlm ? getLlm() : null,
      log,
    });
    // The meeting may have been deleted while the model worked.
    if (!store.getSession(sessionId)) return null;
    const projectId = data.session.project_id ?? null;
    store.memory.save(sessionId, ledger, { projectId });
    store.memory.indexChunks(sessionId, projectId, windowSegments(segments, { max: 700 }));
    return ledger;
  }

  // The text for the `past_meetings` block: the last meetings' ledgers plus the transcript windows that match the question.
  function recall({ query, projectId = null, excludeSessionId = null } = {}) {
    const ledgers = store.memory.recent({ limit, projectId, excludeSessionId });
    if (!ledgers.length) return "";
    const excerpts = store.memory.search({
      query,
      sessionIds: ledgers.map((l) => l.sessionId),
      limit: EXCERPTS,
    });
    return formatMemoryBlock({ ledgers, excerpts, budget });
  }

  // Meetings from before memory existed get their ledger once, newest first, a few at a time.
  async function backfill() {
    let done = 0;
    for (const id of store.memory.missing(limit)) {
      try {
        if (await record(id, { useLlm: false })) done++; // rules only: starting the app never spends credits
      } catch (error) {
        log({
          event: "ledger_backfill_failed",
          sessionId: id,
          error: String(error?.message ?? error).slice(0, 200),
        });
      }
    }
    return done;
  }

  return { record, recall, backfill };
}

module.exports = { createMeetingMemory };
