/**
 * The desktop's home (index.html?mode=desktop, powos-shell's surface under every window: docs/DESKTOP-SHELL.md).
 *
 * It renders ui/home.tsx's Home - THE SAME COMPONENT THE PHONE RENDERS, whole. Not a desktop edition of it: the grid,
 * the pages, the pill and its launcher and chat, the dock, the switcher, the sheets, the screens are the phone's, and
 * anything that lands on home lands here the same day. The user, 2026-12-30: "it should use the same fucking shit".
 *
 * What is the desktop's own, and all that may live in this file:
 *  - the wallpaper under home (Plasma's desktop is below it, as it was, when powos-shell stops);
 *  - home's pages as KWin's virtual desktops (followDesktops), which the phone has no equivalent of;
 *  - the keyboard and KWin's launcher gesture ("/" , Ctrl+Space, org.powos.Shell /Launcher).
 * Everything else that should look different on a big screen is CSS under :root[data-mode="desktop"] (ui/desktop.css),
 * or a capability check in the shared component. A second copy of a phone component belongs in neither.
 */
import { useEffect } from "preact/hooks";
import { effect, signal } from "@preact/signals";
import { powos } from "../bridge.ts";
import type { GlassSource } from "../types.ts";
import { Home } from "./home.tsx";
import { DeskShade } from "./shade.tsx";
import { back, chatting, closeDrawer, drawer, launcherIsOverlay, openPanel, page, pages, pullKind } from "../state.ts";

// Its own stylesheet, here so the phone's pages never load it (hot.ts swaps it in place like the others).
const css = document.createElement("link");
css.rel = "stylesheet";
css.href = "./ui/desktop.css";
css.dataset.hot = "";
document.head.append(css);

/**
 * The home's own wallpaper while it runs: it owns the desktop (Plasma's desktop and its widgets are under it, as they
 * were, when it stops). One static layer: the host's picture (system.glass), else the theme's background.
 */
const wall = signal<string | null>(null);
const wallFrom = (g: GlassSource | null) => (wall.value = g?.wallpaper?.url ?? null);
powos.system.glass().then(wallFrom, () => {});
powos.on("system.glass", wallFrom);

// The chat open: the pill asks ("ask PowOS AI", Enter sends - not the best app match), as over PowOS AI's panel.
effect(() => {
  if (chatting.value && drawer.value > 0 && pullKind.value !== "ai") pullKind.value = "ai";
});

/**
 * Home's pages are KWin's virtual desktops (docs/DESKTOP-KWIN-NATIVE.md; the user, 2026-10-29: "it should be pinned to
 * a page properly natively"): one desktop per page, in page order. A window belongs to the desktop it opened on;
 * a page change here switches KWin's current desktop (KWin's slide effect moves the windows), and KWin switching
 * (keyboard, gestures) moves home to that page. PowOS AI's page (-1) and the app library are no desktops: KWin stays
 * where it was. Started once: KWin's current desktop is adopted first, so a reload never moves the user's windows.
 */
function followDesktops() {
  let started = false;
  /** setCurrent calls under way: KWin's switches for earlier ones (a quick double swipe) are steps, not the user's. */
  let pending = 0;
  const switchTo = (i: number) => {
    pending++;
    powos.desktops.setCurrent(i).catch(() => {}).finally(() => pending--);
  };
  powos.desktops.ensure(pages.peek().length).then(
    (list) => {
      const now = list.findIndex((d) => d.current);
      if (now >= 0 && now < pages.peek().length) page.value = now;
      started = true;
      // Home's layout came in while the list was asked: KWin's count follows it.
      if (pages.peek().length !== list.length) powos.desktops.ensure(pages.peek().length).catch(() => {});
      // A page settled while the list was asked: KWin follows it.
      if (page.peek() >= 0 && page.peek() < pages.peek().length && page.peek() !== now) switchTo(page.peek());
    },
    () => {}, // not powos-shell (a browser preview): no desktops
  );
  // A page added or removed (edit mode's empty page, a tile moved to a new page): KWin's count follows.
  effect(() => {
    const count = pages.value.length;
    if (started) powos.desktops.ensure(count).catch(() => {});
  });
  effect(() => {
    const p = page.value;
    if (started && p >= 0 && p < pages.peek().length) switchTo(p);
  });
  powos.on("desktops.current", (i: number) => {
    if (!started || (pending > 0 && i !== page.peek())) return;
    if (i >= 0 && i < pages.peek().length && page.peek() !== i) page.value = i;
  });
}
followDesktops();

/** The launcher up with its search focused: inside the phone's Plasma app the one overlay (state.ts launcherIsOverlay). */
function openLauncher() {
  if (launcherIsOverlay) return openPanel("apps", { search: true });
  if (drawer.value === 0) pullKind.value = "apps";
  drawer.value = 1;
  document.querySelector<HTMLTextAreaElement>(".bar-pill textarea")?.focus();
}

function useKeys() {
  useEffect(() => {
    const key = (e: KeyboardEvent) => {
      const typing = e.target instanceof HTMLInputElement || e.target instanceof HTMLTextAreaElement;
      if (e.key === "Escape") {
        if (back()) e.preventDefault();
      } else if ((e.key === "/" && !typing) || (e.key === " " && e.ctrlKey)) {
        e.preventDefault();
        openLauncher();
      }
    };
    addEventListener("keydown", key);
    // Meta / KWin's swipe-up (powos-shell's org.powos.Shell /Launcher), sent here when no panel runs: as "/" does.
    const offToggle = powos.on("launcher.toggle", () => {
      if (drawer.value > 0) return void closeDrawer();
      openLauncher();
    });
    return () => (removeEventListener("keydown", key), offToggle());
  }, []);
}

export function Desktop() {
  useKeys();
  return (
    <>
      <div class="desk-wall" style={wall.value ? { backgroundImage: `url("${wall.value}")` } : undefined} />
      <Home />
      {/* The notification panel and its banners, in a screen corner (ui/shade.tsx DeskShade): the phone's own two
          components, drawn only where the host serves notifications.* and nothing at all where it does not. */}
      <DeskShade />
    </>
  );
}
