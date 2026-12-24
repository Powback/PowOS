/** Agent cards' page: the top card in full with the four answers as buttons too, and its conversation on a tap. */
import { useEffect, useState } from "preact/hooks";
import { S, SwipeCard } from "../lib/card";
import { deck, notice, problem, shownCards, turns, useDeck, type Card, type Props, type Turn } from "../lib/deck";

export default function Main(p: Props) {
  useDeck(p, true);
  const [reading, setReading] = useState<Card | null>(null);
  const cards = shownCards();
  return (
    <div style={P.page}>
      <header style={P.head}>
        <button style={P.back} onClick={() => (reading ? setReading(null) : p.close?.())} aria-label="back">‹</button>
        <h1 style={P.title}>{reading ? reading.name : "Agent cards"}</h1>
        {!reading && <span style={{ color: "var(--color-muted)" }}>{cards.length || ""}</span>}
      </header>
      {reading ? <Conversation {...p} c={reading} /> : <Top {...p} c={cards[0]} read={setReading} />}
      <Notice />
    </div>
  );
}

/** The card to answer now; none: why not. */
function Top(p: Props & { c?: Card; read(c: Card): void }) {
  const { c } = p;
  if (!c) return <div style={P.empty}>{problem.value || (deck.value ? "All caught up" : "…")}</div>;
  return <SwipeCard key={c.id + c.updated} {...p} card={c} scrolls onOpen={() => p.read(c)} />;
}

function Notice() {
  const n = notice.value;
  return (
    <div style={P.foot} role="status">
      <span style={{ flex: 1 }}>{n?.text}</span>
      {n?.undo && <button style={S.button} onClick={n.undo}>Undo</button>}
    </div>
  );
}

function Conversation(p: Props & { c: Card }) {
  const [said, setSaid] = useState<Turn[] | string>("…");
  useEffect(() => {
    turns(p, p.c).then(setSaid, (e) => setSaid(e.message));
  }, [p.c.id]);
  if (typeof said === "string") return <div style={P.empty}>{said}</div>;
  return (
    <div style={P.said}>
      {said.map((t, i) => (
        <div key={i}>
          <div style={{ color: "var(--color-muted)" }}>{t.who === "user" ? "You" : "Claude"}</div>
          <div style={{ whiteSpace: "pre-wrap", overflowWrap: "anywhere", lineHeight: 1.45 }}>{t.text}</div>
        </div>
      ))}
    </div>
  );
}

const P = {
  page: { height: "100%", boxSizing: "border-box", padding: "16px var(--edge, 16px)", display: "flex", flexDirection: "column", gap: "12px", overflow: "hidden", color: "var(--color-foreground)" },
  head: { display: "flex", alignItems: "center", gap: "8px" },
  title: { flex: 1, minWidth: 0, margin: 0, fontSize: "1.3em", whiteSpace: "nowrap", overflow: "hidden", textOverflow: "ellipsis" },
  back: { font: "inherit", fontSize: "1.6em", lineHeight: 1, padding: "0 0.3em", border: 0, background: "none", color: "inherit" },
  empty: { flex: 1, display: "grid", placeItems: "center", color: "var(--color-muted)", textAlign: "center" },
  said: { flex: 1, minHeight: 0, overflowY: "auto", display: "flex", flexDirection: "column", gap: "16px" },
  foot: { flex: "none", minHeight: "36px", display: "flex", alignItems: "center", gap: "8px", color: "var(--color-muted)" },
} as const;
