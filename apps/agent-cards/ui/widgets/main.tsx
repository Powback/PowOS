// Agent cards on home: the chat that waits for you on top, swiped to answer it. A tap opens the page with the rest.
import { useRef } from "preact/hooks";
import { Fit, S, SwipeCard } from "../lib/card";
import { deck, notice, problem, shownCards, useDeck, type Props } from "../lib/deck";

export default function Widget(p: Props) {
  const tile = useRef<HTMLDivElement>(null);
  useDeck(p, p.host.useOnScreen?.(tile) ?? true);
  const [top, ...rest] = shownCards();
  const open = () => p.host.openApp?.(p.app);
  return (
    <div ref={tile} style={T.tile} data-sparse="">
      <Notice />
      {top ? <SwipeCard key={top.id + top.updated} {...p} card={top} count={rest.length + 1} onOpen={open} /> : <Empty open={open} />}
    </div>
  );
}

/** What was just done, with its Undo; nothing the rest of the time. */
function Notice() {
  const n = notice.value;
  if (!n) return null;
  return (
    <div style={T.head}>
      <Fit text={n.text} style={{ ...S.line, flex: 1, minWidth: 0 }} />
      {n.undo && <button style={{ ...S.button, padding: "2px 12px" }} onPointerDown={(e) => e.stopPropagation()} onClick={n.undo}>Undo</button>}
    </div>
  );
}

function Empty({ open }: { open(): void }) {
  const working = deck.value?.working;
  const calm = deck.value ? `All caught up${working ? `, ${working} working` : ""}` : "…";
  return <button style={T.empty} onPointerDown={(e) => e.stopPropagation()} onClick={open}>{problem.value || calm}</button>;
}

const T = {
  tile: { height: "100%", boxSizing: "border-box", padding: "10px 12px", display: "flex", flexDirection: "column", gap: "6px", overflow: "hidden", color: "var(--color-foreground)", fontFamily: "var(--font-body)", fontSize: "var(--text-body)" },
  head: { flex: "none", display: "flex", alignItems: "center", gap: "8px" },
  empty: { flex: 1, border: 0, padding: 0, background: "none", font: "inherit", display: "grid", placeItems: "center", color: "var(--color-muted)", textAlign: "center" },
} as const;
