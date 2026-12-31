import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  AlertTriangle,
  BookOpen,
  Check,
  Key,
  Loader2,
  MessageSquareText,
  Minus,
  NotebookPen,
  Settings,
  Sparkles,
  X,
} from "../icons";
import { cardsOf, unpromptedDone } from "./copilotState";
import { useCopilot } from "./useCopilot";
import CardFeed from "./CardFeed";
import MeethuMark from "../ui/MeethuMark";
import Composer from "./Composer";
import TranscriptView from "./TranscriptView";
import ContextView, { SummaryBlock } from "./ContextView";
import NotesView from "./NotesView";
import { LiveStrip, ProblemBanner } from "./LiveHeader";
import { Orb } from "./OrbView";
import type { Project, CopilotSettings } from "./copilotApi";
import { PastMeeting } from "./PastMeetings";
import type { AttachedDocument } from "./documentReader";
import { playStartCue } from "../../utils/dictationCues";

type Tab = "copilot" | "transcript" | "notes" | "context";
const EXPANDED_FROM = 900; // px: wide enough for the three-pane layout (main resizes the window)

function useWidth() {
  const [w, setW] = useState(window.innerWidth);
  useEffect(() => {
    const on = () => setW(window.innerWidth);
    window.addEventListener("resize", on);
    return () => window.removeEventListener("resize", on);
  }, []);
  return w;
}

// One function for good, so the transcript's finished lines are not drawn again with each new word.
const setSpeakerRole = (label: string, role: "client" | "team" | null) =>
  void window.copilot?.setSpeakerRole?.(label, role);

export default function CopilotApp() {
  const { state, settings, updateSettings, markFeedback, dismissCard, togglePause } = useCopilot();
  useEffect(() => {
    document.title = "Copilot";
  }, []);
  const expanded = useWidth() >= EXPANDED_FROM;
  const [tab, setTab] = useState<Tab>("copilot");
  const [dismissed, setDismissed] = useState<string[]>([]);
  const [dismissedSuggestion, setDismissedSuggestion] = useState<number | null>(null);
  const [ackInterrupt, setAckInterrupt] = useState<string | null>(null);
  const [starting, setStarting] = useState(false); // Start clicked, meeting not live yet
  useEffect(() => {
    if (state.phase === "live" || state.meetingError) setStarting(false);
  }, [state.phase, state.meetingError]);
  // The meeting going live chirps here too (the recorder's own cue is silent when its window was never clicked).
  const wasLive = useRef(false);
  useEffect(() => {
    const live = state.phase === "live";
    if (live && !wasLive.current && !state.replaying) void playStartCue();
    wasLive.current = live;
  }, [state.phase, state.replaying]);
  const [viewing, setViewing] = useState<string | null>(null); // an earlier meeting
  const [quote, setQuote] = useState("");
  const [focusToken] = useState(0);
  const firstCardShown = useRef(false);
  const [unseen, setUnseen] = useState(false); // a card arrived while another tab was open

  // Every new meeting starts like new: no old thread, quote, tab or "seen" marks carried over.
  const sessionKey = state.sessionId;
  useEffect(() => {
    if (!sessionKey) return;
    firstCardShown.current = false;
    setDismissed([]);
    setTab("transcript"); // a meeting opens on the transcript until its first card arrives
    setViewing(null);
    setQuote("");
    setUnseen(false);
  }, [sessionKey]);

  // The first card moves the view to the cards once; after that the user's tab choice stays.
  useEffect(() => {
    if (!sessionKey || firstCardShown.current || !state.cards.length) return;
    firstCardShown.current = true;
    setTab("copilot");
  }, [sessionKey, state.cards.length]);

  // ---- window modes: orb (the dot) and full (the panel). Only the user opens the panel. ----
  const mode = state.mode;

  const setMode = useCallback((m: "orb" | "full") => void window.copilot?.window("mode", m), []);
  const doneCount = state.cards.filter((c) => c.status === "done").length;
  // The dot's number: finished cards the copilot made on its own (unasked, or "asked of you" / "check this"), not
  // yet looked at. Cards you asked for (Help, typed) are already in front of you and never count.
  const unprompted = unpromptedDone(state.cards);
  const [seenUnprompted, setSeenUnprompted] = useState(0);
  const helpActive = state.help.on;
  const openNotes = state.ledger.filter(
    (i) =>
      i.status === "open" &&
      (i.kind === "ask" || i.kind === "conflict") &&
      !dismissed.includes(i.id)
  ).length;
  // Help stays on while paused: pause only stops cards the copilot makes on its own.
  const canHelp = state.phase === "live" && state.canAnswer;
  // Help is something you asked for, so the panel opens to show it.
  const pressHelp = () => {
    void window.copilot?.help({});
    setMode("full");
  };
  useEffect(() => {
    if (doneCount > 0 && tab !== "copilot") setUnseen(true);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [doneCount]);
  useEffect(() => {
    if (mode === "full") setSeenUnprompted(unprompted);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [mode, unprompted]);
  const newest =
    [...state.cards].reverse().find((c) => c.status === "done" || c.status === "streaming") ?? null;

  // The panel goes back to the dot after `panelSeconds` of nothing: no pointer over it, no typing, nothing being
  // written, no Help listening. A new card or any movement starts the count again.
  const lastActive = useRef(Date.now());
  const hovering = useRef(false);
  const writing = state.cards.some(
    (c) => c.status === "queued" || c.status === "searching" || c.status === "streaming"
  );
  useEffect(() => {
    lastActive.current = Date.now();
  }, [mode, newest?.id, newest?.status, writing, helpActive]);
  useEffect(() => {
    const bump = () => (lastActive.current = Date.now());
    const enter = () => {
      hovering.current = true;
      bump();
    };
    const leave = () => {
      hovering.current = false;
      bump();
    };
    document.addEventListener("mouseenter", enter);
    document.addEventListener("mouseleave", leave);
    for (const ev of ["mousemove", "keydown", "wheel", "click"])
      document.addEventListener(ev, bump);
    return () => {
      document.removeEventListener("mouseenter", enter);
      document.removeEventListener("mouseleave", leave);
      for (const ev of ["mousemove", "keydown", "wheel", "click"])
        document.removeEventListener(ev, bump);
    };
  }, []);
  const panelSeconds = settings?.panelSeconds ?? 60;
  // What the window shows, for the meeting simulator (scripts/copilot/meeting-sim.js) to read and check.
  useEffect(() => {
    (window as unknown as { __copilotUi?: unknown }).__copilotUi = {
      mode,
      phase: state.phase,
      badge: Math.max(0, unprompted - seenUnprompted),
      unprompted,
      cards: state.cards.map((c) => ({
        id: c.id,
        status: c.status,
        label: c.label ?? null,
        proactive: !!c.proactive,
      })),
      help: state.help.on,
      writing,
      tab,
    };
  });
  useEffect(() => {
    if (mode !== "full" || !panelSeconds || state.replaying) return;
    const t = setInterval(() => {
      if (hovering.current || writing || helpActive) return;
      const focused = document.activeElement;
      if (focused instanceof HTMLElement && /^(INPUT|TEXTAREA|SELECT)$/.test(focused.tagName))
        return;
      if (Date.now() - lastActive.current >= panelSeconds * 1000) setMode("orb");
    }, 2000);
    return () => clearInterval(t);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [mode, panelSeconds, writing, helpActive, state.replaying]);

  // The meeting stopped: close the window, shrink it, or leave it, as set. A recap still being written is awaited.
  // Only trigger on a live -> ended transition outside history replay, never when opening the window while a prior meeting is already ended.
  const prevPhaseRef = useRef(state.phase);
  const justEndedRef = useRef(false);
  if (prevPhaseRef.current !== state.phase) {
    justEndedRef.current = !state.replaying && state.phase === "ended" && state.endedLive;
    prevPhaseRef.current = state.phase;
  } else if (state.replaying || !state.endedLive) {
    justEndedRef.current = false;
  }
  const ended = state.phase === "ended";
  const working = state.cards.some(
    (c) => c.status === "queued" || c.status === "searching" || c.status === "streaming"
  );
  // The recap goes to the Meetings page; a window that is only the dot closes once it is written. An open panel stays.
  useEffect(() => {
    if (!ended || !justEndedRef.current || mode !== "orb") return;
    const t = setTimeout(
      () => {
        justEndedRef.current = false;
        void window.copilot?.window("close");
      },
      working ? 25000 : 6000
    );
    return () => clearTimeout(t);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [ended, working, mode]);

  // The project of this meeting (from the calendar, or picked here).
  const [projects, setProjects] = useState<Project[]>([]);
  useEffect(() => {
    void window.copilot?.projects.list().then(setProjects);
  }, [state.project.projectId, state.phase]);
  const pickProject = (value: string) =>
    void window.copilot?.sessionProject.set(value ? Number(value) : null, !!state.project.event);

  const status = useMemo(() => {
    if (settings && !settings.hasKey)
      return { dot: "bg-amber-400", text: "No API key: open Settings" };
    if (state.paused) return { dot: "bg-amber-400", text: "Paused" };
    if (state.phase === "live") return { dot: "bg-emerald-400 animate-pulse", text: "Listening" };
    if (state.phase === "ended") return { dot: "bg-slate-400", text: "Meeting ended" };
    return { dot: "bg-slate-500", text: "Waiting for a meeting" };
  }, [settings, state.phase, state.paused]);

  const go = (t: Tab) => {
    setTab(t);
    setViewing(null);
    if (t === "copilot") setUnseen(false);
  };
  const send = (text: string, attachment?: AttachedDocument | null) => {
    void window.copilot?.ask({
      text,
      threadId: "main",
      quote,
      attachment: attachment
        ? {
            name: attachment.name,
            content: attachment.content,
            size: attachment.size,
            type: attachment.type,
          }
        : undefined,
    });
    setQuote("");
    go("copilot");
  };

  const feed = (empty: string) => {
    return (
      <CardFeed
        cards={cardsOf(state, "main")}
        emptyText={empty}
        live={state.phase === "live"}
        busy={!!state.busy}
        onAsk={(text, card) => void window.copilot?.ask({ text, threadId: card.threadId })}
        onDeeper={(card) => void window.copilot?.rerun(card.id)}
        onFeedback={(card, value) => markFeedback(card.id, value, state.sessionId)}
        onDismissCard={(card) => dismissCard(card.id)}
      />
    );
  };
  const emptyMain = !settings?.hasKey
    ? "Add your OpenRouter key in Settings to start."
    : state.phase === "live"
      ? "Transcription has started. Cards will appear here as the meeting goes on, whenever something is worth showing."
      : "Start a meeting note and the copilot joins. You can already ask it something.";

  // Only the open tab shows its name; the others are icons, to save room in the header.
  const tabBtn = (id: Tab, label: string, Icon: typeof Sparkles, badge = 0) => {
    const on = tab === id && !viewing;
    return (
      <button
        key={id}
        type="button"
        title={label}
        aria-label={label}
        onClick={() => go(id)}
        aria-pressed={on}
        className={`relative flex h-7 cursor-pointer items-center gap-1.5 rounded-md px-2 text-[12px] font-medium transition-colors focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-[#FF7A59]/60 ${on ? "bg-white/[0.1] text-white shadow-sm" : "text-slate-400 hover:bg-white/[0.07] hover:text-slate-100"}`}
      >
        <Icon size={14} />
        {on && <span>{label}</span>}
        {badge > 0 && !on && (
          <span className="absolute -end-0.5 -top-0.5 min-w-[14px] rounded-full bg-[#FF7A59] px-1 text-center text-[9px] font-semibold leading-[14px] text-slate-900">
            {badge}
          </span>
        )}
        {id === "copilot" && unseen && !on && (
          <span className="absolute end-0.5 top-0.5 h-1.5 w-1.5 rounded-full bg-[#FF7A59]" />
        )}
      </button>
    );
  };

  const centerBody = viewing ? (
    <PastMeeting id={viewing} onBack={() => setViewing(null)} onDeleted={() => setViewing(null)} />
  ) : tab === "transcript" ? (
    <TranscriptView
      segments={state.segments}
      partial={state.partial}
      suggestions={state.suggestions}
      roles={state.roles}
      autoRoles={state.autoRoles}
      onRole={setSpeakerRole}
      onAsk={(q) => {
        // A card right away, in the main feed: no typing needed.
        void window.copilot?.ask({
          text: "Analyse this part of the conversation: what it means, what to check in the project docs and code, and what I should say next.",
          threadId: "main",
          quote: q,
        });
        go("copilot");
      }}
    />
  ) : tab === "notes" ? (
    <NotesView
      items={state.ledger.filter((i) => !dismissed.includes(i.id))}
      summary={state.summary}
      onDismiss={(id) => setDismissed((d) => [...d, id])}
      onHelp={(i) => {
        void window.copilot?.help?.({ focus: `${i.text} (“${i.quote}”)` });
        go("copilot");
      }}
    />
  ) : tab === "context" ? (
    <ContextView
      summary={state.summary}
      settings={settings}
      onSettings={updateSettings}
      phase={state.phase}
      onPickPast={setViewing}
    />
  ) : (
    feed(emptyMain)
  );

  const style = (
    <style>{`html,body,#root{background:transparent!important}.copilot-md code,.copilot-md pre{background:rgba(255,255,255,.07)!important;border-radius:4px}.copilot-md a{color:#7dd3fc}.copilot-md strong{color:#f1f5f9;font-weight:600}.copilot-md ul{margin-top:.35rem}.copilot-md li{margin-top:.2rem}.copilot-md li::marker{color:rgba(148,163,184,.6)}.copilot-md blockquote{font-style:normal;border-inline-start:3px solid rgba(52,211,153,.65);background:rgba(52,211,153,.07);color:#e8eef6;padding:.4rem .65rem;margin:.35rem 0;border-radius:0 8px 8px 0;font-size:13.5px;line-height:1.5}.copilot-md blockquote p{margin:0}.copilot-ask blockquote{border-inline-start-color:rgba(56,189,248,.7);background:rgba(56,189,248,.07)}.copilot-md ol{list-style:decimal;padding-inline-start:1.15rem}.copilot-md table{font-size:12px}.copilot-md th{color:#cbd5e1;background:rgba(255,255,255,.04)}.copilot-md td,.copilot-md th{padding:.3rem .45rem}select option{background-color:#161922!important;color:#e2e8f0!important;}::-webkit-scrollbar{width:8px;height:8px}::-webkit-scrollbar-thumb{background:rgba(255,255,255,.08);border-radius:8px;border:2px solid transparent;background-clip:padding-box}::-webkit-scrollbar-thumb:hover{background-color:rgba(255,255,255,.16)}::-webkit-scrollbar-track{background:transparent}`}</style>
  );
  if (mode === "orb")
    return (
      <>
        {style}
        <Orb
          busy={state.busy}
          unseen={Math.max(0, unprompted - seenUnprompted)}
          live={state.phase === "live"}
          paused={state.paused}
          canHelp={canHelp}
          helpOn={state.help.on}
          helpUntil={state.help.until}
          interrupt={state.interrupt != null && state.interrupt !== ackInterrupt}
          onHover={() => {}}
          onOpen={() => {
            setAckInterrupt(state.interrupt);
            setMode("full");
          }}
          onHelp={() => pressHelp()}
        />
      </>
    );
  const needsSetup = settings !== null && (!settings.hasKey || !!settings.keyWarning);

  if (needsSetup && settings) {
    return (
      <CopilotCredentialOnboarding
        style={style}
        settings={settings}
        onSaveKey={(apiKey) => updateSettings({ apiKey })}
        onMinimize={() => setMode("orb")}
        onClose={() => void window.copilot?.window("hide")}
      />
    );
  }

  return (
    <div
      data-copilot-root="true"
      className="dark flex h-screen min-h-0 flex-col overflow-hidden rounded-xl border border-white/[0.09] text-slate-200 shadow-2xl transition-[background-color] duration-200 ease-out [color-scheme:dark]"
      style={SHELL_STYLE}
    >
      {style}
      {/* Read out by screen readers; the cards themselves change too often while they are written. */}
      <p role="status" className="sr-only">
        {doneCount > 0 ? `${doneCount} ${doneCount === 1 ? "card" : "cards"} ready` : ""}
      </p>
      <header
        style={DRAG_HEADER}
        className="flex h-11 shrink-0 items-center gap-2 border-b border-white/[0.06] px-2.5 [&_a]:[-webkit-app-region:no-drag] [&_button]:[-webkit-app-region:no-drag] [&_input]:[-webkit-app-region:no-drag] [&_select]:[-webkit-app-region:no-drag] [&_textarea]:[-webkit-app-region:no-drag]"
      >
        <nav
          aria-label="Copilot views"
          className="flex items-center gap-0.5 rounded-lg bg-black/30 p-0.5 ring-1 ring-inset ring-white/[0.06] [-webkit-app-region:no-drag]"
        >
          {tabBtn("copilot", "Copilot", Sparkles)}
          {tabBtn("transcript", "Transcript", MessageSquareText)}
          {tabBtn("notes", "Notes", NotebookPen, openNotes)}
          {tabBtn("context", "Context", BookOpen)}
        </nav>
        <div className="ms-auto flex items-center gap-0.5 text-slate-400 [-webkit-app-region:no-drag]">
          <span
            title={status.text}
            aria-label={status.text}
            role="status"
            className={`me-1.5 inline-block h-2 w-2 rounded-full ${status.dot}`}
          />
          <button
            type="button"
            title="Shrink to the orb"
            onClick={() => setMode("orb")}
            className={ICON_BTN}
          >
            <Minus size={14} />
          </button>
          <button
            type="button"
            title="Settings"
            onClick={() => void window.copilot?.openSettings?.("copilot")}
            className={ICON_BTN}
          >
            <Settings size={14} />
          </button>
          <button
            type="button"
            title="Close"
            onClick={() => void window.copilot?.window("hide")}
            className={ICON_BTN}
          >
            <X size={14} />
          </button>
        </div>
      </header>

      <ProblemBanner
        kind={state.problem}
        onFix={() =>
          void window.copilot?.openSettings?.(state.problem === "key" ? "copilotAudio" : "copilot")
        }
      />
      {state.meetingError && (
        <p
          role="alert"
          className="border-b border-rose-400/20 bg-rose-500/[0.12] px-3 py-2 text-[12px] leading-snug text-rose-200"
        >
          {state.meetingError}
          <button
            type="button"
            onClick={() =>
              void window.copilot?.openSettings?.(state.meetingErrorSection || "copilot")
            }
            className="ms-2 cursor-pointer font-medium underline underline-offset-2 hover:text-white"
          >
            Open Settings
          </button>
        </p>
      )}
      <LiveStrip
        state={state}
        onTogglePause={togglePause}
        onEnd={() => void window.copilot?.stopMeeting?.()}
      />
      {state.phase !== "live" && tab === "copilot" && settings?.hasKey && (
        <div className="flex items-center justify-between gap-2 border-b border-white/[0.06] px-3 py-2 text-[12px] text-slate-400">
          <span className="flex items-center gap-2">
            {state.phase === "ended" ? (
              // The echo that was listening tucks back behind the front quote.
              <MeethuMark size={14} state="ended" className="text-slate-400" />
            ) : (
              <span className={`h-1.5 w-1.5 rounded-full ${status.dot}`} />
            )}
            {state.phase === "ended" ? "Meeting ended" : "No meeting note running"}
          </span>
          <button
            type="button"
            disabled={starting}
            onClick={() => {
              if (mode !== "full") setMode("full");
              setStarting(true);
              // Spinner until the meeting is live (see the effect above), or the call settles / 15 s pass.
              void Promise.resolve(window.copilot?.startMeeting?.()).finally(() =>
                setTimeout(() => setStarting(false), 15000)
              );
            }}
            className="flex h-7 items-center gap-1.5 rounded-md bg-emerald-500/90 px-3 text-[11.5px] font-semibold text-emerald-950 transition-colors hover:bg-emerald-400 disabled:cursor-progress disabled:opacity-80"
          >
            {starting && <Loader2 size={12} className="animate-spin" />}
            {starting ? "Starting…" : "Start meeting notes"}
          </button>
        </div>
      )}
      {state.suggestedProject &&
        state.project.projectId == null &&
        dismissedSuggestion !== state.suggestedProject.projectId && (
          <div className="flex items-center gap-2 border-b border-white/[0.06] bg-emerald-400/[0.06] px-3 py-1.5 text-[11.5px] text-slate-300">
            <span className="min-w-0 flex-1 truncate">
              Sounds like <b className="text-slate-100">{state.suggestedProject.name}</b>. Use its
              files?
            </span>
            <button
              type="button"
              className="cursor-pointer rounded-md bg-emerald-400/20 px-2 py-0.5 font-medium text-emerald-200 hover:bg-emerald-400/30"
              onClick={() => pickProject(String(state.suggestedProject?.projectId ?? ""))}
            >
              Use
            </button>
            <button
              type="button"
              aria-label="Dismiss suggestion"
              className="cursor-pointer px-1 text-slate-400 hover:text-slate-200"
              onClick={() => setDismissedSuggestion(state.suggestedProject?.projectId ?? null)}
            >
              ×
            </button>
          </div>
        )}
      {(projects.length > 0 || state.project.name) && (
        <div className="flex items-center gap-2.5 border-b border-white/[0.06] px-3 py-1.5 text-[11.5px] text-slate-400">
          <span className="shrink-0 text-[10.5px] font-semibold uppercase tracking-wider text-slate-400">
            Project
          </span>
          <select
            value={state.project.projectId ?? ""}
            onChange={(e) => pickProject(e.target.value)}
            className="h-7 min-w-0 flex-1 truncate rounded-md border border-white/[0.08] bg-white/[0.03] px-2 text-[12px] text-slate-200 outline-none transition-colors hover:bg-white/[0.06] focus:border-emerald-400/50 [color-scheme:dark]"
          >
            <option value="" className="bg-[#1a1d26] text-slate-200">
              None
            </option>
            {projects.map((p) => (
              <option key={p.id} value={p.id} className="bg-[#1a1d26] text-slate-200">
                {p.name}
              </option>
            ))}
          </select>
          {state.project.event && (
            <span
              className="max-w-[40%] shrink-0 truncate text-slate-400"
              title={state.project.event.title}
            >
              {state.project.event.title}
            </span>
          )}
        </div>
      )}

      <div className="flex min-h-0 flex-1">
        {expanded && (
          <aside className="w-60 shrink-0 overflow-y-auto border-e border-white/[0.06] bg-black/[0.12] p-4">
            <SummaryBlock summary={state.summary} />
          </aside>
        )}

        <main className="flex min-h-0 min-w-0 flex-1 flex-col">
          {centerBody}
          {canHelp && tab === "copilot" && !viewing && (
            <button
              type="button"
              data-testid="panel-help"
              onClick={() => void window.copilot?.help({})}
              className={`mx-3 mb-2 mt-1 flex h-10 shrink-0 items-center justify-center gap-2 rounded-xl text-[13.5px] font-semibold transition-colors ${
                helpActive
                  ? "bg-emerald-400/15 text-emerald-200 ring-1 ring-inset ring-emerald-400/40"
                  : "bg-emerald-400 text-slate-900 hover:bg-emerald-300"
              }`}
            >
              {helpActive ? "Helping: listening to this topic…" : "Help me with this"}
            </button>
          )}
          <Composer
            placeholder="Ask the copilot…"
            quote={quote}
            onClearQuote={() => setQuote("")}
            onSend={send}
            focusToken={focusToken}
          />
        </main>
      </div>
    </div>
  );
}

function CopilotCredentialOnboarding({
  style,
  settings,
  onSaveKey,
  onMinimize,
  onClose,
}: {
  style: React.ReactNode;
  settings: CopilotSettings;
  onSaveKey: (apiKey: string) => Promise<CopilotSettings | undefined>;
  onMinimize: () => void;
  onClose: () => void;
}) {
  const [apiKey, setApiKey] = useState("");
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const keyValid = settings.hasKey && !settings.keyWarning;
  const issueMessage = error || settings.keyError || settings.keyWarning || null;

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    const trimmed = apiKey.trim();
    if (!trimmed) {
      setError("Please enter your OpenRouter API key (starts with sk-or-).");
      return;
    }
    setSaving(true);
    setError(null);
    try {
      const next = await onSaveKey(trimmed);
      if (next?.keyError) {
        setError(next.keyError);
      } else if (next?.keyWarning) {
        setError(next.keyWarning);
      } else if (next?.hasKey) {
        setApiKey("");
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : "Could not verify and save key.");
    } finally {
      setSaving(false);
    }
  };

  return (
    <div
      data-copilot-root="true"
      className="dark flex h-screen min-h-0 flex-col overflow-hidden rounded-xl border border-white/[0.09] text-slate-200 shadow-2xl [color-scheme:dark]"
      style={SHELL_STYLE}
    >
      {style}
      <header
        style={DRAG_HEADER}
        className="flex items-center gap-2 border-b border-white/10 px-3 py-2 [&_a]:[-webkit-app-region:no-drag] [&_button]:[-webkit-app-region:no-drag] [&_input]:[-webkit-app-region:no-drag] [&_select]:[-webkit-app-region:no-drag] [&_textarea]:[-webkit-app-region:no-drag]"
      >
        <Sparkles size={14} className="text-primary" />
        <span className="text-[12px] font-medium text-slate-200">Meeting Copilot · Setup</span>
        <div className="ms-auto flex items-center gap-1 text-slate-400">
          <button type="button" title="Shrink to the orb" onClick={onMinimize} className={ICON_BTN}>
            <Minus size={14} />
          </button>
          <button type="button" title="Close window" onClick={onClose} className={ICON_BTN}>
            <X size={14} />
          </button>
        </div>
      </header>

      <div className="flex flex-1 flex-col justify-center overflow-y-auto p-5">
        <div className="mx-auto w-full max-w-sm space-y-4">
          <div className="space-y-1.5 text-center">
            <div className="mx-auto flex h-10 w-10 items-center justify-center rounded-xl bg-primary/15 text-blue-300">
              <Key size={18} />
            </div>
            <h2 className="text-sm font-semibold text-slate-100">API credentials required</h2>
            <p className="text-[12px] leading-relaxed text-slate-400">
              Add your required OpenRouter API key to unlock the copilot card. It is stored
              encrypted on this computer.
            </p>
          </div>

          <div className="rounded-lg border border-white/10 bg-white/[0.03] px-3 py-2.5 text-[12px]">
            <div className="flex items-center justify-between gap-2">
              <span className="font-medium text-slate-200">OpenRouter API Key</span>
              {keyValid ? (
                <span className="inline-flex items-center gap-1 rounded-full bg-primary/15 px-2 py-0.5 text-[10.5px] font-medium text-blue-300">
                  <Check size={11} /> Verified
                </span>
              ) : (
                <span className="inline-flex items-center gap-1 rounded-full bg-white/10 px-2 py-0.5 text-[10.5px] font-medium text-slate-300">
                  <AlertTriangle size={11} /> Required
                </span>
              )}
            </div>
          </div>

          {issueMessage && (
            <div className="rounded-lg border border-rose-400/30 bg-rose-500/10 px-3 py-2 text-[11.5px] leading-relaxed text-rose-200">
              {issueMessage}
            </div>
          )}

          <form onSubmit={(e) => void handleSubmit(e)} className="space-y-2.5">
            <label className="block space-y-1">
              <span className="text-[11px] font-medium text-slate-400">OpenRouter API Key</span>
              <input
                type="password"
                value={apiKey}
                onChange={(e) => {
                  setApiKey(e.target.value);
                  if (error) setError(null);
                }}
                placeholder="sk-or-..."
                autoFocus
                className="input-inline w-full rounded-lg border border-white/[0.08] bg-black/25 px-3 py-2 text-[12.5px] text-slate-100 outline-none transition-colors placeholder:text-slate-400 focus:border-emerald-400/40 focus:ring-2 focus:ring-emerald-400/10"
              />
            </label>
            <button
              type="submit"
              disabled={saving || !apiKey.trim()}
              className="w-full rounded-lg border border-primary/40 bg-primary/20 px-3 py-2 text-[12.5px] font-medium text-blue-100 transition-colors hover:bg-primary/30 disabled:cursor-not-allowed disabled:opacity-40"
            >
              {saving ? "Verifying & saving…" : "Verify & unlock copilot"}
            </button>
          </form>

          <p className="text-center text-[11px] text-slate-400">
            Keys start with <code className="text-slate-400">sk-or-</code>. Get one at{" "}
            <span className="text-slate-400">openrouter.ai/keys</span>. To use your own server, set
            it up under Copilot in the main window.
          </p>
        </div>
      </div>
    </div>
  );
}

const ICON_BTN =
  "flex h-7 cursor-pointer w-7 items-center justify-center rounded-md transition-colors hover:bg-white/[0.08] hover:text-slate-100 focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-emerald-400/60";

// A solid surface: a see-through panel over a video call is harder to read and still covers it.
const SHELL_STYLE: React.CSSProperties = {
  backgroundColor: "rgb(13, 15, 20)",
  backgroundImage: "linear-gradient(180deg, rgba(255,255,255,0.03), transparent 140px)",
};

// Native WM drag (_NET_WM_MOVERESIZE): the window manager moves it like any other window, so it crosses
// monitors and workspaces and snaps to edges. Interactive children opt out with no-drag (classes above).
const DRAG_HEADER = { WebkitAppRegion: "drag" } as React.CSSProperties;
