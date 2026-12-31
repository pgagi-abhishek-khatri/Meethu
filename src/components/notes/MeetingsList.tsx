import { normalizeDbDate } from "../../utils/dateFormatting";
import { useMemo, useState } from "react";
import { Clock, Search, Trash2, Video } from "../icons";
import MeethuMark from "../ui/MeethuMark";
import { Button } from "../ui/button";
import { cn } from "../lib/utils";
import { groupItemsByDate } from "../../utils/dateGrouping";
import { useTranslation } from "react-i18next";
import { useMeetingRecordingStore } from "../../stores/meetingRecordingStore";
import { meetingTitle } from "../../utils/meetingTitle";
import type { NoteItem } from "../../types/electron";

function snippet(note: NoteItem): string {
  const raw = (note.enhanced_content || note.content || "").replace(/[#*_>`\-[\]]/g, " ");
  return raw.replace(/\s+/g, " ").trim().slice(0, 140);
}

function minutes(note: NoteItem): string {
  const s = note.audio_duration_seconds;
  if (!s) return "";
  const m = Math.max(1, Math.round(s / 60));
  return m >= 60 ? `${Math.floor(m / 60)} h ${m % 60} min` : `${m} min`;
}

export default function MeetingsList({
  title,
  notes,
  loaded,
  projectOf,
  onOpen,
  onStart,
  onDelete,
}: {
  title: string;
  notes: NoteItem[];
  loaded: boolean;
  /** Project name of a note, shown as a chip on the "All meetings" view. */
  projectOf?: (note: NoteItem) => string | null;
  onOpen: (id: number) => void;
  onStart: () => unknown;
  onDelete: (id: number) => void;
}) {
  const { t } = useTranslation();
  const [query, setQuery] = useState("");
  const isStarting = useMeetingRecordingStore((st) => st.isStarting);
  const recordingNoteId = useMeetingRecordingStore((st) => st.recordingNoteId);

  const shown = useMemo(() => {
    const q = query.trim().toLowerCase();
    if (!q) return notes;
    return notes.filter(
      (n) =>
        (n.title || "").toLowerCase().includes(q) ||
        (n.enhanced_content || n.content || "").toLowerCase().includes(q)
    );
  }, [notes, query]);

  const groups = useMemo(() => groupItemsByDate(shown, (n) => n.updated_at, t), [shown, t]);

  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <div className="flex flex-wrap items-center gap-3 px-8 pt-6 pb-3">
        <div className="min-w-0 flex-1 basis-40">
          <h2 className="truncate text-lg font-semibold tracking-tight text-foreground">{title}</h2>
          <p className="text-xs text-muted-foreground">
            {loaded ? `${notes.length} meeting${notes.length === 1 ? "" : "s"}` : "Loading…"}
          </p>
        </div>
        {notes.length > 4 && (
          <label className="relative">
            <Search
              size={13}
              className="pointer-events-none absolute start-2.5 top-1/2 -translate-y-1/2 text-muted-foreground/70"
            />
            <input
              value={query}
              onChange={(e) => setQuery(e.target.value)}
              placeholder="Filter"
              aria-label="Filter meetings"
              className="h-8 w-44 rounded-lg border border-border bg-background ps-8 pe-2.5 text-xs text-foreground outline-none placeholder:text-muted-foreground/60 focus-visible:ring-2 focus-visible:ring-primary/40"
            />
          </label>
        )}
        <Button size="sm" onClick={onStart} loading={isStarting} className="h-8 gap-1.5">
          <Video size={14} />
          Start meeting
        </Button>
      </div>

      <div className="min-h-0 flex-1 overflow-y-auto px-8 pb-10">
        {loaded && notes.length === 0 ? (
          <div className="mm-trigger mx-auto mt-16 max-w-sm text-center">
            <MeethuMark
              size={56}
              hollow
              state="listen"
              hover="hop"
              className="mx-auto text-muted-foreground/60"
            />
            <h3 className="mt-4 text-sm font-semibold text-foreground">No meetings here yet</h3>
            <p className="mt-1.5 text-xs leading-relaxed text-muted-foreground">
              Start a meeting and Meethu will take the notes live, with help cards on screen when
              you need them. Finished meetings land here.
            </p>
            <Button onClick={onStart} loading={isStarting} className="mt-5 gap-1.5">
              <Video size={14} />
              Start meeting
            </Button>
          </div>
        ) : shown.length === 0 && loaded ? (
          <p className="mt-12 text-center text-xs text-muted-foreground">
            Nothing matches “{query}”.
          </p>
        ) : (
          groups.map((group) => (
            <section key={group.label}>
              <h3 className="pt-5 pb-2 text-[10px] font-semibold uppercase tracking-wider text-muted-foreground/70 select-none">
                {group.label}
              </h3>
              <div className="space-y-1.5">
                {group.items.map((note) => {
                  const project = projectOf?.(note);
                  const dur = minutes(note);
                  const time = normalizeDbDate(note.updated_at).toLocaleTimeString([], {
                    hour: "2-digit",
                    minute: "2-digit",
                  });
                  const text = snippet(note);
                  return (
                    <div key={note.id} className="group/row relative">
                      <button
                        type="button"
                        onClick={() => onOpen(note.id)}
                        className={cn(
                          "group flex w-full items-center gap-3 rounded-xl border border-border/70 bg-card/60 px-4 py-3 text-start outline-none",
                          "transition-[background-color,border-color,transform] duration-150 hover:border-primary/30 hover:bg-card dark:border-white/10 dark:bg-surface-2/60 dark:hover:border-primary/40",
                          "focus-visible:ring-2 focus-visible:ring-primary/40 motion-safe:active:scale-[0.995]"
                        )}
                      >
                        <span className="flex h-9 w-9 shrink-0 items-center justify-center rounded-lg bg-primary/10 text-primary">
                          <Video size={15} />
                        </span>
                        <div className="min-w-0 flex-1">
                          <div className="flex items-center gap-2">
                            <span className="truncate text-[13px] font-medium text-foreground">
                              {meetingTitle(note.title, note.id === recordingNoteId)}
                            </span>
                            {project && (
                              <span className="shrink-0 rounded-full bg-primary/10 px-2 py-px text-[10.5px] text-primary">
                                {project}
                              </span>
                            )}
                          </div>
                          {text && (
                            <p className="mt-0.5 line-clamp-1 text-xs text-muted-foreground">
                              {text}
                            </p>
                          )}
                        </div>
                        <div className="shrink-0 text-end text-[11px] tabular-nums text-muted-foreground transition-opacity group-hover/row:opacity-0 group-focus-within/row:opacity-0">
                          <div>{time}</div>
                          {dur && (
                            <div className="mt-0.5 flex items-center justify-end gap-1 text-muted-foreground/70">
                              <Clock size={10} />
                              {dur}
                            </div>
                          )}
                        </div>
                      </button>
                      <button
                        type="button"
                        onClick={() => onDelete(note.id)}
                        aria-label={`Delete ${meetingTitle(note.title, note.id === recordingNoteId)}`}
                        className="pointer-events-none absolute end-3 top-1/2 flex h-8 w-8 -translate-y-1/2 items-center justify-center rounded-md text-muted-foreground opacity-0 outline-none transition-opacity hover:bg-destructive/10 hover:text-destructive focus-visible:pointer-events-auto focus-visible:opacity-100 focus-visible:ring-2 focus-visible:ring-primary/40 group-hover/row:pointer-events-auto group-hover/row:opacity-100"
                      >
                        <Trash2 size={13} />
                      </button>
                    </div>
                  );
                })}
              </div>
            </section>
          ))
        )}
      </div>
    </div>
  );
}
