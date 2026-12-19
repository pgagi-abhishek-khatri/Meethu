import { useEffect, useRef, useState } from "react";
import { Check, ChevronRight, Copy, FileText, Loader2, Sparkles, Undo2, X } from "../icons";
import MarkdownRenderer from "../ui/MarkdownRenderer";
import MeethuMark from "../ui/MeethuMark";
import type { Card as CardData } from "./copilotState";

// Down-vote glyph (the shared icon set has none); X stays reserved for "hide this card".
const ThumbsDown = ({ size = 12 }: { size?: number }) => (
  <svg
    width={size}
    height={size}
    viewBox="0 0 24 24"
    fill="none"
    stroke="currentColor"
    strokeWidth="2"
    strokeLinecap="round"
    strokeLinejoin="round"
    aria-hidden="true"
  >
    <path d="M17 14V2" />
    <path d="M9 18.12 10 14H4.17a2 2 0 0 1-1.92-2.56l2.33-8A2 2 0 0 1 6.5 2H20a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2h-2.76a2 2 0 0 0-1.79 1.11L12 22a3.13 3.13 0 0 1-3-3.88Z" />
  </svg>
);

// A body line as plain words: no list, quote or table marks, no bold.
const plainLine = (l: string) =>
  l
    .replace(/^(?:[-*•]|\d+[.)]|>)\s+/, "")
    .replace(/^\||\|$/g, "")
    .replace(/\s*\|\s*/g, " · ")
    .replace(/\*\*/g, "")
    .trim();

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
  // One entry per line of the body, whatever its shape (bullet, step, line to say, table row, sentence), as the
  // parser counted them: every non-empty line but a table's |---| separator.
  const points = (card.body ?? "")
    .split("\n")
    .map((l) => l.trim())
    .filter((l) => l && !(l.includes("|") && /^\|?[\s:|-]*-[\s:|-]*\|?$/.test(l)));
  const tagged = (card.bulletSources ?? [])
    .map((tags, i) => ({ i, tags, text: plainLine(points[i] ?? "") }))
    .filter((b) => b.tags.length);
  const codeRead = g?.code?.read ?? [];
  const codeFiles = new Set(codeRead.map((c) => c.file));
  const docs = docRefs.filter((r) => !codeFiles.has(r.name));
  const heading = "mb-0.5 text-[10px] font-semibold uppercase tracking-wider text-slate-500";
  return (
    <div className="mt-2 space-y-2.5 rounded-lg border border-white/[0.05] bg-black/25 p-2.5 text-[11.5px] leading-relaxed text-slate-400">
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
  const inFlight =
    card.status === "queued" || card.status === "searching" || card.status === "streaming";
  // A redone card keeps showing its old text under a moving light until the new answer is complete.
  const refreshing = inFlight && !!card.prev?.body;
  const shownTitle = refreshing ? card.prev?.title : card.title;
  const shownBody = refreshing ? card.prev?.body : card.body;
  const working = !refreshing && (card.status === "queued" || card.status === "searching");
  // The recap comes after the meeting: there is nobody left to ask, so no gap questions or "look closer".
  const isRecap = card.label === "Meeting recap";
  // The recap opens with one line worth repeating: `**Worth repeating:** “words” — Speaker`. Shown as a quiet quote.
  const worth = isRecap ? parseWorthRepeating(shownBody) : null;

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
      <article className="flex items-center gap-2 rounded-lg border border-dashed border-white/[0.08] px-3 py-1.5 text-[12px] text-slate-500">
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
            className="shrink-0 rounded px-1.5 py-0.5 font-medium text-slate-400 transition-colors hover:bg-white/[0.06] hover:text-emerald-300"
          >
            Answer anyway
          </button>
        )}
      </article>
    );
  }

  // Lines to say or to ask ('> ' lines) get a tag, so what kind of help this is shows at a glance.
  const quoted = (shownBody ?? "").split("\n").filter((l) => l.trim().startsWith(">"));
  const shape = !quoted.length ? null : quoted.every((l) => /\?\s*$/.test(l)) ? "ask" : "say";
  const done = card.status === "done";
  const plain = (card.body ?? "").replace(/\*\*/g, "").replace(/^>\s?/gm, ""); // lines to say are copied as the words alone
  const notHelpful = card.feedback === "down";
  const hasEvidence = !!card.grounding || docRefs.length > 0 || !!card.sources?.length;
  return (
    <article
      className={`group/card relative rounded-xl border border-white/[0.07] bg-white/[0.035] px-3.5 py-3 text-[13px] leading-relaxed text-slate-300 transition-colors duration-150 hover:border-white/[0.12] hover:bg-white/[0.05] ${
        notHelpful ? "opacity-50" : ""
      } ${card.deep ? "ring-1 ring-inset ring-violet-400/20" : ""} ${refreshing ? "copilot-orbit" : ""}`}
      aria-busy={refreshing || undefined}
    >
      {(card.label || card.deep) && (
        <div className="mb-1 flex items-center gap-1.5 text-[10px] font-semibold uppercase tracking-wider">
          {card.label && <span className="text-emerald-300/80">{card.label}</span>}
          {card.deep && (
            <span className="inline-flex items-center gap-1 text-violet-300/90">
              <Sparkles size={10} /> High effort
            </span>
          )}
        </div>
      )}
      <h3 className="pe-6 text-[14px] font-semibold leading-snug tracking-[-0.005em] text-slate-50">
        {shownTitle || (working ? card.focus : "")}
        {card.updated && (
          <span
            title="Redone: the speaker finished or corrected the question after a pause"
            className="ms-2 inline-block rounded-full bg-white/[0.08] px-1.5 py-px align-middle text-[10px] font-medium text-slate-300"
          >
            Updated
          </span>
        )}
        {done && card.confidence === "low" && (
          <span className="ms-2 inline-block rounded-full bg-amber-500/15 px-1.5 py-px align-middle text-[10px] font-medium text-amber-300">
            Unsure
          </span>
        )}
      </h3>
      {onDismissCard && done && (
        <button
          type="button"
          title="Hide this card"
          aria-label="Hide this card"
          onClick={onDismissCard}
          className="absolute end-2 top-2 flex h-6 w-6 items-center justify-center rounded-md text-slate-500 opacity-0 transition-opacity hover:bg-white/[0.08] hover:text-slate-200 focus-visible:opacity-100 group-hover/card:opacity-100"
        >
          <X size={12} />
        </button>
      )}

      {working && (
        <p className="mt-1.5 flex items-center gap-1.5 text-[12.5px] text-slate-400">
          <Loader2 size={12} className="animate-spin" />
          {card.status === "queued" ? "Waiting…" : "Working on it…"}
        </p>
      )}
      {card.status === "error" && (
        <p className="mt-1.5 text-[12.5px] text-rose-300">{card.error}</p>
      )}
      {shownBody && shape && (
        <div
          className={`mt-1.5 text-[10px] font-semibold uppercase tracking-wider ${shape === "ask" ? "text-sky-300/80" : "text-emerald-300/80"}`}
        >
          {shape === "ask" ? "Ask this" : "Say this"}
        </div>
      )}
      {worth && (
        <figure className="mm-quote-in mt-2 flex gap-2 rounded-lg border-s-2 border-emerald-400/40 bg-white/[0.03] px-2.5 py-2">
          <MeethuMark size={14} enter className="mt-0.5 shrink-0 text-emerald-300/80" />
          <div className="min-w-0">
            <blockquote className="text-[12.5px] italic leading-snug text-slate-200">
              {worth.quote}
            </blockquote>
            {worth.who && (
              <figcaption className="mt-0.5 text-[10.5px] text-slate-500">{worth.who}</figcaption>
            )}
          </div>
        </figure>
      )}
      {shownBody && (
        <div
          className={`copilot-md ${shape ? "mt-1" : "mt-1.5"} ${shape === "ask" ? "copilot-ask" : ""}`}
        >
          <MarkdownRenderer content={worth ? worth.rest : shownBody} />
          {card.status === "streaming" && !refreshing && (
            <span className="ms-0.5 inline-block h-3.5 w-[2px] animate-pulse rounded-full bg-emerald-300/80 align-middle" />
          )}
        </div>
      )}
      {card.status === "streaming" && !shownBody && (
        <div className="mt-2 space-y-1.5" aria-label="Writing">
          <div className="h-2.5 w-11/12 animate-pulse rounded bg-white/[0.06]" />
          <div className="h-2.5 w-3/4 animate-pulse rounded bg-white/[0.06]" />
        </div>
      )}

      {done && (hasEvidence || !!card.body) && (
        <div className="-mb-1 mt-2 flex items-center gap-0.5 text-[11.5px] text-slate-500">
          {hasEvidence && (
            <button
              type="button"
              onClick={() => setShowEvidence((v) => !v)}
              aria-expanded={showEvidence}
              className="-ms-0.5 flex h-7 items-center gap-0.5 whitespace-nowrap rounded-md px-0.5 font-medium transition-colors hover:text-slate-200"
            >
              <span>Evidence & trace</span>
              <ChevronRight
                size={11}
                className={`transition-transform ${showEvidence ? "rotate-90" : ""}`}
              />
            </button>
          )}
          {!!card.body && (
            <div className="ms-auto flex items-center gap-0.5 opacity-0 transition-opacity focus-within:opacity-100 group-hover/card:opacity-100">
              <CardAction
                label={copied ? (copied.ok ? "Copied" : "Copy failed") : "Copy answer"}
                onClick={() => void copyGap(plain)}
              >
                {copied?.ok ? <Check size={12} /> : <Copy size={12} />}
              </CardAction>
              {!isRecap && !card.deep && !card.deepened && (
                <CardAction
                  label="Rerun with high effort"
                  title="asks again on the high-effort model, with web search"
                  onClick={onDeeper}
                >
                  <Sparkles size={12} />
                </CardAction>
              )}
              <CardAction
                label={notHelpful ? "Undo" : "Not helpful"}
                title={notHelpful ? "marked not helpful" : "teaches the copilot what to skip"}
                onClick={() => onFeedback(notHelpful ? null : "down")}
              >
                {notHelpful ? <Undo2 size={12} /> : <ThumbsDown size={12} />}
              </CardAction>
            </div>
          )}
        </div>
      )}
      {showEvidence && hasEvidence && <EvidenceDrawer card={card} docRefs={docRefs} />}

      {card.status === "done" && !isRecap && card.need && !card.deep && !card.deepened && (
        <div className="mt-2.5 flex items-center justify-between gap-2 rounded-lg border border-amber-400/20 bg-amber-400/[0.08] px-2.5 py-1.5 text-[11.5px] text-amber-200">
          <span>Needs a closer look: {card.need.reason}</span>
          <button
            type="button"
            onClick={onDeeper}
            className="shrink-0 rounded-md bg-amber-400/15 px-2 py-0.5 font-medium text-amber-100 transition-colors hover:bg-amber-400/25"
          >
            Look closer
          </button>
        </div>
      )}
    </article>
  );
}

function CardAction({
  label,
  title,
  onClick,
  children,
}: {
  label: string;
  title?: string;
  onClick: () => void;
  children: React.ReactNode;
}) {
  return (
    <button
      type="button"
      title={title ? `${label}: ${title}` : label}
      onClick={onClick}
      aria-label={label}
      className="flex h-7 w-7 items-center justify-center rounded-md transition-colors hover:bg-white/[0.08] hover:text-slate-200 focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-emerald-400/60"
    >
      {children}
    </button>
  );
}

// Splits the recap's opening quote line off its body; null when the model left it out.
function parseWorthRepeating(body?: string | null) {
  const m = body?.match(/^\s*\*\*Worth repeating:?\*\*:?\s*(.+?)(?:\n+|$)/);
  if (!m) return null;
  const line = m[1].trim();
  const q = line.match(/^["“'‘]?(.+?)["”'’]?(?:\s+[—–-]+\s+(.+))?$/);
  const quote = (q?.[1] ?? line).trim();
  if (!quote) return null;
  return { quote, who: q?.[2]?.trim() ?? "", rest: body!.slice(m[0].length) };
}
