/**
 * The shade walked with a keyboard - the desktop's only (ui/notifications.tsx calls this while the panel is open on
 * powos-shell; a thumb needs no focus ring, so the phone never arms it).
 *
 * The cards are the phone's own `.notif` tiles: nothing is added to them here but a tabindex, so the panel's markup
 * and its touch behaviour are exactly what they were. ArrowDown / ArrowUp move a roving focus through the cards the
 * panel is showing, Home / End jump to the ends, Enter opens the focused one (its tap action, as its icon does),
 * Delete or Backspace dismisses it (its gap closing on the spring, as a slide away does), and Escape shuts the shade.
 * While a reply field has the focus every key is the field's, except Escape.
 */
import { useEffect, type MutableRef } from "preact/hooks";
import { powos } from "../bridge.ts";
import { notif } from "../state.ts";
import { closeGap } from "./notifmotion.ts";

/** The cards a key walks: every notification card on screen, never the "allow the launcher..." row. */
const CARDS = ".notif:not(.notif-access)";

const cards = (root: HTMLElement) => [...root.querySelectorAll<HTMLElement>(CARDS)].filter((c) => c.offsetParent !== null);

/** The focus moved [dir] cards (from the end it came in at, with nothing focused yet); the rest leave the tab order. */
function move(root: HTMLElement, dir: number, to?: number) {
  const list = cards(root);
  if (!list.length) return;
  const here = list.indexOf((document.activeElement as HTMLElement | null)?.closest<HTMLElement>(CARDS) as HTMLElement);
  const want = to ?? (here < 0 ? (dir > 0 ? 0 : list.length - 1) : here + dir);
  const next = list[Math.max(0, Math.min(list.length - 1, want))];
  for (const c of list) c.tabIndex = c === next ? 0 : -1;
  next.focus({ preventScroll: true });
  next.scrollIntoView({ block: "nearest" });
}

/** The focused card's notification (ui/notifications.tsx Card writes its key on the tile), or none. */
function focused(root: HTMLElement): { card: HTMLElement; key: string } | null {
  const card = (document.activeElement as HTMLElement | null)?.closest<HTMLElement>(CARDS);
  const key = card?.dataset.key;
  return card && key && root.contains(card) ? { card, key } : null;
}

/** Enter: the card's own tap action, and the shade goes (ui/notifications.tsx openNotif). */
function open(root: HTMLElement) {
  const at = focused(root);
  if (!at) return false;
  powos.notifications.open(at.key);
  notif.value = false;
  return true;
}

/** Delete: dismissed where it stands - the cards under it close its gap on the spring, as a slide away does. */
function dismiss(root: HTMLElement) {
  const at = focused(root);
  if (!at) return false;
  const after = cards(root)[cards(root).indexOf(at.card) + 1];
  closeGap(at.card, () => powos.notifications.dismiss(at.key));
  after?.focus({ preventScroll: true });
  return true;
}

const KEYS: Record<string, (root: HTMLElement) => boolean | void> = {
  ArrowDown: (root) => move(root, 1),
  ArrowUp: (root) => move(root, -1),
  Home: (root) => move(root, 1, 0),
  End: (root) => move(root, -1, Infinity),
  Enter: open,
  Delete: dismiss,
  Backspace: dismiss,
};

/** Typing somewhere (a card's reply field, the search): the key is the field's, not the shade's - but Escape shuts it. */
const typing = (t: EventTarget | null) => t instanceof HTMLInputElement || t instanceof HTMLTextAreaElement;

export function useNotifKeys(panelEl: MutableRef<HTMLDivElement | null>, on: boolean) {
  useEffect(() => {
    if (!on) return;
    const key = (e: KeyboardEvent) => {
      const root = panelEl.current;
      if (!root) return;
      if (e.key === "Escape") return void ((notif.value = false), e.preventDefault());
      if (typing(e.target)) return;
      const run = KEYS[e.key];
      if (run && run(root) !== false) e.preventDefault();
    };
    addEventListener("keydown", key);
    return () => removeEventListener("keydown", key);
  }, [on]);
}
