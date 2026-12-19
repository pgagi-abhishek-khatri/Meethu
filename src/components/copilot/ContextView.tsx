import { useEffect, useState } from "react";
import { ChevronRight, FolderOpen, Plus, Trash2, X } from "../icons";
import { ConfirmDialog } from "../ui/dialog";
import type { Project, CopilotSettings } from "./copilotApi";
import MeetingIntelligence from "./MeetingIntelligence";
import MeetingTypePicker from "./MeetingTypePicker";

interface Props {
  summary: string;
  settings: CopilotSettings | null;
  onSettings: (patch: Partial<CopilotSettings>) => void;
  detectedMode?: string; // the type Auto is following right now
  phase: string; // refreshes the past meetings when a meeting ends
  onPickPast?: (id: string) => void; // unused now that the context tab has no past-meetings list
}

export function SummaryBlock({ summary }: { summary: string }) {
  return (
    <section>
      <h3 className="mb-2 text-[10.5px] font-semibold uppercase tracking-wider text-slate-500">
        Meeting summary
      </h3>
      {summary ? (
        <p className="whitespace-pre-wrap text-[12.5px] leading-relaxed text-slate-300">
          {summary}
        </p>
      ) : (
        <div className="space-y-2">
          <div className="space-y-1.5" aria-hidden="true">
            <div className="h-2 w-full rounded bg-white/[0.05]" />
            <div className="h-2 w-5/6 rounded bg-white/[0.05]" />
            <div className="h-2 w-2/3 rounded bg-white/[0.05]" />
          </div>
          <p className="text-[12px] leading-relaxed text-slate-500">
            Appears a few minutes in and keeps updating.
          </p>
        </div>
      )}
    </section>
  );
}

export default function ContextView({ summary, settings, onSettings, phase, detectedMode }: Props) {
  const [projects, setProjects] = useState<Project[]>([]);
  const [name, setName] = useState("");
  const [plan, setPlan] = useState(settings?.plan ?? "");
  const [confirmTarget, setConfirmTarget] = useState<
    { type: "project"; project: Project } | { type: "file"; file: Project["files"][number] } | null
  >(null);
  useEffect(() => setPlan(settings?.plan ?? ""), [settings?.plan]);

  const refresh = () => window.copilot?.projects.list().then(setProjects);
  useEffect(() => void refresh(), []);
  const act = async (fn: () => Promise<unknown> | undefined) => {
    await fn();
    await refresh();
  };

  return (
    <div className="flex-1 space-y-6 overflow-y-auto px-4 py-4 text-[13px]">
      <section>
        <h3 className="mb-2 text-[10.5px] font-semibold uppercase tracking-wider text-slate-500">
          Meeting type
        </h3>
        <MeetingTypePicker
          value={settings?.meetingMode ?? "general"}
          onChange={(meetingMode) => onSettings({ meetingMode })}
          detected={detectedMode}
        />
      </section>

      <section>
        <h3 className="mb-2 text-[10.5px] font-semibold uppercase tracking-wider text-slate-500">
          Notes for this meeting
        </h3>
        <textarea
          value={plan}
          rows={4}
          placeholder="Agenda, to-dos, goals. The copilot reads this, and reminds you of it when the meeting starts."
          onChange={(e) => setPlan(e.target.value)}
          onBlur={() => plan !== settings?.plan && onSettings({ plan })}
          className="input-inline w-full resize-y rounded-lg border border-white/[0.08] bg-black/20 px-3 py-2 leading-relaxed text-slate-200 outline-none transition-colors placeholder:text-slate-500 focus:border-emerald-400/40 focus:ring-2 focus:ring-emerald-400/10"
        />
      </section>

      <section>
        <h3 className="mb-2 text-[10.5px] font-semibold uppercase tracking-wider text-slate-500">
          Projects for this meeting
        </h3>
        <p className="-mt-1 mb-2.5 text-[12px] leading-relaxed text-slate-500">
          The copilot uses the chosen project's files and code. Pick it before or during the
          meeting.
        </p>
        <ul className="space-y-1.5">
          <li className="flex items-center gap-2 px-2 text-slate-400">
            <input
              type="radio"
              name="copilot-meeting-project"
              checked={!projects.some((p) => p.active)}
              onChange={() => void act(() => window.copilot?.sessionProject.set(null, false))}
              className="accent-emerald-400"
            />
            None
          </li>
          {projects.map((p) => (
            <li
              key={p.id}
              className="rounded-xl border border-white/[0.07] bg-white/[0.03] px-3 py-2"
            >
              <div className="flex items-center gap-2">
                <input
                  type="radio"
                  name="copilot-meeting-project"
                  checked={p.active}
                  onChange={() => void act(() => window.copilot?.sessionProject.set(p.id, false))}
                  className="accent-emerald-400"
                />
                <span className="flex-1 font-medium text-slate-100">{p.name}</span>
                <button
                  type="button"
                  title="Add files"
                  onClick={() => void act(() => window.copilot?.projects.addFiles(p.id))}
                  className="rounded p-1 text-slate-400 hover:bg-white/10 hover:text-slate-100"
                >
                  <FolderOpen size={14} />
                </button>
                <button
                  type="button"
                  title="Delete project"
                  onClick={() => setConfirmTarget({ type: "project", project: p })}
                  className="rounded p-1 text-slate-500 hover:bg-white/10 hover:text-rose-300"
                >
                  <Trash2 size={14} />
                </button>
              </div>
              {p.files.length > 0 && (
                <details className="group mt-1 ps-6 text-[12px] text-slate-400">
                  <summary className="flex w-fit cursor-pointer list-none items-center gap-1 text-slate-500 hover:text-slate-300 [&::-webkit-details-marker]:hidden">
                    <ChevronRight size={11} className="transition-transform group-open:rotate-90" />
                    {p.files.length} {p.files.length === 1 ? "file" : "files"}
                  </summary>
                  <ul className="mt-1 space-y-0.5">
                    {p.files.map((f) => (
                      <li key={f.id} className="flex items-center gap-1" title={f.path}>
                        <span className="flex-1 truncate">– {f.name}</span>
                        <button
                          type="button"
                          title="Remove file"
                          onClick={() => setConfirmTarget({ type: "file", file: f })}
                          className="text-slate-600 hover:text-rose-300"
                        >
                          <X size={12} />
                        </button>
                      </li>
                    ))}
                  </ul>
                </details>
              )}
            </li>
          ))}
        </ul>
        <form
          className="mt-2 flex gap-1.5"
          onSubmit={(e) => {
            e.preventDefault();
            if (!name.trim()) return;
            void act(() => window.copilot?.projects.create(name.trim()));
            setName("");
          }}
        >
          <input
            value={name}
            onChange={(e) => setName(e.target.value)}
            placeholder="New project"
            className="input-inline h-8 flex-1 rounded-lg border border-white/[0.08] bg-black/20 px-3 text-slate-200 outline-none transition-colors placeholder:text-slate-500 focus:border-emerald-400/40 focus:ring-2 focus:ring-emerald-400/10"
          />
          <button
            type="submit"
            title="Create project"
            className="flex h-8 w-8 items-center justify-center rounded-lg bg-white/[0.06] text-slate-200 ring-1 ring-inset ring-white/[0.08] transition-colors hover:bg-white/[0.12]"
          >
            <Plus size={14} />
          </button>
        </form>
      </section>

      {summary && <SummaryBlock summary={summary} />}

      {/* Keyed by phase so a meeting that just ended shows up as soon as its notes are written. */}
      <MeetingIntelligence key={phase} tone="window" />

      <ConfirmDialog
        open={confirmTarget !== null}
        onOpenChange={(open) => {
          if (!open) setConfirmTarget(null);
        }}
        title={
          confirmTarget?.type === "project"
            ? `Delete "${confirmTarget.project.name}"?`
            : confirmTarget?.type === "file"
              ? `Remove "${confirmTarget.file.name}"?`
              : ""
        }
        description={
          confirmTarget?.type === "project"
            ? "Its files, context and rules are removed from the copilot. Your files on disk are not touched."
            : "This removes the file from the project. Your file on disk is not touched."
        }
        confirmText={confirmTarget?.type === "project" ? "Delete" : "Remove"}
        variant="destructive"
        onConfirm={() => {
          if (!confirmTarget) return;
          if (confirmTarget.type === "project") {
            void act(() => window.copilot?.projects.remove(confirmTarget.project.id));
          } else {
            void act(() => window.copilot?.projects.removeFile(confirmTarget.file.id));
          }
          setConfirmTarget(null);
        }}
      />
    </div>
  );
}
