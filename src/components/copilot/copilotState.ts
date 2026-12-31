// What the copilot window knows, rebuilt from the engine's event stream (src/copilot/main/engine.js).
// Pure and idempotent: replaying the same events (the window reloads, or an event arrives both live and
// in the replay) gives the same state.

export type Confidence = "high" | "medium" | "low";
export type CardStatus = "queued" | "searching" | "streaming" | "done" | "error" | "skipped";

export interface Source {
  url: string;
  title?: string;
  snippet?: string;
}

// Where an answer came from, built while the engine searched (src/copilot/main/engine.js, prepare).
export interface Grounding {
  route: string; // rag | okf | local_vectorless | mixed | none ...
  lanes: { docs: boolean; meetings: boolean; code: boolean; okf: boolean };
  files: string[];
  sufficiency: "enough" | "thin" | "none";
  crag: { retried: boolean; adopted: boolean }; // a second, wider search ran (and its result was used)
  code?: { read: { repo: string; file: string; lines: string }[]; commits: boolean }; // source actually read from the repo
  question?: string; // the question the lookup was planned for (framed from the meeting)
}

export interface Card {
  id: string;
  threadId: string;
  status: CardStatus;
  label?: string; // "Before the meeting", "Meeting recap"
  deliverable?: string;
  proactive?: boolean;
  focus?: string;
  title?: string;
  body?: string;
  confidence?: Confidence;
  sources?: Source[];
  files?: string[];
  fileRefs?: {
    name: string;
    fileId?: number;
    page?: number | null;
    where?: string;
    snippet?: string;
  }[];
  attachmentName?: string;
  timing?: { firstTokenMs?: number; totalMs?: number } | null;
  truncated?: boolean;
  unconfirmed?: string[]; // figures in the answer that are in none of its sources
  searchFailed?: boolean; // the files could not be searched for this answer
  error?: string;
  feedback?: "up" | "down" | null;
  followups?: string[]; // short questions the user can tap to ask next
  gaps?: string[]; // what to ask the other side; shown only once the card is done
  deep?: boolean; // a "Rerun with high effort" re-run
  deepened?: boolean; // a high-effort answer was already asked for this card
  grounding?: Grounding;
  skipReason?: string; // status "skipped": why no full answer was given
  prev?: { title?: string; body?: string }; // what the card said before it is redone: shown (with a moving light) until the new one is done
  updated?: boolean; // redone because the speaker finished or corrected the ask after a pause
  passageRefs?: Record<string, string>; // "S1" -> "plans.md · p.1"
  bulletSources?: string[][]; // the passage tags each bullet rests on, in bullet order
  need?: { kind: "deep"; reason: string }; // the card could not answer from what it had and asks for a deeper pass
}

export interface Segment {
  id: number;
  source: string;
  label: string; // USER, OTHER-1 ...
  text: string;
  at?: number;
}

// Dev phase: a spoken suggestion about the copilot, taken from the USER's live mic transcript.
export interface Suggestion {
  id: number;
  at: number;
  state: "recording" | "saving" | "saved";
  text: string;
}

export interface Decision {
  kind: string; // run | wait | skip | recheck
  trigger?: string;
  deliverable?: string;
  newText: string;
  reasons?: string[];
  confidence?: number;
  callMs?: number;
  inputTokens?: number;
  at: number;
}

export interface Thread {
  id: string;
  title: string;
}

// A moment the copilot passed on (below its bar, or the model found it not worth a card): one tap asks it.
export interface Skipped {
  id: string;
  line: string;
  why?: string;
}

export type LedgerItem = {
  id: string;
  kind: "ask" | "conflict" | "commitment" | "decision";
  text: string;
  quote: string;
  severity: "high" | "normal";
  status: "open" | "done" | "dismissed";
};

// The dot's number counts only cards the copilot made on its own (unasked, "Asked of you", "Check this"): cards you
// asked for (Help, typed) are already in front of you.
export const unpromptedDone = (cards: Card[]): number =>
  cards.filter(
    (c) =>
      c.status === "done" &&
      c.threadId === "main" &&
      (c.proactive || c.label === "Asked of you" || c.label === "Check this")
  ).length;

export type WindowMode = "orb" | "full";

export interface CopilotState {
  sessionId: string | null;
  phase: "idle" | "live" | "ended";
  active: boolean; // false = no API key: transcript only
  canAnswer: boolean;
  segments: Segment[];
  partial: { label: string; text: string } | null;
  summary: string;
  threads: Thread[];
  cards: Card[]; // oldest first
  decisions: Decision[];
  skipped: Skipped[]; // newest first
  mode: WindowMode;
  // Help: the follow window after a press , until the time `until` (ms epoch).
  help: { on: boolean; until: number };
  // A project guessed from the talk, offered with one click (never used until confirmed).
  suggestedProject: { projectId: number; name: string } | null;
  // Silent notes list (asks, conflicts, commitments, decisions) and the last "asked of you" interrupt id.
  ledger: LedgerItem[];
  interrupt: string | null; // engine job ids are strings ("j12")
  // How the copilot is looking at the USER's screen: idle (only when the talk points at it), watch (something
  // relevant is shown), burst (someone is moving through it); whether the last look was useful or private.
  screen: {
    mode: "idle" | "watch" | "burst";
    status: "off" | "idle" | "ok" | "unavailable";
    at: number;
    relevant: boolean;
    sensitive: boolean;
  };
  roles: Record<string, "client" | "team">; // each speaker's side: picked by the USER, or read from the talk
  autoRoles: Record<string, true>; // the sides the copilot read itself (the USER has not picked them)
  project: {
    projectId: number | null;
    name: string | null;
    event: { title: string; endsAt: number | null } | null;
  };
  reconnecting: boolean; // the speech service dropped and the app is connecting again
  meetingError: string | null; // why the meeting did not start, or stopped
  meetingErrorSection: string; // the settings page that fixes it
  problem: "key" | "credits" | "no_key" | "offline" | null; // the AI account refuses every call, or no key is set
  busy: boolean; // the copilot is thinking about something right now
  stats: Record<string, unknown> | null;
  paused: boolean; // proactive listening & D1 analysis paused
  replaying: boolean; // true while main replays historical events on copilot:ready
  endedLive: boolean; // true only when a live -> ended transition occurred outside replay
  suggestions: Suggestion[]; // this meeting's dev-phase suggestions, oldest first
}

export type CopilotEvent = { type: string; [key: string]: any };

export const MAIN_THREAD: Thread = { id: "main", title: "Main" };
const MAX_SEGMENTS = 600;
const MAX_DECISIONS = 60;

export const initialState = (): CopilotState => ({
  sessionId: null,
  phase: "idle",
  active: true,
  canAnswer: true,
  segments: [],
  partial: null,
  summary: "",
  threads: [MAIN_THREAD],
  cards: [],
  decisions: [],
  skipped: [],
  mode: "full",
  help: { on: false, until: 0 },
  suggestedProject: null,
  ledger: [],
  interrupt: null,
  screen: { mode: "idle", status: "off", at: 0, relevant: false, sensitive: false },
  roles: {},
  autoRoles: {},
  project: { projectId: null, name: null, event: null },
  problem: null,
  reconnecting: false,
  meetingError: null,
  meetingErrorSection: "",
  busy: false,
  stats: null,
  paused: false,
  replaying: false,
  endedLive: false,
  suggestions: [],
});

const upsertCard = (cards: Card[], id: string, make: (old: Card | undefined) => Card): Card[] => {
  const i = cards.findIndex((c) => c.id === id);
  if (i < 0) return [...cards, make(undefined)];
  const next = cards.slice();
  next[i] = make(cards[i]);
  return next;
};

export function reduce(state: CopilotState, e: CopilotEvent): CopilotState {
  switch (e.type) {
    case "replay":
      return { ...state, replaying: !!e.active };
    case "session":
      if (e.state === "start") {
        return {
          ...initialState(),
          mode: state.mode,
          replaying: state.replaying,
          sessionId: e.sessionId ?? null,
          phase: "live",
          active: e.active !== false,
          canAnswer: !!e.canAnswer,
        };
      }
      return {
        ...state,
        phase: "ended",
        endedLive: !state.replaying && state.phase === "live",
        partial: null,
        busy: false,
        help: { on: false, until: 0 },
        skipped: [],
        summary: e.summary || state.summary,
        stats: e.stats ?? state.stats,
      };
    case "segment": {
      if (state.segments.some((s) => s.id === e.id)) return state;
      const seg: Segment = { id: e.id, source: e.source, label: e.label, text: e.text, at: e.at };
      const segments = [...state.segments, seg].slice(-MAX_SEGMENTS);
      return {
        ...state,
        segments,
        partial:
          state.partial && (state.partial.label === "USER") === (e.label === "USER")
            ? null
            : state.partial,
      };
    }
    case "partial":
      return { ...state, partial: e.text ? { label: e.label, text: e.text } : null };
    case "summary":
      return { ...state, summary: e.text };
    case "stats":
      return { ...state, stats: e.stats };
    case "skipped":
      return { ...state, skipped: (e.items ?? []) as Skipped[] };
    case "project":
      return {
        ...state,
        project: { projectId: e.projectId ?? null, name: e.name ?? null, event: e.event ?? null },
        suggestedProject: e.projectId != null ? null : state.suggestedProject,
      };
    case "feedback": // the user marked a card (local, not from the engine)
      return {
        ...state,
        cards: state.cards.map((c) => (c.id === e.id ? { ...c, feedback: e.value } : c)),
      };
    case "card_dismiss":
      return {
        ...state,
        cards: state.cards.filter((c) => c.id !== e.id),
      };
    case "skip_all_moments":
      return {
        ...state,
        skipped: [],
      };
    case "mode":
      return { ...state, mode: e.mode };
    case "help":
      return {
        ...state,
        help:
          e.state === "on" ? { on: true, until: Number(e.until) || 0 } : { on: false, until: 0 },
      };
    case "ledger":
      return {
        ...state,
        ledger: Array.isArray(e.items) ? (e.items as LedgerItem[]) : state.ledger,
      };
    case "interrupt":
      return { ...state, interrupt: e.id != null && e.id !== "" ? String(e.id) : null };
    case "project_suggest":
      return state.project.projectId == null
        ? {
            ...state,
            suggestedProject: { projectId: Number(e.projectId), name: String(e.name ?? "") },
          }
        : state;
    case "screen":
      return {
        ...state,
        screen: {
          mode: e.mode === "watch" || e.mode === "burst" ? e.mode : "idle",
          status: e.status === "ok" || e.status === "unavailable" ? e.status : "idle",
          at: Number(e.at) || 0,
          relevant: !!e.relevant,
          sensitive: !!e.sensitive,
        },
      };
    case "speaker_role": {
      const label = String(e.label);
      const roles = { ...state.roles };
      const autoRoles = { ...state.autoRoles };
      if (e.role === "client" || e.role === "team") roles[label] = e.role;
      else delete roles[label];
      if (e.auto && roles[label]) autoRoles[label] = true;
      else delete autoRoles[label];
      return { ...state, roles, autoRoles };
    }
    case "pause":
      return { ...state, paused: !!e.paused, partial: e.paused ? null : state.partial };
    case "toggle_pause": {
      const nextPaused = !state.paused;
      return { ...state, paused: nextPaused, partial: nextPaused ? null : state.partial };
    }
    case "listening":
      return { ...state, reconnecting: e.state === "reconnecting" };
    case "meeting_error":
      return { ...state, meetingError: e.text ?? null, meetingErrorSection: e.section ?? "" };
    case "problem":
      return {
        ...state,
        problem: e.kind ?? null,
        canAnswer: e.canAnswer ?? state.canAnswer, // a key added mid-meeting turns answering on
      };
    case "suggestion": {
      const next: Suggestion = {
        id: Number(e.id),
        at: Number(e.at) || Date.now(),
        state: e.state === "saved" || e.state === "saving" ? e.state : "recording",
        text: String(e.text ?? ""),
      };
      const i = state.suggestions.findIndex((x) => x.id === next.id);
      const suggestions = state.suggestions.slice();
      if (i >= 0) suggestions[i] = next;
      else suggestions.push(next);
      return { ...state, suggestions };
    }
    case "activity":
      return { ...state, busy: !!e.busy };
    case "decision": {
      const d: Decision = {
        kind: e.decision?.kind,
        trigger: e.decision?.trigger,
        deliverable: e.decision?.deliverable,
        newText: e.newText,
        reasons: e.decision?.reasons,
        confidence: e.decision?.confidence,
        callMs: e.callMs,
        inputTokens: e.inputTokens,
        at: Date.now(),
      };
      return { ...state, decisions: [...state.decisions, d].slice(-MAX_DECISIONS) };
    }
    case "thread": {
      const t = e.thread as Thread;
      if (e.action === "create")
        return state.threads.some((x) => x.id === t.id)
          ? state
          : { ...state, threads: [...state.threads, t] };
      if (e.action === "rename")
        return {
          ...state,
          threads: state.threads.map((x) => (x.id === t.id ? { ...x, title: t.title } : x)),
        };
      if (e.action === "close")
        return {
          ...state,
          threads: state.threads.filter((x) => x.id !== t.id),
          cards: state.cards.filter((c) => c.threadId !== t.id),
        };
      return state;
    }
    case "card_queued":
      return {
        ...state,
        cards: upsertCard(
          state.cards,
          e.id,
          (o) =>
            o ?? {
              id: e.id,
              threadId: e.threadId ?? "main",
              status: "queued",
              focus: e.focus,
              deliverable: e.deliverable,
            }
        ),
      };
    case "card_start":
      return replaceInPlace(
        {
          ...state,
          cards: upsertCard(
            e.of
              ? state.cards.map((c) => (c.id === e.of ? { ...c, deepened: true } : c))
              : state.cards,
            e.id,
            (o) =>
              o?.status === "done"
                ? o
                : {
                    ...(o ?? {}),
                    id: e.id,
                    threadId: e.threadId ?? "main",
                    status: e.web ? "searching" : "streaming",
                    label: e.label,
                    deliverable: e.deliverable,
                    proactive: e.proactive,
                    deep: e.deep,
                    focus: e.focus,
                    files: e.files ?? (e.attachmentName ? [e.attachmentName] : o?.files) ?? [],
                    fileRefs: e.fileRefs ?? o?.fileRefs,
                    attachmentName: e.attachmentName ?? o?.attachmentName,
                  }
          ),
        },
        e
      );
    case "card_update":
      return {
        ...state,
        cards: state.cards.map((c) =>
          c.id === e.id && c.status !== "done"
            ? {
                ...c,
                status: "streaming",
                title: e.title ?? c.title,
                body: e.body ?? c.body,
                confidence: e.confidence ?? c.confidence,
                files: e.files ?? c.files,
                fileRefs: e.fileRefs ?? c.fileRefs,
                attachmentName: e.attachmentName ?? c.attachmentName,
              }
            : c
        ),
      };
    case "card_done":
      return {
        ...state,
        cards: upsertCard(state.cards, e.id, (o) => ({
          ...(o ?? { id: e.id, threadId: e.threadId ?? "main" }),
          status: "done",
          prev: undefined,
          title: e.title,
          body: e.body,
          confidence: e.confidence,
          sources: e.sources ?? [],
          files: e.files ?? (e.attachmentName ? [e.attachmentName] : o?.files) ?? [],
          fileRefs: e.fileRefs ?? o?.fileRefs,
          attachmentName: e.attachmentName ?? o?.attachmentName,
          timing: e.timing ?? null,
          truncated: !!e.truncated,
          searchFailed: !!e.searchFailed,
          unconfirmed: e.unconfirmed,
          followups: e.followups ?? [],
          gaps: e.gaps ?? [],
          grounding: e.grounding,
          passageRefs: e.passageRefs,
          bulletSources: e.bulletSources,
          need: e.need,
        })),
      };
    case "card_error":
      // A card nobody asked for that failed is not worth showing; an asked one says what went wrong.
      if (e.proactive) return { ...state, cards: state.cards.filter((c) => c.id !== e.id) };
      return {
        ...state,
        cards: state.cards.map((c) =>
          c.id === e.id
            ? { ...c, status: "error", error: errorText(e as { code?: string; message?: string }) }
            : c
        ),
      };
    case "card_skip":
      // A card the user saw being worked on stays as one line saying why it was not worth a full answer.
      if (e.shown)
        return {
          ...state,
          cards: state.cards.map((c) =>
            c.id === e.id
              ? { ...c, status: "skipped", skipReason: humanSkipReason(e.reason), body: "" }
              : c
          ),
        };
      return { ...state, cards: state.cards.filter((c) => c.id !== e.id) };
    case "card_cancel":
      // An update is about to take this card's place: keep it there until the update starts.
      if (e.replacedBy) return state;
      return { ...state, cards: state.cards.filter((c) => c.id !== e.id) };
    default:
      return state;
  }
}

// An update ("the same person finished or corrected the ask") takes the old card's place in the feed, so the
// conversation's order is kept and nothing jumps to the bottom.
function replaceInPlace(state: CopilotState, ev: CopilotEvent): CopilotState {
  const e = ev as { id?: string; replaces?: string };
  if (!e.replaces || !e.id) return state;
  const oldAt = state.cards.findIndex((c) => c.id === e.replaces);
  const fresh = state.cards.find((c) => c.id === e.id);
  if (!fresh) return state;
  const was = oldAt >= 0 ? state.cards[oldAt] : null;
  const prev = was?.prev ?? (was?.body ? { title: was.title, body: was.body } : undefined);
  const marked = { ...fresh, updated: true, prev };
  if (oldAt < 0) return { ...state, cards: state.cards.map((c) => (c.id === e.id ? marked : c)) };
  const cards = state.cards.filter((c) => c.id !== e.id);
  cards.splice(
    cards.findIndex((c) => c.id === e.replaces),
    1,
    marked
  );
  return { ...state, cards };
}

function humanSkipReason(reason: unknown): string {
  const r = typeof reason === "string" ? reason.trim() : "";
  if (!r || r === "truncated") return "not worth a full answer";
  return r;
}

export function errorText(e: { code?: string; message?: string }): string {
  if (e.code === "no_key") return "No API key. Add one in Settings.";
  if (e.code === "http_401" || e.code === "http_403")
    return "The API key was refused. Check it in Settings.";
  if (e.code === "http_402")
    return "The AI account refused this request (credits, or too many at once). Try again.";
  if (e.code === "http_429") return "Rate limited. Try again in a moment.";
  if (e.code === "empty") return "The model sent nothing back.";
  return e.message || "Something went wrong.";
}

export const cardsOf = (state: CopilotState, threadId: string): Card[] =>
  state.cards.filter((c) => c.threadId === threadId);
