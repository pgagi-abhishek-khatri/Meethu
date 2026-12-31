import { Fragment, useEffect, useMemo, useRef, useState } from "react";
import { ArrowRight, X } from "../icons";
import type { Segment, Suggestion } from "./copilotState";
import { speakerName } from "./LiveHeader";

const colorOf = (label: string) =>
  label === "USER"
    ? "text-emerald-300"
    : label.startsWith("NEARBY")
      ? "text-amber-300"
      : "text-sky-300";
const clock = (at?: number) =>
  at ? new Date(at).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" }) : "";

const CONTEXT_LINES = 4;
const NONE = {};
const NO_SUGGESTIONS: Suggestion[] = [];

type Role = "client" | "team";

const SIDES: { role: Role; label: string; on: string }[] = [
  { role: "team", label: "Team", on: "bg-emerald-400/20 text-emerald-200 ring-emerald-400/40" },
  { role: "client", label: "Client", on: "bg-sky-400/20 text-sky-200 ring-sky-400/40" },
];

// Two options per speaker, none picked at first. The copilot fills one in once the talk shows who is who (dashed:
// a guess); a tap picks it for good, and the copilot never changes a side the user picked.
function SidePicker({
  role,
  auto,
  onChange,
}: {
  role?: Role;
  auto: boolean;
  onChange: (role: Role) => void;
}) {
  return (
    <span
      className="inline-flex items-center gap-0.5 rounded-full bg-white/[0.04] p-px"
      role="radiogroup"
      aria-label="Side"
    >
      {SIDES.map((o) => {
        const picked = role === o.role;
        return (
          <span
            key={o.role}
            role="radio"
            aria-checked={picked}
            tabIndex={0}
            title={
              picked && auto
                ? `Looks like ${o.label.toLowerCase()} from the talk. Tap to confirm`
                : picked
                  ? `Marked as ${o.label.toLowerCase()}`
                  : `Mark as ${o.label.toLowerCase()}`
            }
            onClick={(e) => {
              e.stopPropagation(); // not a line pick
              if (!picked || auto) onChange(o.role);
            }}
            onKeyDown={(e) => {
              if (e.key === "Enter" || e.key === " ") {
                e.preventDefault();
                e.stopPropagation();
                if (!picked || auto) onChange(o.role);
              }
            }}
            className={`cursor-pointer rounded-full px-1.5 py-px text-[10px] font-medium ring-1 ring-inset transition-colors focus-visible:outline-none focus-visible:ring-emerald-400/60 ${
              picked
                ? `${o.on} ${auto ? "opacity-80" : ""}`
                : "text-slate-400 ring-transparent hover:bg-white/[0.06] hover:text-slate-300"
            }`}
            style={
              picked && auto
                ? { outline: "1px dashed currentColor", outlineOffset: -1, boxShadow: "none" }
                : undefined
            }
          >
            {o.label}
          </span>
        );
      })}
    </span>
  );
}

interface Props {
  segments: Segment[];
  partial: { label: string; text: string } | null;
  roles?: Record<string, Role>;
  autoRoles?: Record<string, true>; // sides the copilot guessed (not picked by the user)
  onRole?: (label: string, role: Role | null) => void;
  onAsk: (quote: string) => void; // the picked lines (with what led up to them) become a card at once
  suggestions?: Suggestion[]; // dev phase: shown where they were said
}

function SuggestionLine({ s }: { s: Suggestion }) {
  return (
    <div className="mt-2 rounded-lg border border-amber-400/25 bg-amber-500/[0.08] px-2.5 py-1.5">
      <span className="mb-0.5 flex items-baseline gap-2">
        <span className="text-[11.5px] font-semibold text-amber-300">
          Suggestion{s.state !== "saved" ? " · recording" : ""}
        </span>
        <span className="text-[10.5px] tabular-nums text-slate-400">{clock(s.at)}</span>
      </span>
      <span className="block break-words text-amber-50/90">
        {s.text || <span className="italic text-amber-200/50">Speak now…</span>}
      </span>
    </div>
  );
}

export default function TranscriptView({
  segments,
  partial,
  roles = NONE,
  autoRoles = NONE,
  onRole,
  onAsk,
  suggestions = NO_SUGGESTIONS,
}: Props) {
  const [picked, setPicked] = useState<Set<number>>(new Set());
  const [stuck, setStuck] = useState(true); // follow the live end unless the user scrolled up
  const box = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (stuck && box.current) box.current.scrollTop = box.current.scrollHeight;
  }, [segments.length, partial?.text, stuck, suggestions]);
  // The finished lines, drawn again only when one of them changes: a word being spoken arrives several times a second.
  const lines = useMemo(() => {
    // Each suggestion goes before the first line said after it; the rest after the last line.
    const before = new Map<number, Suggestion[]>();
    const trailing: Suggestion[] = [];
    for (const sg of suggestions) {
      const i = segments.findIndex((x) => (x.at ?? 0) > sg.at);
      if (i < 0) trailing.push(sg);
      else before.set(i, [...(before.get(i) ?? []), sg]);
    }

    const toggle = (id: number) =>
      setPicked((p) => {
        const n = new Set(p);
        if (n.has(id)) n.delete(id);
        else n.add(id);
        return n;
      });
    return (
      <>
        {segments.map((s, i) => {
          const first = segments[i - 1]?.label !== s.label || before.has(i); // a new speaker starts a block
          return (
            <Fragment key={s.id}>
              {before.get(i)?.map((sg) => (
                <SuggestionLine key={`sg${sg.id}`} s={sg} />
              ))}
              <button
                type="button"
                onClick={() => toggle(s.id)}
                aria-pressed={picked.has(s.id)}
                className={`block w-full rounded-lg px-2.5 text-start leading-relaxed [content-visibility:auto] transition-colors hover:bg-white/[0.04] ${first ? "mt-2 pt-1.5 pb-1" : "py-1"} ${picked.has(s.id) ? "bg-emerald-500/[0.12] ring-1 ring-inset ring-emerald-400/30 hover:bg-emerald-500/[0.15]" : ""}`}
              >
                {first && (
                  <span className="mb-0.5 flex items-baseline gap-2">
                    <span className={`text-[11.5px] font-semibold ${colorOf(s.label)}`}>
                      {speakerName(s.label)}
                    </span>
                    {onRole && (
                      <SidePicker
                        role={roles[s.label]}
                        auto={!!autoRoles[s.label]}
                        onChange={(r) => onRole(s.label, r)}
                      />
                    )}
                    <span className="text-[10.5px] tabular-nums text-slate-400">{clock(s.at)}</span>
                  </span>
                )}
                <span className="block break-words text-slate-200">{s.text}</span>
              </button>
            </Fragment>
          );
        })}
        {trailing.map((sg) => (
          <SuggestionLine key={`sg${sg.id}`} s={sg} />
        ))}
      </>
    );
  }, [segments, suggestions, picked, roles, autoRoles, onRole]);
  // The picked lines plus the few before them, so the card knows what led up to them.
  const quote = (() => {
    const idx = segments.flatMap((s, i) => (picked.has(s.id) ? [i] : []));
    if (!idx.length) return "";
    const from = Math.max(0, idx[0] - CONTEXT_LINES);
    return segments
      .slice(from, idx[idx.length - 1] + 1)
      .map((s) => `${s.label}: ${s.text}`)
      .join("\n");
  })();

  return (
    <div className="relative flex min-h-0 flex-1 flex-col">
      <div
        ref={box}
        onScroll={(e) => {
          const el = e.currentTarget;
          setStuck(el.scrollHeight - el.scrollTop - el.clientHeight < 40);
        }}
        className="flex-1 overflow-y-auto px-3 py-2 text-[13px]"
      >
        {!segments.length && !suggestions.length && (
          <p className="pt-16 text-center text-[12.5px] text-slate-400">
            The live transcript appears here. Tap lines to ask about them.
          </p>
        )}
        {lines}
        {partial && (
          <p className="mt-2 px-2.5 py-1 leading-relaxed text-slate-400">
            <span
              className={`mb-0.5 block text-[11.5px] font-semibold ${colorOf(partial.label)} opacity-70`}
            >
              {speakerName(partial.label)}
            </span>
            {partial.text}
            <span className="ms-0.5 inline-block h-3.5 w-[2px] animate-pulse rounded-full bg-slate-500 align-middle" />
          </p>
        )}
      </div>
      {!stuck && (
        <button
          type="button"
          onClick={() => setStuck(true)}
          className="absolute bottom-3 left-1/2 -translate-x-1/2 rounded-full bg-slate-800/95 px-3 py-1 text-[11.5px] font-medium text-slate-100 shadow-lg ring-1 ring-white/10 transition-colors hover:bg-slate-700"
        >
          Jump to latest
        </button>
      )}
      {picked.size > 0 && (
        <div className="flex items-center gap-2 border-t border-emerald-400/20 bg-emerald-500/[0.08] px-3 py-2 text-[12px] text-emerald-100">
          <span className="flex-1">
            {picked.size} line{picked.size > 1 ? "s" : ""} selected
          </span>
          <button
            type="button"
            onClick={() => {
              onAsk(quote);
              setPicked(new Set());
            }}
            className="flex h-7 items-center gap-1 rounded-md bg-emerald-500/90 px-2.5 font-semibold text-emerald-950 transition-colors hover:bg-emerald-400"
          >
            Ask about this <ArrowRight size={12} />
          </button>
          <button
            type="button"
            title="Clear selection"
            onClick={() => setPicked(new Set())}
            className="flex h-7 w-7 items-center justify-center rounded-md text-emerald-200/70 transition-colors hover:bg-white/[0.06] hover:text-emerald-100"
          >
            <X size={13} />
          </button>
        </div>
      )}
    </div>
  );
}
