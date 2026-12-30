/**
 * The desktop's host (powos-shell, docs/DESKTOP-SHELL.md): the same Bridge as the phone's, over the same native
 * transport (bridge.ts native()). What powos-shell does natively: apps (.desktop files, KSycoca), windows, the store,
 * the theme (Omarchy's), PowOS AI's chat (`powos manager`), the glass (KWin's blur, over the native port). What it
 * keeps here, in the page, over its store: home's layout and the recent apps. What a desktop doesn't have: the soft
 * keyboard (the compositor's input method), Android's widget screens - those resolve as no-ops.
 */
import type { App, Bridge, Home, HomeItem } from "../types.ts";
import { homeLayout } from "./layout.ts";

const HOME = "desktop-home";
/** The dock's pins before the user pins any: the desktop's own core apps, those installed. */
const DOCK_DEFAULT = ["l:org.kde.konsole", "l:org.kde.dolphin", "l:firefox", "l:chromium", "l:org.kde.kate", "l:systemsettings"];
const RECENT = "desktop-recent";

/**
 * About 180 px a cell, 4 columns or more: a desktop's grid is measured in desktop pixels. At the phone's ~100 px this
 * box's 5120 px screen came out 51 columns, and the one starter widget's 3x2 tile was 276x182 - a phone tile lost on
 * 5 megapixels (the baseline's 01-desktop-home.png). At 180 px the same tile is ~540x360, an ultrawide is 28 columns
 * by 7 rows and the portrait screen 8 by 14 - both read as a desktop without a count of their own.
 */
const CELL = 180;
const columnsFor = (width: number) => Math.max(4, Math.round(width / CELL));
/** The rows those columns leave on a screen this tall - grid.tsx lays home out in square cells (laidOut). */
const rowsFor = (width: number, height: number) => Math.max(2, Math.floor(height / (width / columnsFor(width))));

/**
 * The tiles a fresh desktop ships, widest first: the share of the grid's columns each takes, its floor in columns and
 * its ceiling. ONLY what this host can answer today - PowOS AI's work board (ui/agents.tsx, the manager over the
 * native port) and the apps you have opened (usage.recent, kept in this host's own store). An app's island is not
 * here: it would read "not installed" on a machine without that app (the user, 12-14), and an island is named for a
 * registry widget this host cannot enumerate. A clock, the window list, system status and notifications belong on
 * this screen too and are not here either - none of them has a panel face or a bridge call yet (docs/DESKTOP-SHELL.md).
 *
 * The ceilings matter as much as the shares. Stretched to fill a 5120 px screen the two tiles came out 2141x950 and
 * 1606x950 and read as two enormous empty rectangles on a machine with no agent running and nothing opened yet
 * (shots/layout/probe-uw-stretched-tiles.png) - worse than the corner tile they replaced. A tile is as big as its
 * content can honestly fill, and [has] says whether there is any content for it at all: ui/recentwidget.tsx draws an
 * entirely blank tile with no recent apps, and a blank rectangle is not what a new desktop should open on.
 */
const STARTERS: { name: string; share: number; min: number; max: number; has: (recent: string[]) => boolean }[] = [
  { name: "agents", share: 0.3, min: 4, max: 8, has: () => true },
  { name: "recents", share: 0.22, min: 3, max: 6, has: (recent) => recent.length > 0 },
];

/** The starters with something to show, packed left to right with a free column between them, into rows. */
function bands(columns: number, recent: string[]) {
  const rows: [string, number][][] = [[]];
  for (const { name, share, min, max } of STARTERS.filter((t) => t.has(recent))) {
    const w = Math.max(min, Math.min(max, Math.round(columns * share)));
    const row = rows[rows.length - 1];
    const used = row.reduce((n, [, taken]) => n + taken + 1, 0);
    if (used + w > columns && row.length) rows.push([]);
    rows[rows.length - 1].push([name, Math.min(w, columns)]);
  }
  return rows;
}

/**
 * A first home: those tiles, as big as a desktop widget should be, in the MIDDLE of the screen. The old one shipped a
 * single 3x2 agents tile into the top-left corner of a 51-column grid - 93% bare wallpaper, which is the whole of
 * "super super trash" (the user, 2026-12-30). Centring the band is what makes the first frame read as composed
 * rather than abandoned; it is still only tiles that work, so nothing on it is a promise the host cannot keep.
 */
function firstHome(recent: string[]): Home {
  const columns = columnsFor(innerWidth);
  const rows = rowsFor(innerWidth, innerHeight);
  const band = bands(columns, recent);
  // Each tile three rows short of the screen, and the whole band centred in what is left.
  const h = Math.max(2, Math.min(4, rows - 3));
  const top = Math.max(0, Math.floor((rows - (band.length * h + band.length - 1)) / 2));
  const items: HomeItem[] = [];
  band.forEach((row, r) => {
    const across = row.reduce((n, [, w]) => n + w + 1, -1);
    let x = Math.max(0, Math.floor((columns - across) / 2));
    for (const [name, w] of row) {
      items.push({ key: `panel:${name}`, kind: "panel", name, page: 1, cell: { x, y: top + r * (h + 1), w, h }, resizable: true, minSize: [2, 1], size: [w, h] });
      x += w + 1;
    }
  });
  return { columns, pages: [1], items };
}

export function desktop(n: Bridge): Bridge {
  const listeners = new Map<string, Set<(d: any) => void>>();
  const emit = (event: string, data: unknown) => listeners.get(event)?.forEach((h) => h(data));
  let apps: App[] = [];
  let recent: string[] = [];
  const home: Home = { columns: 6, pages: [1], items: [] };
  const layout = homeLayout(home, () => (n.store.set(HOME, home), emit("home.changed", null)), () => apps);
  // Home and the recent list from the store before the first answer (a fresh desktop: firstHome).
  const ready = (async () => {
    const [saved, list, last] = await Promise.all([n.store.get<Home>(HOME), n.apps.list().catch(() => []), n.store.get<string[]>(RECENT)]);
    apps = list;
    recent = Array.isArray(last) ? last : [];
    Object.assign(home, saved && Array.isArray(saved.items) ? saved : firstHome(recent));
    fit();
  })();
  /**
   * The columns for this width. A tile keeps its SHARE of the grid across the change - the same widget is a third of
   * the width on the ultrawide and a third of the width on the portrait screen beside it - instead of being dropped
   * for the grid's arrange to re-place. Dropping it is how a first home laid out in the middle of a 28-column screen
   * came back packed into the top-left corner: the surface is narrow for a moment while the host sizes its window,
   * every cell past the edge is nulled, and arrange fills from (0, 0) and never undoes that.
   */
  function fit(): boolean {
    const cols = columnsFor(innerWidth);
    const was = home.columns;
    if (was === cols) return false;
    home.columns = cols;
    for (const i of home.items) {
      if (!i.cell) continue;
      const w = Math.max(1, Math.min(cols, Math.round((i.cell.w * cols) / was)));
      i.cell = { ...i.cell, w, x: Math.max(0, Math.min(cols - w, Math.round((i.cell.x * cols) / was))) };
    }
    return true;
  }
  addEventListener("resize", async () => {
    // Qt can resize its surface while the native store is still loading.
    await ready;
    if (fit()) (n.store.set(HOME, home), emit("home.changed", null));
  });
  const after =
    <A extends unknown[], R>(f: (...a: A) => Promise<R>) =>
    async (...a: A) => (await ready, f(...a));
  n.on("apps.changed", async () => (apps = await n.apps.list()));
  const none = async () => {};
  return {
    ...n,
    // powos-shell has no automations runner yet (Settings > automations says so; the phone's runs in its app).
    automations: undefined,
    host: "powos",
    apps: {
      ...n.apps,
      list: async () => (apps = await n.apps.list()),
      launch: async (key) => {
        await ready;
        await n.apps.launch(key);
        recent = [key, ...recent.filter((k) => k !== key)].slice(0, 30);
        n.store.set(RECENT, recent);
      },
    },
    usage: { recent: async (limit) => (await ready, recent.slice(0, limit)) },
    store: {
      ...n.store,
      get: async <T>(name: string) => {
        const v = await n.store.get<T>(name);
        if (name !== "dock" || v != null) return v;
        await ready;
        return DOCK_DEFAULT.filter((k) => apps.some((a) => a.key === k)) as T;
      },
    },
    home: {
      get: after(layout.get),
      place: after(layout.place),
      add: after(layout.add),
      remove: after(layout.remove),
      group: after(layout.group),
      arrange: after(layout.arrange),
      addPanel: after(layout.addPanel),
    },
    // No Android widget screens or pages here (OWL widgets need the engine's JS port: docs/DESKTOP-SHELL.md).
    // metrics: the font sizes OWL widgets measure for Android's widget engine - none here (it rejected every load).
    widgets: { ...n.widgets, screen: async () => ({ key: null }), closeScreen: none, page: none, metrics: none },
    keyboard: { show: none, hide: none },
    haptics: { tick: none, confirm: none },
    // Dictation on the desktop is round 2 (the GPU box's speech, as the phone's GpuSpeech): the pill shows no mic.
    speech: { start: async () => "unavailable" as const, stop: none, cancel: none, hold: none, warm: none, quiet: none },
    on: (event, handler) => {
      const off = n.on(event, handler);
      if (!listeners.has(event)) listeners.set(event, new Set());
      listeners.get(event)!.add(handler);
      return () => (off(), listeners.get(event)?.delete(handler));
    },
  };
}
