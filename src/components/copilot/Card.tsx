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

const LANE_LABEL: Record<string, string> = {
  docs: "Docs",
  meetings: "Meetings",
  code: "Code",
  okf: "OKF",
};
const SUFFICIENCY_LABEL: Record<string, string> = {
  enough: "The sources covered the question",
  thin: "The sources only partly covered it (thin)",
  none: "The sources did not cover it",
};

interface DocRef {
  name: string;
  fileId?: number;
  page?: number | null;
  where?: string;
  snippet?: string;
}

// "Evidence & trace": where it searched, what it read (documents, code, web) and which passage each bullet used.
// The only place sources are shown: plain grey rows, a document opens on click.
function EvidenceDrawer({ card, docRefs }: { card: CardData; docRefs: DocRef[] }) {
  const g = card.grounding;
  const bullets = (card.body ?? "")
    .split("\n")
    .map((l) => l.trim())
    .filter((l) => l.startsWith("- "));
  const tagged = (card.bulletSources ?? [])
    .map((tags, i) => ({ i, tags, text: (bullets[i]?.slice(2) ?? "").replace(/\*\*/g, "") }))
    .filter((b) => b.tags.length);
  const codeRead = g?.code?.read ?? [];
  const codeFiles = new Set(codeRead.map((c) => c.file));
  const docs = docRefs.filter((r) => !codeFiles.has(r.name));
  const heading = "text-[10px] uppercase tracking-wide text-slate-500";
  return (
    <div className="mt-1.5 space-y-2 rounded-md bg-black/25 p-2 text-[11px] text-slate-400">
      {g && (
        <div>
          {g.question && (
            <div className="mb-1 text-slate-300">
              <span className="text-slate-500">Question: </span>
              {g.question}
            </div>
          )}
          <span className="text-slate-500">Searched: </span>
          {Object.entries(g.lanes)
            .filter(([, on]) => on)
            .map(([lane]) => LANE_LABEL[lane] ?? lane)
            .join(", ") || "nothing"}
          <span className="text-slate-500"> · route {g.route}</span>
          <div>{SUFFICIENCY_LABEL[g.sufficiency] ?? g.sufficiency}</div>
          {g.crag.retried && (
            <div>
              Second search ran with other wordings
              {g.crag.adopted ? " and its result was used." : "; it found nothing better."}
            </div>
          )}
        </div>
      )}
      {docs.length > 0 && (
        <div>
          <div className={heading}>Documents</div>
          <ul className="space-y-0.5">
            {docs.map((ref, i) => (
              <li key={`${ref.name}-${ref.page ?? ref.where ?? i}`}>
                <button
                  type="button"
                  title={ref.snippet || `Open ${ref.name}`}
                  onClick={() =>
                    void window.copilot?.openReference?.({
                      fileId: ref.fileId,
                      name: ref.name,
                      page: ref.page ?? null,
                      where: ref.where ?? null,
                      snippet: ref.snippet ?? null,
                    })
                  }
                  className="flex max-w-full items-center gap-1 truncate text-start text-slate-300 hover:underline"
                >
                  <FileText size={11} className="shrink-0 text-slate-500" />
                  <span className="truncate">
                    {docBasename(ref.name)}
                    {ref.page != null ? ` · p.${ref.page}` : ref.where ? ` · ${ref.where}` : ""}
                  </span>
                </button>
              </li>
            ))}
          </ul>
        </div>
      )}
      {(codeRead.length > 0 || g?.code?.commits) && (
        <div>
          <div className={heading}>Code read</div>
          <ul className="space-y-0.5">
            {g?.code?.commits && <li className="text-slate-300">Recent commits (git log)</li>}
            {codeRead.map((c) => (
              <li
                key={`${c.repo}:${c.file}:${c.lines}`}
                className="truncate font-mono text-slate-300"
              >
                {c.file} <span className="text-slate-500">{c.lines}</span>
              </li>
            ))}
          </ul>
        </div>
      )}
      {!!card.sources?.length && (
        <div>
          <div className={heading}>Web</div>
          <ul className="space-y-0.5">
            {card.sources.slice(0, 5).map((src, i) => (
              <li key={src.url + i} className="truncate">
                <a
                  href={src.url}
                  target="_blank"
                  rel="noopener noreferrer"
                  title={src.snippet || src.url}
                  className="text-slate-300 hover:underline"
                >
                  {src.title || host(src.url)}
                </a>
              </li>
            ))}
          </ul>
        </div>
      )}
      {tagged.length > 0 && (
        <ul className="space-y-0.5 border-t border-white/10 pt-1.5">
          {tagged.map((b) => (
            <li key={b.i}>
              <span className="text-slate-500">
                “{b.text.length > 60 ? `${b.text.slice(0, 60)}…` : b.text}”{" "}
              </span>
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
}

export default function Card({ card, onAsk, onDeeper, onFeedback, onDismissCard }: Props) {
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
  // The recap comes after the meeting: there is nobody left to ask, so no gap questions or "look closer".
  const isRecap = card.label === "Meeting recap";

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

  if (card.status === "skipped") {
    return (
      <article className="flex items-center gap-2 rounded-xl border border-white/10 bg-white/[0.02] px-3 py-1.5 text-[12px] text-slate-500">
        <span className="min-w-0 flex-1 truncate" title={card.focus}>
          Skipped
          {card.title || card.focus
            ? ` “${(card.title || card.focus || "").slice(0, 60)}”`
            : ""}: {card.skipReason}
        </span>
        {card.focus && (
          <button
            type="button"
            onClick={() => onAsk(card.focus as string)}
            className="shrink-0 text-slate-400 hover:text-emerald-300"
          >
            Answer anyway
          </button>
        )}
      </article>
    );
  }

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
        {card.updated && (
          <span
            title="Redone: the speaker finished or corrected the question after a pause"
            className="ms-2 rounded-full bg-white/[0.08] px-1.5 py-0.5 text-[10px] font-medium text-slate-300"
          >
            Updated
          </span>
        )}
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

      {card.status === "done" &&
        (!!card.grounding || docRefs.length > 0 || !!card.sources?.length) && (
          <>
            <button
              type="button"
              onClick={() => setShowEvidence((v) => !v)}
              aria-expanded={showEvidence}
              className="mt-1.5 flex items-center gap-0.5 text-[11px] text-slate-500 hover:text-emerald-300"
            >
              <span>Evidence & trace</span>
              <ChevronRight size={11} className={showEvidence ? "rotate-90" : ""} />
            </button>
            {showEvidence && <EvidenceDrawer card={card} docRefs={docRefs} />}
          </>
        )}

      {card.status === "done" && !isRecap && card.need && !card.deep && !card.deepened && (
        <div className="mt-2 flex items-center justify-between gap-2 rounded-md border border-amber-400/20 bg-amber-400/10 px-2 py-1 text-[11px] text-amber-200">
          <span>Needs a closer look: {card.need.reason}</span>
          <button
            type="button"
            onClick={onDeeper}
            className="shrink-0 font-medium text-amber-100 underline"
          >
            Look closer
          </button>
        </div>
      )}
    </article>
  );
}
