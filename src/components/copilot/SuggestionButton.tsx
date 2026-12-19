import { useState } from "react";
import { Mic } from "../icons";
import type { Suggestion } from "./copilotState";

// Dev phase: record a spoken suggestion about the copilot. While one is open, main sends the USER's live mic
// transcript to it (not to the copilot, not to the note) and pauses the engine; Stop saves it.
const current = (list: Suggestion[]) =>
  [...list].reverse().find((x) => x.state !== "saved") ?? null;

export function SuggestionButton({ suggestions }: { suggestions: Suggestion[] }) {
  const [error, setError] = useState<string | null>(null);
  const open = current(suggestions);
  const saved = suggestions.filter((x) => x.state === "saved").length;

  const onClick = async () => {
    setError(null);
    if (open?.state === "recording") return void window.copilot?.suggestion?.stop();
    if (open) return;
    const res = await window.copilot?.suggestion?.start();
    if (!res?.ok) setError(res?.error || "Could not start.");
  };

  const rec = open?.state === "recording";
  return (
    <button
      type="button"
      onClick={() => void onClick()}
      title={
        error ??
        (rec
          ? "Stop and save the suggestion"
          : "Record a suggestion: your words go to it, not to the meeting (copilot pauses)")
      }
      className={`flex h-7 shrink-0 items-center gap-1.5 rounded-md px-2 text-[11.5px] font-medium ring-1 ring-inset transition-colors ${
        rec
          ? "bg-rose-500/25 text-rose-100 ring-rose-400/50 hover:bg-rose-500/35"
          : error
            ? "text-rose-300 ring-rose-400/30"
            : "text-amber-200/90 ring-amber-400/25 hover:bg-amber-500/10"
      }`}
    >
      {rec ? (
        <span className="h-2 w-2 shrink-0 animate-pulse rounded-full bg-rose-400" />
      ) : (
        <Mic size={12} />
      )}
      <span className="hidden min-[420px]:inline">
        {rec ? "Stop" : open ? "Saving…" : "Suggest"}
      </span>
      {!rec && saved > 0 && (
        <span className="rounded bg-amber-400/15 px-1 text-[10px] tabular-nums text-amber-200">
          {saved}
        </span>
      )}
    </button>
  );
}

// While one is open: a single rolling line of what is being heard. Saving happens quietly in the background.
export function SuggestionBanner({ suggestions }: { suggestions: Suggestion[] }) {
  const open = current(suggestions);
  if (!open) return null;
  const tail = open.text.length > 90 ? "…" + open.text.slice(-90) : open.text;
  return (
    <div className="flex items-center gap-2 border-b border-rose-400/20 bg-rose-500/[0.08] px-3 py-1.5 text-[12px]">
      <span className="relative flex h-2 w-2 shrink-0">
        <span className="absolute inline-flex h-full w-full animate-ping rounded-full bg-rose-400 opacity-60" />
        <span className="relative inline-flex h-2 w-2 rounded-full bg-rose-400" />
      </span>
      <span className="min-w-0 flex-1 truncate text-rose-100/90">
        {tail || <span className="italic text-rose-200/50">Speak your suggestion…</span>}
      </span>
    </div>
  );
}
