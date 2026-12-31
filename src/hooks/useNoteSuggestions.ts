import { useEffect, useMemo, useState } from "react";
import type { TranscriptSegment } from "../stores/meetingRecordingStore";

type NoteSuggestion = { id: number; at: number; text: string };

// Dev phase: the copilot's suggestions for a note, as transcript rows placed by wall-clock time (segment
// timestamps are epoch ms). They live in the copilot's database, never in the note's own transcript.
export function useNoteSuggestions(noteId?: number | null): NoteSuggestion[] {
  const [list, setList] = useState<NoteSuggestion[]>([]);
  useEffect(() => {
    if (noteId == null) {
      setList([]);
      return;
    }
    let alive = true;
    const load = () =>
      void window.electronAPI?.getCopilotSuggestions?.(noteId).then((r) => {
        if (alive) setList(r ?? []);
      });
    load();
    const off = window.electronAPI?.onCopilotSuggestion?.((e) => {
      if (e.state === "saved") load();
    });
    return () => {
      alive = false;
      off?.();
    };
  }, [noteId]);
  return list;
}

export function useSegmentsWithSuggestions(
  segments: TranscriptSegment[],
  noteId?: number | null
): TranscriptSegment[] {
  const suggestions = useNoteSuggestions(noteId);
  return useMemo(() => {
    if (!suggestions.length) return segments;
    const rows: TranscriptSegment[] = suggestions.map((s) => ({
      id: `suggestion-${s.id}`,
      text: s.text,
      source: "mic",
      timestamp: s.at,
      suggestion: true,
    }));
    const out = segments.slice();
    for (const row of rows) {
      let i = out.length;
      while (i > 0 && (out[i - 1].timestamp ?? 0) > (row.timestamp ?? 0)) i--;
      out.splice(i, 0, row);
    }
    return out;
  }, [segments, suggestions]);
}
