import { useId, type CSSProperties } from "react";

// The Meethu mark: a front quote (what was said) and a smaller coral echo quote tucked behind it
// (the parrot repeating it, the copilot answering). The echo is the only part that ever moves.
// Motion vocabulary and states: docs/meethu-logo-motion.md. Keyframes live in index.css (`mm-*`).
//
// The geometry matches src/assets/logo.svg, the source for icon.png / icon.ico / icon.icns.

export type MeethuMarkState =
  | "rest" // still
  | "listen" // head tilts now and then
  | "think" // quick head-bob
  | "paused" // half tucked behind the front quote
  | "ended" // tucked and dimmed
  | "talk"; // grows with the live audio `level`

export interface MeethuMarkProps {
  /** `tile` is the app logo. `glyph` is the two quotes alone: the front one follows `currentColor`. */
  variant?: "tile" | "glyph";
  state?: MeethuMarkState;
  /** Change this number to play the "echo" ring once (an answer or card is ready). */
  pulse?: number;
  /** The echo peeks out from behind the front quote on mount. */
  enter?: boolean;
  /** 0..1 audio level, used by `state="talk"`. */
  level?: number;
  /** One move on hover, when an ancestor has the `mm-trigger` class. */
  hover?: "tilt" | "hop";
  /** Draw the front quote as a dashed outline: an empty quote waiting for words. */
  hollow?: boolean;
  /** Dim the coral echo (watermark use). */
  faint?: boolean;
  size?: number;
  className?: string;
  /** Accessible name. Without it the mark is decorative. */
  title?: string;
}

const QUOTE = "M74 40A34 34 0 1 0 38 74C39 85 31 92 14 95C52 91 74 68 74 40Z";
const ECHO = "translate(50.9 15.3) scale(.85)";
const CORAL = "#FF7A59";
const MINT = "#E8FFF8";

export default function MeethuMark({
  variant = "glyph",
  state = "rest",
  pulse = 0,
  enter = false,
  level = 0,
  hover,
  hollow = false,
  faint = false,
  size,
  className,
  title,
}: MeethuMarkProps) {
  const id = useId().replace(/:/g, "");
  const quote = `${id}q`;
  const cut = `${id}cut`;
  const bg = `${id}bg`;
  const tile = variant === "tile";

  const echoStyle: CSSProperties | undefined =
    state === "talk"
      ? {
          transform: `scale(${1 + Math.min(1, Math.max(0, level)) * 0.1})`,
          transition: "transform 90ms ease-out",
        }
      : undefined;

  const inner = (
    <>
      <g mask={`url(#${cut})`}>
        <g className={enter ? "mm-enter" : undefined}>
          <g className={`mm-echo mm-${state}`} style={echoStyle}>
            <use href={`#${quote}`} fill={CORAL} opacity={faint ? 0.55 : 1} transform={ECHO} />
          </g>
        </g>
        {pulse > 0 && (
          <g key={pulse} className="mm-ring">
            <use href={`#${quote}`} fill={CORAL} transform={ECHO} />
          </g>
        )}
      </g>
      {hollow ? (
        <use
          href={`#${quote}`}
          fill="none"
          stroke="currentColor"
          strokeWidth="3"
          strokeDasharray="5 5"
          strokeLinecap="round"
        />
      ) : (
        <use href={`#${quote}`} fill={tile ? MINT : "currentColor"} />
      )}
    </>
  );

  return (
    <svg
      className={[hover && `mm-hover-${hover}`, className].filter(Boolean).join(" ") || undefined}
      viewBox={tile ? "0 0 1024 1024" : "4 -5 112 112"}
      width={size}
      height={size}
      fill="none"
      role={title ? "img" : undefined}
      aria-label={title}
      aria-hidden={title ? undefined : true}
    >
      <defs>
        {tile && (
          <linearGradient id={bg} x1="0" y1="0" x2="1" y2="1">
            <stop offset="0" stopColor="#07201F" />
            <stop offset="1" stopColor="#0B3B38" />
          </linearGradient>
        )}
        <path id={quote} d={QUOTE} />
        <mask id={cut} maskUnits="userSpaceOnUse" x="-100" y="-100" width="400" height="400">
          <rect x="-100" y="-100" width="400" height="400" fill="#fff" />
          <use
            href={`#${quote}`}
            fill="#000"
            stroke="#000"
            strokeWidth="5"
            strokeLinejoin="round"
          />
        </mask>
      </defs>
      {tile ? (
        <>
          <rect width="1024" height="1024" rx="230" fill={`url(#${bg})`} />
          {/* Hairline edge so the dark tile keeps its shape on a dark surface. */}
          <rect
            x="8"
            y="8"
            width="1008"
            height="1008"
            rx="222"
            stroke={MINT}
            strokeOpacity=".1"
            strokeWidth="16"
          />
          <g transform="translate(512 512) scale(5.5) translate(-59.9 -50.5)">{inner}</g>
        </>
      ) : (
        inner
      )}
    </svg>
  );
}

// Easter egg: the echo repeats itself, three times, each smaller and fainter ("hi hi hi").
export function MeethuSay({ size = 28, className }: { size?: number; className?: string }) {
  const id = useId().replace(/:/g, "");
  return (
    <svg
      viewBox="4 -5 112 112"
      width={size}
      height={size}
      fill="none"
      aria-hidden="true"
      className={className}
    >
      <defs>
        <path id={`${id}q`} d={QUOTE} />
      </defs>
      <use href={`#${id}q`} fill="currentColor" />
      {[0, 1, 2].map((i) => (
        <g key={i} className="mm-say" style={{ "--i": i } as CSSProperties}>
          <use href={`#${id}q`} fill={CORAL} transform={ECHO} />
        </g>
      ))}
    </svg>
  );
}
