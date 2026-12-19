import { useState } from "react";
import { ChevronDown, ChevronUp, Pause, Play, Plus, X } from "../icons";
import MeethuMark from "../ui/MeethuMark";
import { SuggestionButton } from "./SuggestionButton";
import type { CopilotState, Skipped } from "./copilotState";

// The AI account refuses every call: say so plainly and point at the fix.
export function ProblemBanner({
  kind,
  onFix,
}: {
  kind: "key" | "credits" | "no_key" | null;
  onFix: () => void;
}) {
  if (!kind) return null;
  return (
    <button
      type="button"
      onClick={onFix}
      className="w-full border-b border-rose-400/20 bg-rose-500/[0.12] px-3 py-2 text-start text-[12px] leading-snug text-rose-200 transition-colors hover:bg-rose-500/20"
    >
      {kind === "credits"
        ? "The OpenRouter key in use has no credits, so nothing can run. Add credits, or paste a different key in Settings."
        : kind === "no_key"
          ? "No OpenRouter key is set, so the copilot can only show the transcript. Paste a key in Settings."
          : "OpenRouter refused the key, so nothing can run. Paste a working key in Settings."}
    </button>
  );
}

// The tail of what was just said, so long speech "rolls" instead of running off the edge.
const tail = (t: string, n = 90) => (t.length > n ? "…" + t.slice(-n) : t);

// Engine labels (USER, OTHER-2, NEARBY-1) in plain words.
export const speakerName = (label: string) => {
  if (label === "USER") return "You";
  const n = /-(\d+)$/.exec(label)?.[1];
  return n ? `Speaker ${n}` : "Speaker";
};

// Top strip: Listening / Thinking with the last words heard. Tap it to see the meeting memory.
export function LiveStrip({
  state,
  onTogglePause,
  onNewThread,
  onEnd,
  typeLabel,
}: {
  state: CopilotState;
  typeLabel?: string;
  onTogglePause?: () => void;
  onNewThread?: () => void;
  onEnd?: () => void;
}) {
  const [open, setOpen] = useState(false);
  // The echo rings once each time a card finishes.
  const doneCards = state.cards.filter((c) => c.status === "done").length;
  if (state.phase !== "live") return null;
  const last = state.partial ?? state.segments.at(-1);
  const who = last?.text ? `${speakerName(last.label)}: ` : "";
  const isPaused = !!state.paused;
  return (
    <div className="border-b border-white/[0.06]">
      <div className="flex w-full items-center justify-between gap-2 px-3 py-1.5 text-[12px] text-slate-400">
        <button
          type="button"
          title={state.summary ? "Show what the copilot remembers" : undefined}
          onClick={() => state.summary && setOpen(!open)}
          disabled={!state.summary}
          className="flex min-w-0 flex-1 items-center gap-2 text-start disabled:cursor-default"
        >
          <MeethuMark
            size={15}
            enter
            pulse={doneCards}
            state={isPaused ? "paused" : state.busy ? "think" : "listen"}
            className={`shrink-0 ${isPaused ? "text-slate-400" : state.busy ? "text-sky-300/90" : "text-emerald-300/90"}`}
          />
          <span
            className={`shrink-0 font-medium ${isPaused ? "text-slate-300" : "text-slate-200"}`}
          >
            {isPaused ? "Paused" : state.busy ? "Thinking" : "Listening"}
          </span>
          <span className="min-w-0 flex-1 truncate text-slate-500">
            {!isPaused && last?.text ? `${who}“${tail(last.text)}”` : ""}
          </span>
          {state.summary && (
            <span className="shrink-0 rounded-md border border-white/[0.08] px-1.5 py-px text-[10px] font-medium text-slate-400">
              memory
            </span>
          )}
        </button>
        <div className="flex shrink-0 items-center gap-1.5">
          {onTogglePause && (
            <button
              type="button"
              onClick={onTogglePause}
              title={isPaused ? "Resume proactive listening" : "Pause proactive listening"}
              aria-label={isPaused ? "Resume" : "Pause"}
              className={`flex h-7 min-w-7 shrink-0 items-center justify-center gap-1.5 rounded-md px-2 text-[11.5px] font-medium transition-colors ${
                isPaused
                  ? "bg-emerald-500/15 text-emerald-200 ring-1 ring-inset ring-emerald-400/30 hover:bg-emerald-500/25"
                  : "text-slate-300 ring-1 ring-inset ring-white/[0.08] hover:bg-white/[0.06] hover:text-slate-100"
              }`}
            >
              {isPaused ? (
                <>
                  <Play className="h-2.5 w-2.5" fill="currentColor" />
                  <span className="hidden min-[420px]:inline">Resume</span>
                </>
              ) : (
                <>
                  <Pause className="h-2.5 w-2.5" fill="currentColor" />
                  <span className="hidden min-[420px]:inline">Pause</span>
                </>
              )}
            </button>
          )}
          <SuggestionButton suggestions={state.suggestions} />
          {onEnd && (
            <button
              type="button"
              onClick={onEnd}
              title="End the meeting note"
              className="flex h-7 shrink-0 items-center rounded-md px-2.5 text-[11.5px] font-medium text-rose-300/90 ring-1 ring-inset ring-rose-400/25 transition-colors hover:bg-rose-500/15 hover:text-rose-200"
            >
              End<span className="hidden min-[420px]:inline">&nbsp;meeting</span>
            </button>
          )}
          {onNewThread && (
            <button
              type="button"
              onClick={onNewThread}
              title="New thread"
              className="flex h-7 w-7 shrink-0 items-center justify-center rounded-md text-slate-300 ring-1 ring-inset ring-white/[0.08] transition-colors hover:bg-white/[0.06] hover:text-slate-100"
            >
              <Plus size={13} />
            </button>
          )}
        </div>
      </div>
      {state.screen.status !== "off" && (
        <p
          className="truncate px-3 pb-1 text-[10px] leading-snug text-slate-500"
          title="The copilot looks at your screen only when the meeting points at it"
        >
          <span
            className={`font-medium ${state.screen.status === "unavailable" ? "text-amber-300/80" : "text-slate-400"}`}
          >
            Screen
          </span>{" "}
          {state.screen.status === "unavailable"
            ? "capture unavailable (allow screenshots for this app in your system prompt or privacy settings)"
            : state.screen.sensitive
              ? "private content, not used"
              : state.screen.mode === "burst"
                ? "following along"
                : state.screen.mode === "watch"
                  ? "watching what is shown"
                  : "looks when the talk points at it"}
        </p>
      )}
      {typeLabel && (
        <p
          className="px-3 pb-1 text-[10px] leading-none text-slate-600"
          title="Meeting type: shapes the cards a little"
        >
          {typeLabel}
        </p>
      )}
      {open && state.summary && (
        <p className="max-h-40 overflow-y-auto whitespace-pre-wrap px-3 pb-2.5 text-[12px] leading-relaxed text-slate-400">
          {state.summary}
        </p>
      )}
    </div>
  );
}

// Moments the copilot passed on (not important enough to interrupt, or the model found nothing to add). They stay
// here, newest first, so one tap sends one to the model after all.
export function SkippedBox({
  items,
  onAsk,
  onDismiss,
  onDismissAll,
}: {
  items: Skipped[];
  onAsk: (item: Skipped) => void;
  onDismiss: (item: Skipped) => void;
  onDismissAll?: () => void;
}) {
  const [open, setOpen] = useState(false);
  if (!items.length) return null;
  const shown = open ? items : items.slice(0, 1);
  return (
    // Its own surface (solid, amber edge), not the cards' translucent white: open, it reads as a tray above the feed.
    <div
      className={`relative mx-3 mb-2 overflow-hidden rounded-xl border border-amber-300/20 bg-[#1a1712] transition-shadow before:absolute before:inset-y-0 before:start-0 before:w-[3px] before:bg-amber-400/60 ${
        open ? "shadow-[0_-10px_28px_-6px_rgba(0,0,0,0.75)] ring-1 ring-amber-300/25" : ""
      }`}
    >
      <div
        className={`flex items-center px-3 py-1.5 text-[10px] font-semibold uppercase tracking-wider text-amber-200/80 ${open ? "border-b border-amber-300/15 bg-amber-400/[0.06]" : ""}`}
      >
        <span className="flex flex-1 items-center gap-1.5">
          <span className="rounded-full bg-amber-400/20 px-1.5 py-px text-[10px] tabular-nums tracking-normal text-amber-100">
            {items.length}
          </span>
          Skipped for now{" "}
          <span className="font-medium normal-case tracking-normal text-amber-200/50">
            · tap to ask
          </span>
        </span>
        <div className="flex items-center gap-2">
          {onDismissAll && items.length > 0 && (
            <button
              type="button"
              onClick={onDismissAll}
              className="normal-case tracking-normal text-amber-200/60 transition-colors hover:text-amber-50"
            >
              Skip all
            </button>
          )}
          {items.length > 1 && (
            <button
              type="button"
              onClick={() => setOpen(!open)}
              aria-expanded={open}
              className={`flex items-center gap-0.5 rounded-md px-1.5 py-0.5 normal-case tracking-normal transition-colors ${open ? "bg-amber-400/15 text-amber-50" : "text-amber-200/70 hover:bg-amber-400/10 hover:text-amber-50"}`}
            >
              <span>{open ? "Show less" : `+${items.length - 1} more`}</span>
              {open ? <ChevronUp size={11} /> : <ChevronDown size={11} />}
            </button>
          )}
        </div>
      </div>
      <ul
        className={`overflow-y-auto pb-1 ${open ? "max-h-56 divide-y divide-amber-200/[0.07]" : "max-h-40"}`}
      >
        {shown.map((i) => (
          <li
            key={i.id}
            className="group/skip flex items-center ps-3.5 pe-1.5 text-[12.5px] text-slate-200 transition-colors hover:bg-amber-400/[0.06]"
          >
            <button
              type="button"
              onClick={() => onAsk(i)}
              title="Ask the copilot about this"
              className="min-w-0 flex-1 py-1.5 text-start leading-snug transition-colors hover:text-amber-50"
            >
              {i.line}
            </button>
            <button
              type="button"
              title="Dismiss"
              onClick={() => onDismiss(i)}
              className="flex h-6 w-6 items-center justify-center rounded-md text-slate-600 opacity-0 transition hover:bg-white/[0.06] hover:text-slate-200 focus-visible:opacity-100 group-hover/skip:opacity-100"
            >
              <X size={11} />
            </button>
          </li>
        ))}
      </ul>
    </div>
  );
}
