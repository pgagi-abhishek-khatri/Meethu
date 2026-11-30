import { useLayoutEffect, useRef } from "react";
import type { Card as CardData } from "./copilotState";
import Card from "./Card";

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
  // A new card is brought into view by its top, and stays there while its body streams in: reading starts at
  // the title, never at the bottom of a long card.
  const newest = cards[cards.length - 1]?.id;
  const shown = useRef<string | undefined>(undefined);
  useLayoutEffect(() => {
    const el = box.current;
    if (!el || !newest || newest === shown.current) return;
    shown.current = newest;
    const node = el.querySelector<HTMLElement>(`[data-card-id="${CSS.escape(newest)}"]`);
    if (node) {
      const top =
        el.scrollTop + node.getBoundingClientRect().top - el.getBoundingClientRect().top - 12;
      el.scrollTo({ top: Math.max(0, top), behavior: "smooth" });
    }
  }, [newest]);

  const item = (c: CardData) => (
    <div key={c.id} data-card-id={c.id}>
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
    <div ref={box} className="flex-1 space-y-2 overflow-y-auto p-3">
      {!cards.length && (
        <p className="mx-auto mt-16 max-w-[16rem] text-center text-[13px] text-slate-500">
          {emptyText}
        </p>
      )}
      {cards.map(item)}
    </div>
  );
}
