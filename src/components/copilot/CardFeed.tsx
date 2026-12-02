import { useEffect, useLayoutEffect, useRef, useState } from "react";
import type { Card as CardData } from "./copilotState";
import Card from "./Card";
import { Sparkles } from "../icons";

// Our own eased scroll: Chromium's scrollTo({ behavior: "smooth" }) does not move at all on some Linux setups (no GPU
// compositing), which left new cards out of view. Each call retargets the running animation.
function animateScroll(el: HTMLElement, to: number, anim: { current: number | null }, ms = 260) {
  if (anim.current != null) cancelAnimationFrame(anim.current);
  const from = el.scrollTop;
  const start = performance.now();
  const step = (t: number) => {
    const k = Math.min(1, (t - start) / ms);
    el.scrollTop = from + (to - from) * (1 - (1 - k) ** 3);
    anim.current = k < 1 ? requestAnimationFrame(step) : null;
  };
  anim.current = requestAnimationFrame(step);
}

interface Props {
  cards: CardData[]; // oldest first: the newest is at the bottom, like a chat
  emptyText: string;
  onAsk: (text: string, card: CardData) => void;
  onDeeper: (card: CardData) => void;
  onFeedback: (card: CardData, value: "down" | null) => void;
  onDismissCard?: (card: CardData) => void;
}

export default function CardFeed({
  cards,
  emptyText,
  onAsk,
  onDeeper,
  onFeedback,
  onDismissCard,
}: Props) {
  const box = useRef<HTMLDivElement>(null);
  // A new card is brought into view by its top, and kept there: it starts small at the bottom (the feed can only
  // scroll so far), so while its body streams in the feed keeps scrolling until the title reaches the top. Reading
  // starts at the title, never at the bottom of a long card. Scrolling by hand lets go.
  const newest = cards[cards.length - 1]?.id;
  const shown = useRef<string | undefined>(undefined);
  const follow = useRef<string | null>(null);
  const anim = useRef<number | null>(null);
  // The newest card's slot is at least the feed's height (chat style), so even a short card can scroll to the top.
  const [boxH, setBoxH] = useState(0);
  useLayoutEffect(() => {
    const el = box.current;
    if (!el) return;
    const ro = new ResizeObserver(() => setBoxH(el.clientHeight));
    ro.observe(el);
    return () => ro.disconnect();
  }, []);
  useEffect(() => () => {
    if (anim.current != null) cancelAnimationFrame(anim.current);
  }, []);
  const bodyLen = cards[cards.length - 1]?.body?.length ?? 0;
  const status = cards[cards.length - 1]?.status;
  useLayoutEffect(() => {
    const el = box.current;
    if (!el || !newest) return;
    // the first render of a feed (a replay, switching tabs or threads) jumps to the latest card, no animation
    let instant = false;
    if (newest !== shown.current) {
      instant = shown.current === undefined;
      shown.current = newest;
      follow.current = newest;
    }
    if (follow.current !== newest) return;
    const node = el.querySelector<HTMLElement>(`[data-card-id="${CSS.escape(newest)}"]`);
    if (!node) return;
    const want =
      el.scrollTop + node.getBoundingClientRect().top - el.getBoundingClientRect().top - 12;
    const max = el.scrollHeight - el.clientHeight;
    if (want <= max) follow.current = null; // the top can be reached now: this is the last move
    const to = Math.max(0, Math.min(want, max));
    if (instant) el.scrollTop = to;
    else if (Math.abs(to - el.scrollTop) > 1) animateScroll(el, to, anim);
  }, [newest, bodyLen, status]);
  const letGo = () => {
    follow.current = null;
    if (anim.current != null) cancelAnimationFrame(anim.current);
    anim.current = null;
  };

  const item = (c: CardData) => (
    <div
      key={c.id}
      data-card-id={c.id}
      style={c.id === newest && boxH > 48 ? { minHeight: boxH - 24 } : undefined}
    >
      <Card
        card={c}
        onAsk={(q) => onAsk(q, c)}
        onDeeper={() => onDeeper(c)}
        onFeedback={(v) => onFeedback(c, v)}
        onDismissCard={onDismissCard ? () => onDismissCard(c) : undefined}
      />
    </div>
  );

  return (
    <div
      ref={box}
      onWheel={letGo}
      onTouchMove={letGo}
      onKeyDown={letGo}
      className="flex-1 space-y-2.5 overflow-y-auto p-3"
    >
      {!cards.length && (
        <div className="mx-auto mt-16 flex max-w-[17rem] flex-col items-center gap-3 text-center">
          <span className="flex h-10 w-10 items-center justify-center rounded-full bg-emerald-400/[0.08] text-emerald-300/80 ring-1 ring-inset ring-emerald-400/20">
            <Sparkles size={16} />
          </span>
          <p className="text-[12.5px] leading-relaxed text-slate-500">{emptyText}</p>
        </div>
      )}
      {cards.map(item)}
    </div>
  );
}
