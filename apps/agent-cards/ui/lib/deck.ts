/**
 * The user's Claude chats as a deck, from `powos comms swipe` on their PC (lib/ai/comms/swipe.py): read every few
 * seconds while a tile or the page is on screen (one poll for both), and the four answers. A swiped card goes at once
 * and comes back if its answer didn't go; for the server's undo seconds it can be taken back.
 *
 * The user's rules (12-24): right and left never ask them to type, and right means yes.
 */
import { signal } from "@preact/signals";
import { useEffect } from "preact/hooks";

const PC = "http://10.13.13.3:7830";
const POLL_MS = 8000;

export interface Ask {
  id: string;
  tool: string;
  input: Record<string, unknown>;
}
export interface Card {
  id: string;
  name: string;
  project: string;
  host: string;
  needs: string;
  detail: string;
  /** What a right swipe sends. */
  reply: string;
  updated: string;
  running: boolean;
  /** A permission request: right answers it with a real yes. */
  ask: Ask | null;
  failed: { text: string; why: string } | null;
}
export interface Turn {
  who: "user" | "claude";
  text: string;
}
interface Res {
  status: number;
  json<T = any>(): T;
}
export interface ReplyFieldProps {
  value: string;
  onInput(v: string): void;
  onSend(): void;
  placeholder?: string;
}
/** What the shell hands a page or a widget (shell/apps/stdb.ts IslandHost): the parts this app uses. */
export interface Host {
  openApp?(id: string): void;
  net?: { fetch(app: string, url: string, init?: { method?: string; headers?: Record<string, string>; body?: object }): Promise<Res> };
  useOnScreen?(ref: { current: Element | null }): boolean;
  /** The bar's pill (field, mic, send), where the shell lends it. */
  notifications?: { ReplyField?: (p: ReplyFieldProps) => any };
  badge?(app: string, n: number): void;
}
export interface Props {
  host: Host;
  app: string;
  close?: () => void;
}
export type Dir = "right" | "left" | "up" | "down";

/** The cards waiting for an answer (first) and the finished ones; [working]: how many run now. */
export const deck = signal<{ cards: Card[]; asking: number; working: number; undo: number } | null>(null);
export const problem = signal("");
/** What was just done, with its way back while there is one. */
export const notice = signal<{ text: string; undo?: () => void } | null>(null);
/** card id -> its `updated` when swiped: hidden until the PC's own view agrees. */
const gone = signal<Record<string, string>>({});

export const shownCards = () => (deck.value?.cards ?? []).filter((c) => gone.value[c.id] !== c.updated);

async function api<T>(p: Pick<Props, "host" | "app">, path: string, body?: object): Promise<T> {
  if (!p.host.net) throw new Error("Update PowOS to use this");
  let r: Res;
  try {
    // The deck answers a POST only from its own origin (another page can't make a browser answer an agent).
    r = await p.host.net.fetch(p.app, PC + path, body ? { method: "POST", headers: { Origin: PC }, body } : {});
  } catch {
    throw new Error("Can't reach your PC. Is WireGuard on?");
  }
  let d: any;
  try {
    d = r.json();
  } catch {} // not the deck's answer: said below
  if (r.status !== 200 || !d) throw new Error(d?.error || `Your PC answered ${r.status}`);
  return d;
}

async function load(p: Props) {
  try {
    const d = await api<{ ask: Card[]; done: Card[]; work: Card[]; undo: number }>(p, "/api/deck");
    const cards = [...d.ask, ...d.done];
    // A card that left the deck, or came back with something new, needs no hiding any more.
    gone.value = Object.fromEntries(Object.entries(gone.value).filter(([id, u]) => cards.some((c) => c.id === id && c.updated === u)));
    deck.value = { cards, asking: d.ask.length, working: d.work.length, undo: d.undo };
    problem.value = "";
    p.host.badge?.(p.app, d.ask.length);
  } catch (e) {
    problem.value = (e as Error).message;
  }
}

let readers = 0;
let timer = 0;
/** Keeps the deck current while [on]. */
export function useDeck(p: Props, on: boolean) {
  useEffect(() => {
    if (!on) return;
    if (!readers++) {
      const go = async () => {
        if (!document.hidden) await load(p);
        if (readers) timer = window.setTimeout(go, POLL_MS);
      };
      void go();
    }
    return () => void (--readers || clearTimeout(timer));
  }, [on]);
}

let noticeTimer = 0;
function say(text: string, undo?: () => void, secs = 4) {
  clearTimeout(noticeTimer);
  notice.value = { text, undo };
  noticeTimer = window.setTimeout(() => (notice.value = null), secs * 1000);
}
const hide = (c: Card) => (gone.value = { ...gone.value, [c.id]: c.updated });
function back(c: Card) {
  const { [c.id]: _, ...rest } = gone.value;
  gone.value = rest;
}

/** Hides [c], does [path] and says [done]; [c] is back with the reason if it failed, or on Undo (not once it went out). */
async function act(p: Props, c: Card, [path, body]: [string, object], done: string) {
  hide(c);
  try {
    const { id } = await api<{ id?: string }>(p, path, { chat: c.id, ...body });
    const undo = async () => {
      notice.value = null;
      try {
        const { ok } = id ? await api<{ ok: boolean }>(p, "/api/undo", { id }) : await api<{ ok: boolean }>(p, "/api/show", { chat: c.id });
        if (ok) back(c);
        say(ok ? "Taken back" : "Too late, it already went out");
      } catch (e) {
        say((e as Error).message);
      }
    };
    // Half a second less than the PC holds it: an Undo on screen still works.
    say(done, () => void undo(), id ? Math.max(1, (deck.value?.undo ?? 6) - 0.5) : 5);
  } catch (e) {
    back(c);
    say((e as Error).message);
  }
}

/** The right, left and up swipes. */
export function swipe(p: Props, c: Card, dir: Exclude<Dir, "down">) {
  if (dir === "up") return act(p, c, ["/api/later", { updated: c.updated }], "Back in 4 hours");
  if (dir === "left") return c.running ? act(p, c, ["/api/stop", {}], `Stopping ${c.name}`) : act(p, c, ["/api/clear", { updated: c.updated }], "Put away. The chat is kept");
  if (c.ask) return act(p, c, ["/api/answer", { ask: c.ask.id, yes: true }], `Allowing it for ${c.name}`);
  return act(p, c, ["/api/send", { text: c.reply }], `Sending to ${c.name}`);
}

/** The user's own words: a message, or a no to a permission request with what to do instead. */
export const write = (p: Props, c: Card, text: string) =>
  c.ask ? act(p, c, ["/api/answer", { ask: c.ask.id, yes: false, reason: text }], `Telling ${c.name} no`) : act(p, c, ["/api/send", { text }], `Sending to ${c.name}`);

export const turns = async (p: Props, c: Card) => (await api<{ turns: Turn[] }>(p, `/api/chat?id=${encodeURIComponent(c.id)}`)).turns;

/** Everything a permission request asks for: what a yes says yes to, nothing left out. */
export const requestText = (a: Ask) =>
  Object.entries(a.input)
    .map(([k, v]) => `${k}: ${typeof v === "string" ? v : JSON.stringify(v, null, 1)}`)
    .join("\n");
export const question = (c: Card) => c.needs || c.detail || "No summary. Tap to read the conversation.";
