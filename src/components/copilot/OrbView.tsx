import { useEffect, useRef, useState } from "react";
import { ChevronUp, Pause, X } from "../icons";
import MarkdownRenderer from "../ui/MarkdownRenderer";
import MeethuMark from "../ui/MeethuMark";
import type { Card } from "./copilotState";
import { useLevel } from "./levelStore";

// The small modes of the copilot window. The window is frameless and transparent: dragging anywhere on the
// orb moves the window via IPC, while a plain click on the centre button opens the panel.
const DRAG_THRESHOLD_PX = 4;
const NO_DRAG = { WebkitAppRegion: "no-drag" } as const;
const DRAG = { WebkitAppRegion: "drag" } as const;

// Equalizer bars that follow the meeting audio: each bar scales the loudness by its own factor, so they
// move out of step like a music player. Quiet = they rest low; no audio = the tucked mark.
const BARS = [0.55, 0.9, 1, 0.75, 0.5];

function Listening({ live, awake }: { live: boolean; awake: boolean }) {
  const level = useLevel();
  if (!live) return <MeethuMark size={20} state={awake ? "rest" : "ended"} />;
  return (
    <span className="flex h-5 items-center gap-[2px]">
      {BARS.map((k, i) => (
        <span
          key={i}
          className="w-[3px] rounded-full bg-current"
          style={{
            height: `${3 + Math.round(level * k * 15 * (i % 2 ? 1 : 0.85))}px`,
            transition: "height 90ms ease-out",
          }}
        />
      ))}
    </span>
  );
}

// The follow window as a ring that empties over its length: the user sees Help is still listening.
function HelpRing({ until, cover }: { until: number; cover: boolean }) {
  const [empty, setEmpty] = useState(false);
  const ms = Math.max(0, until - Date.now());
  // A new window (a second press, cover me) refills the ring first, then lets it drain again.
  useEffect(() => {
    setEmpty(false);
    let inner = 0;
    const outer = requestAnimationFrame(() => {
      inner = requestAnimationFrame(() => setEmpty(true));
    });
    return () => {
      cancelAnimationFrame(outer);
      cancelAnimationFrame(inner);
    };
  }, [until]);
  const C = 2 * Math.PI * 23;
  return (
    <svg
      className="pointer-events-none absolute inset-0 -rotate-90"
      viewBox="0 0 50 50"
      aria-hidden
    >
      <circle
        key={until}
        cx="25"
        cy="25"
        r="23"
        fill="none"
        strokeWidth="2.5"
        strokeLinecap="round"
        stroke={cover ? "rgb(251 191 36)" : "rgb(52 211 153)"}
        strokeDasharray={C}
        strokeDashoffset={empty ? C : 0}
        style={{ transition: `stroke-dashoffset ${ms}ms linear` }}
      />
    </svg>
  );
}

const LONG_PRESS_MS = 500;

// Click = Help (words for what was just put to you). Long press = "cover me" for a few minutes. The small chevron
// opens the full panel. Without a running meeting a click just opens the panel.
export function Orb({
  busy,
  unseen,
  skipped,
  live,
  paused = false,
  canHelp = false,
  helpOn = false,
  helpUntil = 0,
  cover = false,
  notes = 0,
  interrupt = false,
  onHover,
  onOpen,
  onHelp,
  onCover,
}: {
  busy: boolean;
  unseen: number; // finished cards not looked at yet
  skipped: number;
  live: boolean;
  paused?: boolean;
  canHelp?: boolean; // a meeting is running and the copilot can answer
  helpOn?: boolean;
  helpUntil?: number;
  cover?: boolean;
  notes?: number; // open items on the silent notes list (asks + conflicts)
  interrupt?: boolean; // an interrupt card is waiting (amber pulse)
  onHover: () => void;
  onOpen: () => void;
  onHelp?: () => void;
  onCover?: () => void;
}) {
  // The echo peeks out when the pointer comes near, as if the quiet mark woke up.
  const [awake, setAwake] = useState(false);
  const dragOriginRef = useRef<{ x: number; y: number } | null>(null);
  const draggingRef = useRef(false);
  const suppressClickRef = useRef(false);
  const pressTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const clearPress = () => {
    if (pressTimerRef.current) clearTimeout(pressTimerRef.current);
    pressTimerRef.current = null;
  };
  // A card can swap the orb for the peek mid-hold: the hold must not fire "cover me" after that.
  useEffect(
    () => () => {
      if (pressTimerRef.current) clearTimeout(pressTimerRef.current);
    },
    []
  );

  useEffect(() => {
    const stopDrag = () => {
      clearPress();
      dragOriginRef.current = null;
      if (!draggingRef.current) return;
      draggingRef.current = false;
      suppressClickRef.current = true;
      void window.copilot?.window("drag-stop");
    };

    const onMouseMove = (e: MouseEvent) => {
      const origin = dragOriginRef.current;
      if (!origin) return;
      if (e.buttons === 0) {
        stopDrag();
        return;
      }
      if (!draggingRef.current) {
        if (Math.hypot(e.screenX - origin.x, e.screenY - origin.y) < DRAG_THRESHOLD_PX) return;
        draggingRef.current = true;
        clearPress();
        // Anchored where the button went down, before the window moved.
        void window.copilot?.window("drag-start", origin);
      }
      void window.copilot?.window("drag-move", { x: e.screenX, y: e.screenY });
    };

    window.addEventListener("mousemove", onMouseMove);
    window.addEventListener("mouseup", stopDrag);
    window.addEventListener("blur", stopDrag);
    return () => {
      window.removeEventListener("mousemove", onMouseMove);
      window.removeEventListener("mouseup", stopDrag);
      window.removeEventListener("blur", stopDrag);
      if (draggingRef.current) {
        draggingRef.current = false;
        void window.copilot?.window("drag-stop");
      }
    };
  }, []);

  const handleMouseDown = (e: React.MouseEvent) => {
    if (e.button !== 0) return;
    suppressClickRef.current = false;
    dragOriginRef.current = { x: e.screenX, y: e.screenY };
    clearPress();
    if (canHelp && onCover)
      pressTimerRef.current = setTimeout(() => {
        pressTimerRef.current = null;
        suppressClickRef.current = true; // the release after a long press is not a click
        onCover();
      }, LONG_PRESS_MS);
  };

  const handleClick = () => {
    if (suppressClickRef.current) {
      suppressClickRef.current = false;
      return;
    }
    clearPress();
    if (canHelp && onHelp) onHelp();
    else onOpen();
  };

  return (
    <div
      onMouseDown={handleMouseDown}
      className="group relative flex h-16 w-16 cursor-grab items-center justify-center active:cursor-grabbing"
    >
      {/* Inset from the window edge so the shadow can spread evenly all round (a centred glow, not a drop). */}
      <div className="relative flex h-[50px] w-[50px] items-center justify-center rounded-full border border-white/[0.12] bg-[#0d0f14] shadow-[0_0_10px_2px_rgba(0,0,0,0.5)]">
        {helpOn && <HelpRing until={helpUntil} cover={cover} />}
        <button
          type="button"
          title={
            paused
              ? "Copilot is paused (click to open)"
              : canHelp
                ? "Help (click) · cover me (hold)"
                : "Open the copilot"
          }
          onMouseEnter={() => {
            setAwake(true);
            onHover();
          }}
          onMouseLeave={() => setAwake(false)}
          onClick={handleClick}
          className={`relative flex h-9 w-9 cursor-pointer items-center justify-center rounded-full ${
            interrupt
              ? "animate-pulse bg-amber-400 text-slate-900"
              : unseen
                ? "animate-pulse bg-emerald-400 text-slate-900"
                : busy
                  ? "animate-pulse bg-sky-400/80 text-slate-900"
                  : paused
                    ? "border border-amber-400/40 bg-amber-500/20 text-amber-300"
                    : live
                      ? "bg-emerald-500/20 text-emerald-200 ring-1 ring-inset ring-emerald-400/40"
                      : "bg-white/[0.06] text-slate-300 ring-1 ring-inset ring-white/10"
          }`}
        >
          {paused ? (
            <Pause className="h-4 w-4" fill="currentColor" />
          ) : (
            <Listening live={live} awake={awake} />
          )}
          {(unseen > 0 || skipped > 0 || notes > 0) && (
            <span className="absolute -end-1.5 -top-1.5 min-w-[18px] rounded-full bg-rose-500 px-1 text-center text-[10px] font-semibold leading-[18px] text-white ring-2 ring-[#0d0f14]">
              {unseen || skipped || notes}
            </span>
          )}
        </button>
      </div>
      {canHelp && (
        <button
          type="button"
          title="Open the panel"
          onClick={(e) => {
            e.stopPropagation();
            onOpen();
          }}
          onMouseDown={(e) => e.stopPropagation()}
          className="absolute bottom-0 end-0 hidden h-4 w-4 cursor-pointer items-center justify-center rounded-full bg-[#1b1f28] text-slate-300 ring-1 ring-white/15 hover:text-white group-hover:flex"
        >
          <ChevronUp size={10} />
        </button>
      )}
    </div>
  );
}

// The newest card, small, next to the orb. Goes back to the orb by itself (the app decides when).
export function Peek({
  card,
  skipped,
  onOpen,
  onHover,
  onLeave,
  onClose,
  pinned = false,
  onPin,
}: {
  card: Card | null;
  skipped: number;
  onOpen: () => void;
  onHover: () => void;
  onLeave: () => void;
  onClose: () => void;
  pinned?: boolean;
  onPin?: () => void;
}) {
  return (
    <div
      onMouseEnter={onHover}
      onMouseLeave={onLeave}
      className="flex h-screen flex-col overflow-hidden rounded-2xl border border-white/[0.1] bg-[#0d0f14] text-slate-200 shadow-[0_0_14px_2px_rgba(0,0,0,0.5)]"
    >
      <div
        style={DRAG}
        className="flex items-center gap-2 px-3.5 pt-2.5 text-[10px] font-semibold uppercase tracking-wider text-emerald-300/80"
      >
        <span className="flex-1 truncate">{card?.label ?? "Copilot"}</span>
        {skipped > 0 && <span className="text-slate-400">{skipped} skipped</span>}
        {onPin && (
          <button
            type="button"
            style={NO_DRAG}
            onClick={onPin}
            className={`flex h-6 items-center rounded-md px-1.5 text-[10px] font-semibold uppercase tracking-wider transition-colors hover:bg-white/[0.08] ${pinned ? "text-emerald-300" : "text-slate-500 hover:text-slate-100"}`}
            title={pinned ? "Unpin: let it shrink by itself" : "Pin: keep this open"}
          >
            {pinned ? "Pinned" : "Pin"}
          </button>
        )}
        <button
          type="button"
          style={NO_DRAG}
          onClick={onClose}
          className="flex h-6 w-6 items-center justify-center rounded-md text-slate-500 transition-colors hover:bg-white/[0.08] hover:text-slate-100"
          title="Close peek"
        >
          <X size={12} />
        </button>
      </div>
      <button
        type="button"
        style={NO_DRAG}
        onClick={onOpen}
        className="group min-h-0 flex-1 overflow-hidden px-3.5 pb-3 text-start transition-transform duration-150 active:scale-[0.99]"
      >
        {card ? (
          <>
            <h3 className="mb-1 text-[13.5px] font-semibold leading-snug text-slate-50 transition-colors group-hover:text-emerald-200">
              {card.title}
            </h3>
            <div className="copilot-md text-[12.5px] leading-relaxed text-slate-300">
              <MarkdownRenderer content={card.body ?? ""} />
            </div>
          </>
        ) : (
          <p className="pt-3 text-[12px] text-slate-500">Nothing new yet. Click to open.</p>
        )}
      </button>
    </div>
  );
}
