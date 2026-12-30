/**
 * The desktop frame round a PowOS app's page (ui/appscreen.tsx): a window on the desktop's home surface - sized, moved
 * by its bar, resized by its grip, full screen and back, folded to its bar, closed; its place remembered per app.
 * Desktop only (index.html?mode=desktop): the phone's app page is full screen and is untouched by any of this.
 *
 * It is a FRAME, not a second app surface. The page inside it is AppScreen's own, unchanged - the same module, the same
 * database connection, the same hot reload - and the bar is ui/chrome.tsx's WindowBar, THE shared title bar the phone's
 * native hosts draw over a window (FrameChrome.kt), with the same ChromeState and the same three actions; the corner is
 * its WindowGrip. Nothing of either is re-implemented here, only placed.
 *
 * Why not ui/webwindows.tsx, the phone's own window manager: that file manages NATIVE windows - the app's pixels are
 * the host's buffers in a layer UNDER home's surface and its whole model arrives over "webwindows.list" and the
 * geometry channel (apps/port.ts), neither of which powos-shell has. Its body is deliberately a transparent hole; a
 * PowOS app's page is DOM in this very page, which is the opposite. Its chrome is what this file reuses, through
 * ui/chrome.tsx, the component both of them share.
 *
 * This frame is the shell's own window, so it is still INSIDE home's layer surface, which KWin keeps under every real
 * window (LayerBottom, sources/powos-shell/src/home.cpp). Raising it over a Konsole, and Alt-Tab reaching it, needs the
 * host: an `app` role whose window is a plain QWebEngineView toplevel plus apps.openWindow(id) - see
 * docs/DESKTOP-SHELL.md. The frame's geometry is already in the shape such a window would open at.
 */
import type { ComponentChildren, RefObject } from "preact";
import { useEffect, useRef, useState } from "preact/hooks";
import { powos } from "../bridge.ts";
import type { ChromeState } from "../types.ts";
import { WindowBar, WindowGrip } from "./chrome.tsx";
import { maxArea } from "./webwindows.tsx";

/**
 * The desktop's home page draws app windows; every other page (the phone's home, the slots) does not. Read from the
 * query, not from data-mode: home.tsx (and this file with it) is imported at the top of app.tsx, which sets data-mode
 * in its own body - several modules later. A module-time dataset.mode read is "home" on every page, always.
 */
export const appFrames = new URLSearchParams(location.search).get("mode") === "desktop";

// The frame's own stylesheet and the shared chrome's, appended here (as ui/desktop.tsx does with desktop.css) so the
// phone's pages load neither: chrome.css is the bar the native hosts' own small windows wear, on this page too.
if (appFrames) {
  for (const href of ["./ui/chrome.css", "./ui/appwindow.css"]) {
    // ui/deskpanels.tsx wants chrome.css too and runs first on this surface: one link, not one per module that needs
    // it (the desktop home had two, measured on the offscreen instance 2026-12-30).
    if (document.querySelector(`link[href="${href}"]`)) continue;
    const css = document.createElement("link");
    css.rel = "stylesheet";
    css.href = href;
    css.dataset.hot = "";
    document.head.append(css);
  }
}

export interface AppFrame {
  x: number;
  y: number;
  w: number;
  h: number;
}

/** The bar's height, as ui/appwindow.css gives it (--app-bar). */
const BAR = 34;
const MIN_W = 420;
const MIN_H = 280;
/** A third of the frame stays inside the work area, so a window is never dragged out of reach (webwindows.tsx DB1). */
const KEEP = 1 / 3;
/** What a fresh window takes of the work area, and the most it takes of a 5120 px screen. */
const OF_AREA = { w: 0.62, h: 0.74 };
const CAP = { w: 1280, h: 900 };

/** Where each app was left, kept in the shell's own store so it opens there next time. */
let saved: Record<string, AppFrame> = {};
let writing = 0;
if (appFrames) void powos.store.get<Record<string, AppFrame>>("app-windows").then((v) => (saved = v ?? {}), () => {});

/** Where a window opens when this app has none remembered: a desktop-sized frame, centred in the work area. */
function fresh(): AppFrame {
  const a = maxArea();
  const w = Math.max(MIN_W, Math.min(CAP.w, Math.round((a.right - a.left) * OF_AREA.w)));
  const h = Math.max(MIN_H, Math.min(CAP.h, Math.round((a.bottom - a.top) * OF_AREA.h)));
  return { x: Math.round(a.left + (a.right - a.left - w) / 2), y: Math.round(a.top + (a.bottom - a.top - h) / 2), w, h };
}

/** [f] with its bar in reach: never above the work area's top, never fully past a side or the bottom. */
function inReach(f: AppFrame): AppFrame {
  const a = maxArea();
  const keep = Math.min(f.w * KEEP, a.right - a.left);
  const x = Math.min(Math.max(f.x, a.left + keep - f.w), a.right - keep);
  const y = Math.min(Math.max(f.y, a.top), Math.max(a.top, a.bottom - BAR));
  return { ...f, x: Math.round(x), y: Math.round(y) };
}

/** The whole work area (ui/webwindows.tsx maxArea: the pages' box, clear of the side dock and the pill). */
function whole(): AppFrame {
  const a = maxArea();
  return { x: a.left, y: a.top, w: a.right - a.left, h: a.bottom - a.top };
}

/** The app's frame when it opens: where it was left (still in reach), else a fresh one. */
function opensAt(id: string): AppFrame {
  return inReach(saved[id] ?? fresh());
}

/** Kept for next time, written to the store once the moving stops (a drag is one write, not sixty). */
function remember(id: string, f: AppFrame) {
  saved = { ...saved, [id]: f };
  clearTimeout(writing);
  writing = window.setTimeout(() => void powos.store.set("app-windows", saved).catch(() => {}), 500);
}

/** As AppScreen's own `own`: the frame's presses are the window's, never home's swipes under it. */
const own = {
  onTouchStart: (e: TouchEvent) => e.stopPropagation(),
  onTouchMove: (e: TouchEvent) => e.stopPropagation(),
  onPointerDown: (e: PointerEvent) => e.stopPropagation(),
};

type Step = (from: AppFrame, dx: number, dy: number) => AppFrame;

/** Dragged by its bar: the whole frame follows the pointer, its bar kept in reach. */
const moveBy: Step = (f, dx, dy) => inReach({ ...f, x: f.x + dx, y: f.y + dy });

/** Dragged by its grip: the bottom right corner follows, down to the smallest useful page and up to the work area. */
const sizeBy: Step = (f, dx, dy) => {
  const a = maxArea();
  return { ...f, w: Math.max(MIN_W, Math.min(f.w + dx, a.right - f.x)), h: Math.max(MIN_H, Math.min(f.h + dy, a.bottom - f.y)) };
};

interface Drag {
  frame: AppFrame;
  set: (f: AppFrame) => void;
  done: (f: AppFrame) => void;
}

/**
 * One press that drags, on the element it started on (pointer capture: it keeps the pointer over the app's own page and
 * over any window beside it), each move through [step] and the frame it ended at to [done].
 */
function drag(e: PointerEvent, d: Drag, step: Step) {
  const el = e.currentTarget as HTMLElement | null;
  if (!el || e.button !== 0) return;
  const from = d.frame;
  const x0 = e.clientX;
  const y0 = e.clientY;
  let last = from;
  const move = (m: PointerEvent) => d.set((last = step(from, m.clientX - x0, m.clientY - y0)));
  const up = () => {
    el.removeEventListener("pointermove", move);
    el.removeEventListener("pointerup", up);
    el.removeEventListener("pointercancel", up);
    d.done(last);
  };
  // A synthesised press (a gate case, a test) has no live pointer to capture: the drag still runs off the listeners.
  try {
    el.setPointerCapture(e.pointerId);
  } catch {}
  el.addEventListener("pointermove", move);
  el.addEventListener("pointerup", up);
  el.addEventListener("pointercancel", up);
  e.preventDefault();
}

/** The window's own state: where it is, whether it fills the screen, is folded to its bar, or has the last press. */
function useWindowState(id: string) {
  const [frame, setFrame] = useState<AppFrame>(() => opensAt(id));
  const [maxed, setMaxed] = useState(false);
  const [folded, setFolded] = useState(false);
  const [focused, setFocused] = useState(true);
  const floating = useRef(frame);
  const set = (f: AppFrame) => (setFrame(f), (floating.current = maxed ? floating.current : f));
  return { frame, setFrame, set, maxed, setMaxed, folded, setFolded, focused, setFocused, floating };
}

type WindowState = ReturnType<typeof useWindowState>;

/** Full screen and back: the frame it had is what it comes back to (the restore mark on the bar says which it is). */
function fullScreen(id: string, s: WindowState) {
  if (s.maxed) {
    s.setMaxed(false);
    s.set(inReach(s.floating.current));
    return;
  }
  remember(id, s.floating.current);
  s.setMaxed(true);
  s.setFrame(whole());
}

/** The bar's three buttons, the same ones every host's WindowBar has. */
function act(name: string, id: string, s: WindowState, close: () => void) {
  if (name === "close") return close();
  if (name === "maximise") return fullScreen(id, s);
  if (!s.folded) remember(id, s.floating.current);
  s.setFolded(!s.folded);
}

function barDown(e: PointerEvent, id: string, s: WindowState) {
  // The buttons are presses of their own (WindowBar's own onClick), not the start of a drag.
  if ((e.target as HTMLElement).closest("button")) return;
  s.setFocused(true);
  drag(e, { frame: s.frame, set: s.set, done: (f) => remember(id, f) }, moveBy);
}

/** A press anywhere else on the desktop takes the window's focus ring off (as a click on another window would). */
function useBlur(el: RefObject<HTMLDivElement>, off: () => void) {
  useEffect(() => {
    const down = (e: PointerEvent) => {
      if (!(e.target instanceof Node) || !el.current?.contains(e.target)) off();
    };
    addEventListener("pointerdown", down, true);
    return () => removeEventListener("pointerdown", down, true);
  }, []);
}

/** The screen changed (a monitor unplugged, the panel grew): the window comes back into reach, a full one refills. */
function useFits(s: WindowState) {
  useEffect(() => {
    const fit = () => s.setFrame(s.maxed ? whole() : inReach(s.frame));
    addEventListener("resize", fit);
    return () => removeEventListener("resize", fit);
  }, [s.maxed, s.frame]);
}

export function AppWindow({ id, title, icon, close, box, children }: { id: string; title: string; icon?: string; close: () => void; box: RefObject<HTMLDivElement>; children?: ComponentChildren }) {
  const s = useWindowState(id);
  const el = useRef<HTMLDivElement>(null);
  useBlur(el, () => s.setFocused(false));
  useFits(s);
  const state: ChromeState = { kind: "window", title, icon, maximised: s.maxed };
  const cls = ["app-window", s.focused && "focused", s.maxed && "maxed", s.folded && "folded"].filter(Boolean).join(" ");
  return (
    <div
      ref={(n) => {
        el.current = n;
        box.current = n;
      }}
      class={cls}
      data-app={id}
      style={{ left: `${s.frame.x}px`, top: `${s.frame.y}px`, width: `${s.frame.w}px`, height: `${s.folded ? BAR : s.frame.h}px`, zIndex: 15 }}
      onPointerDownCapture={() => s.setFocused(true)}
      {...own}
    >
      {/* The shared title bar: its caption drags the window, a double click fills the screen, its buttons act. */}
      <div class="app-window-bar" onPointerDown={(e) => barDown(e, id, s)} onDblClick={() => fullScreen(id, s)}>
        <WindowBar state={state} action={(name) => act(name, id, s, close)} />
      </div>
      <div class="app-window-body">{children}</div>
      <div class="app-window-grip" onPointerDown={(e) => drag(e, { frame: s.frame, set: s.set, done: (f) => remember(id, f) }, sizeBy)}>
        <WindowGrip />
      </div>
    </div>
  );
}
