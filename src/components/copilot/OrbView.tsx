import { useEffect, useRef } from "react";
import { Pause, X } from "../icons";
import MarkdownRenderer from "../ui/MarkdownRenderer";
import type { Card } from "./copilotState";
import { useLevel } from "./levelStore";

// The small modes of the copilot window. The window is frameless and transparent: dragging anywhere on the
// orb moves the window via IPC, while a plain click on the centre button opens the panel.
const DRAG_THRESHOLD_PX = 4;
const NO_DRAG = { WebkitAppRegion: "no-drag" } as const;
const DRAG = { WebkitAppRegion: "drag" } as const;

// Equalizer bars that follow the meeting audio: each bar scales the loudness by its own factor, so they
// move out of step like a music player. Quiet = they rest low; no audio = just the "C".
const BARS = [0.55, 0.9, 1, 0.75, 0.5];

function Listening({ live }: { live: boolean }) {
  const level = useLevel();
  if (!live) return <span className="text-[13px] font-semibold">C</span>;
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

export function Orb({
  busy,
  unseen,
  skipped,
  live,
  paused = false,
  onHover,
  onOpen,
}: {
  busy: boolean;
  unseen: number; // finished cards not looked at yet
  skipped: number;
  live: boolean;
  paused?: boolean;
  onHover: () => void;
  onOpen: () => void;
}) {
  const dragOriginRef = useRef<{ x: number; y: number } | null>(null);
  const draggingRef = useRef(false);
  const suppressClickRef = useRef(false);

  useEffect(() => {
    const stopDrag = () => {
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
  };

  const handleClick = () => {
    if (suppressClickRef.current) {
      suppressClickRef.current = false;
      return;
    }
    onOpen();
  };

  return (
    <div
      onMouseDown={handleMouseDown}
      className="flex h-16 w-16 cursor-grab items-center justify-center active:cursor-grabbing"
    >
      {/* Inset from the window edge so the shadow can spread evenly all round (a centred glow, not a drop). */}
      <div className="flex h-[50px] w-[50px] items-center justify-center rounded-full border border-white/[0.12] bg-[#0d0f14]/95 shadow-[0_0_10px_2px_rgba(0,0,0,0.5)]">
      <button
        type="button"
        title={paused ? "Copilot is paused (click to open)" : "Open the copilot"}
        onMouseEnter={onHover}
        onClick={handleClick}
        className={`relative flex h-9 w-9 cursor-pointer items-center justify-center rounded-full ${
          unseen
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
        {paused ? <Pause className="h-4 w-4" fill="currentColor" /> : <Listening live={live} />}
        {(unseen > 0 || skipped > 0) && (
          <span className="absolute -end-1.5 -top-1.5 min-w-[18px] rounded-full bg-rose-500 px-1 text-center text-[10px] font-semibold leading-[18px] text-white ring-2 ring-[#0d0f14]">
            {unseen || skipped}
          </span>
        )}
      </button>
      </div>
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
}: {
  card: Card | null;
  skipped: number;
  onOpen: () => void;
  onHover: () => void;
  onLeave: () => void;
  onClose: () => void;
}) {
  return (
    <div
      onMouseEnter={onHover}
      onMouseLeave={onLeave}
      className="flex h-screen flex-col overflow-hidden rounded-2xl border border-white/[0.1] bg-[#0d0f14]/95 text-slate-200 shadow-[0_0_14px_2px_rgba(0,0,0,0.5)]"
    >
      <div
        style={DRAG}
        className="flex items-center gap-2 px-3.5 pt-2.5 text-[10px] font-semibold uppercase tracking-wider text-emerald-300/80"
      >
        <span className="flex-1 truncate">{card?.label ?? "Copilot"}</span>
        {skipped > 0 && <span className="text-slate-400">{skipped} skipped</span>}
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
