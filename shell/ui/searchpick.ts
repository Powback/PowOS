/**
 * The launcher's keyboard highlight: the one search result the arrow keys stand on and Enter opens (the user,
 * 2026-12-30, on the desktop shell: "the menu and UI and like the widgets and everything"). A desktop launcher is
 * driven from the keyboard - you type, you arrow down, you press Enter, you never leave the home row - and nothing in
 * the shell could be picked without a finger before this.
 *
 * It is the shared launcher that learns it, not a desktop copy of it: drawer.tsx's own rows carry the mark, and a
 * keyboard on the phone (a dock, a Bluetooth one) moves through the very same rows.
 *
 * The order is READ FROM THE RESULTS LIST, never worked out again here: each section in the DOM, reversed when the
 * list reads bottom-up (drawer.tsx data-order), and each section's rows in their own order - which is rank order,
 * best first, for the apps' grid (shell.css wraps it upward, so the best tile sits nearest the pill either way). So
 * index 0 is always the best match, the row a plain Enter opens, and a row added to the list needs no change here.
 */
import { effect, signal } from "@preact/signals";
import { query } from "../state.ts";

/** An openable row anywhere in the results (drawer.tsx: the apps' tiles, a group's rows, the hints, the web row). */
const ROW = "[data-search-result]";

/** The highlighted row's id, null: none - Enter opens the best match, as it did before any of this. */
export const picked = signal<string | null>(null);

/** The results' rows in the order they are read on screen, best match first. */
export function pickOrder(): HTMLElement[] {
  const list = document.querySelector<HTMLElement>(".drawer-list.results");
  const inner = list?.querySelector<HTMLElement>(".launcher-search-results");
  if (!list || !inner) return [];
  const sections = [...inner.children] as HTMLElement[];
  const read = list.dataset.order === "bottom-up" ? [...sections].reverse() : sections;
  return read.flatMap((s) => (s.matches(ROW) ? [s] : [...s.querySelectorAll<HTMLElement>(ROW)]));
}

/** [picked] as an element, null: nothing picked or the row it named is gone (a later keystroke's results). */
export function pickedRow(): HTMLElement | null {
  const id = picked.peek();
  return id == null ? null : (pickOrder().find((el) => el.dataset.searchResult === id) ?? null);
}

/** Highlights [el] (null: nothing) and keeps it in view - the list scrolls under it, the page never does. */
export function setPick(el: HTMLElement | null) {
  picked.value = el?.dataset.searchResult ?? null;
  markPick();
  el?.scrollIntoView({ block: "nearest" });
}

/**
 * Draws the highlight on the row [picked] names, on the element itself (shell.css [data-sel]) - a row is memoised on
 * what it shows (drawer.tsx sameRow), so a pick is no reason to render it again. Called after every render of the
 * list: a source that answers late brings its rows in without taking the highlight off the row the keyboard is on.
 */
export function markPick() {
  const id = picked.peek();
  for (const el of document.querySelectorAll<HTMLElement>(`.drawer-list.results ${ROW}[data-sel]`))
    if (el.dataset.searchResult !== id) delete el.dataset.sel;
  const el = pickedRow();
  if (el) el.dataset.sel = "";
}

// What's typed changed: these are other results, picked again from nothing (the best match is Enter's again).
queueMicrotask(() => effect(() => void (query.value, (picked.value = null))));

/**
 * Opens the highlighted row by clicking it: its own handler runs, so Enter opens exactly what the mouse opens - a
 * setting's quick page, an app, the web row - and no second way to open a result exists. False: nothing was picked.
 */
export function openPick(): boolean {
  const el = pickedRow();
  if (!el) return false;
  el.click();
  return true;
}
