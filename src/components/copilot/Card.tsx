import { useEffect, useRef, useState } from "react";
import { ChevronRight, Loader2, FileText } from "../icons";
import MarkdownRenderer from "../ui/MarkdownRenderer";
import type { Card as CardData } from "./copilotState";

const host = (url: string) => {
  try {
    return new URL(url).hostname.replace(/^www\./, "");
  } catch {
    return url;
  }
};

const docBasename = (p: string) => {
  if (!p) return "";
  const parts = p.replace(/\\/g, "/").split("/");
  return parts[parts.length - 1] || p;
};

const LANE_LABEL: Record<string, string> = { docs: "Docs", meetings: "Meetings", code: "Code", okf: "OKF" };
const SUFFICIENCY_LABEL: Record<string, string> = {
  enough: "The sources covered the question",
  thin: "The sources only partly covered it (thin)",
  none: "The sources did not cover it",
};

// Which places an answer came from, as small badges.
function GroundingBadges({ grounding }: { grounding: NonNullable<CardData["grounding"]> }) {
  const used = Object.entries(grounding.lanes).filter(([, on]) => on);
  if (!used.length) return null;
  return (
    <ul className="mt-2 flex flex-wrap items-center gap-1.5" aria-label="Places this answer came from">
      {used.map(([lane]) => (
        <li
          key={lane}
          className="rounded-md bg-emerald-400/10 px-1.5 py-0.5 text-[10px] font-medium uppercase tracking-wide text-emerald-300"
        >
          {LANE_LABEL[lane] ?? lane}
        </li>
      ))}
    </ul>
  );
}

// "Evidence & trace": what was searched, how well it covered the question, and which passage each bullet used.
function EvidenceDrawer({ card }: { card: CardData }) {
  const g = card.grounding;
  if (!g) return null;
  const bullets = (card.body ?? "")
    .split("\n")
    .map((l) => l.trim())
    .filter((l) => l.startsWith("- "));
  const tagged = (card.bulletSources ?? [])
    .map((tags, i) => ({ i, tags, text: (bullets[i]?.slice(2) ?? "").replace(/\*\*/g, "") }))
    .filter((b) => b.tags.length);
  return (
    <div className="mt-1.5 space-y-1.5 rounded-md bg-black/25 p-2 text-[11px] text-slate-400">
      <div>
        <span className="text-slate-500">Searched: </span>
        {Object.entries(g.lanes)
          .filter(([, on]) => on)
          .map(([lane]) => LANE_LABEL[lane] ?? lane)
          .join(", ") || "nothing"}
        <span className="text-slate-500"> · route {g.route}</span>
      </div>
      <div>{SUFFICIENCY_LABEL[g.sufficiency] ?? g.sufficiency}</div>
      {g.crag.retried && (
        <div>
          Second search ran with other wordings
          {g.crag.adopted ? " and its result was used." : "; it found nothing better."}
        </div>
      )}
      {g.files.length > 0 && (
        <ul className="space-y-0.5">
          {g.files.map((f) => (
            <li key={f} className="truncate text-sky-300">
              {docBasename(f)}
            </li>
          ))}
        </ul>
      )}
      {tagged.length > 0 && (
        <ul className="space-y-0.5 border-t border-white/10 pt-1.5">
          {tagged.map((b) => (
            <li key={b.i}>
              <span className="text-slate-500">“{b.text.length > 60 ? `${b.text.slice(0, 60)}…` : b.text}” </span>
              {b.tags.map((t) => (
                <span key={t} className="me-1 rounded bg-white/[0.06] px-1 text-slate-300">
                  {t} · {card.passageRefs?.[t] ?? "passage"}
                </span>
              ))}
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}

interface Props {
  card: CardData;
  onAsk: (text: string) => void; // a tapped follow-up question
  onDeeper: () => void; // ask again on the high-effort model and its tools
  onFeedback: (value: "down" | null) => void; // "not helpful" (or undo)
  onDismissCard?: () => void; // skip/hide card for now
  onSkipFollowups?: () => void; // skip follow-up questions
  onSkipGaps?: () => void; // skip gap questions
}

export default function Card({
  card,
  onAsk,
  onDeeper,
  onFeedback,
  onDismissCard,
  onSkipFollowups,
  onSkipGaps,
}: Props) {
  const [openSource, setOpenSource] = useState<number | null>(null);
  const [showAllRefs, setShowAllRefs] = useState(false);
  const [showEvidence, setShowEvidence] = useState(false);
  const [copied, setCopied] = useState<{ text: string; ok: boolean } | null>(null);
  const copyTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  useEffect(
    () => () => {
      if (copyTimer.current) clearTimeout(copyTimer.current);
    },
    []
  );
  const copyGap = async (text: string) => {
    let ok = false;
    try {
      if (navigator.clipboard?.writeText) {
        await navigator.clipboard.writeText(text);
        ok = true;
      }
    } catch {
      ok = false;
    }
    setCopied({ text, ok });
    if (copyTimer.current) clearTimeout(copyTimer.current);
    copyTimer.current = setTimeout(() => setCopied(null), 1500);
  };
  const working = card.status === "queued" || card.status === "searching";

  const docRefs: {
    name: string;
    fileId?: number;
    page?: number | null;
    where?: string;
    snippet?: string;
  }[] = [];
  const seenRefKeys = new Set<string>();
  const pushRef = (ref: {
    name: string;
    fileId?: number;
    page?: number | null;
    where?: string;
    snippet?: string;
  }) => {
    if (!ref.name) return;
    const key = `${ref.fileId ?? ref.name}:${ref.page ?? ref.where ?? ""}`;
    if (seenRefKeys.has(key)) return;
    seenRefKeys.add(key);
    docRefs.push(ref);
  };
  if (Array.isArray(card.fileRefs) && card.fileRefs.length > 0) {
    for (const r of card.fileRefs) pushRef(r);
  }
  if (card.attachmentName && !docRefs.some((r) => r.name === card.attachmentName)) {
    pushRef({ name: card.attachmentName });
  }
  if (Array.isArray(card.files)) {
    for (const f of card.files) {
      const name = typeof f === "string" ? f : (f as any)?.name || (f as any)?.file || "";
      if (name && !docRefs.some((r) => r.name === name)) {
        pushRef({ name });
      }
    }
  }
  const visibleDocRefs = showAllRefs ? docRefs : docRefs.slice(0, 1);

  return (
    <article
      className={`rounded-xl border border-white/10 bg-white/[0.04] p-3 text-[13px] leading-snug text-slate-200 transition-all duration-150 hover:border-white/20 hover:bg-white/[0.07] ${
        card.feedback === "down" ? "opacity-50" : ""
      }`}
    >
      {card.label && (
        <div className="mb-0.5 text-[10px] font-medium uppercase tracking-wide text-emerald-300/80">
          {card.label}
        </div>
      )}
      <h3 className="font-semibold text-slate-50">
        {card.title || (working ? card.focus : "")}
        {card.status === "done" && card.confidence === "low" && (
          <span className="ms-2 rounded-full bg-rose-500/15 px-1.5 py-0.5 text-[10px] font-medium text-rose-300">
            Unsure
          </span>
        )}
      </h3>

      {working && (
        <p className="mt-1 flex items-center gap-1.5 text-slate-400">
          <Loader2 size={12} className="animate-spin" />
          {card.status === "queued" ? "Waiting…" : "Working on it…"}
        </p>
      )}
      {card.status === "error" && <p className="mt-1 text-rose-300">{card.error}</p>}
      {card.body && (
        <div className="copilot-md mt-1">
          <MarkdownRenderer content={card.body} />
          {card.status === "streaming" && (
            <Loader2 size={12} className="mt-1 animate-spin text-slate-500" />
          )}
        </div>
      )}
      {card.status === "streaming" && !card.body && (
        <Loader2 size={14} className="mt-2 animate-spin text-slate-500" />
      )}

      {(docRefs.length > 0 || !!card.sources?.length) && (
        <ul className="mt-2 flex flex-wrap items-center gap-1.5">
          {visibleDocRefs.map((ref, i) => (
            <li key={`${ref.name}-${ref.page ?? ref.where ?? i}`}>
              <button
                type="button"
                title={
                  ref.snippet
                    ? `${ref.name}${ref.where ? ` (${ref.where})` : ""}\n${ref.snippet}`
                    : `Open ${ref.name} in desktop app`
                }
                onClick={() =>
                  void window.copilot?.openReference?.({
                    fileId: ref.fileId,
                    name: ref.name,
                    page: ref.page ?? null,
                    where: ref.where ?? null,
                    snippet: ref.snippet ?? null,
                  })
                }
                className="inline-flex items-center gap-1 rounded-md border border-sky-400/20 bg-sky-400/10 px-1.5 py-0.5 text-[11px] font-medium text-sky-300 transition-colors hover:border-sky-400/40 hover:bg-sky-400/20"
              >
                <FileText size={11} className="shrink-0 text-sky-400" />
                <span className="max-w-[180px] truncate">
                  From: {docBasename(ref.name)}
                  {ref.page != null ? ` · p.${ref.page}` : ref.where ? ` · ${ref.where}` : ""}
                </span>
              </button>
            </li>
          ))}
          {docRefs.length > 1 && (
            <li>
              <button
                type="button"
                onClick={() => setShowAllRefs((v) => !v)}
                className="rounded-md bg-white/[0.06] px-1.5 py-0.5 text-[11px] font-medium text-sky-300 hover:bg-white/10"
              >
                {showAllRefs ? "less" : `+${docRefs.length - 1} more`}
              </button>
            </li>
          )}
          {card.sources?.slice(0, 3).map((s, i) => (
            <li key={s.url + i}>
              <button
                type="button"
                title={s.snippet || s.url}
                onClick={() => setOpenSource(openSource === i ? null : i)}
                className="rounded-md bg-white/[0.06] px-1.5 py-0.5 text-[11px] text-sky-300 hover:bg-white/10"
              >
                {host(s.url)}
              </button>
            </li>
          ))}
        </ul>
      )}
      {openSource != null && card.sources?.[openSource] && (
        <div className="mt-1.5 rounded-md bg-black/25 p-2 text-[11px] text-slate-400">
          <a
            href={card.sources[openSource].url}
            target="_blank"
            rel="noopener noreferrer"
            className="text-sky-300 underline"
          >
            {card.sources[openSource].title || card.sources[openSource].url}
          </a>
        </div>
      )}

      {card.status === "done" && card.grounding && (
        <>
          <GroundingBadges grounding={card.grounding} />
          <button
            type="button"
            onClick={() => setShowEvidence((v) => !v)}
            aria-expanded={showEvidence}
            className="mt-1 flex items-center gap-0.5 text-[11px] text-slate-500 hover:text-emerald-300"
          >
            <span>{showEvidence ? "Hide evidence & trace" : "Evidence & trace"}</span>
            <ChevronRight size={11} className={showEvidence ? "rotate-90" : ""} />
          </button>
          {showEvidence && <EvidenceDrawer card={card} />}
        </>
      )}

      {card.status === "done" && card.need && !card.deep && !card.deepened && (
        <div className="mt-2 flex items-center justify-between gap-2 rounded-md border border-amber-400/20 bg-amber-400/10 px-2 py-1 text-[11px] text-amber-200">
          <span>Needs a closer look: {card.need.reason}</span>
          <button type="button" onClick={onDeeper} className="shrink-0 font-medium text-amber-100 underline">
            Look closer
          </button>
        </div>
      )}

      {card.status === "done" && !card.skippedFollowups && !!card.followups?.length && (
        <div className="mt-2 flex flex-col gap-1">
          <div className="flex items-center justify-between text-[11px] text-slate-500">
            <span>Suggested follow-ups</span>
            {onSkipFollowups && (
              <button type="button" onClick={onSkipFollowups} className="hover:text-slate-300">
                Skip for now
              </button>
            )}
          </div>
          {card.followups.map((q) => (
            <button
              key={q}
              type="button"
              onClick={() => onAsk(q)}
              className="rounded-lg border border-white/10 px-2 py-1 text-start text-[12px] text-slate-300 hover:border-emerald-400/50 hover:text-emerald-200"
            >
              {q}
            </button>
          ))}
        </div>
      )}
      {card.status === "done" && !card.skippedGaps && !!card.gaps?.length && (
        <div className="mt-2 flex flex-col gap-1">
          <div className="flex items-center justify-between text-[11px] text-slate-500">
            <span>Ask them</span>
            {onSkipGaps && (
              <button type="button" onClick={onSkipGaps} className="hover:text-slate-300">
                Skip for now
              </button>
            )}
          </div>
          {card.gaps.map((q) => (
            <button
              key={q}
              type="button"
              title="Tap to copy"
              onClick={() => void copyGap(q)}
              className="rounded-lg border border-white/10 px-2 py-1 text-start text-[12px] text-slate-300 hover:border-emerald-400/50 hover:text-emerald-200"
            >
              {q}
              {copied?.text === q && (
                <span className="ms-2 text-[11px] text-slate-500">
                  {copied.ok ? "Copied" : "Copy failed"}
                </span>
              )}
            </button>
          ))}
        </div>
      )}
      {card.status === "done" && !card.deep && !card.deepened && !card.label && (
        <div className="mt-2 flex items-center gap-3 text-[11px]">
          <button
            type="button"
            onClick={onDeeper}
            className="flex items-center gap-0.5 text-slate-500 hover:text-emerald-300"
          >
            <span>Rerun with high effort</span>
            <ChevronRight size={11} />
          </button>
          {/* {onDismissCard && (
            <button
              type="button"
              onClick={onDismissCard}
              title="Hide this card for now"
              className="text-slate-500 hover:text-slate-300"
            >
              Skip for now
            </button>
          )}
          <button
            type="button"
            onClick={() => onFeedback(card.feedback === "down" ? null : "down")}
            title="This card was not needed or not relevant: the copilot will make fewer like it"
            className={
              card.feedback === "down" ? "text-rose-300" : "text-slate-500 hover:text-rose-300"
            }
          >
            {card.feedback === "down" ? "Marked not helpful · undo" : "Not helpful"}
          </button> */}
        </div>
      )}
    </article>
  );
}
