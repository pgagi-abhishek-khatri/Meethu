import { loadWorkspace } from "../../stores/noteStore";
import { normalizeDbDate } from "../../utils/dateFormatting";
import { useCallback, useEffect, useMemo, useState } from "react";
import { useTranslation } from "react-i18next";
import {
  AudioLines,
  Brain,
  Calendar,
  ChevronRight,
  Clock,
  Folder,
  Key,
  Monitor,
  Sparkles,
  Video,
  Zap,
} from "../icons";
import { Button } from "../ui/button";
import { useSettingsStore } from "../../stores/settingsStore";
import { formatHotkeyLabel } from "../../utils/hotkeys";
import { cn } from "../lib/utils";
import { useAuth } from "../../hooks/useAuth";
import { useCreateNote } from "../../hooks/useCreateNote";
import { useMeetingRecordingStore } from "../../stores/meetingRecordingStore";
import { useCopilotSettings } from "./CopilotFields";
import { useMeetingAudio } from "./CopilotOverview";
import { setActiveNoteId } from "../../stores/noteStore";
import { usePrivateSpace, useMeetingsData } from "../notes/useMeetingsData";
import { meetingTitle } from "../../utils/meetingTitle";
import type { NoteItem } from "../../types/electron";
import type { PastSession, Project } from "./copilotApi";
import type { CalendarEvent } from "../../types/calendar";

type SettingsTarget = "copilot" | "account" | "hotkeys";

const DEFAULT_MAIN_MODEL = "deepseek/deepseek-v4.1-flash-1214";

// "anthropic/claude-sonnet-5.5:nitro" -> "Sonnet 5.5"; an empty field is the built-in default.
const prettyModel = (id: string | undefined, fallback: string) =>
  (id || fallback)
    .replace(/^[^/]+\//, "")
    .replace(/^claude-/, "")
    .replace(/:.*$/, "")
    .replace(/-/g, " ")
    .replace(/\b\w/g, (c) => c.toUpperCase()) + (id ? "" : " · default");

function greeting(name: string | null | undefined): string {
  const h = new Date().getHours();
  const part =
    h < 5
      ? "Night owl hours"
      : h < 8
        ? "Early bird"
        : h < 12
          ? "Good morning"
          : h < 18
            ? "Good afternoon"
            : "Good evening";
  const first = name?.trim().split(/\s+/)[0];
  return first ? `${part}, ${first}` : part;
}

function useElapsed(startedAt: number | null): string {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    if (!startedAt) return;
    const t = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(t);
  }, [startedAt]);
  if (!startedAt) return "0:00";
  const s = Math.max(0, Math.floor((now - startedAt) / 1000));
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  const sec = String(s % 60).padStart(2, "0");
  return h ? `${h}:${String(m).padStart(2, "0")}:${sec}` : `${m}:${sec}`;
}

function Stat({ icon: Icon, value, label }: { icon: typeof Clock; value: string; label: string }) {
  return (
    <div className="flex items-center gap-3 rounded-xl border border-border/70 bg-card/60 px-4 py-3 dark:border-white/10 dark:bg-surface-2/60">
      <span className="flex h-8 w-8 items-center justify-center rounded-lg bg-primary/10 text-primary">
        <Icon size={15} />
      </span>
      <div>
        <div className="text-lg font-semibold leading-none tabular-nums text-foreground">
          {value}
        </div>
        <div className="mt-1 text-[11px] text-muted-foreground">{label}</div>
      </div>
    </div>
  );
}

function StatusRow({
  icon: Icon,
  label,
  value,
  ok,
  onClick,
}: {
  icon: typeof Key;
  label: string;
  value: string;
  ok: boolean;
  onClick: () => void;
}) {
  return (
    <button
      type="button"
      onClick={onClick}
      className="group flex w-full items-center gap-3 px-4 py-2.5 text-start outline-none transition-colors hover:bg-foreground/4 focus-visible:bg-foreground/4 dark:hover:bg-white/4"
    >
      <Icon size={14} className="shrink-0 text-muted-foreground" />
      <span className="w-24 shrink-0 text-xs text-muted-foreground">{label}</span>
      <span className="flex min-w-0 flex-1 items-center gap-2 text-xs font-medium text-foreground">
        <span
          className={cn("h-1.5 w-1.5 shrink-0 rounded-full", ok ? "bg-success" : "bg-warning")}
          aria-hidden
        />
        <span className="truncate">{value}</span>
      </span>
      <ChevronRight
        size={13}
        className="shrink-0 text-muted-foreground/50 transition-transform group-hover:translate-x-0.5 group-hover:text-primary"
      />
    </button>
  );
}

function NoteRow({
  note,
  project,
  onOpen,
}: {
  note: NoteItem;
  project?: string | null;
  onOpen: () => void;
}) {
  const running = useMeetingRecordingStore((st) => st.recordingNoteId === note.id);
  const at = normalizeDbDate(note.updated_at);
  const mins = note.audio_duration_seconds
    ? Math.max(1, Math.round(note.audio_duration_seconds / 60))
    : 0;
  return (
    <button
      type="button"
      onClick={onOpen}
      className="flex w-full items-center gap-3 px-4 py-3 text-start outline-none transition-colors hover:bg-foreground/4 focus-visible:bg-foreground/4 dark:hover:bg-white/4"
    >
      <span className="min-w-0 flex-1 truncate text-xs font-medium text-foreground">
        {meetingTitle(note.title, running)}
      </span>
      {project && (
        <span className="shrink-0 rounded-full bg-primary/10 px-2 py-px text-[10.5px] text-primary">
          {project}
        </span>
      )}
      <span className="shrink-0 text-end text-[11px] tabular-nums text-muted-foreground">
        {at.toLocaleDateString([], { month: "short", day: "numeric" })},{" "}
        {at.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" })}
        {mins ? ` · ${mins} min` : ""}
      </span>
    </button>
  );
}

export default function HomeView({
  onOpenSettings,
  onNavigate,
}: {
  onOpenSettings: (section: SettingsTarget) => void;
  onNavigate: (view: "personal-notes" | "projects" | "integrations") => void;
}) {
  const { user } = useAuth();
  const { settings: s } = useCopilotSettings();
  const meetingKey = useSettingsStore((st) => st.meetingKey);
  const audio = useMeetingAudio();
  const { createNote } = useCreateNote();
  // The meetings are the notes (the Meetings page reads the same ones), so Home never disagrees with it.
  const space = usePrivateSpace();
  const { notes, totalCount, projectOf } = useMeetingsData(space, "all");
  const isRecording = useMeetingRecordingStore((st) => st.isRecording);
  const isStarting = useMeetingRecordingStore((st) => st.isStarting);
  const recordingTitle = useMeetingRecordingStore((st) => st.recordingNoteTitle);
  const startedAt = useMeetingRecordingStore((st) => st.recordingStartedAt);
  const elapsed = useElapsed(isRecording ? startedAt : null);

  const { t } = useTranslation();
  const [projects, setProjects] = useState<Project[]>([]);
  const [meetings, setMeetings] = useState<PastSession[]>([]);
  const [windowOpen, setWindowOpen] = useState(false);
  const [events, setEvents] = useState<CalendarEvent[]>([]);
  const [starting, setStarting] = useState(false);
  const [projectId, setProjectId] = useState<number | "">("");

  const load = useCallback(() => {
    void window.copilot?.projects.list().then(setProjects, () => {});
    void window.copilot?.sessions.list().then(setMeetings, () => {});
    void window.copilot?.isWindowOpen?.().then(setWindowOpen, () => {});
    void window.electronAPI?.gcalGetUpcomingEvents?.(24 * 60).then(
      (r) => setEvents(r?.success && Array.isArray(r.events) ? r.events.slice(0, 3) : []),
      () => setEvents([])
    );
  }, []);

  // The meeting list needs the workspace, which otherwise loads only when the Meetings page opens.
  useEffect(() => void loadWorkspace(), []);

  useEffect(() => {
    load();
    const off = window.copilot?.onWindowState?.(setWindowOpen);
    const refresh = () => document.visibilityState === "visible" && load();
    window.addEventListener("focus", refresh);
    document.addEventListener("visibilitychange", refresh);
    const t = setInterval(refresh, 30_000);
    return () => {
      off?.();
      window.removeEventListener("focus", refresh);
      document.removeEventListener("visibilitychange", refresh);
      clearInterval(t);
    };
  }, [load]);

  const stats = useMemo(() => {
    const week = Date.now() - 7 * 24 * 3600 * 1000;
    const recent = notes.filter((n) => normalizeDbDate(n.updated_at).getTime() >= week);
    const held = meetings.filter((m) => m.started_at >= week);
    const minutes = Math.ceil(
      held.reduce((sum, m) => sum + Math.max(0, (m.ended_at ?? m.started_at) - m.started_at), 0) /
        60000
    );
    return {
      meetings: recent.length,
      hours: minutes >= 60 ? `${(minutes / 60).toFixed(1)} h` : `${minutes} min`,
      cards: held.reduce((sum, m) => sum + m.cards, 0),
    };
  }, [notes, meetings]);

  const startMeeting = async () => {
    if (starting || isRecording) return;
    setStarting(true);
    try {
      // Before the meeting begins, so its first answers already know the project.
      if (projectId !== "") await window.copilot?.sessionProject?.set(projectId, false);
      // Stays on this page: the copilot window opens by itself and shows the meeting.
      await createNote();
    } finally {
      setStarting(false);
    }
  };

  if (!window.copilot) {
    return <p className="p-6 text-sm text-muted-foreground">Copilot is not available.</p>;
  }
  if (!s) return null;

  // What happens with nothing chosen here: the calendar's match (when on), else the project still ticked.
  const ticked = projects.find((p) => p.active)?.name;
  const automatic = !s.autoProject
    ? (ticked ?? t("copilotHome.project.none"))
    : ticked
      ? t("copilotHome.project.fromCalendarElse", { name: ticked })
      : t("copilotHome.project.fromCalendar");

  const keyOk = s.hasKey && !s.keyWarning;
  const needsAttention = !keyOk || !audio.ok;
  const total = totalCount;

  return (
    <div className="min-h-0 flex-1 overflow-y-auto px-8 pt-7 pb-12">
      <div className="mx-auto max-w-[920px] space-y-7">
        <header>
          <h2 className="text-xl font-semibold tracking-tight text-foreground">
            {greeting(user?.name)}
          </h2>
          <p className="mt-1 text-sm text-muted-foreground">
            Your live meeting copilot. Start a meeting and it listens, thinks and helps while you
            talk.
          </p>
        </header>

        {/* Hero */}
        <section
          className={cn(
            "relative overflow-hidden rounded-2xl border px-7 py-7",
            isRecording
              ? "border-destructive/30 bg-destructive/5 dark:bg-destructive/10"
              : "border-primary/20 bg-linear-to-br from-primary/10 via-primary/5 to-transparent dark:border-primary/25 dark:from-primary/20 dark:via-primary/8"
          )}
        >
          {isRecording ? (
            <div className="flex flex-wrap items-center gap-5">
              <span className="relative flex h-3 w-3">
                <span className="absolute inline-flex h-full w-full animate-ping rounded-full bg-destructive/60 motion-reduce:hidden" />
                <span className="relative inline-flex h-3 w-3 rounded-full bg-destructive" />
              </span>
              <div className="min-w-0 flex-1 basis-56">
                <p className="text-xs font-medium uppercase tracking-wider text-destructive">
                  Meeting in progress
                </p>
                <p className="mt-1 truncate text-lg font-semibold text-foreground">
                  {meetingTitle(recordingTitle, true)}
                </p>
              </div>
              <div className="text-3xl font-semibold tabular-nums text-foreground">{elapsed}</div>
              <div className="flex gap-2">
                <Button onClick={() => onNavigate("personal-notes")}>Open meeting</Button>
                <Button
                  variant="outline"
                  onClick={() =>
                    void (windowOpen
                      ? window.copilot?.closeWindow?.().then(() => setWindowOpen(false))
                      : window.copilot?.openWindow?.().then(() => setWindowOpen(true)))
                  }
                >
                  <Monitor size={14} className="me-1.5" />
                  {windowOpen ? "Hide copilot" : "Show copilot"}
                </Button>
              </div>
            </div>
          ) : (
            <div className="flex flex-wrap items-center gap-6">
              <div className="min-w-0 flex-1 basis-72">
                <h3 className="text-2xl font-semibold tracking-tight text-foreground">
                  Ready when you are
                </h3>
                <p className="mt-1.5 max-w-md text-sm leading-relaxed text-muted-foreground">
                  Meethu captures your mic and the call audio, writes the notes live, and puts short
                  answers on screen the moment someone asks something.
                </p>
                <div className="mt-5 flex flex-wrap items-center gap-3">
                  <Button
                    size="lg"
                    onClick={() => startMeeting()}
                    loading={starting || isStarting}
                    className="h-11 gap-2 px-6 text-sm font-semibold shadow-sm"
                  >
                    <Video size={17} />
                    {starting || isStarting ? "Starting…" : "Start meeting"}
                  </Button>
                  {projects.length > 0 && (
                    <label className="flex items-center gap-2 text-xs text-muted-foreground">
                      <Folder size={14} />
                      <select
                        value={projectId}
                        onChange={(e) => setProjectId(e.target.value ? Number(e.target.value) : "")}
                        aria-label="Project for this meeting"
                        className="h-9 rounded-lg border border-border bg-background px-2.5 text-xs text-foreground outline-none focus-visible:ring-2 focus-visible:ring-primary/40"
                      >
                        <option value="">{automatic}</option>
                        {projects.map((p) => (
                          <option key={p.id} value={p.id}>
                            {p.name}
                          </option>
                        ))}
                      </select>
                    </label>
                  )}
                  {meetingKey ? (
                    <span className="text-[11px] text-muted-foreground">
                      or press{" "}
                      <kbd className="rounded-md border border-border bg-background px-1.5 py-0.5 font-sans text-[10.5px] text-foreground">
                        {formatHotkeyLabel(meetingKey)}
                      </kbd>
                    </span>
                  ) : (
                    <button
                      type="button"
                      onClick={() => onOpenSettings("hotkeys")}
                      className="text-[11px] text-primary/80 hover:text-primary"
                    >
                      Set a start hotkey
                    </button>
                  )}
                </div>
              </div>
            </div>
          )}
        </section>

        {needsAttention && (
          <button
            type="button"
            onClick={() => onOpenSettings("copilot")}
            className="flex w-full items-center gap-3 rounded-xl border border-warning/30 bg-warning/8 px-4 py-3 text-start outline-none transition-colors hover:bg-warning/12 focus-visible:ring-2 focus-visible:ring-warning/40"
          >
            <Zap size={15} className="shrink-0 text-warning" />
            <span className="flex-1 text-xs text-foreground">
              {!keyOk
                ? "Add your OpenRouter key so the copilot can answer."
                : `Meeting audio isn't ready: ${audio.detail}.`}
            </span>
            <span className="text-xs font-medium text-primary">Fix it</span>
          </button>
        )}

        <div className="grid gap-7 lg:grid-cols-[minmax(0,1fr)_320px]">
          <div className="min-w-0 space-y-7">
            {events.length > 0 && (
              <section className="space-y-2.5">
                <h3 className="text-xs font-semibold text-foreground">Coming up</h3>
                <div className="divide-y divide-border/60 overflow-hidden rounded-xl border border-border/70 bg-card/60 dark:divide-white/8 dark:border-white/10 dark:bg-surface-2/60">
                  {events.map((e) => (
                    <div key={e.id} className="flex items-center gap-3 px-4 py-3">
                      <Calendar size={14} className="shrink-0 text-muted-foreground" />
                      <div className="min-w-0 flex-1">
                        <p className="truncate text-xs font-medium text-foreground">
                          {e.summary || "Untitled event"}
                        </p>
                        <p className="text-[11px] tabular-nums text-muted-foreground">
                          {new Date(e.start_time).toLocaleTimeString([], {
                            hour: "2-digit",
                            minute: "2-digit",
                          })}
                          {e.attendees_count > 1 ? ` · ${e.attendees_count} people` : ""}
                        </p>
                      </div>
                    </div>
                  ))}
                </div>
              </section>
            )}

            <section className="space-y-2.5">
              <div className="flex items-center justify-between">
                <h3 className="text-xs font-semibold text-foreground">Recent meetings</h3>
                {total > 0 && (
                  <button
                    type="button"
                    onClick={() => onNavigate("personal-notes")}
                    className="text-xs text-primary/80 hover:text-primary"
                  >
                    All {total}
                  </button>
                )}
              </div>
              {notes.length ? (
                <div className="divide-y divide-border/60 overflow-hidden rounded-xl border border-border/70 bg-card/60 dark:divide-white/8 dark:border-white/10 dark:bg-surface-2/60">
                  {notes.slice(0, 5).map((n) => (
                    <NoteRow
                      key={n.id}
                      note={n}
                      project={projectOf(n)}
                      onOpen={() => {
                        setActiveNoteId(n.id);
                        onNavigate("personal-notes");
                      }}
                    />
                  ))}
                </div>
              ) : (
                <div className="rounded-xl border border-dashed border-border px-6 py-9 text-center">
                  <p className="text-sm font-medium text-foreground">No meetings yet</p>
                  <p className="mx-auto mt-1 max-w-xs text-xs text-muted-foreground">
                    Your first meeting will show up here with its summary, help cards and full
                    transcript.
                  </p>
                </div>
              )}
            </section>
          </div>

          <aside className="space-y-4">
            <div className="grid grid-cols-1 gap-2.5">
              <Stat icon={Video} value={String(stats.meetings)} label="Meetings this week" />
              <Stat icon={Clock} value={stats.hours} label="Time in meetings" />
              <Stat icon={Sparkles} value={String(stats.cards)} label="Help cards delivered" />
            </div>

            <section className="overflow-hidden rounded-xl border border-border/70 bg-card/60 dark:border-white/10 dark:bg-surface-2/60">
              <div className="flex items-center gap-3 border-b border-border/60 px-4 py-3 dark:border-white/8">
                <span className="flex-1 text-xs font-semibold text-foreground">Copilot</span>
                <span
                  className={cn(
                    "flex items-center gap-1.5 text-[11px]",
                    needsAttention ? "text-warning" : "text-muted-foreground"
                  )}
                >
                  <span
                    className={cn(
                      "h-1.5 w-1.5 rounded-full",
                      needsAttention ? "bg-warning" : "bg-success"
                    )}
                    aria-hidden
                  />
                  {needsAttention ? "Needs setup" : "Ready"}
                </span>
              </div>
              <div className="divide-y divide-border/60 dark:divide-white/8">
                <StatusRow
                  icon={Key}
                  label={s.answerVia === "custom" ? "My own server" : "OpenRouter key"}
                  value={
                    s.keyWarning
                      ? "Not an OpenRouter key"
                      : s.answerVia === "custom"
                        ? s.hasKey
                          ? "Set up"
                          : "Not set up"
                        : s.hasKey
                          ? s.keyFromEnv
                            ? "From .env"
                            : "Saved"
                          : "Missing"
                  }
                  ok={keyOk}
                  onClick={() => onOpenSettings("copilot")}
                />
                <StatusRow
                  icon={Brain}
                  label="Answer model"
                  value={prettyModel(s.mainModel, DEFAULT_MAIN_MODEL)}
                  ok
                  onClick={() => onOpenSettings("copilot")}
                />
                <StatusRow
                  icon={AudioLines}
                  label="Transcription"
                  value={audio.label}
                  ok={audio.ok}
                  onClick={() => onOpenSettings("copilot")}
                />
                <StatusRow
                  icon={Folder}
                  label="Projects"
                  value={
                    projects.length
                      ? `${projects.filter((p) => p.active).length} active of ${projects.length}`
                      : "None yet"
                  }
                  ok={projects.length > 0}
                  onClick={() => onNavigate("projects")}
                />
              </div>
            </section>
          </aside>
        </div>
      </div>
    </div>
  );
}
