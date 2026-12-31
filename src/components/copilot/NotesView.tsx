import type { LedgerItem } from "./copilotState";
import { SummaryBlock } from "./ContextView";

const GROUPS: { kind: LedgerItem["kind"]; title: string }[] = [
  { kind: "ask", title: "Asked of you" },
  { kind: "conflict", title: "Conflicts" },
  { kind: "commitment", title: "Promises" },
  { kind: "decision", title: "Decided" },
];

export default function NotesView({
  items,
  summary = "",
  onHelp,
  onDismiss,
}: {
  items: LedgerItem[];
  summary?: string; // the meeting memory, shown first
  onHelp: (item: LedgerItem) => void;
  onDismiss: (id: string) => void;
}) {
  const shown = items.filter((i) => i.status !== "dismissed");
  return (
    <div className="flex flex-col gap-3 overflow-y-auto px-3 py-3">
      <SummaryBlock summary={summary} />
      {!shown.length && (
        <p className="text-[12px] text-slate-400">
          Nothing noted yet. Questions asked of you, clashing statements, promises and decisions are
          kept here quietly while the meeting runs.
        </p>
      )}
      {GROUPS.map(({ kind, title }) => {
        const rows = shown.filter((i) => i.kind === kind);
        if (!rows.length) return null;
        return (
          <section key={kind}>
            <h3 className="mb-1 text-[11px] font-semibold uppercase tracking-wide text-slate-400">
              {title}
            </h3>
            <ul className="flex flex-col gap-1.5">
              {rows.map((i) => (
                <li
                  key={i.id}
                  className={`rounded-md bg-white/[0.05] px-2.5 py-2 text-[12px] text-slate-100 ${i.status === "done" ? "opacity-50" : ""} ${i.severity === "high" && i.status === "open" ? "ring-1 ring-amber-400/50" : ""}`}
                >
                  <p>{i.text}</p>
                  <p className="mt-0.5 text-[11px] text-slate-400">“{i.quote}”</p>
                  <div className="mt-1.5 flex gap-2 text-[11px]">
                    {i.status === "open" && (
                      <button
                        type="button"
                        className="cursor-pointer text-emerald-300 hover:text-emerald-200"
                        onClick={() => onHelp(i)}
                      >
                        Help with this
                      </button>
                    )}
                    <button
                      type="button"
                      className="cursor-pointer text-slate-400 hover:text-slate-200"
                      onClick={() => onDismiss(i.id)}
                    >
                      Dismiss
                    </button>
                  </div>
                </li>
              ))}
            </ul>
          </section>
        );
      })}
    </div>
  );
}
