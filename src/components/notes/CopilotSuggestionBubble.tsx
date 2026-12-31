import { useEffect, useState } from "react";

type SuggestionEvent = {
  id: number;
  at: number;
  state: "recording" | "saving" | "saved";
  text: string;
};

// Dev phase: while a copilot suggestion is being spoken, one rolling line at the live end of the transcript.
// Its words never enter the note's transcript; once saved it shows as a suggestion row (useNoteSuggestions).
export function CopilotSuggestionBubble() {
  const [s, setS] = useState<SuggestionEvent | null>(null);
  useEffect(() => window.electronAPI?.onCopilotSuggestion?.((e) => setS(e)), []);
  if (!s || s.state === "saved") return null;
  const tail = s.text.length > 90 ? "…" + s.text.slice(-90) : s.text;
  return (
    <div className="flex justify-center">
      <div className="flex max-w-[85%] items-center gap-2 rounded-full border border-rose-400/30 bg-rose-500/10 px-3 py-1 text-xs">
        <span className="relative flex h-2 w-2 shrink-0">
          <span className="absolute inline-flex h-full w-full animate-ping rounded-full bg-rose-400 opacity-60" />
          <span className="relative inline-flex h-2 w-2 rounded-full bg-rose-500" />
        </span>
        <span dir="auto" className="truncate">
          {tail || <span className="italic text-muted-foreground">…</span>}
        </span>
      </div>
    </div>
  );
}
