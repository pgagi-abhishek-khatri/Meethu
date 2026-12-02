import { useEffect, useState } from "react";
import type { MeetingLedger, MeetingLedgerItem } from "./copilotApi";

type Tone = "panel" | "window"; // the control panel's theme, or the copilot window's dark one

const SECTIONS: {
  key: "requirements" | "decisions" | "commitments" | "openIssues";
  label: string;
}[] = [
  { key: "requirements", label: "Requirements" },
  { key: "decisions", label: "Decisions" },
  { key: "commitments", label: "Commitments" },
  { key: "openIssues", label: "Open issues" },
];

const STYLE: Record<Tone, { muted: string; card: string; heading: string; body: string }> = {
  panel: {
    muted: "text-muted-foreground",
    card: "rounded-lg border border-border/70 bg-card/50 dark:border-border-subtle dark:bg-surface-2/50",
    heading: "text-foreground",
    body: "text-foreground/90",
  },
  window: {
    muted: "text-slate-500",
    card: "rounded-lg border border-white/10 bg-white/[0.04]",
    heading: "text-slate-100",
    body: "text-slate-300",
  },
};

const day = (ms: number) => (Number.isFinite(ms) ? new Date(ms).toLocaleDateString() : "");

function Items({ items, tone }: { items: MeetingLedgerItem[]; tone: Tone }) {
  return (
    <ul className={`mt-0.5 list-disc space-y-0.5 ps-4 ${STYLE[tone].body}`}>
      {items.map((it, i) => (
        <li key={`${i}-${it.text}`}>{it.text}</li>
      ))}
    </ul>
  );
}

function Ledger({
  ledger,
  tone,
  defaultOpen,
}: {
  ledger: MeetingLedger;
  tone: Tone;
  defaultOpen: boolean;
}) {
  const st = STYLE[tone];
  return (
    <details open={defaultOpen} className={`${st.card} px-3 py-2`}>
      <summary className="cursor-pointer list-none">
        <span className={`font-medium ${st.heading}`}>{ledger.title}</span>
        <span className={`ms-2 text-[11px] ${st.muted}`}>{day(ledger.startedAt)}</span>
        {!ledger.sameProject && (
          <span className={`ms-2 text-[11px] ${st.muted}`}>from another project</span>
        )}
      </summary>
      {ledger.summary && <p className={`mt-1 ${st.body}`}>{ledger.summary}</p>}
      {SECTIONS.map(({ key, label }) =>
        ledger[key]?.length ? (
          <div key={key} className="mt-1.5">
            <div className={`text-[10px] font-semibold uppercase tracking-wide ${st.muted}`}>
              {label}
            </div>
            <Items items={ledger[key]} tone={tone} />
          </div>
        ) : null
      )}
    </details>
  );
}

// What the last 10 meetings left behind: what the client needs, what was decided, who owes what, what is still open.
export default function MeetingIntelligence({ tone = "panel" }: { tone?: Tone }) {
  const [ledgers, setLedgers] = useState<MeetingLedger[] | null>(null);
  const [failed, setFailed] = useState(false);
  const st = STYLE[tone];

  useEffect(() => {
    let alive = true;
    const load = window.copilot?.getIntelligence;
    if (!load) {
      setLedgers([]);
      return;
    }
    Promise.resolve()
      .then(() => load())
      .then((r) => alive && setLedgers(r?.ledgers ?? []))
      .catch(() => alive && setFailed(true));
    return () => {
      alive = false;
    };
  }, []);

  return (
    <section className="space-y-2 text-[13px]">
      <h3 className={`text-[10.5px] font-semibold uppercase tracking-wider ${st.muted}`}>
        What your last meetings left behind
      </h3>
      {failed && <p className={st.muted}>Could not load past meeting notes.</p>}
      {!failed && ledgers === null && <p className={st.muted}>Loading…</p>}
      {!failed && ledgers?.length === 0 && (
        <p className={st.muted}>
          No past meetings yet. Decisions, commitments and open issues appear here after a meeting
          ends.
        </p>
      )}
      {ledgers?.map((l, i) => (
        <Ledger key={l.sessionId} ledger={l} tone={tone} defaultOpen={i === 0} />
      ))}
    </section>
  );
}
