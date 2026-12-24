/**
 * One card, for the tile and the page: who asks, what, and what a right swipe says. It follows the finger and names the
 * answer it would give; let go past [COMMIT] px it flies off with it, short of that it springs back.
 *
 * A permission request can be allowed only once all of it has been on screen: a tile it doesn't fit in opens the page
 * instead, and there the request is scrolled to its end first.
 */
import { useLayoutEffect, useRef, useState } from "preact/hooks";
import { question, requestText, swipe, write, type Card, type Dir, type Host, type Props } from "./deck";

const COMMIT = 80;
const VERDICT: Record<Dir, (c: Card) => string> = {
  right: (c) => (c.ask ? "Allow once" : "Continue"),
  left: (c) => (c.running ? "Stop" : "Put away"),
  up: () => "Later",
  down: () => "Write",
};
const dirOf = (x: number, y: number): Dir => (Math.abs(x) > Math.abs(y) ? (x > 0 ? "right" : "left") : y > 0 ? "down" : "up");
const OFF: Record<Dir, string> = { right: "translateX(120%)", left: "translateX(-120%)", up: "translateY(-120%)", down: "none" };

interface CardProps extends Props {
  card: Card;
  /** The tile: how many wait, beside the name. */
  count?: number;
  /** A tap; and in a tile, a request that doesn't fit it. */
  onOpen(): void;
  /** The page: a request scrolls. */
  scrolls?: boolean;
}

const cut = (text: string, k: number) => (k >= text.length ? text : `${text.slice(0, k).trimEnd()}…`);

/** The most of [text] that [box] shows in whole lines: how many characters. */
function fitting(box: HTMLElement, text: string): number {
  const probe = box.cloneNode(false) as HTMLElement;
  Object.assign(probe.style, { position: "absolute", visibility: "hidden", flex: "none", height: "auto", width: `${box.clientWidth}px` });
  box.parentElement!.appendChild(probe);
  let [lo, hi] = [0, text.length];
  while (lo < hi) {
    const mid = (lo + hi + 1) >> 1;
    probe.textContent = cut(text, mid);
    if (probe.offsetHeight <= box.clientHeight) lo = mid;
    else hi = mid - 1;
  }
  probe.remove();
  return lo;
}

/** [text] in its box, cut with "…" at the last whole line that fits: a tile never shows half a line. */
export function Fit({ text, style, onWhole }: { text: string; style: Record<string, string | number>; onWhole?(whole: boolean): void }) {
  const box = useRef<HTMLDivElement>(null);
  const [n, setN] = useState(0);
  useLayoutEffect(() => {
    const read = () => {
      if (!box.current?.clientWidth) return;
      const k = fitting(box.current, text);
      setN(k);
      onWhole?.(k >= text.length);
    };
    read();
    const ro = new ResizeObserver(read);
    ro.observe(box.current!);
    document.fonts?.addEventListener("loadingdone", read);
    return () => {
      ro.disconnect();
      document.fonts?.removeEventListener("loadingdone", read);
    };
  }, [text]);
  return <div ref={box} style={style}>{cut(text, n)}</div>;
}

/** Whether all of [ref]'s text has been on screen: it fits, or it was scrolled to its end. */
function useSeen(ref: { current: HTMLElement | null }) {
  const [seen, setSeen] = useState(false);
  const [fits, setFits] = useState(true);
  const look = () => {
    const e = ref.current;
    if (!e) return; // a tile: its text says itself whether it's whole (Fit)
    setFits(e.scrollHeight <= e.clientHeight + 2);
    if (e.scrollTop + e.clientHeight >= e.scrollHeight - 2) setSeen(true);
  };
  useLayoutEffect(() => {
    look();
    const ro = new ResizeObserver(look);
    if (ref.current) ro.observe(ref.current);
    return () => ro.disconnect();
  }, []);
  return { seen, setSeen, fits, look };
}

function useDrag(onDrop: (d: Dir) => boolean, onTap: () => void, vertical: boolean) {
  const [at, setAt] = useState({ x: 0, y: 0, flown: null as Dir | null });
  const from = useRef<{ x: number; y: number; moved: boolean } | null>(null);
  const home = () => setAt({ x: 0, y: 0, flown: null });
  const handlers = {
    onPointerDown(e: PointerEvent) {
      e.stopPropagation();
      if (e.isPrimary && !at.flown) from.current = { x: e.clientX, y: e.clientY, moved: false };
    },
    onPointerMove(e: PointerEvent) {
      const f = from.current;
      if (!f) return;
      const x = e.clientX - f.x;
      const y = vertical ? e.clientY - f.y : 0;
      if (!f.moved && Math.hypot(x, y) < 8) return;
      if (!f.moved) (e.currentTarget as HTMLElement).setPointerCapture(e.pointerId);
      f.moved = true;
      setAt({ x, y, flown: null });
    },
    onPointerUp() {
      const f = from.current;
      from.current = null;
      if (!f) return;
      if (!f.moved) return onTap();
      const d = dirOf(at.x, at.y);
      if (Math.hypot(at.x, at.y) < COMMIT || !onDrop(d)) return home();
      setAt({ ...at, flown: d });
    },
    onPointerCancel() {
      from.current = null;
      home();
    },
  };
  return { at, setAt, handlers, dragging: !!from.current };
}

type At = { x: number; y: number; flown: Dir | null };
function moving(at: At, dragging: boolean) {
  const drag = at.x || at.y ? `translate(${at.x}px, ${at.y}px) rotate(${at.x / 40}deg)` : "none";
  return { transform: at.flown ? OFF[at.flown] : drag, transition: dragging ? "none" : "transform var(--spring-fast-ms) var(--spring-fast)" };
}

/** What the drag would answer, over the card, stronger the further it goes. */
function Verdict({ c, at }: { c: Card; at: At }) {
  const d = dirOf(at.x, at.y);
  const k = Math.min(1, Math.max(0, (Math.hypot(at.x, at.y) - 12) / (COMMIT - 12)));
  return <div aria-hidden="true" style={{ ...S.verdict, opacity: k, color: d === "left" ? "var(--color-red)" : "var(--color-foreground)" }}>{VERDICT[d](c)}</div>;
}

/** The card's last line: what a right swipe does. */
function hint(c: Card, seen: boolean, scrolls?: boolean) {
  if (!c.ask) return `→ ${c.reply}`;
  if (seen) return "Swipe right to allow this once";
  return scrolls ? "Scroll to the end to allow it" : "Tap to see all of it";
}

/** The page's four answers as buttons. */
function Answers({ c, held, press }: { c: Card; held: boolean; press(d: Dir): void }) {
  return (
    <div style={{ display: "flex", gap: "8px", flex: "none" }}>
      {(["left", "up", "down", "right"] as const).map((d) => {
        const off = d === "right" && held;
        return (
          <button key={d} data-dir={d} disabled={off} style={{ ...S.button, flex: 1, minHeight: "44px", opacity: off ? 0.45 : 1 }} onClick={() => press(d)}>
            {VERDICT[d](c)}
          </button>
        );
      })}
    </div>
  );
}

export function SwipeCard(p: CardProps) {
  const { card: c, scrolls } = p;
  const body = useRef<HTMLDivElement>(null);
  const { seen, setSeen, fits, look } = useSeen(body);
  const [writing, setWriting] = useState(false);
  const held = !!c.ask && !seen;
  const drop = (d: Dir) => {
    if (d === "down") return setWriting(true), false;
    if (d === "right" && held) return scrolls || p.onOpen(), false;
    // Off the tile first, then gone: act() hides the card at once.
    window.setTimeout(() => void swipe(p, c, d), 140);
    return true;
  };
  // A long text on the page scrolls up and down: those two answers are then the buttons'.
  const vertical = !scrolls || fits;
  const { at, setAt, handlers, dragging } = useDrag(drop, p.onOpen, vertical);
  const press = (dir: Dir) => drop(dir) && setAt({ x: 0, y: 0, flown: dir });
  if (writing) return <Write host={p.host} c={c} cancel={() => setWriting(false)} send={(t) => void write(p, c, t)} />;
  return (
    <>
      <div
        {...handlers}
        class="ac-card"
        role="group"
        aria-label={c.name}
        data-owns-gesture=""
        data-chat={c.id}
        style={{ ...(scrolls ? S.card : S.bare), touchAction: vertical ? "none" : "pan-y", ...moving(at, dragging) }}
      >
        {scrolls ? (
          <>
            <div style={S.name}>{c.name}</div>
            <div ref={body} class="ac-body" onScroll={look} style={{ ...S.body, overflowY: "auto" }}>
              <Said c={c} />
            </div>
            <div style={S.reply}>{hint(c, seen, true)}</div>
          </>
        ) : (
          <>
            <div style={{ display: "flex", gap: "8px", flex: "none" }}>
              <Fit text={c.name} style={{ ...S.line, flex: 1, minWidth: 0, fontWeight: 600 }} />
              <span style={{ ...S.line, color: "var(--color-muted)" }}>{p.count}</span>
            </div>
            <Fit text={saidText(c)} onWhole={setSeen} style={S.body} />
            <Fit text={hint(c, seen)} style={{ ...S.line, color: "var(--color-muted)" }} />
          </>
        )}
        <Verdict c={c} at={at} />
      </div>
      {scrolls && <Answers c={c} held={held} press={press} />}
    </>
  );
}

/** The tile's text: a permission request in full or, cut, not to be allowed there. */
function saidText(c: Card) {
  const text = c.ask ? `May it use ${c.ask.tool}?\n${requestText(c.ask)}` : question(c);
  return c.failed ? `Your last answer didn't go: ${c.failed.why}\n${text}` : text;
}

function Said({ c }: { c: Card }) {
  return (
    <>
      {c.failed && <div style={{ color: "var(--color-red)" }}>{`Your last answer didn't go: ${c.failed.why}`}</div>}
      {c.ask ? <Request c={c} /> : question(c)}
    </>
  );
}

function Request({ c }: { c: Card }) {
  return (
    <>
      <div>{`May it use ${c.ask!.tool}?`}</div>
      <pre style={S.pre}>{requestText(c.ask!)}</pre>
    </>
  );
}

/** The user's own answer: only a downward swipe (or Write) gets here. */
function Write({ host, c, cancel, send }: { host: Host; c: Card; cancel(): void; send(t: string): void }) {
  const [text, setText] = useState("");
  const Field = host.notifications?.ReplyField;
  const go = () => {
    if (!text.trim()) return;
    cancel();
    send(text.trim());
  };
  const hint = c.ask ? "No, do this instead" : "Tell it what to do";
  return (
    <div style={{ ...S.card, gap: "8px" }} onPointerDown={(e) => e.stopPropagation()}>
      <div style={S.name}>{c.name}</div>
      <div style={{ ...S.body, overflowY: "auto" }}>{question(c)}</div>
      {Field ? (
        <Field value={text} onInput={setText} onSend={go} placeholder={hint} />
      ) : (
        <form onSubmit={(e) => (e.preventDefault(), go())}>
          <input value={text} onInput={(e) => setText(e.currentTarget.value)} placeholder={hint} aria-label={hint} style={S.input} />
        </form>
      )}
      <button style={S.button} onClick={cancel}>Cancel</button>
    </div>
  );
}

export const S = {
  card: { position: "relative", flex: 1, minHeight: 0, boxSizing: "border-box", display: "flex", flexDirection: "column", gap: "4px", padding: "10px 12px", borderRadius: "var(--radius)", background: "var(--soft-fill)", userSelect: "none", cursor: "grab" },
  bare: { position: "relative", flex: 1, minHeight: 0, display: "flex", flexDirection: "column", gap: "2px", userSelect: "none", cursor: "grab" },
  line: { flex: "none", height: "1.35em", lineHeight: 1.35, overflowWrap: "anywhere" },
  name: { flex: "none", fontWeight: 600, whiteSpace: "nowrap", overflow: "hidden", textOverflow: "ellipsis" },
  body: { flex: 1, minHeight: 0, lineHeight: 1.35, overflowWrap: "anywhere", whiteSpace: "pre-wrap" },
  reply: { flex: "none", color: "var(--color-muted)", whiteSpace: "nowrap", overflow: "hidden", textOverflow: "ellipsis" },
  pre: { margin: "4px 0 0", font: "inherit", fontFamily: "var(--font)", whiteSpace: "pre-wrap", overflowWrap: "anywhere" },
  verdict: { position: "absolute", inset: 0, display: "grid", placeItems: "center", borderRadius: "var(--radius)", background: "var(--menu-tint)", fontSize: "1.4em", fontWeight: 600, pointerEvents: "none" },
  input: { width: "100%", boxSizing: "border-box", font: "inherit", padding: "8px 14px", borderRadius: "20px", border: 0, background: "var(--soft-fill)", color: "inherit" },
  button: { flex: "none", font: "inherit", color: "inherit", padding: "6px 14px", borderRadius: "20px", border: 0, background: "var(--soft-fill)" },
} as const;
