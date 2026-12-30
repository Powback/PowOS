/**
 * Edit mode's bar (the Compose launcher's home menu, slimmed): "+ widget" opens one picker of everything that can go on
 * home; "+ app" the drawer's list, a tap puts that app on the page in view; "theme" a strip of swatches, each in its own
 * colors, the picked one framed - a tap recolors everything at once; done. Up while editing (state.ts editing), at the foot of the screen under the home pages.
 */
import { addToHome } from "./powtiles.ts";
import { useEffect, useRef, useState } from "preact/hooks";
import type { ComponentChildren } from "preact";
import { signal } from "@preact/signals";
import { powos } from "../bridge.ts";
import { tick } from "./haptics.ts";
import { carry, editing, home, page, pages } from "../state.ts";
import { act, openScreen } from "../screens.ts";
import { AppWidgetPicker, picker } from "./appwidget.tsx";
import { useHostCaps, type Cap } from "./hostcaps.ts";
import { Icon } from "./icons.tsx";
import { geometry, placeNew, placeNewCells, storedRows } from "./grid.tsx";
import { hasRecentsWidget, recentsSpot } from "./recentwidget.tsx";
import { footAim, footBelow, pillBelow, SEARCH_KEY, hasSearchWidget, putBackInBar, undockSearch } from "./searchwidget.tsx";
import { startNewApp } from "./appbuild.tsx";
import { AppList, findApps } from "./drawer.tsx";
import { Pill, type MicTarget } from "./bar.tsx";
import { dropKeyboard } from "./keyboard.ts";
import type { App, AppWidgetProvider, ThemeChoice, ThemeColors } from "../types.ts";

const themes = signal<ThemeChoice[]>([]);
const picked = signal<string | null>(null);
const agent = signal<string | null>(null);
/** What adding an Android widget came to, when it didn't simply land on home. */
const note = signal<string | null>(null);

powos.on("appwidgets.failed", () => (note.value = "the widget wasn't added"));

/** An Android widget picked: it goes in the first free spot at its size (Android may ask the user first). */
async function addAppWidget(p: AppWidgetProvider) {
  picker.value = false;
  note.value = null;
  const spot = placeNew(p.sizeDp[0], p.sizeDp[1]);
  const r = await powos.appWidgets.add(p.provider, spot.page, spot.cell, spot.width, spot.height).catch(() => "failed");
  if (r === "failed") note.value = `couldn't add ${p.label}`;
}

// Null while there is no theme (a desktop host before/without an Omarchy theme, types.ts theme): none picked yet.
powos.on("theme.changed", (t: ThemeColors | null) => (picked.value = t?.name ?? null));

/** The swatch colors a theme shows: its accents in a row, as ThemeSwatch (Setup.kt). */
const ACCENTS = ["accent", "red", "yellow", "green", "magenta"];

function Swatch({ theme }: { theme: ThemeChoice }) {
  const c = theme.colors;
  const on = theme.name === picked.value;
  return (
    <button
      type="button"
      class={`swatch ${on ? "on" : ""}`}
      style={{ background: c.background, color: c.foreground }}
      onClick={() => {
        picked.value = theme.name;
        try {
          localStorage.setItem(POP_KEY, String(Date.now()));
        } catch {
          // Only the fallback above needs it.
        }
        powos.theme.pick(theme.name);
      }}
    >
      <span class="swatch-name">{theme.title.toLowerCase()}</span>
      <span class="swatch-bars">
        {ACCENTS.map((k) => (
          <i style={{ background: c[k] ?? "gray" }} />
        ))}
      </span>
    </button>
  );
}

/** The theme popover (the bar's "theme"): open or not. */
const themesOpen = signal(false);

/**
 * A theme picked moments ago, and the page loaded anew since (an older app relaunched home on every pick - the system
 * palette's overlay): edit mode and the popover as they were, so trying several themes goes on where it was.
 */
const POP_KEY = "powos.themePop";
let reopen = false;
try {
  // Home's page only (every page loads this module).
  if (!new URLSearchParams(location.search).get("mode")) {
    const at = Number(localStorage.getItem(POP_KEY));
    localStorage.removeItem(POP_KEY);
    if (at && Date.now() - at < 15000) {
      reopen = true;
      editing.value = true;
    }
  }
} catch {
  // No local storage: nothing to restore.
}

/** A tile carried that isn't the search widget (the sheet gives way for it). */
const carriedAway = () => !!carry.value && carry.value.item?.key !== SEARCH_KEY;

/**
 * What the "+ widget" picker offers besides Android's widgets (ui/appwidget.tsx AppWidgetPicker heads its list with
 * these, and PowOS apps' widgets): the shell's own widgets, the stores, and new ones made with the coding agent.
 *
 * Every card here is checked against the host first (ui/hostcaps.ts): a card whose widget this host cannot fill is
 * not drawn at all. On powos-shell the terminal card, the widget store and the AUR store were dead clicks and the
 * Android row said "no widgets" over an empty list (the desktop baseline, 2026-12-30) - a picker that offers four
 * things and means one is worse than a picker that offers one.
 */
/** A card in the picker: what it is, the tile it lands on, and the host area it needs (none: the page can fill it). */
type Add = {
  key: string;
  label: string;
  desc: string;
  preview: ComponentChildren;
  /** Its tile in cells: on a phone, and on a desktop screen (hosts/desktop.ts: ~180 px a cell, 14x7 at 2560). */
  cells: [number, number];
  desk?: [number, number];
  /** Any one of these host areas answers: no card without one. */
  caps?: Cap[];
  add: () => void;
};

const onDesk = () => document.documentElement.dataset.mode === "desktop";
const hasPanel = (name: string) => home.value.items.some((i) => i.key === `panel:${name}`);

/**
 * The desktop's own panels (ui/deskpanels.tsx). Offered on the desktop only: the phone shows all of this in its
 * status bar, its control centre and PowOS AI's pages already, and this is the screen that has nothing. The faces
 * themselves are host-agnostic, so a layout that carries one anywhere still draws.
 */
const PANELS: Omit<Add, "add">[] = [
  { key: "clock", label: "clock", desc: "the time and the date, in your lock screen's clock", preview: <span class="aw-glyph">12:30</span>, cells: [4, 2], desk: [4, 2] },
  { key: "status", label: "network", desc: "Wi-Fi, Bluetooth, the next alarm - the status bar's own icons", preview: <span class="aw-glyph"><Icon name="wifi" /></span>, cells: [2, 1], desk: [3, 2], caps: ["status"] },
  { key: "power", label: "power", desc: "the battery, and which power profile this machine runs", preview: <span class="aw-glyph"><Icon name="battery" /></span>, cells: [2, 1], desk: [3, 2], caps: ["battery", "power"] },
  { key: "media", label: "now playing", desc: "what is playing, with its controls", preview: <span class="aw-glyph"><Icon name="musicNote" /></span>, cells: [4, 2], desk: [5, 1], caps: ["media"] },
  { key: "fleet", label: "fleet", desc: "every host's units: what runs, what sleeps, what drifted", preview: <span class="aw-glyph">▰ ▰ ▱</span>, cells: [4, 3], desk: [5, 4] },
  { key: "agents", label: "agents", desc: "your coding agents: what each is on, asks to allow", preview: <span class="aw-glyph">◐ ● ○</span>, cells: [4, 2], desk: [5, 3] },
];

/** A panel card: it lands on a desktop-sized tile on the desktop and a phone-sized one on the phone. */
const panelAdd = (p: Omit<Add, "add">): Add => ({
  ...p,
  add: () => {
    const [w, h] = (onDesk() && p.desk) || p.cells;
    const spot = placeNewCells(w, h);
    void powos.home.addPanel(p.key, spot.page, spot.cell);
  },
});

/** The lowest free full-width row of the page in view (the search bar and the recent apps are rows, not tiles). */
function fullRow() {
  const n = pages.value[page.value] ?? 1;
  return recentsSpot(n, storedRows(geometry.value) || 6) ?? placeNewCells(home.value.columns, 1);
}

/** The search pill's cards: onto home, into home's foot, or back into the bar - whichever it is not now. */
function searchAdds(): Add[] {
  const pill = <span class="aw-pill-preview">search</span>;
  if (hasSearchWidget())
    return [{ key: "search", label: "search bar", desc: "on home now: put it back in the bar", preview: pill, cells: [1, 1], add: () => void putBackInBar() }];
  const below = pillBelow();
  return [
    {
      key: "search",
      label: "search bar",
      desc: "the search pill as a widget: move it anywhere on home",
      preview: pill,
      cells: [1, 1],
      // A full-width row (the pill is as wide as its cells): the lowest free row of the page on screen.
      // Docked on this screen it leaves the dock for the grid (searchwidget.tsx undockSearch, logged).
      add: () => {
        const spot = fullRow();
        undockSearch(spot.page, spot.cell).catch(() => (note.value = "the search widget needs the app updated"));
      },
    },
    {
      key: "search-foot",
      label: below ? "search above the dock" : "search under the dock",
      desc: below ? "the pill back over the dock" : "the pill in home's foot, below the dock",
      preview: <span class={`aw-foot-preview ${below ? "" : "below"}`}><i /><span class="aw-pill-preview">search</span></span>,
      cells: [1, 1],
      add: () => (footBelow.value = below ? "0" : "1"),
    },
  ];
}

/** Every card this host can fill, in the picker's order: the panels (desktop), search, recents, the terminal. */
function shellAdds(have: Set<Cap>): Add[] {
  const out: Add[] = [];
  for (const p of PANELS)
    if (!hasPanel(p.key) && (!p.caps || p.caps.some((c) => have.has(c))) && (onDesk() || p.key === "agents")) out.push(panelAdd(p));
  out.push(...searchAdds());
  if (!hasRecentsWidget())
    out.push({
      key: "recents",
      label: "recent apps",
      desc: "the apps you opened lately",
      preview: <span class="aw-glyph">▢ ▢ ▢</span>,
      cells: [1, 1],
      add: () => {
        const spot = fullRow();
        powos.home.addPanel("recents", spot.page, spot.cell);
      },
    });
  // The terminal: the same built-in the widget store offers (screens.tsx Store "built in"), added through screens.act.
  // A host whose screens reject (powos-shell: no screen service and no pty) never shows the card - it did nothing at
  // all there, which is the dead click the baseline found.
  if (have.has("screens"))
    out.push({ key: "terminal", label: "terminal", desc: "a shell in ~ · 6x4 · tap one to type", preview: <span class="aw-glyph">&gt;_</span>, cells: [6, 4], add: () => void act("store", "terminal") });
  return out;
}

/** The makers and the stores under the cards: each one only where the host answers for it. */
function Chips({ have, run }: { have: Set<Cap>; run: (f: () => void) => () => void }) {
  const who = (agent.value ?? "an agent").toLowerCase();
  const chip = (label: string, f: () => void) => (
    <button type="button" class="sheet-item" key={label} onClick={run(f)}>
      {label}
    </button>
  );
  return (
    <div class="sheet-items">
      {have.has("agents") && chip(`new widget with ${who}`, () => void powos.agents.newWidget())}
      {/* PowOS AI builds a PowOS app in its own chat thread (ui/appbuild.tsx); another agent, in a terminal. */}
      {have.has("agents") && chip(`new app with ${who}`, () => (agent.value === "PowOS AI" ? startNewApp() : void powos.agents.newApp()))}
      {have.has("screens") && chip("widget store", () => openScreen("store"))}
      {have.has("screens") && chip("AUR app store", () => openScreen("aur"))}
    </div>
  );
}

/** The areas the cards above ask about - probed once per page, together, so the catalogue draws in one go. */
const CARD_CAPS: Cap[] = ["agents", "battery", "media", "power", "screens", "status"];

/**
 * The picker's head: PowOS's own widgets as cards like every app's (a "PowOS" group), found by the picker's search
 * too ("search" found nothing when they were plain lines hidden while typing), then the makers and the stores.
 * [q]: the picker's search, lowercased.
 */
function ShellAdds({ done, q }: { done: () => void; q: string }) {
  const have = useHostCaps(CARD_CAPS);
  const run = (f: () => void) => () => {
    done();
    f();
  };
  // Nothing until every probe is in: a card that appears and then disappears is worse than a beat of nothing.
  if (!have) return null;
  const found = shellAdds(have).filter((w) => !q || `${w.label} ${w.desc} powos`.includes(q));
  return (
    <>
      {found.length > 0 && (
        <div class="aw-app">
          <div class="aw-app-head">
            <span class="aw-app-blank" />
            <span>PowOS</span>
          </div>
          <div class="aw-row">
            {found.map((w) => (
              <button type="button" class="aw-provider" key={w.key} onClick={run(w.add)}>
                <span class="aw-preview">{w.preview}</span>
                <span class="aw-label">{w.label}</span>
                <span class="aw-desc muted">{w.desc}</span>
              </button>
            ))}
          </div>
        </div>
      )}
      {!q && <Chips have={have} run={run} />}
    </>
  );
}

/** The "+ app" picker: open or not. */
const appPicker = signal(false);

/** On home already: on a page or in a folder (adding it again would move it there). */
const onHome = (app: App) => home.value.items.some((i) => i.app === app.key || i.apps?.some((a) => a.app === app.key));

/**
 * "+ app": the drawer's list and its search (drawer.tsx AppList, bar.tsx Pill: the drawer's own, not a copy). A tap puts
 * that app on the page in view at its first free cell (grid.tsx placeNew: wide home's page too, hosts/wide.ts), and the
 * picker stays open for the next; one at a time, each placed on the layout the last one left.
 */
function AppPicker() {
  const [q, setQ] = useState("");
  const [said, setSaid] = useState("tap apps to add them to this page");
  const queue = useRef(Promise.resolve());
  const mic: MicTarget = { typed: () => q, heard: (full) => setQ(full) };
  const close = () => (dropKeyboard(), (appPicker.value = false));
  const stop = (e: Event) => e.stopPropagation();
  const place = (app: App) =>
    (queue.current = queue.current.then(async () => {
      if (onHome(app)) return setSaid(`${app.label.toLowerCase()} is on home already`);
      const spot = placeNewCells(1, 1);
      await addToHome(app.key, spot.page, spot.cell);
      home.value = await powos.home.get();
      tick();
      setSaid(`added ${app.label.toLowerCase()}`);
    }).catch(() => setSaid(`${app.label.toLowerCase()} wasn't added`)));
  return (
    <div class="aw-scrim" onClick={close} onPointerDown={stop} onTouchStart={stop}>
      <div class="aw-picker app-picker tile sheet" onClick={stop}>
        <div class="sheet-head">
          <span class="muted">{said}</span>
          <button type="button" class="sheet-done" onClick={close}>
            done
          </button>
        </div>
        <div class="drawer shown">
          <AppList found={q.trim() ? findApps(q) : null} onTap={place} />
        </div>
        <Pill target={mic} value={q} onInput={setQ} placeholder="search apps" autocomplete="off" autoCapitalize="off" spellcheck={false} />
      </div>
    </div>
  );
}

/** The theme popover over the bar: the host's themes as swatches, the picked one framed, and the way to settings. */
function ThemePop({ strip }: { strip: { current: HTMLDivElement | null } }) {
  const current = themes.value.find((t) => t.name === picked.value);
  const stop = (e: Event) => e.stopPropagation();
  return (
    <div class="theme-pop tile sheet pop" onPointerDown={stop} onTouchStart={stop}>
      <div class="sheet-row">
        <span class="muted">theme · {current?.title.toLowerCase()}</span>
        <button type="button" class="sheet-done" onClick={() => ((themesOpen.value = false), openScreen("settings"))}>
          settings
        </button>
      </div>
      <div class="swatches" ref={strip}>
        {themes.value.map((t) => (
          <Swatch key={t.name} theme={t} />
        ))}
        <button type="button" class="swatch browse" onClick={() => openScreen("themes")}>
          <span class="swatch-name">browse…</span>
        </button>
      </div>
    </div>
  );
}

/** The bar itself: "+ widget", "+ app", the theme button where there are themes, what the last add came to, done. */
function EditBar({ hasThemes }: { hasThemes: boolean }) {
  const stop = (e: Event) => e.stopPropagation();
  const opens = (f: () => void) => () => ((themesOpen.value = false), (note.value = null), f());
  return (
    <div class={`edit-sheet tile ${footAim.value === "bar" ? "drop-here" : ""}`} onPointerDown={stop} onTouchStart={stop}>
      <button type="button" class="edit-act" onClick={opens(() => (picker.value = true))}>
        + widget
      </button>
      <button type="button" class="edit-act" onClick={opens(() => (appPicker.value = true))}>
        + app
      </button>
      {hasThemes && (
        <button type="button" class={`edit-act ${themesOpen.value ? "on" : ""}`} onClick={() => (themesOpen.value = !themesOpen.value)}>
          theme
        </button>
      )}
      <span class="edit-note muted">{note.value ?? ""}</span>
      <button type="button" class="edit-act done" onClick={() => (editing.value = false)}>
        done
      </button>
    </div>
  );
}

/**
 * Edit mode's bar: one slim strip at the foot of the screen, where the search bar and the dock were - "+ widget"
 * (one picker: the shell's widgets, PowOS apps', Android's, the stores, new ones with the agent), the theme (a small
 * popover of swatches, with the settings), done. The pages stay in view and in reach above it.
 */
export function EditSheet() {
  const strip = useRef<HTMLDivElement>(null);
  const open = editing.value;
  useEffect(() => {
    if (!open) return;
    // Fresh each time it opens: themes download and get added, the agent can change.
    themesOpen.value = reopen;
    reopen = false;
    appPicker.value = false;
    // A host with no themes and no coding agent (powos-shell on a PC: "unsupported: theme.list" / "agents.default")
    // must not throw into the boot error log - the strip and the row simply have nothing to show. These two were the
    // only unhandled rejections edit mode produced on the desktop (baseline 2026-12-30).
    powos.theme.list().then((l) => (themes.value = l), () => (themes.value = []));
    powos.theme.get().then((t) => (picked.value = t?.name ?? null), () => {});
    powos.agents.default().then((a) => (agent.value = a), () => (agent.value = null));
  }, [open]);
  // The picked theme in view, as the Compose strip starts at it.
  useEffect(() => {
    strip.current?.querySelector<HTMLElement>(".swatch.on")?.scrollIntoView({ inline: "center", block: "nearest" });
  }, [themesOpen.value, themes.value.length]);
  // Out of the way while a tile is carried: the whole page is somewhere to drop it. Not for the search widget: the
  // sheet holds the bar's slot, where it's put back (searchwidget.tsx footAimAt).
  if (!open || carriedAway()) return null;
  // The picker in its place while it's open (over home, its own scrolling list).
  if (picker.value) return <AppWidgetPicker onPick={addAppWidget} head={(close, q) => <ShellAdds done={close} q={q} />} />;
  if (appPicker.value) return <AppPicker />;
  const stop = (e: Event) => e.stopPropagation();
  // No themes from this host: no strip to open, so no "theme" button either - a button whose popover would be empty
  // is a dead click (the desktop's, until the host grows theme.list). The phone's host answers, so it keeps it.
  const hasThemes = themes.value.length > 0;
  return (
    <>
      {themesOpen.value && hasThemes && <ThemePop strip={strip} />}
      <EditBar hasThemes={hasThemes} />
    </>
  );
}
