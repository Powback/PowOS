// Agent cards on home: the chat that waits for you on top, swiped to answer it. A tap opens the page with the rest.
import { useRef } from "preact/hooks";
import { S, SwipeCard } from "../lib/card";
import { deck, notice, problem, shownCards, useDeck, type Props } from "../lib/deck";

export default function Widget(p: Props) {
  const tile = useRef<HTMLDivElement>(null);
  useDeck(p, p.host.useOnScreen?.(tile) ?? true);
  const cards = shownCards();
  const open = () => p.host.openApp?.(p.app);
  const n = notice.value;
  return (
    <div ref={tile} style={T.tile}>
      <div style={T.head}>
        <button style={T.title} onPointerDown={(e) => e.stopPropagation()} onClick={open}>{n ? n.text : heading(cards.length)}</button>
        {n?.undo && <button style={{ ...S.button, padding: "0 12px" }} onPointerDown={(e) => e.stopPropagation()} onClick={n.undo}>Undo</button>}
      </div>
      {cards.length ? <SwipeCard key={cards[0].id + cards[0].updated} {...p} card={cards[0]} onOpen={open} /> : <div style={T.empty}>{problem.value || (deck.value ? "All caught up" : "…")}</div>}
    </div>
  );
}

function heading(left: number) {
  const working = deck.value?.working ?? 0;
  return ["Agents", left ? `${left} waiting` : "", working ? `${working} working` : ""].filter(Boolean).join(" · ");
}

const T = {
  tile: { height: "100%", boxSizing: "border-box", padding: "8px 12px 12px", display: "flex", flexDirection: "column", gap: "6px", overflow: "hidden", color: "var(--color-foreground)", fontFamily: "var(--font-body)", fontSize: "var(--text-body)" },
  head: { flex: "none", display: "flex", alignItems: "center", gap: "8px", height: "24px" },
  title: { flex: 1, minWidth: 0, padding: 0, border: 0, background: "none", color: "inherit", font: "inherit", fontWeight: 600, textAlign: "left", whiteSpace: "nowrap", overflow: "hidden", textOverflow: "ellipsis" },
  empty: { flex: 1, display: "grid", placeItems: "center", color: "var(--color-muted)", textAlign: "center" },
} as const;
