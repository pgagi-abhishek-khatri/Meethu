import { useEffect, useRef, useState } from "react";
import { Pause } from "../icons";
import MeethuMark from "../ui/MeethuMark";
import { useLevel } from "./levelStore";

// The small modes of the copilot window. The window is frameless and transparent: dragging anywhere on the
// orb moves the window via IPC, while a plain click on the centre button opens the panel.
const DRAG_THRESHOLD_PX = 4;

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
function HelpRing({ until }: { until: number }) {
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
        stroke="#FF7A59"
        strokeDasharray={C}
        strokeDashoffset={empty ? C : 0}
        style={{ transition: `stroke-dashoffset ${ms}ms linear` }}
      />
    </svg>
  );
}

// The dot. A click opens the panel (it never starts Help on its own: you may only want the earlier cards).
// Hovering shows a small Help button for instant help. Drag moves it. The number counts cards the copilot made on
// its own that you have not looked at yet.
export function Orb({
  busy,
  unseen,
  live,
  paused = false,
  canHelp = false,
  helpOn = false,
  helpUntil = 0,
  interrupt = false,
  onHover,
  onOpen,
  onHelp,
}: {
  busy: boolean;
  unseen: number; // finished cards not looked at yet
  live: boolean;
  paused?: boolean;
  canHelp?: boolean; // a meeting is running and the copilot can answer
  helpOn?: boolean;
  helpUntil?: number;
  interrupt?: boolean; // an interrupt card is waiting (amber pulse)
  onHover: () => void;
  onOpen: () => void;
  onHelp?: () => void;
}) {
  // The echo peeks out when the pointer comes near, as if the quiet mark woke up.
  const [awake, setAwake] = useState(false);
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
      className="group relative flex h-16 w-16 cursor-grab items-center justify-center active:cursor-grabbing"
    >
      {/* Inset from the window edge so the shadow can spread evenly all round (a centred glow, not a drop). */}
      <div className="relative flex h-[50px] w-[50px] items-center justify-center rounded-full border border-[#FF7A59]/25 bg-[#0d0f14] shadow-[0_0_10px_2px_rgba(0,0,0,0.5)]">
        {helpOn && <HelpRing until={helpUntil} />}
        <button
          type="button"
          title={paused ? "Copilot is paused (click to open)" : "Open the copilot"}
          onMouseEnter={() => {
            setAwake(true);
            onHover();
          }}
          onMouseLeave={() => setAwake(false)}
          data-testid="orb-open"
          onClick={handleClick}
          className={`relative flex h-9 w-9 cursor-pointer items-center justify-center rounded-full ${
            interrupt
              ? "animate-pulse bg-amber-400 text-slate-900"
              : unseen
                ? "animate-pulse bg-[#FF7A59] text-slate-900"
                : busy
                  ? "animate-pulse bg-[#FF7A59]/70 text-slate-900"
                  : paused
                    ? "border border-amber-400/40 bg-amber-500/20 text-amber-300"
                    : live
                      ? "bg-[#FF7A59]/15 text-[#FFB8A4] ring-1 ring-inset ring-[#FF7A59]/45"
                      : "bg-[#E8FFF8]/[0.07] text-[#E8FFF8] ring-1 ring-inset ring-[#E8FFF8]/15"
          }`}
        >
          {paused ? (
            <Pause className="h-4 w-4" fill="currentColor" />
          ) : (
            <Listening live={live} awake={awake} />
          )}
          {unseen > 0 && (
            <span className="absolute -end-1.5 -top-1.5 min-w-[18px] rounded-full bg-rose-500 px-1 text-center text-[10px] font-semibold leading-[18px] text-white ring-2 ring-[#0d0f14]">
              {unseen}
            </span>
          )}
        </button>
      </div>
      {canHelp && (
        <button
          type="button"
          title="Instant help"
          data-testid="orb-help"
          onClick={(e) => {
            e.stopPropagation();
            onHelp?.();
          }}
          onMouseDown={(e) => e.stopPropagation()}
          className="absolute bottom-0 end-0 hidden h-5 min-w-5 cursor-pointer items-center justify-center rounded-full bg-[#FF7A59] px-1.5 text-[10px] font-bold text-slate-900 ring-1 ring-black/30 hover:bg-[#ff8f72] group-hover:flex"
        >
          Help
        </button>
      )}
    </div>
  );
}
