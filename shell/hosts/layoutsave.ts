/**
 * The previous home layout, one tap back (the user, 12-01: "set up a home screen ... optimized for my own workflows" -
 * a whole new layout is put in, so the one it replaced must come back as easily). Whatever rearranges home as a whole
 * (tools/phone/verify/home-workflows-apply.sh, a future "suggest a layout") saves it first into the store
 * "home.layout.previous": the host's layout (folded cells), the wide screen's stores and the dock's pins. Settings >
 * style > home "previous layout" restores it - and saves the layout it replaces, so a restore is undone the same way.
 *
 * Restoring goes through the host's own bridge (hosts/wide.ts hostBridge: folded cells, no reflow) and writes the
 * stores back as they were, then reloads home so wide.ts reads them again. Only apps and folders added since are
 * taken off; a widget is never removed (the host deletes its file with it), and nothing that was there is re-made.
 */
import type { Bridge, Cell, Home } from "../types.ts";

export const PREVIOUS = "home.layout.previous";
/** The wide screen's own state (hosts/wide.ts, flowsync.ts): part of the layout as much as the host's cells. */
const STORES = ["home.wide", "home.flow", "home.stacks"] as const;

export interface SavedLayout {
  v: 1;
  at: number;
  /** What replaced it, in words ("workflow layout", "restored"). */
  why: string;
  home: Home;
  stores: Record<string, unknown>;
  dock: string[] | null;
}

export const isSaved = (s: unknown): s is SavedLayout =>
  !!s && typeof s === "object" && (s as SavedLayout).v === 1 && Array.isArray((s as SavedLayout).home?.items);

/** This home as it is now (host cells + stores + dock). */
export async function snapshot(n: Bridge, why: string): Promise<SavedLayout> {
  const stores: Record<string, unknown> = {};
  for (const k of STORES) stores[k] = await n.store.get(k).catch(() => null);
  const dock = await n.store.get<string[]>("dock").catch(() => null);
  return { v: 1, at: Date.now(), why, home: await n.home.get(), stores, dock: Array.isArray(dock) ? dock : null };
}

/** What a restore does to [now] to get [saved] back: pure (shell/test/layoutsave.test.ts). */
export function restorePlan(saved: SavedLayout, now: Home) {
  const keep = new Set(saved.home.items.map((i) => i.key));
  const here = new Set(now.items.map((i) => i.key));
  return {
    remove: now.items.filter((i) => !keep.has(i.key) && (i.kind === "app" || i.kind === "folder")).map((i) => i.key),
    place: saved.home.items.filter((i) => i.cell && here.has(i.key)).map((i) => [i.key, i.cell as Cell, i.page] as const),
  };
}

/** Puts [saved] back through the host [n] (hostBridge); the layout it replaces is saved first. Then reload home. */
export async function restore(n: Bridge, saved: SavedLayout) {
  const before = await snapshot(n, "restored");
  const p = restorePlan(saved, before.home);
  for (const key of p.remove) await n.home.remove(key).catch(() => undefined);
  for (const [key, cell, page] of p.place) await n.home.place(key, cell, page).catch(() => undefined);
  for (const k of STORES) await n.store.set(k, saved.stores[k] ?? null).catch(() => undefined);
  if (saved.dock) await n.store.set("dock", saved.dock).catch(() => undefined);
  await n.store.set(PREVIOUS, before);
}
