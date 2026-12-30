/**
 * The open windows as a launcher search source - the desktop's own, because only a desktop has windows the user has
 * to go back to. In desktop mode powos-shell IS the desktop (`powos-desktop-shell desktop on` turns plasmashell's
 * panels off), so without this a window behind another one is unreachable by name: the taskbar that used to find it
 * is gone.
 *
 * Nothing of the phone's is forked here. The rows go through the SAME SearchProvider registry, the same SearchResult
 * shape and the same group rendering the Android settings results use (ui/drawer.tsx SearchResults), so a window
 * reads as a list row under its app's icon exactly like a setting does. Only the source is new.
 *
 * The list is the host's ("windows.list" once, then "windows.changed" - services.cpp Windows, KWin through
 * libtaskmanager), kept in a signal here: window titles change on every tab switch, so a provider that asked the host
 * per keystroke would be both slow and wrong. The search itself is synchronous over that cache, which puts the rows
 * in the keystroke's own frame like the apps.
 */
import { signal } from "@preact/signals";
import { powos } from "./bridge.ts";
import type { DesktopWindow } from "./types.ts";
import type { SearchGroup, SearchProvider, SearchResult } from "./search.ts";

/** Only powos-shell serves a window list; the phone's host rejects "windows.list" (bridge.ts). */
export const hasWindowList = powos.host === "powos";

/** Every window the host knows, newest list first. Shared: a dock or a switcher can read the same one. */
export const openWindows = signal<DesktopWindow[]>([]);

let watching = false;
/** Starts following the host's list (once). Called when the provider is registered. */
export function watchWindows() {
  if (watching || !hasWindowList) return;
  watching = true;
  powos.on("windows.changed", (list: DesktopWindow[]) => (openWindows.value = Array.isArray(list) ? list : []));
  void powos.windows.list().then(
    (list) => (openWindows.value = list ?? []),
    () => undefined,
  );
}

/** The app a window belongs to, as a group: its icon and name, so its windows read as a list under one head. */
function groupOf(w: DesktopWindow, cache: Map<string, SearchGroup>): SearchGroup {
  const id = w.app || w.appName || "window";
  let group = cache.get(id);
  if (!group) cache.set(id, group = { id: `window:${id}`, label: w.appName || w.app || "Window", icon: w.icon || undefined });
  return group;
}

/** Where the window is, in the words the rest of the shell uses: "Minimised", "Page 2", "DP-3". */
function whereIs(w: DesktopWindow): string | undefined {
  const parts = [];
  if (w.minimized) parts.push("Minimised");
  if (w.onAllDesktops) parts.push("Every page");
  else if (typeof w.desktop === "number" && w.desktop >= 0) parts.push(`Page ${w.desktop + 1}`);
  if (w.screen) parts.push(w.screen);
  return parts.length ? parts.join(" · ") : undefined;
}

/** One row per open window. The title is the label, so typing part of it finds it; the app name matches too. */
export function windowResults(list: DesktopWindow[]): SearchResult[] {
  const groups = new Map<string, SearchGroup>();
  return list.map((w) => {
    const group = groupOf(w, groups);
    return {
      id: `window:${w.id}`,
      label: w.title || group.label,
      source: group.label,
      group,
      detail: whereIs(w),
      // The app's name matches a window whose title never says it ("~ : bash" is Konsole's); "window" lists them all.
      keywords: `${group.label} window open running`,
      open: () => void powos.windows.activate(w.id).catch(() => undefined),
      // A window already in front is the one you are looking at: the second action puts it away instead.
      action: w.active && !w.minimized
        ? { label: "Minimise", run: () => void powos.windows.minimize(w.id).catch(() => undefined) }
        : undefined,
    };
  });
}

/** The provider search.ts registers. Empty on a host with no windows, so the phone never sees a row. */
export function windowProvider(): SearchProvider {
  watchWindows();
  return { id: "windows", search: () => (hasWindowList ? windowResults(openWindows.value) : []) };
}
